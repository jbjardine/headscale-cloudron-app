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

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/tailcfg"
)

func TestAppsConfigRejectsUnsafeValues(t *testing.T) {
	valid := map[string]any{"enabled": true, "headscaleUserId": "3", "domains": []string{"kuma.example.com"},
		"allowedUserIds": []string{}, "allowedNodeIds": []string{}, "maxConnections": 8, "idleTimeoutSeconds": 60}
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
		"allowedUserIds": []string{"*"}, "allowedNodeIds": []string{"-1"}, "maxConnections": 0, "extra": true} {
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
	// user 1: node 10 (allowed by user), node 11 tagged; user 2: node 20 (allowed by device), node 21.
	people := map[string]*apitype.WhoIsResponse{}
	add := func(remote string, node, user int64, tags ...string) {
		people[remote] = &apitype.WhoIsResponse{Node: &tailcfg.Node{ID: tailcfg.NodeID(node), Tags: tags}, UserProfile: &tailcfg.UserProfile{ID: tailcfg.UserID(user)}}
	}
	add("user", 10, 1)
	add("tagged", 11, 1, "tag:server")
	add("device", 20, 2)
	add("other", 21, 2)
	a := &appsRouter{domains: set([]string{"kuma.example.com"}), users: set([]string{"1"}), nodes: set([]string{"20"}),
		whois: func(_ context.Context, remote string) (*apitype.WhoIsResponse, error) {
			if who := people[remote]; who != nil {
				return who, nil
			}
			return nil, errors.New("unknown")
		},
		f: &forwarder{slots: make(chan struct{}, 4), idle: time.Minute, stats: &counters{}}}
	ctx := t.Context()
	for remote, want := range map[string]bool{"user": true, "tagged": false, "device": true, "other": false, "stranger": false} {
		if got := a.permitted(ctx, remote); got != want {
			t.Errorf("permitted(%s) = %v", remote, got)
		}
	}
	empty := &appsRouter{whois: a.whois}
	if empty.permitted(ctx, "user") {
		t.Error("an empty list admitted a device")
	}

	dials := 0
	a.dial = func(context.Context) (net.Conn, error) { dials++; return nil, errors.New("no proxy in this test") }
	people["pipe"] = people["user"]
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

func TestAppDNSRecords(t *testing.T) {
	path := filepath.Join(t.TempDir(), "records.json")
	read := func() string { data, _ := os.ReadFile(path); return string(data) }
	if err := dnsRecords(path, []string{"kuma.example.com"}, []netip.Addr{netip.MustParseAddr("100.64.0.4"), netip.MustParseAddr("fd7a:115c:a1e0::4")}); err != nil {
		t.Fatal(err)
	}
	if want := `[{"name":"kuma.example.com","type":"A","value":"100.64.0.4"},{"name":"kuma.example.com","type":"AAAA","value":"fd7a:115c:a1e0::4"}]`; read() != want {
		t.Fatal(read())
	}
	if err := dnsRecords(path, nil, nil); err != nil || read() != "[]" {
		t.Fatal(err, read())
	}
}
