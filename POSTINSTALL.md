Connect a first Linux or Windows computer:

1. Open the [console]($CLOUDRON-APP-ORIGIN/web/) and sign in with Cloudron.
2. In **Users**, select **New user** and create a user.
3. In that user's entry, select **Create enrollment key**. On the next page, select **Create enrollment key** again.
4. Select **Copy connection command (includes key)**.
5. Install Tailscale on the computer and run the command, with `sudo` on Linux or in PowerShell on Windows.
6. Check that the computer is **Online** in **Devices**.

To let people enroll their own devices by signing in, configure OIDC in `/app/data/config.yaml` and limit who may enroll. They only need the server address `$CLOUDRON-APP-ORIGIN`, not access to the console. See the [setup notes](https://github.com/jbjardine/headscale-cloudron-app#add-a-machine).

If you installed this app to be the console of another Headscale app, skip these steps and open **Settings → Separate console** instead. See [how to put the console behind the Cloudron VPN](https://github.com/jbjardine/headscale-cloudron-app#put-the-console-behind-the-cloudron-vpn).
