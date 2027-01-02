# App access

[← Back to the README](../README.md)

Cloudron can limit an app to its own VPN with **Access control → Require VPN** (Cloudron 10 or later). **App access** lets the Headscale devices you choose open these apps too.

**This does not replace the Cloudron VPN.** It is a second, optional access, off by default. Keep the VPN app chosen in Cloudron and the devices that use it: both work side by side. It opens the listed apps only; it is not an exit node, and web browsing does not go through your Cloudron.

![App access screen with the devices of two users, one device blocked and one waiting for a choice](screenshots/app-access.png)

## Turn it on

1. In Cloudron, keep your VPN app under **Network → VPN protection** and enable **Require VPN** on each app to protect. Do not enable it on this Headscale app.
2. Open **App access** in the console and add the addresses of these apps, such as `cloud.example.com`. Turn on the switch at the top and read the [limits](#limits) shown.
3. Under **Who has access**, turn on the users, groups or devices that may open these apps. Nobody has access at first.
4. On each of these devices, keep **Use Tailscale DNS settings** on in the Tailscale app.

A user or a group gives access to the devices it has at that moment. A device added later waits for your choice.

Devices are listed under their user, which shows how many have access and how many wait. Open a user to choose device by device:

- **Auto** follows the user and its groups.
- **Allow** and **Block** apply to that device, whatever its user and groups say.

Tagged devices have no user, so each has its own switch under **Devices without a user**.

Access changes apply within seconds, close the connections of a device that loses access and do not restart Headscale. Turning the feature on or off, or changing the list of apps, restarts Headscale once or twice.

## Open an app

On an allowed device with Headscale connected, open each app at its usual address in the browser; nothing else to type or install.

If the browser still shows “VPN required”:

- Turn on **Use Tailscale DNS settings** in the Tailscale app of the device (`tailscale set --accept-dns=true` in a terminal).
- Turn off the secure DNS provider chosen in the browser (Chrome, Edge, Brave), or go back to **Default protection** in Firefox. A provider chosen there ignores the DNS settings of Headscale, so the browser takes the public path. The automatic setting of Chrome worked in our tests.
- On Apple devices, try without iCloud Private Relay for that network.

If a Mac opens no site at all once this setting is on, a DNS server typed earlier on its Tailscale network service no longer answers. `networksetup -getdnsservers Tailscale` shows it, and `networksetup -setdnsservers Tailscale empty` removes it.

## Limits

- **One badge for all.** Access covers all your apps that require the VPN. A device with access could, by cheating, reach one that is not in the list. The sign-in of each app remains the second lock.
- **Headscale must be running.** While this app is stopped, connected devices cannot find the listed apps, with or without access. Disconnecting Headscale on a device gives its usual path back.
- **Logs.** Cloudron and the apps log these visits with the address of this app, not the address of the device.
- **DNS.** Devices must accept the DNS settings of Headscale. This is the default of the Tailscale apps, but it can be off on a device that you set up with `--accept-dns=false`.
- **Cloudron.** It relies on Cloudron accepting connections that come from its own app network. A future Cloudron version may change this. The apps then refuse these devices again; they do not open to everyone.

## How it works

A node named `cloudron-apps` joins your Headscale network, and Headscale asks devices to look up the listed addresses there.

- A device with access receives the address of the node, which passes the encrypted connection to Cloudron without opening it.
- Another device receives the usual address, so its usual path keeps working, including from IP addresses allowed in Cloudron.

If your access rules do not let every device reach the node, the package adds a rule named “Cloudron apps access” and removes it when you turn the feature off.
