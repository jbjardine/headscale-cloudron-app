# Console

[← Back to the README](../README.md)

Users, Devices, Connect a device, Access policy, App access, Tailscale gateway and Settings share one navigation, layout and saved theme. Moving between pages updates the view in place and works with the browser's Back and Forward buttons. Leaving the access policy or gateway page with unsaved changes asks for confirmation.

## Devices and users

Devices are grouped by user by default, with search, a user filter, sorting and folding groups that stay as you left them. A device row shows its address, with a copy button, and when it was last connected. Open a user to see their machines and recent active keys. The full key history is under **Advanced options** on the **Connect a device** page. A complete secret appears only when a key is created.

![Devices screen with 14 machines grouped by user, search, filters and a Connect a device button](screenshots/devices.png)

**Settings** has the theme and language of this browser, then the server: connection test, separate console, relay and IPv6. The connection test does not ask for an API key in the browser.

## Language and theme

The console is available in English and French. It follows the language of the browser; pick another one under **Language** in the navigation or in **Settings**. The choice is kept in this browser and does not affect other people. Cloudron does not document a way to pass its own language to apps, so it is not used.

On a phone, tap **Menu** to see the pages, theme and language.

The theme follows your system. Choose Automatic, Light or Dark under **Theme** in the navigation or in **Settings**; the choice is kept in this browser.

![Devices screen in the dark theme](screenshots/devices-dark.png)

To add a language, see [Development](development.md#add-a-language).

## Sign-in and API protection

`/web` and its API are protected by Cloudron sign-in (`proxyAuth`). A direct Docker install needs its own authentication reverse proxy.

The package keeps its Headscale API token on the server. The browser API supports administration, changes require the authenticated console on the same origin, and creating or changing API keys is blocked.

To also put the console behind a VPN, see [Separate console](separate-console.md).
