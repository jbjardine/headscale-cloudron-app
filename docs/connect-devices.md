# Connect devices

[← Back to the README](../README.md)

## Phone or computer

Open **Connect a device** and choose the device you want to add. The guide shows how to enter your Headscale server address, or a command to copy on a desktop computer. When your administrator has configured OIDC, complete sign-in and confirm the registration in your browser.

![Connect a device guide for an iPhone or iPad, with the server address to copy](screenshots/connect-device.png)

## Server or automated setup

1. On the same page, open **Advanced options**. The **Users** page can also open this form for the selected user.
2. Select or create a Headscale user, then choose a registration type.
3. Copy the complete key from the creation dialog and run its connection command on the machine.

| Registration type | Default enrollment period | Behavior |
| --- | --- | --- |
| Single use | 7 days | One registration; the machine remains registered |
| Temporary machines | 90 days | Reusable; Headscale removes these ephemeral machines once they are offline |
| Reusable | 90 days | Reusable; registered machines persist |

Headscale returns the full key **only when it is created**. The key list contains metadata and a public identifier, so the secret of an old key cannot be recovered. If you lost it, create a replacement and expire the old key.

When an enrollment key expires, it accepts no new registrations. Machines already registered stay connected; node expiration is a separate Headscale setting. **Expire** works with the Headscale 0.29 API and does not delete machines.

## Sign-in with OIDC

Cloudron sign-in protects the console. Device sign-in is separate: configure it in Headscale if you want people to register their devices by signing in. See the [Headscale OIDC guide](https://headscale.net/stable/ref/oidc/).

To use Cloudron accounts for device sign-in:

1. Create a [separate Cloudron OIDC client](https://docs.cloudron.io/user-directory/#openid-connect).
2. Register the `/oidc/callback` URL of the Headscale app in it.
3. Use a dedicated Cloudron group to decide who may enroll.

Cloudron groups filter who may enroll. After that, local Headscale groups and [access rules](access-and-routes.md) decide what each device can reach.

## Move a machine to another user

Use **Change user** on a machine in **Devices**. Headscale fixes the owner when a machine registers, so the machine has to sign in again:

- the console creates a one-hour, single-use key and shows the command to run on the machine;
- or the new user signs in from the machine. This is the only way on a phone or tablet.

The machine normally gets a new entry and new VPN addresses. The console then offers to approve the same routes, delete the old entry and keep the name. It also lists the rules and gateway services that still use the old address.

## Tagged machines

Tagged machines have their own group in **Devices**. In Headscale 0.29, assigning tags removes user ownership permanently; the tags dialog says so before saving.
