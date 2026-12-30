Headscale connects your computers, phones and servers in a private VPN that you run from your own Cloudron. Devices use the official Tailscale apps, while Headscale replaces Tailscale's hosted coordination service. This package adds a web console to manage it.

## Connect devices

- Add an iPhone, iPad, Android, Mac, Windows or Linux device with a step-by-step guide.
- Enroll servers and scripts with single-use, reusable or temporary-machine keys.
- Let people enroll by signing in from their browser. This needs OpenID Connect (OIDC) in the configuration file, separate from Cloudron sign-in.

## Decide who reaches what

- Limit access to chosen devices and ports with groups and access rules.
- Choose who may open Tailscale SSH sessions, and with which system accounts.
- Approve subnet routes (access to a local network) and exit nodes (internet access through another device) before they are used.
- Review policy changes before applying them, and restore the previous version if needed.

## Administer it from Cloudron

- Cloudron sign-in protects the console. Everyone allowed to open the app can administer the network, so allow administrators only.
- The database, configuration and keys are part of Cloudron backups.

## Optional parts, off by default

- Tailscale gateway: forward selected TCP ports from an official Tailscale network to your Headscale machines.
- DERP relay: run your own relay for devices that cannot connect directly. By default, they use Tailscale's public relays.

## Good to know

- Requires Cloudron 9.1 or later.
- All devices can reach each other until you add access rules.
- This is a community package. Headscale is an independent project, not affiliated with Tailscale.

Documentation: https://github.com/jbjardine/headscale-cloudron-app#readme

Issues: https://github.com/jbjardine/headscale-cloudron-app/issues
