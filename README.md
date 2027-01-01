# Headscale for Cloudron

![Run your own control server: Headscale on Cloudron, for your Tailscale devices](docs/listing/01-overview.png)

Put your computers, phones and servers on one private network, run from your own Cloudron. Your devices keep the official Tailscale apps; Headscale replaces Tailscale's hosted coordination service. This package adds a web console to manage it, in English or French.

**[Install](#install)** · [First device](#add-a-machine) · [Guides](#guides) · [Cloudron Community Apps](https://ca.cloudron.io/app/io.github.jbjardine.headscale-cloudron-app) · [Releases](https://github.com/jbjardine/headscale-cloudron-app/releases)

<a name="what-you-can-do"></a>
<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/connect-devices.md"><img src="docs/listing/02-connect.png" alt="Connect a phone or computer: pick the device, then follow three steps"></a>
      <p>Step-by-step for iPhone, iPad, Android, Mac, Windows and Linux. Keys for servers and scripts.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/access-and-routes.md"><img src="docs/listing/03-access.png" alt="Decide who can reach what: groups, network and SSH rules, reviewed before you apply them"></a>
      <p>Review policy changes before you apply them, and restore the previous version if needed.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/app-access.md"><img src="docs/listing/06-apps.png" alt="Open apps that require a VPN, for chosen devices, beside the Cloudron VPN"></a>
      <p>Optional. An extra access that does not replace the Cloudron VPN.</p>
    </td>
    <td width="50%" valign="top">
      <a href="docs/tailscale-gateway.md"><img src="docs/listing/05-gateway.png" alt="Let Tailscale reach chosen services: optional TCP gateway, off by default"></a>
      <p>Optional. For cloud platforms that only accept official Tailscale keys.</p>
    </td>
  </tr>
</table>

Also included: route and exit node approval, moving a machine to another user, [IPv4 or IPv6 only](docs/ip-versions.md), and your own [DERP relay](docs/derp-relay.md). The database, configuration and keys are part of Cloudron backups.

## Install

You need Cloudron 9.1 or later.

1. Open **App Store → Add custom app → Community app**.
2. Paste this address:

   ```text
   https://raw.githubusercontent.com/jbjardine/headscale-cloudron-app/main/CloudronVersions.json
   ```

3. Select **Headscale**, choose its address, and allow administrators only.
4. Open the app and sign in with Cloudron.

Cloudron reads new versions from this address. Updates follow your [Cloudron app settings](https://docs.cloudron.io/apps/#community-apps).

<a name="install-with-the-cli"></a>
<details>
<summary>Install with the Cloudron CLI</summary>

With the CLI logged in to your server:

```sh
cloudron install --location headscale --versions-url https://raw.githubusercontent.com/jbjardine/headscale-cloudron-app/main/CloudronVersions.json
```

</details>

## Add a machine

1. In the console, open **Users** and create a user.
2. Open **Connect a device**, choose the phone or computer, and follow the steps.
3. Check that it is **Online** in **Devices**.

For servers and scripts, see [enrollment keys](docs/connect-devices.md#server-or-automated-setup). To let people enroll by signing in, see [OIDC](docs/connect-devices.md#sign-in-with-oidc).

<a name="screenshots"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/devices-dark.png">
  <img src="docs/screenshots/devices.png" alt="Devices screen with 14 machines grouped by user, search, filters and a Connect a device button">
</picture>

<sub>The console with fictional data. [More screenshots](docs/console.md)</sub>

## Good to know

- **All devices can reach each other until you add access rules.**
- Everyone allowed to open the app can administer the network. Allow administrators only.
- Leave **Require VPN** off on the Headscale app that serves your devices: they must reach it before they have a VPN connection. To protect the console, [separate it](docs/separate-console.md).
- [App access](docs/app-access.md#limits) is one badge for all your apps that require the VPN. Read its limits before you turn it on.

## Guides

| Guide | What it covers |
| --- | --- |
| <a name="administration-ui"></a>[Console](docs/console.md) | Pages, language, theme and more screenshots |
| [Connect devices](docs/connect-devices.md) | Phones, computers, servers, keys, OIDC, changing user |
| [Access rules and routes](docs/access-and-routes.md) | Groups, rules, Tailscale SSH, subnet routes, exit nodes |
| <a name="open-cloudron-apps-that-require-a-vpn"></a>[App access](docs/app-access.md) | Open Cloudron apps set to **Require VPN** |
| <a name="put-the-console-behind-the-cloudron-vpn"></a><a name="cloudron-bot-protection"></a>[Separate console](docs/separate-console.md) | Put the console behind the Cloudron VPN, bot protection |
| <a name="ipv4-only"></a>[IP versions](docs/ip-versions.md) | Turn off IPv4 for some devices, or IPv6 for the whole network |
| <a name="optional-tailscale-gateway"></a>[Tailscale gateway](docs/tailscale-gateway.md) | Reach chosen services from an official Tailscale network |
| <a name="embedded-derp-and-stun"></a>[DERP relay](docs/derp-relay.md) | Run your own relay, open its port and test it |
| <a name="releases-and-updates"></a><a name="build-and-test"></a>[Development](docs/development.md) | Build, tests, releases, translations |

## Packaged versions

- Headscale `0.29.9`
- Headscale UI `2026.03.17`
- Tailscale gateway SDK `1.106.7`
- Alpine `3.25`

Stable updates are checked every week. See the [changelog](CHANGELOG.md).

## Support

Questions and bugs: [open an issue](https://github.com/jbjardine/headscale-cloudron-app/issues).

[![Support](https://img.shields.io/badge/Support-Buy%20Me%20a%20Coffee-1f2937)](https://www.buymeacoffee.com/jbjardine)

This is a community app, not an official Cloudron App Store package. Headscale is an independent project, not affiliated with Tailscale.
