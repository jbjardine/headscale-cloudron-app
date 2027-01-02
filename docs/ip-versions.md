# IP versions

[← Back to the README](../README.md)

| You want to | Where | Scope |
| --- | --- | --- |
| Turn off VPN IPv4 | **Access policy → IP versions** | Everyone, a user, a group, a tag or one machine |
| Turn off VPN IPv6 | **Settings → IPv6 addresses** | The whole network only |

Use these screens rather than removing a prefix from `config.yaml` by hand: that can reassign addresses that existing rules still name.

## Turn off IPv4

This helps, for example, when a `100.x` address conflicts with another network. The machines then use their VPN IPv6 address only, and turning IPv4 back on restores the same address.

The machines need a VPN IPv6 address, so this is not available on an IPv4-only network.

<a name="ipv4-only"></a>
## Use IPv4 only

**Settings → IPv6 addresses** gives up IPv6 for the whole tailnet. IPv6 stays on unless you change it.

The option needs the SQLite database. It is refused, and the page lists what to correct, while:

- a rule or a gateway service reaches a machine only by IPv6;
- a policy test names an IPv6 address;
- a machine has no VPN IPv4.

The package stops Headscale, saves `config.yaml`, the database and each machine's IPv6 address under `/app/data/ip-versions`, clears the addresses and `prefixes.v6`, restarts Headscale, then checks that every IPv4 address is unchanged.

## Turn IPv6 back on

Use the same **IPv6 addresses** card in **Settings**. The package gives each machine its former address back, and gives new machines an address that no rule names.

Do not do it in `config.yaml` with `headscale nodes backfillips`: that command gives the addresses out again in machine order, so a rule that names an IPv6 address could admit another machine.

If a change is interrupted or fails its checks, the package puts the previous setting and addresses back at the next Headscale start.
