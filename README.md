# Headscale for Cloudron

![Run your own control server: Headscale on Cloudron, for your Tailscale devices](docs/listing/01-overview.png)

Headscale connects your computers, phones and servers in a private VPN that you run from your own Cloudron. Devices use the official Tailscale apps, while Headscale replaces Tailscale's hosted coordination service. This package adds a web console to manage it.

[Install](#install) · [Screenshots](#screenshots) · [Cloudron Community Apps](https://ca.cloudron.io/app/io.github.jbjardine.headscale-cloudron-app) · [Releases](https://github.com/jbjardine/headscale-cloudron-app/releases)

## What you can do

- **Connect devices.** A guide shows the server address or the command for each phone or computer. Servers and scripts can use single-use, reusable or temporary-machine keys.
- **Decide who reaches what.** Groups, access rules and Tailscale SSH rules are reviewed before you apply them, and the previous version can be restored.
- **Allow access between machines.** One choice covers IPv4 and IPv6, and rules show one line per device.
- **Approve routes.** Subnet routes and exit nodes stay unused until you accept them.
- **Choose IP versions.** Turn off VPN IPv4 for a user, a group, a tag or a machine, or [use IPv4 only](#ipv4-only) on the whole network and keep the IPv6 addresses for later.
- **Move a machine to another user.** The machine signs in again, and the console helps you carry over its routes and name.
- **Administer it from Cloudron.** Cloudron sign-in protects the console, and the database, configuration and keys are part of Cloudron backups. With Cloudron 10 or later, you can [put the console behind the Cloudron VPN](#put-the-console-behind-the-cloudron-vpn).
- **Open apps that require a VPN.** Choose the users, groups and devices that may open Cloudron apps set to **Require VPN**. This is [an extra access](#open-cloudron-apps-that-require-a-vpn), off by default, and does not replace the Cloudron VPN.
- **Add optional parts.** A [TCP gateway](#optional-tailscale-gateway) from an official Tailscale network and an embedded [DERP relay](#embedded-derp-and-stun) are included and off by default. The relay is turned on from Settings.

Headscale is an independent project, not affiliated with Tailscale.

## Install

Requires Cloudron 9.1 or later. This is a community app, not an official Cloudron App Store package.

1. Open **App Store → Add custom app → Community app**.
2. Paste this catalog URL:

   ```text
   https://raw.githubusercontent.com/jbjardine/headscale-cloudron-app/main/CloudronVersions.json
   ```

3. Select **Headscale**, choose the app address and access settings, then install it.
4. Open the app and sign in with Cloudron. To register your first device, see [Add a machine](#add-a-machine).

Cloudron reads published versions from this catalog. Updates follow your Cloudron app settings. See the [Cloudron community app guide](https://docs.cloudron.io/apps/#community-apps) for details.

### Install with the CLI

With the Cloudron CLI logged in to your server, install from the same catalog:

```sh
cloudron install --location headscale --versions-url https://raw.githubusercontent.com/jbjardine/headscale-cloudron-app/main/CloudronVersions.json
```

## Screenshots

**Devices** groups machines by user, with search, filters and sorting.

![Devices screen with 14 machines grouped by user, search, filters and a Connect a device button](docs/screenshots/devices.png)

**Connect a device** shows the steps for the chosen phone or computer.

![Connect a device guide for an iPhone or iPad, with the server address to copy](docs/screenshots/connect-device.png)

**Access policy** manages groups, network rules, Tailscale SSH and routes.

![Access policy screen with local groups and access rules](docs/screenshots/access-policy.png)

![Allow SSH access form with the operations group, devices tagged server and regular system accounts selected](docs/screenshots/ssh-access.png)

**App access** chooses who may open the Cloudron apps that require a VPN.

![App access screen with two users turned on, one device always blocked and the access of each device](docs/screenshots/app-access.png)

The console also has a dark theme.

![Devices screen in the dark theme](docs/screenshots/devices-dark.png)

These screenshots show the packaged console with fictional data. To refresh them and the store images, install the [browser test dependencies](#build-and-test), then run:

```sh
export NODE_PATH="$PWD/tests/browser/node_modules"
node scripts/capture_listing.cjs --docs
node scripts/render_banners.cjs
```

## Administration UI

The console is available in English and French. It follows the language of the browser; pick another one in the navigation or in Settings. The choice is kept in this browser and does not affect other people. Cloudron does not document a way to pass its own language to apps, so it is not used. To add a language, copy `web/lang/fr.json`, translate it and add its name in `web/language.js`; `tests/test_translations.py` lists missing texts.

Users, Devices, Connect a device, Access policy, App access, Tailscale gateway and Settings share one navigation, layout and saved theme. Devices are grouped by user by default; search, user filtering, sorting and persistent group folding are available. Open a user to see their machines and recent active keys. Full key history is under **Advanced options** on the device connection page. Complete secrets appear only when a key is created. Settings tests the server connection without asking for a browser-side API key.

Navigation between these pages updates the current view in place and supports the browser's Back and Forward buttons. The color mode and the language are available in the navigation. Leaving the access policy or gateway page with unsaved changes prompts for confirmation.

Open **Access policy** to manage local groups, grants, ACLs and Tailscale SSH rules. Choose who can connect, which devices they can reach and the service or system account to allow. A machine can be the source or the destination of a rule: picking it covers its IPv4 and IPv6 addresses, and an option adds the reverse rule. Rules for a user, a group or a tag already cover both IP versions. A rule for a machine stores its addresses, so review it when that machine is deleted or changes user. Policy selectors and legacy ACL creation are available under **Advanced options**. Review the draft before applying it. Give a rule a name to see it in the list instead of its number. The name is saved with the rule in the policy file, as a `#name` field that Headscale ignores. The editor uses the active policy file and keeps an exact copy of the previous version for restoration. Applying or restoring a policy briefly restarts Headscale. The preview also shows formatting and comment changes from saving the file as JSON. If you are switching from the default allow-all policy to explicit rules, include the management flows you rely on.

Use the **IP versions** section to turn off VPN IPv4 for everyone, a user, a group, a tag or one machine, for example when a `100.x` address conflicts with another network. The machines then use their VPN IPv6 address only, and turning IPv4 back on restores the same address. The machines need a VPN IPv6 address, so this is not available on an IPv4-only network. IPv6 cannot be turned off for one user or device, only for the whole network: see [IPv4 only](#ipv4-only). Removing a prefix from `config.yaml` by hand can reassign addresses that existing rules still name.

Use the **Routes** section to approve or withdraw advertised subnet routes and exit nodes. Route approvals take effect separately from policy drafts, and the policy controls which devices may use an approved route. Settings outside the editor, including automatic route approvals, are preserved.

Use **Change user** on a machine in **Devices** to move it to another user. Headscale fixes the owner when a machine registers, so the machine has to sign in again. The console creates a one-hour, single-use key and shows the command to run on it, or the new user signs in from the machine, which is the only way on a phone or tablet. The machine normally gets a new entry and new VPN addresses. The console then offers to approve the same routes, delete the old entry and keep the name, and lists the rules and gateway services that still use the old address.

Tagged machines have their own group. In Headscale 0.29, assigning tags removes user ownership permanently; the tags dialog states this before saving.

### Put the console behind the Cloudron VPN

Cloudron's **Require VPN** setting needs Cloudron 10 or later. It covers a whole app, and devices must reach Headscale without that VPN. Install this app twice to separate the two: the first app keeps serving your devices, the second one becomes the console.

1. Update your main Headscale, then install Headscale a second time from the same catalog, on the same Cloudron. Turn off **DERP STUN Port** for the new app: both apps ask for UDP 3479 by default, and the console does not use it.
2. In the new app, open **Settings → Separate console**, choose **Manage the separate console** and enter the address of your main Headscale.
3. On the main Headscale, choose **Allow**, then choose **Finish** in the new console. If the main app shows no approval screen, update it first.
4. In the Cloudron dashboard, choose your VPN app under **Network → VPN protection**. Connect to that VPN, then enable **Access control → Require VPN** on the new app only.

Devices stay connected during the switch. The console on the main address closes only after you choose **Finish** in the new one, and you can return to one app from the same page. One app remains the default. If you already use the older console app from `admin/`, it still works, but its older versions stop waiting after 30 seconds: a longer change continues, so wait and reload the page before trying again. See the [separate console guide](docs/console-separee.md) (in French) for access control, updates and recovery.

## Add a machine

Open **Connect a device** and select the device you want to add. The guide shows how to enter your Headscale server address or copy a desktop command. When your administrator has configured OIDC, complete sign-in and confirm the registration in your browser.

Cloudron sign-in protects the administration UI. Configure Headscale device sign-in separately if you want to use OIDC for registration. Cloudron groups can filter who may enroll via OIDC. Local Headscale groups and rules control network access after enrollment. See the [Headscale OIDC guide](https://headscale.net/stable/ref/oidc/).

For device sign-in with Cloudron, configure a [separate Cloudron OIDC client](https://docs.cloudron.io/user-directory/#openid-connect) and register the Headscale app’s `/oidc/callback` URL. Use a dedicated Cloudron group to decide who may enroll. Configure network access for the enrolled devices in Headscale.

For servers and automated setup, open **Advanced options** on the same page. Select or create a Headscale user, then choose a registration type. Copy the complete key from the creation dialog and run its connection command on the machine. The **Users** page can open this form directly for the selected user.

Headscale returns the full key **only when it is created**. The key list contains metadata and a public identifier, so an old key's secret cannot be recovered. Create a replacement and expire the old key if its secret was lost.

| Registration type | Default enrollment period | Behavior |
| --- | --- | --- |
| Single use | 7 days | One registration; machine remains registered |
| Temporary machines | 90 days | Reusable; offline ephemeral machines are cleaned up by Headscale |
| Reusable | 90 days | Reusable; registered machines persist |

Enrollment key expiration prevents new registrations. It does not disconnect registered machines; node expiration is a separate Headscale setting. **Expire** works with the Headscale 0.29 API and does not delete machines.

The browser API supports administration while keeping the package's Headscale API token on the server. API-key mutations are blocked. UI mutations require the authenticated same-origin UI. `/web` and its API are protected by Cloudron `proxyAuth`; direct Docker installs need their own authentication reverse proxy.

### Cloudron bot protection

Cloudron 10.2 and later offer a per-app **Bot protection** setting. It is [not available for apps with Cloudron proxy authentication](https://docs.cloudron.io/apps/#bot-protection), so it does not appear for this package: `/web` and its API already require Cloudron sign-in.

The coordination endpoints stay public because devices must reach them to connect and enroll. Headscale's `robots.txt` asks crawlers not to index the site. To restrict the console further, use the [separate console](docs/console-separee.md) and enable **Require VPN** (Cloudron 10 or later) on that app only. Do not enable it on the coordination app: devices need to reach it before they have a VPN connection.

## Open Cloudron apps that require a VPN

Cloudron can limit an app to its own VPN with **Access control → Require VPN** (Cloudron 10 or later). **App access** lets the Headscale devices you choose open these apps too.

**This does not replace the Cloudron VPN.** It is a second, optional access. Keep the VPN app chosen in Cloudron and the devices that use it: both work side by side. It opens the listed apps only; it is not an exit node, and web browsing does not go through your Cloudron.

1. In Cloudron, keep your VPN app under **Network → VPN protection** and enable **Require VPN** on each app to protect. Do not enable it on this Headscale app.
2. Open **App access** in the console and turn on the users, groups or devices that may open these apps. Nobody has access at first.
3. Enter the addresses of the apps, such as `cloud.example.com`, then choose **Turn on** and read the limits shown.

A user or a group gives access to the devices it has at that moment. A device added later waits for your choice. One device can also be always allowed or always blocked. These changes apply within seconds, close the connections of a device that loses access and do not restart Headscale. Turning the feature on or off, or changing the list of apps, restarts Headscale once or twice.

On an allowed device with Headscale connected, open each app at its usual address in the browser; nothing else to type or install. If the browser still shows “VPN required”:

- Turn on **Use Tailscale DNS settings** in the Tailscale app of the device (`tailscale set --accept-dns=true` in a terminal).
- Turn off the secure DNS provider chosen in the browser (Chrome, Edge, Brave), or go back to **Default protection** in Firefox. A provider chosen there ignores the DNS settings of Headscale, so the browser takes the public path. The automatic setting of Chrome worked in our tests.
- On Apple devices, try without iCloud Private Relay for that network.

How it works: a node named `cloudron-apps` joins your Headscale network, and Headscale asks devices to look up the listed addresses there. A device with access receives the address of the node, which passes the encrypted connection to Cloudron without opening it. Another device receives the usual address, so its usual path keeps working, including from IP addresses allowed in Cloudron. If your access rules do not let every device reach the node, the package adds a rule named “Cloudron apps access” and removes it when you turn the feature off.

Know these limits first:

- Access is one badge for all your apps that require the VPN. A device with access could, by cheating, reach one that is not in the list. The sign-in of each app remains the second lock.
- While this Headscale app is stopped, connected devices cannot find the listed apps, with or without access. Disconnecting Headscale on a device gives its usual path back.
- Cloudron and the apps log these visits with the address of this app, not the address of the device.
- Devices must accept the DNS settings of Headscale. This is the default of the Tailscale apps, but it can be off on a device that you set up with `--accept-dns=false`.
- It relies on Cloudron accepting connections that come from its own app network. A future Cloudron version may change this. The apps then refuse these devices again; they do not open to everyone.

## Optional Tailscale gateway

Cloud platforms that accept only `tskey-auth-…` keys cannot enroll directly in a custom Headscale server. This package can bridge selected TCP services while keeping your machines on Headscale:

```mermaid
flowchart LR
    C[Cloud environment on official Tailscale] -->|Gateway VPN address and chosen TCP port| G[Gateway: official Tailscale identity]
    G --> P[Separate Headscale identity]
    P -->|Selected machine and destination port| N[NAS or other Headscale machine]
```

The gateway is **disabled by default**. It uses the official Tailscale `tsnet` library with two separate userspace networks and persistent identities. Only configured ports have listeners; the container's web UI, administrative API and other local ports are not forwarded. No TUN device, `NET_ADMIN`, host VPN changes, subnet routes, exit node or public Funnel is used.

1. Create a dedicated Headscale user and allow it to reach the desired machines in your existing Headscale policy.
2. Open **Tailscale gateway**. Select that user and enter an **official Tailscale auth key** from your Tailscale account for a permanent gateway machine. Its Headscale registration key is generated automatically. Enable and save; you can first connect with no service rules.
3. Add TCP services by selecting registered Headscale machines. For example, gateway port `1445` can forward to your NAS's port `445`; port `2022` can forward to SSH port `22`.
4. Choose allowed official Tailscale source addresses/CIDRs, or explicitly choose all clients allowed by your Tailscale policy. An empty restricted source list allows no service connections. Tailscale grants and Headscale policy remain in effect and are never rewritten by this app.
5. Set the global connection limit, bandwidth limit and idle timeout, then save. Changes reconnect the gateway and close its current service connections.
6. Give the cloud environment its **own reusable official Tailscale auth key** through its native VPN settings. Permit the gateway IPv4 in the cloud's network policy where required, and connect to that IPv4 and the chosen service port. Managed environments may require their documented TCP CONNECT proxy; use their network instructions. Tailscale MagicDNS is not required.

For tagged cloud clients and a tagged gateway, merge an appropriate grant into your existing official Tailscale policy, and define/assign the tags in your account:

```json
{"grants":[{"src":["tag:cloud-dev"],"dst":["tag:headscale-gateway"],"ip":["tcp:1445","tcp:2022"]}]}
```

| Limit | Behavior |
| --- | --- |
| Destinations | Registered Headscale VPN addresses and explicitly selected TCP ports |
| Sources | Explicit Tailscale IP/CIDR allowlist, or all clients allowed by Tailscale policy |
| Connections | Global maximum, default 16 |
| Bandwidth | Shared across services and both directions; 0 is unlimited; at most a 16 KiB burst |
| Idle timeout | Default 900 seconds, renewed by traffic in either direction |

Saved node IDs and their addresses are checked against the local Headscale API before startup and every new forwarded connection. Deleting a machine or reassigning its VPN address does not silently redirect a service to a replacement machine; missing or unverifiable identities block the connection. Each machine is offered once, by its IPv4 address; a service already saved on an IPv6 address keeps it until you choose IPv4.

Original source addresses are checked at gateway entry. Destination machines see the Headscale gateway as the connection source. Application authentication and TLS remain the destination service's responsibility: use its normal credentials and hostname/certificate validation. TCP forwarding does not support UDP, broadcast discovery or direct access to every private IP.

Keys and identity state live under `/app/data/gateway` with private permissions and are included in Cloudron backups. The browser receives only a saved-key indicator, never stored secrets. Disabling the gateway closes listeners and keeps its identities for reuse. A replacement auth key does not move an already registered official identity to a different account. To deliberately replace an identity, disable the gateway, remove the corresponding machine from the coordination server and remove only its matching state directory/key through Cloudron's app terminal before reenrolling. Keep backups before such manual identity resets.

The one-hour Headscale key used internally is only for the gateway's initial registration; its registered identity survives subsequent app restarts. Official Tailscale node expiration is controlled in your Tailscale account, independently of auth-key expiration.

## IPv4 only

**Settings → IPv6 addresses** gives up IPv6 for the whole tailnet. IPv6 stays on unless you change it. The option needs the SQLite database, and is refused while a rule or a gateway service reaches a machine only by IPv6, a policy test names an IPv6 address, or a machine has no VPN IPv4. The page lists what to correct. The package stops Headscale, saves `config.yaml`, the database and each machine's IPv6 address under `/app/data/ip-versions`, clears the addresses and `prefixes.v6`, restarts Headscale, then checks that every IPv4 address is unchanged.

Turn IPv6 on again from the same card, not in `config.yaml` with `headscale nodes backfillips`: that command gives the addresses out again in machine order, so a rule that names an IPv6 address could admit another machine. The package gives each machine its former address back and new machines an address that no rule names. If a change is interrupted or fails its checks, the package puts the previous setting and addresses back at the next Headscale start.

## Embedded DERP and STUN

The embedded relay remains optional. Turn it on under **Settings → Relay (DERP)**. Saving first checks that Headscale accepts the configuration and can load its relay maps. It then keeps the previous file as `/app/data/config.yaml.previous`, restarts Headscale and restores that file if Headscale does not come back. You can also set `derp.server.enabled: true` in `/app/data/config.yaml` and restart the app; a custom DERP map is managed only there. Keep `verify_clients: true` so only machines registered with this Headscale can use the relay. HTTPS DERP traffic uses the app's normal public hostname; STUN uses the optional UDP port selected in Cloudron (3479 by default).

The package advertises Cloudron's external STUN port while keeping the container listener on 3478. It backs up the configuration before replacing the automatically generated region with a runtime map, preserves other regions and regenerates that map after each restart or port change. Explicit custom DERP maps remain under your control. Disabling the Cloudron UDP port disables STUN advertisement; HTTPS relay traffic can still work. The Settings page shows the port that Cloudron assigned when the app last started, or says that it is off and where to turn it on (**Location → Port bindings** in the app's Cloudron settings). It cannot see whether a firewall blocks the port: allow the selected UDP port in your hosting provider's firewall, and note that a domain proxied by Cloudflare does not carry it. To test both the relay and the port, run `tailscale debug derp 999` on a connected computer outside the server's network and look for “returned IPv4 STUN response”.

The image smoke test enables DERP only in disposable local data, registers two SDK clients, relays packets in both directions through the packaged proxy, rejects an unknown node and checks a real STUN binding response. It repeats these checks after restart and confirms the relay's private identity persists.

## Releases and updates

Two events start a release:

- **A merged pull request that raises the version.** Change `version` in `CloudronManifest.json` and add a matching section to `CHANGELOG.md`. Leave `CloudronVersions.json` alone: the release adds the catalog entry.
  The package has its own version number: raise the last part for a fix, the middle one for a feature and the first one for a breaking change. `upstreamVersion` holds the Headscale version. Releases before 1.0.0 were named after the Headscale version instead.
- **The weekly check**, every Monday at **03:17 UTC**. It looks for stable updates of the packaged Headscale series, Headscale UI, Tailscale SDK and Alpine releases, rejects downgrades, verifies SHA256 hashes and Go module checksums, and raises the last part of the version. You can also start it by hand from `main`. A new Headscale series, such as 0.30, is only reported: it can change settings or migrate the database, so it needs a pull request.

```mermaid
flowchart LR
    A[Merged version or weekly check] --> B[Prepare release]
    B -->|release/catalog-* branch| C[Build and test]
    C --> D[Image on GHCR]
    D --> E[Catalog on main]
    E --> F[Git tag and GitHub release]
```

| Workflow | Role |
| --- | --- |
| `ci.yml` | Runs the checks on pull requests |
| `build-and-validate.yml` | The checks themselves, shared by pull requests and releases |
| `autopublish-upstream.yml` | Prepares the release commit and pushes its branch |
| `release.yml` | Tests that branch, then publishes it |
| `maintain.yml` | Keeps pull requests up to date and merges minor and patch Dependabot updates, except those that edit workflows |

The checks cover the Cloudron catalog, API and security regressions, tsnet forwarding, known Go vulnerabilities, key creation and SDK enrollment in the packaged image, DERP/STUN, restart persistence, the update from the last 0.29.9 package and the way back, desktop and mobile browser flows, and workflow lint. The image that passed them is the one pushed to GHCR, before the catalog lists it, so Cloudron never offers a version without an image. An image already listed in the catalog is never replaced. `latest` follows the newest release.

If a release or a `Prepare release` run fails, an issue is opened with a link to the run. Use **Re-run failed jobs** within a day, or start `Prepare release` again. Completed steps are skipped. `Prepare release` also runs after every merge and first finishes a current version that has no GitHub release.

The current package tracks:

- Headscale `0.29.9`
- Headscale UI `2026.03.17`
- Tailscale gateway SDK `1.106.7`
- Alpine `3.25`

Checks never receive a token that can write. They run with read permissions and no saved checkout credentials, and Go SDK tests run in a container with read-only sources and no Docker socket. The image is saved before it runs, and the publishing job verifies its SHA256 digest. GitHub independently requires the `validate-and-build` check before `main` accepts the catalog commit.

`Prepare release` and `Maintain pull requests` need a private GitHub App installed only on this repository, with Contents read/write and no ruleset bypass. Store its client ID in `CATALOG_APP_CLIENT_ID` and its private key in `CATALOG_APP_PRIVATE_KEY`. A push made with the default `GITHUB_TOKEN` starts no workflow, so without the App neither release branches nor refreshed pull requests would be tested.

Cloudron's own update and backup settings control installation on a running server.

## Build and test

```sh
python3 -m pip install PyYAML==6.0.3
python3 -m unittest discover -s tests -v
(cd gateway && ../scripts/go_in_container.py test -race ./...)
(cd gateway && ../scripts/go_in_container.py run golang.org/x/vuln/cmd/govulncheck@v1.8.0 ./...)
docker build -t headscale-cloudron-app:check .
python3 scripts/smoke_image.py --check-tsnet --check-derp --go-binary "$PWD/scripts/go_in_container.py" --image headscale-cloudron-app:check
npm ci --prefix tests/browser
npx --prefix tests/browser playwright install --with-deps chromium
node tests/browser/smoke.cjs headscale-cloudron-app:check
node tests/browser/policy-smoke.cjs headscale-cloudron-app:check
node tests/browser/transfer-smoke.cjs headscale-cloudron-app:check
node tests/browser/derp-smoke.cjs headscale-cloudron-app:check
node tests/browser/ip-versions-smoke.cjs headscale-cloudron-app:check
node tests/browser/language-smoke.cjs headscale-cloudron-app:check
docker build -t headscale-cloudron-console:check admin
export NODE_PATH="$PWD/tests/browser/node_modules"
COORD_IMAGE=headscale-cloudron-app:check ADMIN_IMAGE=headscale-cloudron-console:check RUN_BROWSER=1 python3 tests/smoke_admin_split.py
COORD_IMAGE=headscale-cloudron-app:check python3 tests/smoke_console_pairing.py
NEW_IMAGE=headscale-cloudron-app:check OLD_IMAGE=ghcr.io/jbjardine/headscale-cloudron-app:v0.29.9-2 python3 tests/smoke_upgrade.py
```

`smoke_admin_split.py` covers the older console app in `admin/`, `smoke_console_pairing.py` two copies of this app, and `smoke_upgrade.py` an update from a published image, which `CloudronVersions.json` lists as `dockerImage`.

The gateway's minimum Go version is declared in [`gateway/go.mod`](gateway/go.mod); the Docker builder supplies the toolchain. Browser tests require Node 24 and Chromium. Tests use disposable local data and coordination servers and do not enroll in your real networks. In a managed cloud workspace, follow its Docker/proxy/CA instructions; the image accepts an optional BuildKit CA secret named `proxy_ca` for verified build downloads without including that CA in the final image.

HTTP is exposed on `8080`; optional embedded DERP STUN uses `3478/udp` and is disabled in the default Headscale configuration. SQLite and configuration persist under `/app/data`. Existing custom Headscale policies and configuration are preserved; the narrowly scoped legacy generated-policy migrations retain their timestamped backups.

## Support

[![Support](https://img.shields.io/badge/Support-Buy%20Me%20a%20Coffee-1f2937)](https://www.buymeacoffee.com/jbjardine)
