package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/net/dns/dnsmessage"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

func TestAppsConfigRejectsUnsafeValues(t *testing.T) {
	valid := map[string]any{"enabled": true, "headscaleUserId": "3", "domains": []string{"kuma.example.com"},
		"allowedNodeIds": []string{}, "resolver": "192.0.2.53", "maxConnections": 8, "idleTimeoutSeconds": 60}
	load := func(key string, value any) error {
		c := map[string]any{}
		for k, v := range valid {
			c[k] = v
		}
		if key != "" {
			c[key] = value
		}
		path := filepath.Join(t.TempDir(), "settings.json")
		data, _ := json.Marshal(c)
		os.WriteFile(path, data, 0600)
		_, err := loadAppsConfig(path, "https://headscale.example.com")
		return err
	}
	if err := load("", nil); err != nil {
		t.Fatal(err)
	}
	for key, value := range map[string]any{"domains": []string{"headscale.example.com"}, "headscaleUserId": "0",
		"allowedNodeIds": []string{"-1"}, "resolver": "dns.example.com", "maxConnections": 0, "extra": true} {
		if load(key, value) == nil {
			t.Errorf("accepted %s = %v", key, value)
		}
	}
	for _, name := range []string{"*.example.com", "KUMA.example.com", "localhost", "192.0.2.1", "a b.example.com"} {
		if load("domains", []string{name}) == nil {
			t.Errorf("accepted domain %q", name)
		}
	}
}

func TestAppsRouterPermissionsAndNames(t *testing.T) {
	people := map[string]*apitype.WhoIsResponse{"device": {Node: &tailcfg.Node{ID: 20}}, "other": {Node: &tailcfg.Node{ID: 21}}, "incomplete": {}}
	a := &appsRouter{
		whois: func(_ context.Context, remote string) (*apitype.WhoIsResponse, error) {
			if who := people[remote]; who != nil {
				return who, nil
			}
			return nil, errors.New("unknown")
		},
		f: &forwarder{slots: make(chan struct{}, 4), idle: time.Minute, stats: &counters{}}}
	a.access.Store(newAppsAccess(appsConfig{Domains: []string{"kuma.example.com"}, AllowedNodeIDs: []string{"20"}}))
	ctx := t.Context()
	for remote, want := range map[string]bool{"device": true, "other": false, "incomplete": false, "stranger": false} {
		if got := a.permitted(ctx, remote); got != want {
			t.Errorf("permitted(%s) = %v", remote, got)
		}
	}
	empty := &appsRouter{whois: a.whois}
	empty.access.Store(newAppsAccess(appsConfig{}))
	if empty.permitted(ctx, "device") {
		t.Error("an empty list admitted a device")
	}

	dials := 0
	a.dial = func(context.Context) (net.Conn, error) { dials++; return nil, errors.New("no proxy in this test") }
	people["pipe"] = people["device"]
	for name, want := range map[string]int{"kuma.example.com": 1, "secret.example.com": 0, "": 0} {
		dials = 0
		client, server := net.Pipe()
		go func() {
			tls.Client(client, &tls.Config{ServerName: name, InsecureSkipVerify: true}).Handshake()
			client.Close()
		}()
		a.handle(ctx, server)
		if dials != want {
			t.Errorf("name %q reached the proxy %d times, want %d", name, dials, want)
		}
	}
	client, server := net.Pipe()
	go func() { io.WriteString(client, "GET / HTTP/1.1\r\n\r\n"); client.Close() }()
	dials = 0
	a.handle(ctx, server)
	if dials != 0 {
		t.Error("a connection without TLS reached the proxy")
	}
}

// query asks for one name as the device behind remote and returns the answer.
func query(t *testing.T, d *appsDNS, remote, name string, kind dnsmessage.Type) dnsmessage.Message {
	t.Helper()
	request := dnsmessage.Message{Header: dnsmessage.Header{ID: 7, RecursionDesired: true},
		Questions: []dnsmessage.Question{{Name: dnsmessage.MustNewName(name), Type: kind, Class: dnsmessage.ClassINET}}}
	packed, err := request.Pack()
	if err != nil {
		t.Fatal(err)
	}
	var reply dnsmessage.Message
	if err := reply.Unpack(d.answer(t.Context(), "udp", remote, packed)); err != nil {
		t.Fatal(err)
	}
	if reply.ID != 7 || !reply.Response {
		t.Fatalf("unexpected header %+v", reply.Header)
	}
	return reply
}

