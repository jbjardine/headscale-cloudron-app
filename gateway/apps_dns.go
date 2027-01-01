package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"strings"
	"time"

	"golang.org/x/net/dns/dnsmessage"
)

// maxAppTTL is how long a device may keep an answer, so that a change of
// access shows within seconds.
const maxAppTTL = 10

const maxDNSMessage = 65535

// appsDNS answers for the listed names and what is below them, which is what
// Headscale sends here. It is not a resolver for anything else.
type appsDNS struct {
	router *appsRouter
	ips    []netip.Addr
	slots  chan struct{}
}

// systemResolver is the container's own DNS server.
func systemResolver() (string, error) {
	data, err := os.ReadFile("/etc/resolv.conf")
	if err != nil {
		return "", err
	}
	for line := range strings.Lines(string(data)) {
		fields := strings.Fields(line)
		if len(fields) > 1 && fields[0] == "nameserver" {
			if ip, err := netip.ParseAddr(fields[1]); err == nil {
				return ip.String(), nil
			}
		}
	}
	return "", errors.New("no DNS server is configured")
}

func (d *appsDNS) listed(name string) (exact, below bool) {
	access := d.router.access.Load()
	if access.domains[name] {
		return true, true
	}
	for rest := name; rest != ""; _, rest, _ = strings.Cut(rest, ".") {
		if access.domains[rest] || access.former[rest] {
			return false, true
		}
	}
	return false, false
}

// answer returns nil when there is nothing sensible to say.
func (d *appsDNS) answer(ctx context.Context, network, remote string, query []byte) []byte {
	var request dnsmessage.Parser
	header, err := request.Start(query)
	if err != nil || header.Response {
		return nil
	}
	question, err := request.Question()
	if err != nil {
		return nil
	}
	reply := dnsmessage.Message{Header: dnsmessage.Header{ID: header.ID, Response: true, OpCode: header.OpCode,
		RecursionDesired: header.RecursionDesired, RecursionAvailable: true}, Questions: []dnsmessage.Question{question}}
	pack := func(code dnsmessage.RCode) []byte {
		reply.RCode = code
		packed, err := reply.Pack()
		if err != nil {
			return nil
		}
		return packed
	}
	if header.OpCode != 0 {
		return pack(dnsmessage.RCodeNotImplemented)
	}
	exact, below := d.listed(strings.ToLower(strings.TrimSuffix(question.Name.String(), ".")))
	if !below || question.Class != dnsmessage.ClassINET {
		return pack(dnsmessage.RCodeRefused)
	}
	if !exact || !d.router.permitted(ctx, remote) {
		if relayed := d.relay(ctx, network, query); relayed != nil {
			return relayed
		}
		return pack(dnsmessage.RCodeServerFailure)
	}
	for _, ip := range d.ips {
		resource := dnsmessage.ResourceHeader{Name: question.Name, Class: dnsmessage.ClassINET, TTL: maxAppTTL}
		if question.Type == dnsmessage.TypeA && ip.Is4() {
			reply.Answers = append(reply.Answers, dnsmessage.Resource{Header: resource, Body: &dnsmessage.AResource{A: ip.As4()}})
		} else if question.Type == dnsmessage.TypeAAAA && ip.Is6() {
			reply.Answers = append(reply.Answers, dnsmessage.Resource{Header: resource, Body: &dnsmessage.AAAAResource{AAAA: ip.As16()}})
		}
	}
	// Other types stay empty: an HTTPS record could name the public address.
	return pack(dnsmessage.RCodeSuccess)
}

// relay asks the usual DNS server, for the devices that keep the usual path.
func (d *appsDNS) relay(ctx context.Context, network string, query []byte) []byte {
	resolver := d.router.access.Load().resolver
	if resolver == "" {
		var err error
		if resolver, err = systemResolver(); err != nil {
			return nil
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(resolver, "53"))
	if err != nil {
		return nil
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	conn.SetDeadline(deadline)
	var reply []byte
	if network == "tcp" {
		if writeDNSMessage(conn, query) != nil {
			return nil
		}
		reply, err = readDNSMessage(conn)
	} else {
		if _, err = conn.Write(query); err != nil {
			return nil
		}
		buffer := make([]byte, maxDNSMessage)
		var n int
		n, err = conn.Read(buffer)
		reply = buffer[:n]
	}
	if err != nil || len(reply) < 12 || [2]byte(reply) != [2]byte(query) {
		return nil
	}
	return shortTTL(reply)
}

func shortTTL(reply []byte) []byte {
	var message dnsmessage.Message
	if message.Unpack(reply) != nil {
		return reply
	}
	for _, section := range [][]dnsmessage.Resource{message.Answers, message.Authorities, message.Additionals} {
		for i := range section {
			// This field holds flags in an OPT record.
			if section[i].Header.Type != dnsmessage.TypeOPT {
				section[i].Header.TTL = min(section[i].Header.TTL, maxAppTTL)
			}
		}
	}
	if packed, err := message.Pack(); err == nil {
		return packed
	}
	return reply
}

func readDNSMessage(r io.Reader) ([]byte, error) {
	var size [2]byte
	if _, err := io.ReadFull(r, size[:]); err != nil {
		return nil, err
	}
	message := make([]byte, binary.BigEndian.Uint16(size[:]))
	_, err := io.ReadFull(r, message)
	return message, err
}

func writeDNSMessage(w io.Writer, message []byte) error {
	if len(message) > maxDNSMessage {
		return errors.New("DNS message too large")
	}
	_, err := w.Write(append(binary.BigEndian.AppendUint16(nil, uint16(len(message))), message...))
	return err
}

func (d *appsDNS) servePackets(ctx context.Context, conn net.PacketConn) {
	go func() { <-ctx.Done(); conn.Close() }()
	buffer := make([]byte, maxDNSMessage)
	for {
		n, remote, err := conn.ReadFrom(buffer)
		if err != nil {
			return
		}
		select {
		case d.slots <- struct{}{}:
			query := append([]byte(nil), buffer[:n]...)
			go func() {
				defer func() { <-d.slots }()
				if reply := d.answer(ctx, "udp", remote.String(), query); reply != nil {
					conn.WriteTo(reply, remote)
				}
			}()
		default: // The device asks again.
		}
	}
}

func (d *appsDNS) serveStreams(ctx context.Context, listener net.Listener) {
	go func() { <-ctx.Done(); listener.Close() }()
	for {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		select {
		case d.slots <- struct{}{}:
			go func() {
				defer func() { <-d.slots }()
				defer conn.Close()
				for range 16 {
					conn.SetDeadline(time.Now().Add(10 * time.Second))
					query, err := readDNSMessage(conn)
					if err != nil {
						return
					}
					reply := d.answer(ctx, "tcp", conn.RemoteAddr().String(), query)
					if reply == nil || writeDNSMessage(conn, reply) != nil {
						return
					}
				}
			}()
		default:
			conn.Close()
		}
	}
}
