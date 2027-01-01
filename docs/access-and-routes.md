# Access rules and routes

[← Back to the README](../README.md)

**All devices can reach each other until you add access rules.** When you switch from this default to explicit rules, include the connections you rely on to manage your machines.

![Access policy screen with local groups and access rules](screenshots/access-policy.png)

## Create a rule

Open **Access policy** to manage local groups, grants, ACLs and Tailscale SSH rules. Choose who can connect, which devices they can reach, and the service or system account to allow.

- **Between two machines.** A machine can be the source or the destination of a rule. Picking it covers its IPv4 and IPv6 addresses, and an option adds the reverse rule. The list shows one line per device. The rule stores these addresses, so review it when that machine is deleted or changes user.
- **For a user, a group or a tag.** The rule already covers both IP versions.
- **Name.** A named rule shows its name in the list instead of its number. The name is saved with the rule in the policy file, as a `#name` field that Headscale ignores.
- **Advanced options** holds policy selectors and the creation of legacy ACLs.

![Allow SSH access form with the operations group, devices tagged server and regular system accounts selected](screenshots/ssh-access.png)

## Review, apply, restore

Review the draft before you apply it. The preview also shows the formatting and comment changes that come from saving the file as JSON.

The editor works on the active policy file and keeps an exact copy of the previous version, which you can restore. Applying or restoring a policy restarts Headscale briefly. Settings outside the editor, including automatic route approvals, are preserved.

## Approve routes and exit nodes

Use the **Routes** section to approve or withdraw the subnet routes and exit nodes that machines advertise. They stay unused until you accept them.

Approvals take effect separately from policy drafts, and the policy controls which devices may use an approved route.
