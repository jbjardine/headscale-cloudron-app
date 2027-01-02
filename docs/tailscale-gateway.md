# Tailscale gateway

[← Back to the README](../README.md)

Cloud platforms that accept only `tskey-auth-…` keys cannot enroll directly in a custom Headscale server. The gateway bridges selected TCP services while your machines stay on Headscale. It is **disabled by default**.

```mermaid
flowchart LR
    C[Cloud environment on official Tailscale] -->|Gateway VPN address and chosen TCP port| G[Gateway: official Tailscale identity]
    G --> P[Separate Headscale identity]
    P -->|Selected machine and destination port| N[NAS or other Headscale machine]
```

## Set it up

1. Create a dedicated Headscale user and allow it to reach the desired machines in your existing Headscale policy.
2. Open **Tailscale gateway**. Select that user and enter an **official Tailscale auth key** from your Tailscale account for a permanent gateway machine. Its Headscale registration key is generated automatically. Enable and save; you can first connect with no service rules.
3. Add TCP services by selecting registered Headscale machines. For example, gateway port `1445` can forward to your NAS's port `445`; port `2022` can forward to SSH port `22`.
4. Choose allowed official Tailscale source addresses/CIDRs, or explicitly choose all clients allowed by your Tailscale policy. An empty restricted source list allows no service connections. Tailscale grants and Headscale policy remain in effect and are never rewritten by this app.
5. Set the global connection limit, bandwidth limit and idle timeout, then save. Changes reconnect the gateway and close its current service connections.
6. Give the cloud environment its **own reusable official Tailscale auth key** through its native VPN settings. Permit the gateway IPv4 in the cloud's network policy where required, and connect to that IPv4 and the chosen service port. Managed environments may require their documented TCP CONNECT proxy; use their network instructions. Tailscale MagicDNS is not required.

For tagged cloud clients and a tagged gateway, merge an appropriate grant into your existing official Tailscale policy, and define and assign the tags in your account:

```json
{"grants":[{"src":["tag:cloud-dev"],"dst":["tag:headscale-gateway"],"ip":["tcp:1445","tcp:2022"]}]}
```

## Limits

| Limit | Behavior |
| --- | --- |
| Destinations | Registered Headscale VPN addresses and explicitly selected TCP ports |
| Sources | Explicit Tailscale IP/CIDR allowlist, or all clients allowed by Tailscale policy |
| Connections | Global maximum, default 16 |
| Bandwidth | Shared across services and both directions; 0 is unlimited; at most a 16 KiB burst |
| Idle timeout | Default 900 seconds, renewed by traffic in either direction |

TCP forwarding does not support UDP, broadcast discovery or direct access to every private IP.

## Security

- **Isolation.** The gateway uses the official Tailscale `tsnet` library with two separate userspace networks and persistent identities. Only configured ports have listeners; the container's web UI, administrative API and other local ports are not forwarded. No TUN device, `NET_ADMIN`, host VPN changes, subnet routes, exit node or public Funnel is used.
- **Right machine or nothing.** Saved node IDs and their addresses are checked against the local Headscale API before startup and every new forwarded connection. Deleting a machine or reassigning its VPN address does not silently redirect a service to a replacement machine; missing or unverifiable identities block the connection.
- **One address per machine.** Each machine is offered once, by its IPv4 address; a service already saved on an IPv6 address keeps it until you choose IPv4.
- **Source addresses.** Original source addresses are checked at gateway entry. Destination machines see the Headscale gateway as the connection source.
- **Your services keep their own locks.** Application authentication and TLS remain the destination service's responsibility: use its normal credentials and hostname/certificate validation.

## Keys and identities

Keys and identity state live under `/app/data/gateway` with private permissions and are included in Cloudron backups. The browser receives only a saved-key indicator, never stored secrets. Disabling the gateway closes listeners and keeps its identities for reuse.

The one-hour Headscale key used internally is only for the gateway's initial registration; its registered identity survives app restarts. Official Tailscale node expiration is controlled in your Tailscale account, independently of auth-key expiration.

### Replace an identity

A replacement auth key does not move an already registered official identity to a different account. To replace an identity:

1. Make a backup.
2. Disable the gateway.
3. Remove the corresponding machine from the coordination server.
4. In Cloudron's app terminal, remove only its matching state directory and key.
5. Enroll again.
