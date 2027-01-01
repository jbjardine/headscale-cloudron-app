Headscale connects your computers, phones and servers in a private VPN that you run from your own Cloudron. Devices use the official Tailscale apps, while Headscale replaces Tailscale's hosted coordination service. This package adds a web console to manage it.

## Connect devices

- Add an iPhone, iPad, Android, Mac, Windows or Linux device with a step-by-step guide.
- Enroll servers and scripts with single-use, reusable or temporary-machine keys.
- Let people enroll by signing in from their browser. This needs OpenID Connect (OIDC) in the configuration file, separate from Cloudron sign-in.

## Decide who reaches what

- Limit access to chosen devices and ports with groups and access rules.
- Allow access between two machines with one choice for IPv4 and IPv6. Each device takes one line in the list of rules.
- Choose who may open Tailscale SSH sessions, and with which system accounts.
- Approve subnet routes (access to a local network) and exit nodes (internet access through another device) before they are used.
- Review policy changes before applying them, and restore the previous version if needed.

## Manage devices and addresses

- Move a machine to another user. It signs in again and gets a new address; the console helps you carry over its routes and name.
- Turn off VPN IPv4 for everyone, a user, a group, a tag or one machine, for example when a `100.x` address conflicts with another network.
- Or give up IPv6 for the whole network. The IPv6 addresses are saved, so you can restore them later.

## Administer it from Cloudron

- Cloudron sign-in protects the console. Everyone allowed to open the app can administer the network, so allow administrators only.
- To put the console behind the Cloudron VPN (Cloudron 10 or later), install this app twice: one app serves the devices, the other becomes the console.
- The database, configuration and keys are part of Cloudron backups.

## Optional parts, off by default

- Tailscale gateway: forward selected TCP ports from an official Tailscale network to your Headscale machines.
- App access: let chosen users, groups and devices open your Cloudron apps set to **Require VPN**. It is an extra access: it does not replace the Cloudron VPN, which keeps working beside it, and it is not an exit node. Nobody has access until you allow it.
- DERP relay: run your own relay for devices that cannot connect directly. Turn it on in Settings, which checks the change and puts the previous configuration back if Headscale does not restart. By default, devices use Tailscale's public relays.

## Good to know

- Requires Cloudron 9.1 or later.
- All devices can reach each other until you add access rules.
- This is a community package. Headscale is an independent project, not affiliated with Tailscale.

Documentation: https://github.com/jbjardine/headscale-cloudron-app#readme

Issues: https://github.com/jbjardine/headscale-cloudron-app/issues
