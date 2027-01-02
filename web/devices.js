window.HeadscalePackage.register("devices", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t;
  var nodes = [], users = [], savedIpv6 = new Map(), expanded = new Set(), loading = 0, loaded = false, stale = false;
  var outdated = t("The list could not be refreshed and may be out of date.");
  var grouped = ui.stored("headscale-package-group-devices", "true") !== "false", collapsed;
  try { collapsed = new Set(JSON.parse(ui.stored("headscale-package-collapsed-users", "[]"))); } catch (_) { collapsed = new Set(); }
  function userId(node) { return nodeTags(node).length ? "tagged" : String((node.user || {}).id || "none"); }
  function userName(node) {
    if (nodeTags(node).length) return t("Tagged machines");
    if (!node.user || !node.user.id) return t("Unassigned machines");
    var current = users.find(function (user) { return String(user.id) === String(node.user.id); });
    return ui.userName(current || node.user);
  }
  function manualUser(user) { return user.provider !== "oidc" && Boolean(user.name); }
  function nodeName(node) { return node.givenName || node.name || t("Machine {id}", {id: node.id}); }
  function nodeTags(node) { return Array.from(new Set([].concat(node.tags || [], node.forcedTags || [], node.validTags || []))); }
  function sentenceList(items) { return items.length > 1 ? t("{list} and {last}", {list: items.slice(0, -1).join(", "), last: items[items.length - 1]}) : String(items[0]); }
  function fact(list, label, value) { list.append(ui.element("dt", "", label), ui.element("dd", "", value)); }
  function action(parent, label, handler, dangerous) { var button = ui.element("button", "pkg-button" + (dangerous ? " pkg-danger" : ""), label);button.type = "button";button.addEventListener("click", handler);parent.appendChild(button); }
  // Headscale ties a machine to its user at registration. Changing user means
  // joining again: the same machine key then owns a second entry.
  function ownedBy(node, id) { return !nodeTags(node).length && String((node.user || {}).id) === String(id); }
  function sameMachine(a, b) { return Boolean(a.machineKey) && a.machineKey === b.machineKey; }
  function addresses(node) { return (node.ipAddresses || []).join(", ") || t("none"); }
  // Which of two entries of one machine is in use? Only the live connection tells:
  // a machine that goes back to a former user takes that older entry again, and
  // "last seen" can be later on the entry it left.
  function standing(old, current) {
    if (current.online && !old.online) return "moved";
    if (old.online && !current.online) return "back";
    return old.online ? "both" : "none";
  }
  // The entry that replaced this one, or may have. Never for the entry in use.
  function replacement(node) {
    var others = nodes.filter(function (other) { return other !== node && sameMachine(node, other) && !nodeTags(other).length; })
      .sort(function (a, b) { return Number(b.id) - Number(a.id); });
    return others.find(function (other) { return standing(node, other) === "moved"; }) ||
      others.find(function (other) { return standing(node, other) !== "back" && Number(other.id) > Number(node.id); });
  }
  // Addresses are compared as numbers: a policy may write a prefix, a port, or
  // the same IPv6 in another form.
  function parsePrefix(text) {
    var parts = text.split("/"), host = parts[0], bits, groups;
    if (parts.length > 2 || (parts.length === 2 && !/^\d{1,3}$/.test(parts[1]))) return null;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      bits = 32;groups = host.split(".").map(Number);if (groups.some(function (group) { return group > 255; })) return null;
    } else if (/^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(host)) {
      try { host = new URL("http://[" + host + "]/").hostname.slice(1, -1); } catch (_) { return null; }
      var halves = host.split("::"), left = halves[0] ? halves[0].split(":") : [], right = halves[1] ? halves[1].split(":") : [];
      bits = 128;groups = left.concat(Array(8 - left.length - right.length).fill("0"), right).map(function (group) { return parseInt(group, 16); });
    } else return null;
    var length = parts.length === 2 ? Number(parts[1]) : bits;if (length > bits) return null;
    return {bits: bits, length: length, number: groups.reduce(function (sum, group) { return sum * BigInt(bits === 32 ? 256 : 65536) + BigInt(group); }, BigInt(0))};
  }
  // Brackets are optional around IPv6; Headscale splits a port at the last colon.
  function splitTarget(text, ports) {
    var bracket = /^\[([^\]]+)\](\/\d+)?(?::(.+))?$/.exec(text), colon = ports ? text.lastIndexOf(":") : -1;
    if (bracket) return {host: bracket[1] + (bracket[2] || ""), ports: bracket[3] || ""};
    return colon > 0 ? {host: text.slice(0, colon), ports: text.slice(colon + 1)} : {host: text, ports: ""};
  }
  // While IPv6 is off, the server keeps the IPv6 address of each machine.
  function policyAddresses(node) {
    var own = node.ipAddresses || [], kept = savedIpv6.get(node.id + " " + node.machineKey);
    return kept && !own.some(function (ip) { return ip.includes(":"); }) ? own.concat(kept) : own;
  }
  // 2: exactly this address (or an alias of it). 1: a wider range covers it. 0: neither.
  function matchLevel(text, node, ports, aliases) {
    var host = splitTarget(text.trim(), ports).host, prefix = parsePrefix(host);
    if (aliases.includes(host)) return 2;
    if (!prefix) return 0;
    return Math.max.apply(null, [0].concat(policyAddresses(node).map(function (ip) {
      var own = parsePrefix(ip), shift = BigInt(prefix.bits - prefix.length);
      return !own || own.bits !== prefix.bits || own.number >> shift !== prefix.number >> shift ? 0 : prefix.length === prefix.bits ? 2 : 1;
    })));
  }
  function usage(value, node, aliases, ports) {
    if (typeof value === "string") return matchLevel(value, node, ports, aliases);
    if (!value || typeof value !== "object") return 0;
    return Object.keys(value).reduce(function (level, field) {
      if (field.startsWith("#")) return level; // A rule's name or note, not a selector.
      var child = Array.isArray(value) ? ports : typeof ports === "function" ? ports(field) : false;
      return Math.max(level, usage(value[field], node, aliases, child));
    }, 0);
  }
  function ruleText(rule, ports) {
    function side(value, split) {
      var labels = (Array.isArray(value) ? value : value == null ? [] : [value]).map(function (item) {
        if (typeof item !== "string") return JSON.stringify(item);
        var target = splitTarget(item.trim(), split), machine = nodes.find(function (node) { return matchLevel(target.host, node, false, []) === 2; });
        var label = machine ? nodeName(machine) : target.host;
        return target.ports ? t("{target} port {ports}", {target: label, ports: target.ports}) : label;
      });
      labels = Array.from(new Set(labels));
      return labels.length > 3 ? ui.n(labels.length - 3, "{list} and {count} more", "{list} and {count} more", {list: labels.slice(0, 3).join(", ")}) : labels.join(", ");
    }
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return "";
    if (rule.target) return t("{attributes} for {targets}", {attributes: side(rule.attr), targets: side(rule.target)});
    if (!rule.src || !rule.dst) return "";
    var path = side(rule.src) + " → " + side(rule.dst, ports);
    return rule.ip ? path + ", " + side(rule.ip) : rule.users ? t("{path}, as {users}", {path: path, users: side(rule.users)}) : path;
  }
  // A rule goes by its name, or else by its place in the policy: "Grants 1, 2 and 3".
  function ruleLabel(section, name, numbers) {
    var count = numbers.length, values = {section: section, name: name, numbers: sentenceList(numbers)};
    if (section === "acls") return name ? t("ACL “{name}”", values) : ui.n(count, "ACL {numbers}", "ACLs {numbers}", values);
    if (section === "grants") return name ? t("Grant “{name}”", values) : ui.n(count, "Grant {numbers}", "Grants {numbers}", values);
    if (section === "ssh") return name ? t("SSH rule “{name}”", values) : ui.n(count, "SSH rule {numbers}", "SSH rules {numbers}", values);
    if (section === "nodeAttrs") return name ? t("Node attribute “{name}”", values) : ui.n(count, "Node attribute {numbers}", "Node attributes {numbers}", values);
    if (section === "tests") return name ? t("Policy test “{name}”", values) : ui.n(count, "Policy test {numbers}", "Policy tests {numbers}", values);
    if (section === "sshTests") return name ? t("SSH test “{name}”", values) : ui.n(count, "SSH test {numbers}", "SSH tests {numbers}", values);
    return name ? t("{section} “{name}”", values) : ui.n(count, "{section} {numbers}", "{section}s {numbers}", values);
  }
  // Rules and services that use the addresses of an entry. Nothing here is rewritten.
  // "removable" repeats the rules that the server can clean when the machine goes.
  async function references(node) {
    var result = {rules: [], removable: [], ranges: [], services: [], unchecked: []}, ends = {acls: ["src", "dst"], grants: ["src", "dst"], nodeAttrs: ["target"]}, found = [];
    var replies = await Promise.allSettled([ui.api("/api/v1/package/policy"), ui.api("/api/v1/package/gateway")]);
    if (replies[0].status === "fulfilled") {
      savedIpv6 = new Map((replies[0].value.savedIpv6 || []).map(function (item) { return [item.id + " " + item.machineKey, item.ipv6]; }));
      var policy = replies[0].value.document || {}, hosts = policy.hosts && typeof policy.hosts === "object" ? policy.hosts : {};
      var add = function (level, text, removable) { if (level) result[level === 2 ? "rules" : "ranges"].push(text);if (level === 2 && removable) result.removable.push(text); };
      var aliases = Object.keys(hosts).filter(function (name) { return usage(hosts[name], node, [], false) === 2; });
      Object.keys(policy).forEach(function (section) {
        var value = policy[section], ports = section === "acls" ? function (field) { return field === "dst"; } : section === "tests" ? function (field) { return field === "accept" || field === "deny"; } : false;
        if (section === "hosts") Object.keys(hosts).forEach(function (name) { add(usage(hosts[name], node, [], false), t("Host alias {name}", {name: name}), true); });
        else if (Array.isArray(value)) value.forEach(function (rule, index) {
          // Rules kept apart for IPv4 and IPv6 read the same: name them on one line.
          var text = ruleText(rule, section === "acls"), level = usage(rule, node, aliases, ports);if (!level) return;
          var name = ui.ruleName(rule);
          var line = text && found.find(function (item) { return item.level === level && item.section === section && item.name === name && item.text === text; });
          if (line) line.numbers.push(index + 1);else found.push({level: level, section: section, name: name, text: text, numbers: [index + 1],
            removable: (ends[section] || []).some(function (field) { return usage(rule[field], node, aliases, section === "acls" && field === "dst") === 2; })});
        });
        else add(usage(value, node, aliases, false), t("Policy section {section}", {section: section}));
      });
      found.forEach(function (item) {
        add(item.level, ruleLabel(item.section, item.name, item.numbers) + (item.text ? " (" + item.text + ")" : ""), item.removable);
      });
    } else result.unchecked.push(t("access policy"));
    if (replies[1].status === "fulfilled") ((replies[1].value.settings || {}).rules || []).forEach(function (rule) {
      if (String(rule.nodeId) === String(node.id)) result.services.push(t("Gateway service on port {port}", {port: rule.listenPort}));
    });else result.unchecked.push(t("gateway services"));
    return result;
  }
  function itemList(items) { var list = ui.element("ul");items.forEach(function (item) { list.appendChild(ui.element("li", "", item)); });return list; }
  function referenceNote(result, intro) {
    var box = ui.element("div", "pkg-transfer-refs"), exact = result.rules.concat(result.services);
    if (exact.length) {
      box.append(ui.element("p", "", intro), itemList(exact));
      if (result.rules.length) box.appendChild(ui.element("p", "pkg-field-help", t("Once an address is freed, Headscale can give it to another machine. These rules would then apply to that machine.")));
    }
    if (result.ranges.length) box.append(ui.element("p", "", t("A wider address range also covers this machine in:")), itemList(result.ranges));
    if (result.unchecked.length) box.appendChild(ui.element("p", "", t("Could not check: {settings}. Look for this machine’s addresses there before deleting it.", {settings: sentenceList(result.unchecked)})));
    box.hidden = !box.children.length;return box;
  }
  // Reports a change that was made, also when the list could not be read again.
  function report(done) { ui.message(stale ? done + " " + outdated : done, stale); }
  async function reload(done) { await load();report(done); }
  // The result of a user change, with the rules that no longer reach the machine.
  function announce(text, name, result) {
    report(text);var box = $("message"), exact = result ? result.rules.concat(result.services) : [];
    if (exact.length) {
      box.append(ui.element("p", "", t("These settings still use the old entry or its address. They no longer apply to {name} until you update them:", {name: name})), itemList(exact));
      [[result.rules, "policy", t("Open Access policy")], [result.services, "gateway", t("Open Tailscale gateway")]].forEach(function (entry) {
        if (!entry[0].length) return;
        var link = ui.element("a", "", entry[2]);link.href = "/web/" + entry[1] + ".html";box.append(link, document.createTextNode(" "));
      });
    }
    if (result && result.unchecked.length) box.appendChild(ui.element("p", "", t("Could not check: {settings}.", {settings: sentenceList(result.unchecked)})));
    box.scrollIntoView({block: "nearest"});
  }
  function transfer(node, registered) {
    var id = String(node.id), name = nodeName(node), tagged = nodeTags(node).length > 0, closed = false, creating = false, finished = false, key = null, waiting = null, timer;
    var base = window.HeadscalePackage, dialog = ui.element("dialog", "pkg-dialog pkg-transfer");
    var heading = ui.element("h2", "", t("Change user of {name}", {name: name})), body = ui.element("div"), failed = ui.element("p", "pkg-notice pkg-error"), footer = ui.element("div", "pkg-actions pkg-dialog-footer");
    heading.id = "pkg-transfer-title";heading.tabIndex = -1;dialog.setAttribute("aria-labelledby", heading.id);failed.hidden = true;failed.setAttribute("role", "alert");
    dialog.append(heading, body, failed, footer);document.body.appendChild(dialog);
    function fail(error) { failed.textContent = error ? error.message : "";failed.hidden = !error; }
    function button(label, handler, style) { var item = ui.element("button", "pkg-button" + (style ? " " + style : ""), label);item.type = "button";item.addEventListener("click", handler);return item; }
    function select(label, field, options) {
      var title = ui.element("label", "pkg-label", label), input = ui.element("select");input.id = "pkg-transfer-" + field;title.htmlFor = input.id;
      options.forEach(function (option) { input.appendChild(new Option(option[0], option[1])); });body.append(title, input);return input;
    }
    // Each step has its own title and starts there, for keyboards and screen readers.
    function show(title, parts, actions) { heading.textContent = title;body.replaceChildren.apply(body, parts);footer.replaceChildren.apply(footer, actions);fail();if (dialog.open) heading.focus(); }
    // A key nobody used must not outlive the dialog. Resolves to false if it does.
    async function dropKey(leaving) {
      var unused = key;key = null;if (!unused) return true;
      try { await base.api("/api/v1/preauthkey/expire", {method: "POST", body: {id: String(unused.id)}, keepalive: Boolean(leaving)});return true; }
      catch (_) { base.message(t("The unused key for {name} could not be revoked. Expire key #{id} in Connect a device, or wait: it expires within the hour.", {name: name, id: unused.id}), true);return false; }
    }
    // The shared shell opens its own window for every new key; this one shows it already.
    var keyWindow = new MutationObserver(function () { var extra = document.getElementById("pkg-created-key");if (extra) extra.close(); });
    keyWindow.observe(document.body, {childList: true});
    function leave() { dropKey(true);dialog.close(); }
    window.addEventListener("pagehide", leave);
    async function stopped() {
      var hadKey = Boolean(key), revoked = await dropKey();if (!waiting) return;
      await load();if (!revoked) return;
      var match = nodes.find(function (item) { return ownedBy(item, waiting.user.id) && sameMachine(item, node) && waiting.before.get(String(item.id)) !== item.nodeKey; });
      if (match) report(t("{name} had already joined as {user}.", {name: name, user: ui.userName(waiting.user)}) + (String(match.id) === id ? "" : " " + t("Choose “Finish user change” on the entry marked “User change to finish”.")));
      else report(hadKey ? t("User change cancelled. The key no longer works. {name} has not changed.", {name: name}) : t("User change cancelled. {name} has not changed.", {name: name}));
    }
    dialog.addEventListener("close", function () {
      closed = true;clearTimeout(timer);window.removeEventListener("pagehide", leave);dialog.remove();
      if (!creating) keyWindow.disconnect();
      if (!creating && !finished) stopped();
    }, {once: true});

    function choose() {
      var targets = users.filter(function (user) { return tagged || String(user.id) !== String((node.user || {}).id); });
      show(t("Change user of {name}", {name: name}), [ui.element("p", "", t("Headscale cannot move a machine to another user. You run one command on the machine and it joins again under the new user, as a new entry with a new VPN address. The current entry stays until you delete it.")),
        ui.element("p", "pkg-muted", t("Current address: {addresses}", {addresses: addresses(node)}))], [button(t("Cancel"), function () { dialog.close(); })]);
      if (tagged) body.appendChild(ui.element("p", "pkg-note", t("This machine is tagged, so no user owns it. Under the new user it loses its tags and the access they give.")));
      if (!targets.length) { body.appendChild(ui.element("p", "pkg-empty", t("Create another user first.")));return; }
      var refs = ui.element("div");body.appendChild(refs);references(node).then(function (result) { if (refs.isConnected) refs.replaceWith(referenceNote(result, t("These settings use the current entry or its address. Update them yourself after the change:"))); });
      var user = select(t("New user"), "user", targets.map(function (item) { return [ui.userName(item), String(item.id)]; }));
      var system = select(t("Machine"), "system", [["Linux", "linux"], ["Windows", "windows"], ["Mac", "macos"], [t("Phone or tablet"), "phone"]]);
      var method = select(t("How it joins"), "method", [[t("One-time key"), "key"], [t("The new user signs in"), "login"]]);
      var help = ui.element("p", "pkg-field-help");body.appendChild(help);
      function target() { return targets.find(function (item) { return String(item.id) === user.value; }); }
      function explain() {
        var phone = system.value === "phone";if (phone) method.value = "login";method.disabled = phone;
        // Headscale lets these logins take a tagged entry back in place.
        var claimed = tagged && (node.registerMethod === "REGISTER_METHOD_AUTH_KEY" ? String(((node.preAuthKey || {}).user || {}).id) === user.value : method.value === "login");
        help.textContent = (method.value === "key" ? t("The key works once and expires within an hour.") : target().provider === "oidc" ? t("The new user signs in with their own account in the browser.") : t("Tailscale opens a page with a registration key. You enter that key here in the next step.")) +
          (claimed ? " " + t("In this case the machine keeps its current entry and address.") : "");
      }
      [user, system, method].forEach(function (input) { input.addEventListener("change", explain); });explain();
      var next = button(t("Continue"), async function () {
        next.disabled = true;fail();
        try {
          // Compare with the server as it is now, not with the list on screen.
          var before = new Map(((await ui.api("/api/v1/node")).nodes || []).map(function (item) { return [String(item.id), item.nodeKey]; }));
          if (!before.has(id)) throw new Error(t("This machine no longer exists. Refresh the list."));
          var origin = await ui.coordinationOrigin();
          if (closed) return;
          if (method.value === "key") {
            creating = true;
            var data = await ui.api("/api/v1/preauthkey", {method: "POST", body: {user: user.value, reusable: false, ephemeral: false, expiration: new Date(Date.now() + 3600000).toISOString()}});
            if (!data.preAuthKey || !data.preAuthKey.key) throw new Error(t("The server did not return the complete key. Try again."));
            key = data.preAuthKey;
          }
          if (closed) { if (await dropKey()) ui.message(t("User change cancelled. The key no longer works. {name} has not changed.", {name: name}));return; }
          connect(target(), system.value, origin, before);
        } catch (error) { fail(error);next.disabled = false; }
        // The shell reads the same response on its own; let it finish before looking away.
        finally { creating = false;if (closed) setTimeout(function () { keyWindow.disconnect(); }, 2000); }
      }, "pkg-primary");
      footer.appendChild(next);
    }

    function connect(user, system, origin, before) {
      var parts = [], keyId = key && String(key.id), deadline = Date.now() + 3600000, local = !key && manualUser(user), registration;
      waiting = {user: user, before: before};
      if (system === "phone") {
        parts.push(ui.element("p", "", t("On the phone or tablet, open Tailscale, log out, then connect again with this server address and sign in as {user}.", {user: ui.userName(user)})), ui.element("pre", "pkg-command", origin));
      } else {
        var program = {linux: "sudo tailscale", windows: "tailscale", macos: "/Applications/Tailscale.app/Contents/MacOS/Tailscale"}[system];
        var command = function (secret) { return program + " up --login-server=" + origin + (key ? " --auth-key=" + secret : "") + " --force-reauth"; };
        var shown = ui.element("pre", "pkg-command", command(t("<one-time key>"))), copy = button(key ? t("Copy command (includes key)") : t("Copy command"), function () { ui.copy(command(key && key.key), copy); }, "pkg-primary");
        var actions = ui.element("div", "pkg-actions");actions.appendChild(copy);
        if (key) {
          var reveal = button(t("Show key"), function () { var hidden = reveal.getAttribute("aria-pressed") !== "true";shown.textContent = command(hidden ? key.key : t("<one-time key>"));reveal.textContent = hidden ? t("Hide key") : t("Show key");reveal.setAttribute("aria-pressed", String(hidden)); });
          reveal.setAttribute("aria-pressed", "false");actions.appendChild(reveal);
        }
        parts.push(ui.element("p", "", t("Run this command on {name} itself. Its VPN connection drops while it joins again, so do not run it through that connection.", {name: name})), shown, actions,
          ui.element("p", "pkg-field-help", t("If Tailscale answers that other settings must be mentioned, run the full command it prints. It keeps the machine’s own settings, such as announced routes.")));
      }
      var status = ui.element("p", "pkg-note", t("Waiting for {name} to join as {user}…", {name: name, user: ui.userName(user)}));status.setAttribute("role", "status");
      if (local) {
        registration = ui.element("form", "pkg-transfer-register");
        var label = ui.element("label", "pkg-label", t("Registration key")), field = ui.element("input"), register = ui.element("button", "pkg-button", t("Register for {user}", {user: ui.userName(user)}));
        field.id = "pkg-transfer-registration";label.htmlFor = field.id;field.required = true;field.autocomplete = "off";register.type = "submit";
        registration.append(label, field, ui.element("p", "pkg-field-help", t("Tailscale opens a page that shows this key. Paste the key, or the whole command from that page.")), register);
        registration.addEventListener("submit", async function (event) {
          event.preventDefault();register.disabled = true;fail();
          try {
            var code = ui.registrationCode(field.value);
            await ui.api("/api/v1/node/register?user=" + encodeURIComponent(user.name) + "&key=" + encodeURIComponent(code), {method: "POST"});
            field.value = "";clearTimeout(timer);check();
          } catch (error) { fail(error); }
          register.disabled = false;
        });
        parts.push(registration);
      }
      parts.push(status);if (key) parts.push(ui.element("p", "pkg-field-help", t("Keep this window open. Closing it cancels the key.")));
      show(system === "phone" ? t("Sign in on {name} as {user}", {name: name, user: ui.userName(user)}) : t("Run this command on {name}", {name: name}), parts, [button(t("Cancel"), function () { dialog.close(); })]);
      async function check() {
        try {
          var list = (await ui.api("/api/v1/node")).nodes || [];if (closed) return;
          var changed = list.filter(function (item) { return ownedBy(item, user.id) && before.get(String(item.id)) !== item.nodeKey; });
          var match = changed.find(function (item) { return sameMachine(item, node); });
          if (match) {
            if (keyId && String((match.preAuthKey || {}).id) !== keyId) await dropKey();else key = null;
            if (closed) return;
            finish(match);return;
          }
          var stray = keyId && changed.find(function (item) { return String((item.preAuthKey || {}).id) === keyId; });
          if (stray) {
            key = null;finished = true;heading.textContent = t("The key was used on another machine");heading.focus();status.textContent = t("The key was used on another machine, {machine} ({addresses}). It now belongs to {user}. {name} has not changed.", {machine: nodeName(stray), addresses: addresses(stray), user: ui.userName(user), name: name});
            footer.replaceChildren(button(t("Close"), function () { dialog.close(); }));load();return;
          }
        } catch (_) { /* A brief server restart must not end the wait. */ }
        if (closed) return;
        if (keyId && Date.now() > deadline) { key = null;status.textContent = t("The key has expired. Start again to create another one.");return; }
        timer = setTimeout(check, 3000);
      }
      timer = setTimeout(check, 1500);
    }

    function finish(entry) {
      finished = true;
      var owner = users.find(function (item) { return ownedBy(entry, item.id); }) || entry.user, ownerName = ui.userName(owner), current = entry, old = node, state = "checking", sure = null;
      // An older entry in use means that the machine went back to a former user.
      var returned = Number(entry.id) < Number(id), label = returned ? nodeName(entry) : name;
      var title = returned ? t("{name} is back with {user}", {name: label, user: ownerName}) : t("{name} joined as {user}", {name: label, user: ownerName});
      if (!registered) load();
      if (String(entry.id) === id) {
        show(t("{name} joined as {user}", {name: name, user: ownerName}), [ui.element("p", "pkg-note", t("{name} now belongs to {user}. It kept its entry and its address, {addresses}.", {name: name, user: ownerName, addresses: addresses(entry)}))], [button(t("Close"), function () { dialog.close(); }, "pkg-primary")]);return;
      }
      var facts = ui.element("dl", "pkg-facts"), refs = ui.element("div"), note = ui.element("p", "pkg-note"), choices = ui.element("div");note.setAttribute("role", "status");
      fact(facts, returned ? t("Address in use") : t("New address"), addresses(entry));fact(facts, returned ? t("Unused address") : t("Old address"), addresses(node));
      var later = button(t("Finish later"), function () { dialog.close(); }), again = button(t("Check again"), function () { clearTimeout(timer);refresh(); });
      show(title, [note, facts, refs, choices], [later, again]);
      references(node).then(function (result) { if (refs.isConnected) refs.replaceWith(referenceNote(result, returned ? t("These settings use the unused entry or its address. Update them yourself after the change:") : t("These settings use the old entry or its address. Update them yourself after the change:"))); });
      function check(label, checked, help) {
        var row = ui.element("label", "pkg-check"), input = ui.element("input");input.type = "checkbox";input.checked = checked;row.append(input, document.createTextNode(label));choices.appendChild(row);
        if (help) input.help = choices.appendChild(ui.element("p", "pkg-field-help", help));return input;
      }
      var approved = node.approvedRoutes || [], routes = approved.length ? check(t("Approve the same routes: {routes}", {routes: approved.join(", ")}), !returned, t("Only routes the machine announces now are approved.")) : null;
      var certain = check(t("I checked on the machine: it uses {addresses}", {addresses: addresses(entry)}), false, t("On a computer, “tailscale ip” shows the address in use."));
      var spare = {id: id, addresses: addresses(node)};
      var remove = check(returned ? t("Delete the unused entry (#{id}, {addresses})", spare) : t("Delete the old entry (#{id}, {addresses})", spare), false, t("This cannot be undone."));
      var rename = !returned && nodeName(entry) !== name ? check(t("Name the new entry {name}", {name: name}), false, t("Available with the deletion: two entries cannot share a name.")) : null;
      // A new entry gets a numbered name only because the old one still holds it.
      var numbered = nodeName(entry).replace(/-\d+$/, "") === name;
      function snapshot() { return [state, old.nodeKey, current.nodeKey].join(" "); }
      // Reads the server again. Throws when the entries are no longer the ones shown.
      async function look() {
        var list = (await ui.api("/api/v1/node")).nodes || [], latest = list.find(function (item) { return String(item.id) === String(entry.id); });
        if (!latest || !sameMachine(latest, node) || !ownedBy(latest, owner.id)) throw new Error(t("The new entry is no longer there. Nothing was deleted. Close this window and refresh the list."));
        current = latest;old = list.find(function (item) { return String(item.id) === id; });
        state = old ? standing(old, current) : "gone";
      }
      function mayDelete() { return state === "moved" || ((state === "both" || state === "none") && certain.checked && sure === snapshot()); }
      function update() {
        var unclear = state === "both" || state === "none", inUse = state === "back";
        var text = {checking: t("Checking which entry the machine uses…"), moved: returned ? t("The machine is connected through entry #{current}. Entry #{unused} is no longer used.", {current: entry.id, unused: id}) : t("The machine is connected through its new entry. Choose what to carry over."),
          both: t("Both entries still show as connected. This is normal for a few seconds after a change. Wait before deleting anything."),
          none: t("Neither entry is connected, so this page cannot tell which one the machine uses. Turn the machine on and connect it before deleting anything."),
          back: returned ? t("The machine is using its other entry again (#{id}, {addresses}), so that entry must stay. To move it again, close this window and choose “Change user”.", spare) :
            t("The machine is using its old entry again (#{id}, {addresses}), so that entry must stay. To move it again, close this window and choose “Change user”.", spare),
          gone: t("The old entry no longer exists. Choose what to carry over.")}[state];
        if (note.textContent !== text) note.textContent = text;
        if (certain.checked && old && sure !== snapshot()) certain.checked = false;
        choices.hidden = inUse || state === "checking";
        certain.parentNode.hidden = certain.help.hidden = !unclear;remove.parentNode.hidden = remove.help.hidden = state === "gone";
        remove.disabled = !old || !mayDelete();if (remove.disabled) remove.checked = false;
        if (rename) { var ready = remove.checked || state === "gone";if (rename.disabled === ready) rename.checked = ready && numbered;rename.disabled = !ready; }
        again.hidden = state === "moved" || state === "gone";
        submit.hidden = inUse || state === "checking";submit.textContent = !remove.checked ? t("Apply") : returned ? t("Apply and delete unused entry") : t("Apply and delete old entry");submit.className = "pkg-button " + (remove.checked ? "pkg-danger" : "pkg-primary");
        later.textContent = inUse ? t("Close") : t("Finish later");
      }
      var busy = false;
      // Closing the dialog during the last step would hide its result.
      function hold(value) {
        busy = value;submit.disabled = value;later.disabled = value;again.disabled = value;
        if (value) dialog.setAttribute("closedby", "none"); else dialog.removeAttribute("closedby");
      }
      dialog.addEventListener("cancel", function (event) { if (busy) event.preventDefault(); });
      async function refresh() {
        if (closed || busy) return;
        try { await look();fail(); } catch (error) { state = "checking";fail(error); }
        if (closed || busy) return;
        update();timer = setTimeout(refresh, 3000);
      }
      var submit = button(t("Apply"), async function () {
        var deleting = remove.checked, renaming = Boolean(rename && rename.checked && !rename.disabled), done = [];hold(true);clearTimeout(timer);fail();
        var used = await references(node);
        try {
          await look();
          if (state === "back") throw new Error(t("The machine has just gone back to its old entry. Nothing was changed."));
          if (deleting && old && !mayDelete()) throw new Error(t("The connection of this machine has just changed. Nothing was deleted. Read the current state above."));
          if (routes && routes.checked && state !== "back") {
            var wanted = approved.filter(function (route) { return (current.availableRoutes || []).includes(route); }), missing = approved.filter(function (route) { return !wanted.includes(route); });
            if (wanted.length) { await ui.api("/api/v1/node/" + encodeURIComponent(entry.id) + "/approve_routes", {method: "POST", body: {routes: Array.from(new Set((current.approvedRoutes || []).concat(wanted)))}});done.push(t("Routes approved: {routes}.", {routes: wanted.join(", ")})); }
            if (missing.length) done.push(t("Not announced, so not approved: {routes}.", {routes: missing.join(", ")}));
          }
          if (deleting) {
            await look();
            if (old && !mayDelete()) throw new Error(t("The connection of this machine has just changed. The old entry was not deleted. Read the current state above."));
            if (old) { await ui.api("/api/v1/node/" + encodeURIComponent(id), {method: "DELETE"});done.push(returned ? t("Unused entry deleted.") : t("Old entry deleted.")); }
          }
          if (renaming) { await ui.api("/api/v1/node/" + encodeURIComponent(entry.id) + "/rename/" + encodeURIComponent(name), {method: "POST"});done.push(t("Name kept.")); }
          expanded.add(String(entry.id));await load();dialog.close();announce([t("{name} now belongs to {user}.", {name: label, user: ownerName})].concat(done).join(" "), label, used);
        } catch (error) {
          await load();hold(false);update();fail(new Error(done.length ? t("{done} Then: {error}", {done: done.join(" "), error: error.message}) : error.message));if (!submit.hidden) submit.focus({preventScroll: true});timer = setTimeout(refresh, 10000);
        }
      }, "pkg-primary");
      certain.addEventListener("change", function () { sure = certain.checked ? snapshot() : null;update(); });
      remove.addEventListener("change", update);footer.appendChild(submit);update();refresh();
    }
    if (registered) finish(registered);else choose();
    dialog.showModal();heading.focus();
  }
  function device(node) {
    var id = String(node.id), name = nodeName(node), card = ui.element("details", "pkg-entry pkg-row");card.dataset.nodeId = id;card.open = expanded.has(id);
    var summary = ui.element("summary"), dot = ui.element("span", "pkg-state-dot" + (node.online ? " pkg-state-dot-online" : ""));dot.setAttribute("aria-hidden", "true");summary.appendChild(dot);
    summary.addEventListener("click", function () { if (card.open) expanded.delete(id);else expanded.add(id); });
    var title = ui.element("span", "pkg-entry-name", name);summary.appendChild(title);
    var newer = replacement(node);if (newer) title.appendChild(ui.element("span", "pkg-badge pkg-transfer-badge", t("User change to finish")));
    if (!grouped) summary.appendChild(ui.element("span", "pkg-entry-cell", userName(node)));
    // The address people copy most: IPv4, or IPv6 when it is the only one. The others are in the details.
    var ips = node.ipAddresses || [], address = ips.find(function (ip) { return !ip.includes(":"); }) || ips[0], cell = ui.element("span", "pkg-entry-cell");
    if (address) {
      var quick = ui.element("button", "pkg-entry-copy", address);quick.type = "button";quick.title = t("Copy");quick.setAttribute("aria-label", t("Copy {address}", {address: address}));
      quick.addEventListener("click", function (event) { event.preventDefault();event.stopPropagation();ui.copy(address, quick); });cell.appendChild(quick);
    }
    var seen = Date.parse(node.lastSeen) > 0, state = ui.element("span", "pkg-entry-cell pkg-entry-state", node.online ? t("Online") : seen ? t("Seen {when}", {when: ui.ago(node.lastSeen)}) : t("Never connected"));
    if (!node.online && seen) state.title = ui.date(node.lastSeen);
    summary.append(cell, state);card.appendChild(summary);
    var content = ui.element("div", "pkg-entry-body"), facts = ui.element("dl", "pkg-facts");
    fact(facts, t("User"), userName(node));fact(facts, t("Hostname"), node.name || name);fact(facts, t("Addresses"), (node.ipAddresses || []).length ? "" : t("Not assigned"));
    (node.ipAddresses || []).forEach(function (ip, index) {
      // The name follows the button's text, so that "Copied" is announced with the address.
      var line = ui.element("div", "pkg-address"), text = ui.element("span", "", ip), copy = ui.element("button", "pkg-button pkg-small-button", t("Copy"));
      text.id = "address-" + id + "-" + index;copy.id = "copy-" + text.id;copy.type = "button";copy.setAttribute("aria-labelledby", copy.id + " " + text.id);
      copy.addEventListener("click", function () { ui.copy(ip, copy); });line.append(text, copy);facts.lastElementChild.appendChild(line);
    });
    fact(facts, t("Last seen"), node.online ? t("Online now") : (Date.parse(node.lastSeen) > 0 ? ui.date(node.lastSeen) : t("Never")));fact(facts, t("Created"), ui.date(node.createdAt));fact(facts, t("Expiry"), Date.parse(node.expiry) > 0 ? ui.date(node.expiry) : t("No expiry"));
    fact(facts, t("Tags"), nodeTags(node).join(", ") || t("None"));fact(facts, t("ID"), id);content.appendChild(facts);
    var actions = ui.element("div", "pkg-actions");
    action(actions, t("Rename machine"), function () {
      ui.formDialog(t("Rename {name}", {name: name}), "", [{name: "name", label: t("Machine name"), value: name}], t("Save name"), async function (value) {
        await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/rename/" + encodeURIComponent(value.name), {method: "POST"});await reload(t("Machine renamed."));
      });
    });
    action(actions, t("Edit tags"), function () {
      ui.formDialog(t("Tags for {name}", {name: name}), nodeTags(node).length ? t("Separate tags with commas. At least one tag is required.") : t("Adding tags removes user ownership. This cannot be undone."), [{name: "tags", label: t("Tags"), value: nodeTags(node).join(", "), maxLength: 1000}], t("Save tags"), async function (value) {
        var tags = value.tags.split(",").map(function (tag) { return tag.trim(); }).filter(Boolean);
        await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/tags", {method: "POST", body: {tags: tags}});await reload(t("Machine tags saved."));
      });
    });
    action(actions, t("Change user"), function () { transfer(node); });
    if (newer) {
      content.appendChild(ui.element("p", "pkg-field-help", t("This machine also joined as {user} (#{id}, {addresses}).", {user: userName(newer), id: newer.id, addresses: addresses(newer)})));
      action(actions, t("Finish user change"), function () { transfer(node, newer); });
    }
    action(actions, t("Expire machine"), function () {
      ui.formDialog(t("Expire {name}?", {name: name}), t("Authentication will be required again."), [], t("Expire machine"), async function () {
        await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/expire", {method: "POST"});await reload(t("Machine expired."));
      }, true);
    });
    action(actions, t("Delete machine"), function () {
      var offer = null, remove = null;
      var dialog = ui.formDialog(t("Delete {name}?", {name: name}), t("The machine must register again to reconnect. Headscale can then give its address, {addresses}, to another machine.", {addresses: addresses(node)}), [], t("Delete machine"), async function () {
        var cleaned = false;
        // The rules go first, so that the address is never free while they still name it.
        if (remove && remove.checked) {
          try { cleaned = (await ui.api("/api/v1/package/policy/remove-device", {method: "POST", body: {nodeId: id}})).changed || offer.hidden; }
          catch (error) { throw new Error(t("The access rules could not be removed, so the machine was not deleted.") + " " + error.message); }
        }
        // Not tied to this page: leaving it now must not keep a device whose rules are gone.
        try { await window.HeadscalePackage.api("/api/v1/node/" + encodeURIComponent(id), {method: "DELETE"}); }
        catch (error) {
          if (!cleaned) throw error;
          offer.hidden = true;throw new Error(t("The access rules were removed, but the machine is still there.") + " " + error.message);
        }
        var result = cleaned ? t("Machine deleted. Its access rules were removed.") : t("Machine deleted.");
        if ($("message").isConnected) await reload(result);else window.HeadscalePackage.message(result);
      }, true);
      if (!dialog) return;
      var refs = ui.element("p", "pkg-note", t("Checking which rules and services use this machine…")), submit = dialog.querySelector('button[type="submit"]');refs.setAttribute("role", "status");
      dialog.querySelector(".pkg-dialog-footer").before(refs);submit.disabled = true;
      references(node).then(function (result) {
        submit.disabled = false;var box;
        if (result.removable.length) {
          offer = ui.element("div", "pkg-transfer-refs");remove = ui.element("input");remove.type = "checkbox";remove.checked = true;
          var label = ui.element("label", "pkg-check"), help = ui.element("p", "pkg-field-help");help.id = "pkg-delete-rules-help";remove.setAttribute("aria-describedby", help.id);
          var explain = function () {
            help.textContent = remove.checked ? t("Only this machine is taken out. Rules that also name other machines stay for them. Headscale restarts briefly.") :
              t("Remove or update these rules first, or another machine may inherit the access: once an address is freed, Headscale can give it to another machine.");
          };
          remove.addEventListener("change", explain);explain();label.append(remove, document.createTextNode(t("Also remove these access rules")));offer.append(label, itemList(result.removable), help);
          var others = result.rules.filter(function (text) { return !result.removable.includes(text); });
          box = referenceNote({rules: [], services: others.concat(result.services), ranges: result.ranges, unchecked: result.unchecked}, t("These settings also use this machine and are not changed:"));
        } else box = referenceNote(result, t("These settings use this machine or its address. Remove or update them first, or another machine may inherit the access:"));
        refs.textContent = box.hidden && !offer ? t("No rule or gateway service names this machine’s address.") : "";refs.hidden = Boolean(offer) || !box.hidden;refs.after(box);if (offer) refs.after(offer);
      });
    }, true);content.appendChild(actions);
    var routes = Array.from(new Set((node.availableRoutes || []).concat(node.subnetRoutes || [], node.approvedRoutes || [])));
    if (routes.length) {
      content.appendChild(ui.element("h3", "", t("Subnet routes")));var form = ui.element("form"), inputs = [];
      routes.forEach(function (route) { var label = ui.element("label", "pkg-check"), checkbox = ui.element("input");checkbox.type = "checkbox";checkbox.value = route;checkbox.checked = (node.approvedRoutes || []).includes(route);inputs.push(checkbox);label.append(checkbox, document.createTextNode(route));form.appendChild(label); });
      var save = ui.element("button", "pkg-button", t("Save approved routes"));save.type = "submit";form.appendChild(save);
      form.addEventListener("submit", async function (event) {
        event.preventDefault();save.disabled = true;
        try { await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/approve_routes", {method: "POST", body: {routes: inputs.filter(function (input) { return input.checked; }).map(function (input) { return input.value; })}});await reload(t("Approved routes saved.")); }
        catch (error) { ui.message(error.message, true);save.disabled = false; }
      });content.appendChild(form);
    }
    card.appendChild(content);return card;
  }
  function render() {
    var query = $("device-search").value.trim().toLowerCase(), selected = $("device-user").value, sort = $("device-sort").value;
    var filtered = nodes.filter(function (node) { return (!selected || userId(node) === selected) && [nodeName(node), node.name, userName(node)].concat(node.ipAddresses || []).join(" ").toLowerCase().includes(query); });
    filtered.sort(function (a, b) {
      if (sort === "id") return String(a.id).localeCompare(String(b.id), undefined, {numeric: true});
      if (sort === "lastSeen") return (Date.parse(b.lastSeen) || 0) - (Date.parse(a.lastSeen) || 0);
      return nodeName(a).localeCompare(nodeName(b), undefined, {numeric: true, sensitivity: "base"});
    });
    $("group-users").setAttribute("aria-pressed", String(grouped));var online = filtered.filter(function (node) { return node.online; }).length;
    $("device-count").textContent = filtered.length === nodes.length ? ui.n(nodes.length, "{count} machine · {online} online", "{count} machines · {online} online", {online: online}) :
      ui.n(nodes.length, "{shown} of {count} machine · {online} online", "{shown} of {count} machines · {online} online", {shown: filtered.length, online: online});$("devices").replaceChildren();
    if (!filtered.length) { $("devices").appendChild(ui.element("p", "pkg-empty", nodes.length ? t("No machines match these filters.") : t("Create an enrollment key to connect your first machine.")));return; }
    if (!grouped) { var all = ui.element("div", "pkg-rows pkg-rows-users");filtered.forEach(function (node) { all.appendChild(device(node)); });$("devices").appendChild(all);return; }
    var groups = new Map();filtered.forEach(function (node) { var id = userId(node);if (!groups.has(id)) groups.set(id, {name: userName(node), nodes: []});groups.get(id).nodes.push(node); });
    Array.from(groups.entries()).sort(function (a, b) { return a[1].name.localeCompare(b[1].name, undefined, {sensitivity: "base"}); }).forEach(function (entry) {
      var id = entry[0], group = entry[1], details = ui.element("details", "pkg-device-group pkg-group");details.dataset.groupUserId = id;details.open = Boolean(query) || !collapsed.has(id);
      var summary = ui.element("summary"), title = ui.element("span", "pkg-entry-name", group.name);summary.appendChild(title);
      summary.addEventListener("click", function () { if (query) return;if (details.open) collapsed.add(id);else collapsed.delete(id);ui.remember("headscale-package-collapsed-users", JSON.stringify(Array.from(collapsed))); });
      summary.appendChild(ui.element("span", "pkg-entry-meta", ui.n(group.nodes.length, "{count} machine · {online} online", "{count} machines · {online} online", {online: group.nodes.filter(function (node) { return node.online; }).length})));details.appendChild(summary);
      var rows = ui.element("div", "pkg-rows");group.nodes.forEach(function (node) { rows.appendChild(device(node)); });details.appendChild(rows);$("devices").appendChild(details);
    });
  }
  async function load() {
    var version = ++loading;$("refresh-devices").disabled = true;
    try {
      var data = await Promise.all([ui.api("/api/v1/node"), ui.api("/api/v1/user")]);if (version !== loading) return;
      // Clear only the message of a failed refresh: other errors may still matter.
      if (!loaded || $("message").textContent.includes(outdated)) ui.message("");
      nodes = data[0].nodes || [];users = data[1].users || [];loaded = true;stale = false;
      var previous = $("device-user").value || page.url.searchParams.get("user") || "";
      $("device-user").replaceChildren(new Option(t("All users"), ""));$("register-user").replaceChildren();
      users.forEach(function (user) { $("device-user").appendChild(new Option(ui.userName(user), String(user.id))); });
      var manualUsers = users.filter(manualUser);
      manualUsers.forEach(function (user) { $("register-user").appendChild(new Option(ui.userName(user), String(user.id))); });
      if (!manualUsers.length) $("register-user").appendChild(new Option(t("No local users"), ""));
      if (nodes.some(function (node) { return userId(node) === "tagged"; })) $("device-user").appendChild(new Option(t("Tagged machines"), "tagged"));
      if (nodes.some(function (node) { return userId(node) === "none"; })) $("device-user").appendChild(new Option(t("Unassigned machines"), "none"));
      $("device-user").value = previous;$("register-submit").disabled = !manualUsers.length;render();
    } catch (error) {
      if (version !== loading) return;
      stale = loaded;ui.message(loaded ? outdated + " " + error.message : error.message, true);
      if (!loaded) $("devices").replaceChildren(ui.element("p", "pkg-empty", t("Machines could not be loaded. Try Refresh.")));
    }
    finally { if (version === loading) $("refresh-devices").disabled = false; }
  }
  $("device-search").addEventListener("input", render);$("device-sort").addEventListener("change", render);
  $("device-user").addEventListener("change", function () {
    var url = new URL(location.href);
    if (this.value) url.searchParams.set("user", this.value);else url.searchParams.delete("user");
    page.replaceUrl(url);render();
  });
  $("group-users").addEventListener("click", function () { grouped = !grouped;ui.remember("headscale-package-group-devices", String(grouped));render(); });$("refresh-devices").addEventListener("click", load);
  $("register-device").addEventListener("submit", async function (event) {
    event.preventDefault();$("register-submit").disabled = true;
    try {
      var user = users.find(function (user) { return String(user.id) === $("register-user").value; });
      if (!user || !manualUser(user)) throw new Error(t("Choose a local user."));
      await ui.api("/api/v1/node/register?user=" + encodeURIComponent(user.name) + "&key=" + encodeURIComponent(ui.registrationCode($("registration-key").value)), {method: "POST"});$("registration-key").value = "";await reload(t("Machine registered."));
    }
    catch (error) { ui.message(error.message, true); }
    finally { $("register-submit").disabled = !users.some(manualUser); }
  });return load();
});
