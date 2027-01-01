package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tsnet"
)

// The apps router lets chosen Headscale devices open Cloudron apps that
// require a VPN. Headscale sends the devices here to resolve the listed names.
// A device with access gets this node's address, and its encrypted connection
// is passed on to Cloudron's reverse proxy from inside the app's container.
// Any other device gets the usual address, as if this node did not exist.
// Nobody has access until a device is listed, whatever the access
// policy says, and names that are not listed are never forwarded.

type appsConfig struct {
	Enabled         bool     `json:"enabled"`
	HeadscaleUserID string   `json:"headscaleUserId"`
	Domains         []string `json:"domains"`
	// Devices can ask for a removed name until they hear from Headscale again.
	FormerDomains      []string `json:"formerDomains"`
	AllowedNodeIDs     []string `json:"allowedNodeIds"`
	Resolver           string   `json:"resolver"`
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
	if !c.Enabled || c.MaxConnections < 1 || c.MaxConnections > 4096 || c.IdleTimeoutSeconds < 30 || c.IdleTimeoutSeconds > 86400 || len(c.Domains) > 256 || len(c.FormerDomains) > 1024 {
		return c, errors.New("invalid limits")
	}
	if c.Resolver != "" {
		if ip, err := netip.ParseAddr(c.Resolver); err != nil || ip.Zone() != "" {
			return c, errors.New("invalid DNS server")
		}
	}
	for _, id := range append([]string{c.HeadscaleUserID}, c.AllowedNodeIDs...) {
		if n, err := strconv.ParseUint(id, 10, 64); err != nil || n == 0 {
			return c, errors.New("invalid user or device")
		}
	}
	for _, name := range slices.Concat(c.Domains, c.FormerDomains) {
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

// appsAccess is replaced as a whole when the settings file changes.
type appsAccess struct {
	domains, former, nodes map[string]bool
	resolver               string
}

func newAppsAccess(c appsConfig) *appsAccess {
	return &appsAccess{domains: set(c.Domains), former: set(c.FormerDomains), nodes: set(c.AllowedNodeIDs), resolver: c.Resolver}
}

type appsRouter struct {
	whois  func(context.Context, string) (*apitype.WhoIsResponse, error)
	dial   func(context.Context) (net.Conn, error)
	access atomic.Pointer[appsAccess]
	f      *forwarder

	mu   sync.Mutex
	open map[net.Conn]string // Admitted connections and the app each one is for.
}

func set(values []string) map[string]bool {
	result := map[string]bool{}
	for _, v := range values {
		result[v] = true
	}
	return result
}

// permitted uses the identity that WireGuard proved for this connection. The
// console works out which devices have access, from its users, groups and devices.
func (a *appsRouter) permitted(ctx context.Context, remote string) bool {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	who, err := a.whois(ctx, remote)
	return err == nil && who != nil && who.Node != nil && a.access.Load().nodes[strconv.FormatInt(int64(who.Node.ID), 10)]
}

// recheck closes the connections whose device or app lost access.
func (a *appsRouter) recheck(ctx context.Context) {
	a.mu.Lock()
	open := maps.Clone(a.open)
	a.mu.Unlock()
	for conn, name := range open {
		if !a.access.Load().domains[name] || !a.permitted(ctx, conn.RemoteAddr().String()) {
			conn.Close()
		}
	}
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
	if err != nil || !a.access.Load().domains[name] {
		a.f.stats.denied.Add(1)
		return
	}
	a.mu.Lock()
	if a.open == nil {
		a.open = map[net.Conn]string{}
	}
	a.open[incoming] = name
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		delete(a.open, incoming)
		a.mu.Unlock()
	}()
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
	if !a.access.Load().domains[name] || !a.permitted(r.Context(), r.RemoteAddr) {
		a.f.stats.denied.Add(1)
		http.Error(w, "Access to this app is not enabled for this device.", http.StatusForbidden)
		return
	}
	http.Redirect(w, r, "https://"+name+r.URL.RequestURI(), http.StatusPermanentRedirect)
}

func runApps(ctx context.Context, configPath, dir, controlURL, proxyIP string) error {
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
	a := &appsRouter{whois: local.WhoIs,
		dial: func(ctx context.Context) (net.Conn, error) { return dialer.DialContext(ctx, "tcp", target) },
		f:    &forwarder{slots: make(chan struct{}, c.MaxConnections), idle: time.Duration(c.IdleTimeoutSeconds) * time.Second, stats: &counters{}}}
	a.access.Store(newAppsAccess(c))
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
	names := &appsDNS{router: a, ips: up.TailscaleIPs, slots: make(chan struct{}, 256)}
	for _, ip := range up.TailscaleIPs {
		address := netip.AddrPortFrom(ip, 53).String()
		packets, err := node.ListenPacket("udp", address)
		if err != nil {
			return err
		}
		defer packets.Close()
		streams, err := node.Listen("tcp", address)
		if err != nil {
			return err
		}
		defer streams.Close()
		servers.Go(func() { names.servePackets(ctx, packets) })
		servers.Go(func() { names.serveStreams(ctx, streams) })
	}
	s.State, s.Message = "running", "Only the listed apps are reachable, by the chosen devices"
	applied := c
	// The console changes access while this runs.
	settings := time.NewTicker(time.Second)
	defer settings.Stop()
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
		case <-settings.C:
			next, err := loadAppsConfig(configPath, controlURL)
			if err != nil || reflect.DeepEqual(next, applied) {
				continue
			}
			if next.HeadscaleUserID != c.HeadscaleUserID || next.MaxConnections != c.MaxConnections || next.IdleTimeoutSeconds != c.IdleTimeoutSeconds {
				return errors.New("the node settings changed")
			}
			applied = next
			a.access.Store(newAppsAccess(next))
			a.recheck(ctx)
		case <-ticker.C:
			a.recheck(ctx)
		}
	}
}
