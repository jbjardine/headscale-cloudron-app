# Separate console

[← Back to the README](../README.md) · [Guide complet en français](console-separee.md)

Cloudron's **Require VPN** setting needs Cloudron 10 or later. It covers a whole app, and devices must reach Headscale without that VPN. To put the console behind the VPN, install this app twice: the first app keeps serving your devices, the second one becomes the console. One app remains the default.

## Set it up

1. Update your main Headscale, then install Headscale a second time from the same catalog, on the same Cloudron. Turn off **DERP STUN Port** for the new app: both apps ask for UDP 3479 by default, and the console does not use it.
2. In the new app, open **Settings → Separate console**, choose **Manage the separate console** and enter the address of your main Headscale.
3. On the main Headscale, choose **Allow**, then choose **Finish** in the new console. If the main app shows no approval screen, update it first.
4. In the Cloudron dashboard, choose your VPN app under **Network → VPN protection**. Connect to that VPN, then enable **Access control → Require VPN** on the new app only.

Devices stay connected during the switch. The console on the main address closes only after you choose **Finish** in the new one, and you can return to one app from the same page.

The [French guide](console-separee.md) also covers access control, updates and recovery.

## Older console app

If you already use the older console app from `admin/`, it still works, but its older versions stop waiting after 30 seconds. A longer change continues in the background, so wait and reload the page before trying again.

## Cloudron bot protection

Cloudron 10.2 and later offer a per-app **Bot protection** setting. It is [not available for apps with Cloudron proxy authentication](https://docs.cloudron.io/apps/#bot-protection), so it does not appear for this package: `/web` and its API already require Cloudron sign-in.

The coordination endpoints stay public because devices must reach them to connect and enroll. Headscale's `robots.txt` asks crawlers not to index the site. To restrict the console further, use the separate console and enable **Require VPN** on that app only. Do not enable it on the coordination app: devices need to reach it before they have a VPN connection.
