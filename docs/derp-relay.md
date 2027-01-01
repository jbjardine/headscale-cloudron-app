# DERP relay

[← Back to the README](../README.md)

A DERP relay carries the traffic of devices that cannot connect directly. The embedded relay is optional and off by default; devices then use Tailscale's public relays.

## Turn it on

Open **Settings → Relay (DERP)**. Saving first checks that Headscale accepts the configuration and can load its relay maps. It then keeps the previous file as `/app/data/config.yaml.previous`, restarts Headscale, and restores that file if Headscale does not come back.

You can also set `derp.server.enabled: true` in `/app/data/config.yaml` and restart the app. A custom DERP map is managed only there. Keep `verify_clients: true` so only machines registered with this Headscale can use the relay.

## Open the port

Relay traffic (HTTPS) uses the app's normal public hostname. STUN uses the optional UDP port selected in Cloudron, 3479 by default.

- Allow the selected UDP port in your hosting provider's firewall. The Settings page cannot see whether a firewall blocks it.
- A domain proxied by Cloudflare does not carry this port.
- The Settings page shows the port that Cloudron assigned when the app last started, or says that it is off and where to turn it on: **Location → Port bindings** in the app's Cloudron settings.
- Without the UDP port, STUN is no longer advertised; HTTPS relay traffic can still work.

## Test it

On a connected computer outside the server's network, run:

```sh
tailscale debug derp 999
```

Look for “returned IPv4 STUN response”. This tests both the relay and the port.

## How the map is managed

The package advertises Cloudron's external STUN port while keeping the container listener on 3478. It backs up the configuration before replacing the automatically generated region with a runtime map, preserves other regions, and regenerates that map after each restart or port change. Explicit custom DERP maps remain under your control.