func TestAppsDNSAnswersByDevice(t *testing.T) {
	a := &appsRouter{whois: func(_ context.Context, remote string) (*apitype.WhoIsResponse, error) {
		id := map[string]int64{"allowed": 1, "other": 2}[remote]
		return &apitype.WhoIsResponse{Node: &tailcfg.Node{ID: tailcfg.NodeID(id)}, UserProfile: &tailcfg.UserProfile{ID: 9}}, nil
	}}
	// Nothing answers on this address, so a relayed question shows as a failure.
	a.access.Store(newAppsAccess(appsConfig{Domains: []string{"kuma.example.com"}, FormerDomains: []string{"old.example.com"}, AllowedNodeIDs: []string{"1"}, Resolver: "127.255.255.254"}))
	d := &appsDNS{router: a, ips: []netip.Addr{netip.MustParseAddr("100.64.0.4"), netip.MustParseAddr("fd7a:115c:a1e0::4")}}
	reply := query(t, d, "allowed", "Kuma.example.com.", dnsmessage.TypeA)
	if len(reply.Answers) != 1 || reply.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{100, 64, 0, 4} || reply.Answers[0].Header.TTL != maxAppTTL {
		t.Errorf("unexpected IPv4 answer %+v", reply)
	}
	if reply = query(t, d, "allowed", "kuma.example.com.", dnsmessage.TypeAAAA); len(reply.Answers) != 1 {
		t.Errorf("unexpected IPv6 answer %+v", reply)
	}
	if reply = query(t, d, "allowed", "kuma.example.com.", 65); reply.RCode != dnsmessage.RCodeSuccess || len(reply.Answers) != 0 {
		t.Errorf("unexpected HTTPS record %+v", reply)
	}
	for _, c := range []struct {
		remote, name string
		want         dnsmessage.RCode
	}{{"other", "kuma.example.com.", dnsmessage.RCodeServerFailure}, {"allowed", "below.kuma.example.com.", dnsmessage.RCodeServerFailure}, {"allowed", "old.example.com.", dnsmessage.RCodeServerFailure},
		{"allowed", "secret.example.com.", dnsmessage.RCodeRefused}, {"allowed", "example.com.", dnsmessage.RCodeRefused}} {
		if reply := query(t, d, c.remote, c.name, dnsmessage.TypeA); reply.RCode != c.want || len(reply.Answers) != 0 {
			t.Errorf("%s asking for %s got %v", c.remote, c.name, reply.RCode)
		}
	}
	if d.answer(t.Context(), "udp", "allowed", []byte("short")) != nil {
		t.Error("answered a malformed question")
	}
}

func TestShortTTLKeepsTheAnswer(t *testing.T) {
	name := dnsmessage.MustNewName("kuma.example.com.")
	message := dnsmessage.Message{Header: dnsmessage.Header{Response: true}, Answers: []dnsmessage.Resource{
		{Header: dnsmessage.ResourceHeader{Name: name, Class: dnsmessage.ClassINET, TTL: 3600}, Body: &dnsmessage.AResource{A: [4]byte{192, 0, 2, 1}}}},
		Additionals: []dnsmessage.Resource{{Header: dnsmessage.ResourceHeader{Name: dnsmessage.MustNewName("."), Class: 1232, TTL: 0x8000}, Body: &dnsmessage.OPTResource{}}}}
	packed, err := message.Pack()
	if err != nil {
		t.Fatal(err)
	}
	var got dnsmessage.Message
	if err := got.Unpack(shortTTL(packed)); err != nil {
		t.Fatal(err)
	}
	if got.Answers[0].Header.TTL != maxAppTTL || got.Answers[0].Body.(*dnsmessage.AResource).A != [4]byte{192, 0, 2, 1} || got.Additionals[0].Header.TTL != 0x8000 {
		t.Errorf("unexpected answer %+v", got)
	}
}

func TestLostAccessClosesOpenConnections(t *testing.T) {
	a := &appsRouter{whois: func(context.Context, string) (*apitype.WhoIsResponse, error) {
		return &apitype.WhoIsResponse{Node: &tailcfg.Node{ID: 1}, UserProfile: &tailcfg.UserProfile{ID: 2}}, nil
	}}
	for name, c := range map[string]struct {
		config appsConfig
		open   bool
	}{"kept": {appsConfig{Domains: []string{"kuma.example.com"}, AllowedNodeIDs: []string{"1"}}, true},
		"device removed": {appsConfig{Domains: []string{"kuma.example.com"}}, false},
		"app removed":    {appsConfig{AllowedNodeIDs: []string{"1"}}, false}} {
		client, server := net.Pipe()
		a.open = map[net.Conn]string{server: "kuma.example.com"}
		a.access.Store(newAppsAccess(c.config))
		a.recheck(t.Context())
		client.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
		if _, err := client.Read(make([]byte, 1)); errors.Is(err, os.ErrDeadlineExceeded) != c.open {
			t.Errorf("%s: %v", name, err)
		}
		client.Close()
		server.Close()
	}
}
