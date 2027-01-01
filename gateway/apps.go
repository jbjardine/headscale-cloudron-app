package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tsnet"
)

// The apps router lets chosen Headscale devices open Cloudron apps that
// require a VPN. Devices resolve the listed names to this node; it passes the
// encrypted connection on to Cloudron's reverse proxy from inside the app's
// container. Nobody has access until a user or device is listed, whatever the
// access policy says, and names that are not listed are never forwarded.

type appsConfig struct {
	Enabled            bool     `json:"enabled"`
	HeadscaleUserID    string   `json:"headscaleUserId"`
	Domains            []string `json:"domains"`
	AllowedUserIDs     []string `json:"allowedUserIds"`
	AllowedNodeIDs     []string `json:"allowedNodeIds"`
	MaxConnections     int      `json:"maxConnections"`
	IdleTimeoutSeconds int      `json:"idleTimeoutSeconds"`
}

var hostName = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$`)

func loadAppsConfig(path, controlURL string) (appsConfig, error) {
	var c appsConfig
	f, err := os.Open(path)
	if err != nil {
		return c, err
	}
	defer f.Close()
	d := json.NewDecoder(io.LimitReader(f, 1024*1024))
	d.DisallowUnknownFields()
	if err = d.Decode(&c); err != nil {
		return c, err
	}
	control, err := url.Parse(controlURL)
	if err != nil || control.Hostname() == "" {
		return c, errors.New("invalid coordination address")
	}
	if !c.Enabled || c.MaxConnections < 1 || c.MaxConnections > 4096 || c.IdleTimeoutSeconds < 30 || c.IdleTimeoutSeconds > 86400 || len(c.Domains) > 256 {
		return c, errors.New("invalid limits")
	}
	for _, id := range append(append([]string{c.HeadscaleUserID}, c.AllowedUserIDs...), c.AllowedNodeIDs...) {
		if n, err := strconv.ParseUint(id, 10, 64); err != nil || n == 0 {
			return c, errors.New("invalid user or device")
		}
	}
	for _, name := range c.Domains {
		if !hostName.MatchString(name) {
			return c, errors.New("invalid app domain")
		}
		// Devices must keep reaching the coordination server directly.
		if strings.EqualFold(name, control.Hostname()) {
			return c, errors.New("the Headscale domain cannot be routed through itself")
		}
	}
	return c, nil
}

type appsRouter struct {
	whois   func(context.Context, string) (*apitype.WhoIsResponse, error)
	dial    func(context.Context) (net.Conn, error)
	domains map[string]bool
	users   map[string]bool
	nodes   map[string]bool
	f       *forwarder
}

func set(values []string) map[string]bool {
	result := map[string]bool{}
	for _, v := range values {
		result[v] = true
	}
	return result
}

// permitted uses the identity that WireGuard proved for this connection. A
// tagged device belongs to no user, so only its own entry can admit it.
func (a *appsRouter) permitted(ctx context.Context, remote string) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	who, err := a.whois(ctx, remote)
	if err != nil || who == nil || who.Node == nil || who.UserProfile == nil {
		return false
	}
	if a.nodes[strconv.FormatInt(int64(who.Node.ID), 10)] {
		return true
	}
	return len(who.Node.Tags) == 0 && a.users[strconv.FormatInt(int64(who.UserProfile.ID), 10)]
}

type helloConn struct {
	net.Conn
	r io.Reader
}

func (h helloConn) Read(p []byte) (int, error)  { return h.r.Read(p) }
func (h helloConn) Write(p []byte) (int, error) { return 0, io.ErrClosedPipe }

// serverName reads the TLS greeting and returns it with the requested name.
// Nothing is decrypted: the session stays between the device and Cloudron.
func serverName(conn net.Conn) (string, []byte, error) {
	conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	defer conn.SetReadDeadline(time.Time{})
	var seen bytes.Buffer
	name, stop := "", errors.New("greeting read")
	err := tls.Server(helloConn{conn, io.TeeReader(io.LimitReader(conn, 64*1024), &seen)}, &tls.Config{
		GetConfigForClient: func(hello *tls.ClientHelloInfo) (*tls.Config, error) {
			name = strings.ToLower(hello.ServerName)
			return nil, stop
		},
	}).Handshake()
	if !errors.Is(err, stop) {
		return "", nil, errors.New("not a TLS connection")
	}
	return name, seen.Bytes(), nil
}

func (a *appsRouter) handle(ctx context.Context, incoming net.Conn) {
	defer incoming.Close()
	if !a.permitted(ctx, incoming.RemoteAddr().String()) {
		a.f.stats.denied.Add(1)
		return
	}
	name, hello, err := serverName(incoming)
	if err != nil || !a.domains[name] {
		a.f.stats.denied.Add(1)
		return
	}
	dialCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	outgoing, err := a.dial(dialCtx)
	cancel()
	if err != nil {
		a.f.stats.denied.Add(1)
		return
	}
	defer outgoing.Close()
	if _, err := outgoing.Write(hello); err != nil {
		return
	}
	a.f.stats.accepted.Add(1)
	a.f.bridge(ctx, incoming, outgoing)
}

func (a *appsRouter) serve(ctx context.Context, listener net.Listener) {
	go func() { <-ctx.Done(); listener.Close() }()
	for {
		incoming, err := listener.Accept()
		if err != nil {
			return
		}
		select {
		case a.f.slots <- struct{}{}:
			a.f.stats.active.Add(1)
			go func() {
				defer func() { <-a.f.slots; a.f.stats.active.Add(-1) }()
				a.handle(ctx, incoming)
			}()
		default:
			a.f.stats.denied.Add(1)
			incoming.Close()
		}
	}
}

// A name typed without https:// starts on port 80.
func (a *appsRouter) redirect(w http.ResponseWriter, r *http.Request) {
	name := strings.ToLower(r.Host)
	if host, _, err := net.SplitHostPort(name); err == nil {
		name = host
	}
	if !a.domains[name] || !a.permitted(r.Context(), r.RemoteAddr) {
		a.f.stats.denied.Add(1)
		http.Error(w, "Access to this app is not enabled for this device.", http.StatusForbidden)
		return
	}
	http.Redirect(w, r, "https://"+name+r.URL.RequestURI(), http.StatusPermanentRedirect)
}

// dnsRecords is the file named by Headscale's dns.extra_records_path, which
// Headscale watches. Without records, devices use the public addresses again.
func dnsRecords(path string, domains []string, ips []netip.Addr) error {
	type record struct {
		Name  string `json:"name"`
		Type  string `json:"type"`
		Value string `json:"value"`
	}
	records := []record{}
	for _, name := range domains {
		for _, ip := range ips {
			kind := "A"
			if ip.Is6() {
				kind = "AAAA"
			}
			records = append(records, record{name, kind, ip.String()})
		}
	}
	return privateJSON(path, records)
}

func runApps(ctx context.Context, configPath, dir, controlURL, proxyIP, recordsPath string) error {
	c, err := loadAppsConfig(configPath, controlURL)
	if err != nil {
		return errors.New("invalid app access settings")
	}
	proxy, err := netip.ParseAddr(proxyIP)
	if err != nil {
		return errors.New("Cloudron's reverse proxy address is missing")
	}
	s := status{State: "connecting", Message: "Connecting the app access node"}
	statusPath := filepath.Join(dir, "status.json")
	nodeDir := filepath.Join(dir, "headscale-"+c.HeadscaleUserID)
	if err := os.MkdirAll(nodeDir, 0700); err != nil {
		return err
	}
	privateJSON(statusPath, s)
	key, _ := os.ReadFile(filepath.Join(nodeDir, "enrollment.key"))
	quiet := func(string, ...any) {}
	node := &tsnet.Server{Dir: nodeDir, Hostname: "cloudron-apps", ControlURL: controlURL, AuthKey: strings.TrimSpace(string(key)), UserLogf: quiet, Logf: quiet}
	defer node.Close()
	upCtx, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	up, err := node.Up(upCtx)
	if err != nil {
		return errors.New("Headscale enrollment or policy connection failed")
	}
	if err := os.WriteFile(filepath.Join(nodeDir, "enrolled"), []byte("registered\n"), 0600); err != nil {
		return errors.New("Could not save the node's identity status")
	}
	for _, ip := range up.TailscaleIPs {
		s.HeadscaleIPs = append(s.HeadscaleIPs, ip.String())
	}
	local, err := node.LocalClient()
	if err != nil {
		return err
	}
	dialer := &net.Dialer{}
	target := netip.AddrPortFrom(proxy, 443).String()
	a := &appsRouter{whois: local.WhoIs, domains: set(c.Domains), users: set(c.AllowedUserIDs), nodes: set(c.AllowedNodeIDs),
		dial: func(ctx context.Context) (net.Conn, error) { return dialer.DialContext(ctx, "tcp", target) },
		f:    &forwarder{slots: make(chan struct{}, c.MaxConnections), idle: time.Duration(c.IdleTimeoutSeconds) * time.Second, stats: &counters{}}}
	secure, err := node.Listen("tcp", ":443")
	if err != nil {
		return err
	}
	plain, err := node.Listen("tcp", ":80")
	if err != nil {
		return err
	}
	web := &http.Server{Handler: http.HandlerFunc(a.redirect), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second}
	var servers sync.WaitGroup
	servers.Go(func() { a.serve(ctx, secure) })
	servers.Go(func() { web.Serve(plain) })
	defer servers.Wait()
	defer web.Close()
	defer secure.Close()
	if err := dnsRecords(recordsPath, c.Domains, up.TailscaleIPs); err != nil {
		return errors.New("Could not publish the app names")
	}
	defer dnsRecords(recordsPath, nil, nil)
	s.State, s.Message = "running", "Only the listed apps are reachable, by the chosen users and devices"
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		s.Active, s.Accepted, s.Denied, s.Transferred = a.f.stats.active.Load(), a.f.stats.accepted.Load(), a.f.stats.denied.Load(), a.f.stats.transferred.Load()
		if err := privateJSON(statusPath, s); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}
