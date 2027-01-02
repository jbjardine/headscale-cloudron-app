# Changelog

## 1.3.2 - 2027-01-02

- The console has a lighter look: a white or black page, thin lines instead of stacked boxes, and green kept for the main action and what is active.
- **Devices** and **Users** are aligned tables: name, address, last connection, machines and keys sit in the same columns on every row, and more of them fit on one screen. Copy a device address without opening its row.
- **Settings** has two parts, this browser and the server. The address, versions and relay options unfold when you need them.
- Fields, lists and buttons share the same height, in Safari too.
- The theme now follows your system until you choose one. If you had chosen Light, choose it again. Each page tells the browser which theme it uses, so Safari and Dark Reader no longer darken a light console.
- The menu shows the current theme and language in words. Tap one to change it: Automatic, Light or Dark for the theme. Both are also in Settings.
- On a phone, the pages, theme and language fold behind one **Menu** button, so each page starts at the top of the screen.
- Shorter texts on every page and in every dialog: what a title or button already says is gone, warnings stay. In **Access policy**, the explanations are folded under **Help**.

## 1.3.1 - 2027-01-02

- **App access** has a new, simpler page. One switch and your apps are at the top: add or remove them one by one, or paste several addresses. Who has access appears once it is on, and the explanations are folded under **Help**.
- Find each device under its user, as on the other pages. A user shows how many of its devices have access and how many wait for your choice; open it to set each device to Auto, Allow or Block. A search finds a user, a group or a device. Access does not change with this update.

## 1.3.0 - 2027-01-01

- Let chosen Headscale devices open your Cloudron apps set to **Require VPN**, from the new **App access** page. It is optional and off by default. It does not replace the Cloudron VPN, which keeps working beside it, and it is not an exit node.
- Turn access on or off for a user, a group or one device. Nobody has access at first, and a device added later waits for your choice. A device without access keeps its usual path to the apps.
- Read the limits before turning it on: one access covers all your apps that require the VPN, and connected devices cannot find the listed apps while Headscale is stopped.

## 1.2.0 - 2026-12-30

- Use the console in French: pages, confirmations, errors and the separate console. It follows the language of the browser; choose another one in the menu or in Settings, for this browser only. Rare technical errors from Headscale stay in English.

## 1.1.0 - 2026-12-30

- Name your access rules: a grant, ACL or SSH rule can show a name such as “Proxmox access” instead of its number. The name stays with the rule when others are added or removed, and when the policy is saved or restored. It does not change what the rule allows.

## 1.0.0 - 2026-12-30

- Put the console behind the Cloudron VPN: install the app twice and pair both from Settings, without a terminal. Devices stay connected. **Require VPN** needs Cloudron 10 or later.
- Allow access between machines: one choice covers IPv4 and IPv6, with an optional reverse rule. Rules and gateway services show one line per device.
- Turn off VPN IPv4 for everyone, a user, a group, a tag or one machine, or give up IPv6 for the whole network. IPv6 addresses are saved first and can be restored.
- Move a machine to another user: it signs in again with a one-time key or in the browser, then the console offers to carry over its routes and name.
- Turn the embedded DERP relay on or off from Settings, with checks and rollback. The page shows the STUN port assigned by Cloudron and a command to test it. Stop advertising STUN when that port is off.
- Finish adding a device in the guide when Headscale shows a command instead of a sign-in page: paste it and choose the user.
- Recover automatically after a network outage at startup, however long, without restarting the app.
- Remove a device's access rules when deleting it. Access policy marks addresses that no current device uses.
- Show Headscale's own reason when it refuses an access policy.
- Keep results and errors visible on every page, including when a deletion fails, and warn before discarding gateway changes. Keep the last list when a refresh fails, copy a device's address in one click, and improve keyboard focus and contrast.
- Load the updated console right after an app update.
- Rewrite the store listing and the first steps shown after installation, with new images of the console and two setup reminders.
- Give the package its own version number, separate from the Headscale version.

## 0.29.9-2 - 2026-12-30

- Important security update: strengthen access control for the web console. Update now.

## 0.29.9-1 - 2026-12-28

- Update the official Tailscale gateway SDK to 1.106.7. Bump upstream Headscale to 0.29.9. Rebuild for updated alpine:3.25 digest.

## 0.29.8-4 - 2026-12-07

- Update the official Tailscale gateway SDK to 1.106.4. Move base image to Alpine 3.25.

## 0.29.8-3 - 2026-12-02

- Add an optional separate Cloudron administration console with native VPN protection. Keep device coordination and enrollment accessible on the Headscale address.
- Use the configured Headscale server address in enrollment guides and commands.

## 0.29.8-2 - 2026-12-02

- Guide users through connecting a device and put enrollment keys under advanced options.
- Document optional browser enrollment through a separate Cloudron OIDC client and a dedicated enrollment group.
- Use one green Carbone-inspired shell, in-page navigation and a version footer across the console.
- Manage access groups, connection rules, Tailscale SSH and route approvals from the protected UI.
- Preview and validate policy edits before applying them, with a restorable copy of the prior file.
- Cover the policy editor with browser tests in CI and the release pipeline.

## 0.29.8-1 - 2026-12-01

- Update the official Tailscale gateway SDK to 1.104.7. Bump upstream Headscale to 0.29.8. Rebuild for updated alpine:3.24 digest.

## 0.29.7-1 - 2026-11-02

- Update the official Tailscale gateway SDK to 1.104.4. Bump upstream Headscale to 0.29.7.

## 0.29.6-1 - 2026-10-26

- Update the official Tailscale gateway SDK to 1.104.2. Bump upstream Headscale to 0.29.6. Rebuild for updated alpine:3.24 digest.

## 0.29.4-3 - 2026-10-04

- Use one responsive navigation and theme across Users, Devices, Enrollment keys, Tailscale gateway and Settings.
- Replace the overlapping links injected into upstream navigation with a shared menu.
- Keep user key summaries compact with IDs, states and expiry dates, and move full history to Enrollment keys.
- Restore default device grouping by user, with search, filters, sorting and remembered collapsible groups.
- Preserve user/device creation, rename, tags, routes, expiration and deletion; keep API credentials server-side.
- Shorten interface copy and show tagged machines separately, with the ownership change explained before assigning tags.
- Resolve renamed device owners from current users, hide unsupported OIDC actions, and retain legacy tags/routes and cleared filters.
- Check all five views and navigation at desktop, reported viewport and mobile sizes.

## 0.29.4-2 - 2026-10-04

- Show and copy complete enrollment keys once, including keys created in the upstream UI.
- Correct Headscale 0.29 user-key filtering and expire keys by their IDs instead of reporting a no-op success.
- Keep non-expiring enrollment keys active and available for explicit expiration.
- Add responsive enrollment and gateway pages with clear expiry and registration options.
- Add an optional official Tailscale-to-Headscale TCP gateway with selected nodes/ports, source restrictions, connection/bandwidth limits and persistent isolated identities.
- Keep gateway keys private and the gateway disabled by default; remove the unused NET_ADMIN capability.
- Update golang.org/x/crypto to 0.56.0 for the latest SSH security fixes and check reachable Go vulnerabilities before publishing.
- Revalidate saved Headscale node identities before startup and every forwarded connection, rejecting stale or reassigned destination addresses.
- Support IPv6 destinations, choose unused default service ports and report enrollment or process startup failures as errors.
- Apply the gateway idle timeout even when both traffic directions wait on the shared bandwidth limiter.
- Advertise Cloudron's external STUN port for embedded DERP and preserve its identity across restarts; test bidirectional relay, client verification, UDP responses and disable/restart.
- Test API contracts, local tsnet forwarding, browser flows and restart persistence before publishing an image or updating the Cloudron catalog.
- Freeze sources before dependency execution and images before integration tests; authenticate original artifacts by immutable IDs, SHA256 and image identity before publication. Run SDK tests with read-only sources and no host credentials or Docker socket.
- Restrict automatic releases to main and check its validated base before pushing images.
- Track stable Headscale, Headscale UI, Tailscale SDK and Alpine updates weekly, with SHA256/module checksum verification and downgrade protection.

## 0.29.4-1 - 2026-09-28

- Bump upstream Headscale to 0.29.4.

## 0.29.3-2 - 2026-09-21

- Rebuild for updated alpine:3.24 digest.

## 0.29.3-1 - 2026-08-03

- Bump upstream Headscale to 0.29.3.

## 0.29.2-2 - 2026-07-02

- Restore the generated default policy to Headscale's allow-all behavior by omitting ACL and grants sections.
- Migrate the exact generated empty ACL policy to the allow-all default with a timestamped backup.

## 0.29.2-1 - 2026-07-01

- Bump upstream Headscale to 0.29.2 and update generated default config to v0.29 options.
- Update bundled Headscale UI to 2026.03.17 and set base image to Alpine 3.24.

## 0.28.0-23 - 2026-07-01

- Make Device View user group headers fully clickable and avoid rebuilding grouped device cards when opening device details.

## 0.28.0-22 - 2026-07-01

- Make Device View user groups compact and aligned with the native User View list styling.

## 0.28.0-21 - 2026-07-01

- Normalize Headscale node user names so Device View user grouping works when the API exposes `username`, `display_name`, or `email` instead of `name`.

## 0.28.0-20 - 2026-07-01

- Polish Device View grouped user cards with lighter nested rows and clearer collapse controls.

## 0.28.0-19 - 2026-07-01

- Match Device View user grouping to the existing User View expandable card pattern.

## 0.28.0-18 - 2026-07-01

- Hide collapsed Device View user sections with inline display state so bundled UI card styles cannot keep devices visible.

## 0.28.0-17 - 2026-07-01

- Polish Device View user group headers so collapsed sections read as proper compact rows.

## 0.28.0-16 - 2026-07-01

- Make Device View user groups collapsible so each user's devices can be compacted under the user header.

## 0.28.0-15 - 2026-07-01

- Sort the proxied `/api/v1/node` list by Headscale user for the bundled UI.
- Add a browser-side Devices User toggle that groups visible device cards under user headers without handling API tokens.

## 0.28.0-12 - 2026-07-01

- Materialize missing Headscale node tag and route arrays as empty arrays for the bundled UI.

## 0.28.0-11 - 2026-07-01

- Normalize Headscale node API responses for the bundled UI so device names and last-seen values render correctly.
- Keep Headscale API key mutation blocking in both Caddy and the server-side UI API proxy.

## 0.28.0-10 - 2026-07-01

- Keep the Headscale UI API token server-side behind the `/web/api/*` proxy route.
- Replace the first-run wildcard ACL with a deny-by-default policy.
- Migrate the exact generated wildcard ACL to deny-by-default on upgrade.
- Verify downloaded Headscale and Headscale UI artifacts with pinned SHA256 hashes.
- Block browser-side Headscale API key mutations while allowing read-only key metadata checks.
