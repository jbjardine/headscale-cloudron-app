window.HeadscalePackage.register("devices", function (ui, page) {
  "use strict";
  var $ = page.id;
  var nodes = [], users = [], expanded = new Set(), loading = 0;
  var grouped = ui.stored("headscale-package-group-devices", "true") !== "false", collapsed;
  try { collapsed = new Set(JSON.parse(ui.stored("headscale-package-collapsed-users", "[]"))); } catch (_) { collapsed = new Set(); }
  function userId(node) { return nodeTags(node).length ? "tagged" : String((node.user || {}).id || "none"); }
  function userName(node) {
    if (nodeTags(node).length) return "Tagged machines";
    if (!node.user || !node.user.id) return "Unassigned machines";
    var current = users.find(function (user) { return String(user.id) === String(node.user.id); });
    return ui.userName(current || node.user);
  }
  function manualUser(user) { return user.provider !== "oidc" && Boolean(user.name); }
  function nodeName(node) { return node.givenName || node.name || "Machine " + node.id; }
  function nodeTags(node) { return Array.from(new Set([].concat(node.tags || [], node.forcedTags || [], node.validTags || []))); }
  function fact(list, label, value) { list.append(ui.element("dt", "", label), ui.element("dd", "", value)); }
  function action(parent, label, handler, dangerous) { var button = ui.element("button", "pkg-button" + (dangerous ? " pkg-danger" : ""), label);button.type = "button";button.addEventListener("click", handler);parent.appendChild(button); }
  // Headscale ties a machine to its user at registration. Changing user means
  // joining again: the same machine key then owns a second entry.
  function ownedBy(node, id) { return !nodeTags(node).length && String((node.user || {}).id) === String(id); }
  function sameMachine(a, b) { return Boolean(a.machineKey) && a.machineKey === b.machineKey; }
  function addresses(node) { return (node.ipAddresses || []).join(", ") || "none"; }
  function newerEntry(node) {
    return nodes.filter(function (other) { return sameMachine(node, other) && Number(other.id) > Number(node.id) && !nodeTags(other).length; })
      .sort(function (a, b) { return Number(b.id) - Number(a.id); })[0];
  }
  function mentions(value, ip) {
    if (typeof value === "string") {
      var host = value.trim().toLowerCase(), wanted = ip.toLowerCase();
      return host === wanted || host === wanted + (wanted.includes(":") ? "/128" : "/32") ||
        host.startsWith("[" + wanted + "]:") || (!wanted.includes(":") && host.startsWith(wanted + ":"));
    }
    if (Array.isArray(value)) return value.some(function (item) { return mentions(item, ip); });
    return Boolean(value) && typeof value === "object" && Object.values(value).some(function (item) { return mentions(item, ip); });
  }
  // Rules and services that name the old address. Nothing here is rewritten.
  async function references(node) {
    var found = [], unchecked = [], labels = {acls: "ACL", grants: "Grant", ssh: "SSH rule", nodeAttrs: "Node attribute", tests: "Policy test", sshTests: "SSH test"};
    var results = await Promise.allSettled([ui.api("/api/v1/package/policy"), ui.api("/api/v1/package/gateway")]);
    var used = function (value) { return (node.ipAddresses || []).some(function (ip) { return mentions(value, ip); }); };
    if (results[0].status === "fulfilled") {
      var policy = results[0].value.document || {};
      Object.keys(policy).forEach(function (section) {
        var value = policy[section];
        if (Array.isArray(value)) value.forEach(function (rule, index) { if (used(rule)) found.push((labels[section] || section) + " " + (index + 1)); });
        else if (section === "hosts" && value && typeof value === "object") Object.keys(value).forEach(function (name) { if (used(value[name])) found.push("Host alias " + name); });
        else if (used(value)) found.push("Policy section " + section);
      });
    } else unchecked.push("access policy");
    if (results[1].status === "fulfilled") ((results[1].value.settings || {}).rules || []).forEach(function (rule) {
      if (String(rule.nodeId) === String(node.id)) found.push("Gateway service on port " + rule.listenPort);
    });else unchecked.push("gateway services");
    return {found: found, unchecked: unchecked};
  }
  function referenceNote(result) {
    var box = ui.element("div", "pkg-transfer-refs");
    if (result.found.length) {
      box.appendChild(ui.element("p", "", "These settings use the current entry or its address. Update them yourself after the change:"));
      var items = ui.element("ul");result.found.forEach(function (item) { items.appendChild(ui.element("li", "", item)); });box.appendChild(items);
      box.appendChild(ui.element("p", "pkg-field-help", "An address freed by a deletion can later go to another machine."));
    }
    if (result.unchecked.length) box.appendChild(ui.element("p", "", "Could not check: " + result.unchecked.join(" and ") + ". Look for the current address there before deleting this entry."));
    box.hidden = !box.children.length;return box;
  }
  function transfer(node, registered) {
    var id = String(node.id), name = nodeName(node), tagged = nodeTags(node).length > 0, closed = false, key = null, joined = false, timer;
    var base = window.HeadscalePackage, dialog = ui.element("dialog", "pkg-dialog pkg-transfer");
    var heading = ui.element("h2", "", "Change user of " + name), body = ui.element("div"), failed = ui.element("p", "pkg-notice pkg-error"), footer = ui.element("div", "pkg-actions pkg-dialog-footer");
    heading.id = "pkg-transfer-title";dialog.setAttribute("aria-labelledby", heading.id);failed.hidden = true;failed.setAttribute("role", "alert");
    dialog.append(heading, body, failed, footer);document.body.appendChild(dialog);
    function fail(error) { failed.textContent = error ? error.message : "";failed.hidden = !error; }
    function button(label, handler, style) { var item = ui.element("button", "pkg-button" + (style ? " " + style : ""), label);item.type = "button";item.addEventListener("click", handler);return item; }
    function select(label, field, options) {
      var title = ui.element("label", "pkg-label", label), input = ui.element("select");input.id = "pkg-transfer-" + field;title.htmlFor = input.id;
      options.forEach(function (option) { input.appendChild(new Option(option[0], option[1])); });body.append(title, input);return input;
    }
    function show(parts, actions) { body.replaceChildren.apply(body, parts);footer.replaceChildren.apply(footer, actions);fail(); }
    // A key nobody used must not outlive the dialog. This also runs when leaving the page.
    function dropKey() { if (key && !joined) base.api("/api/v1/preauthkey/expire", {method: "POST", body: {id: String(key.id)}}).catch(function () { /* It still expires within the hour. */ });key = null; }
    // The shared shell opens its own window for every new key; this one shows it already.
    var keyWindow = new MutationObserver(function () { var extra = document.getElementById("pkg-created-key");if (extra) extra.close(); });
    keyWindow.observe(document.body, {childList: true});
    dialog.addEventListener("close", function () { closed = true;clearTimeout(timer);keyWindow.disconnect();dropKey();dialog.remove(); }, {once: true});

    function choose() {
      var targets = users.filter(function (user) { return tagged || String(user.id) !== String((node.user || {}).id); });
      show([ui.element("p", "", "Headscale cannot move a machine to another user. You run one command on the machine and it joins again under the new user, as a new entry with a new VPN address. The current entry stays until you delete it."),
        ui.element("p", "pkg-muted", "Current address: " + addresses(node))], [button("Cancel", function () { dialog.close(); })]);
      if (tagged) body.appendChild(ui.element("p", "pkg-note", "This machine is tagged, so no user owns it. Under the new user it loses its tags and the access they give."));
      if (!targets.length) { body.appendChild(ui.element("p", "pkg-empty", "Create another user first."));return; }
      var refs = ui.element("div");body.appendChild(refs);references(node).then(function (result) { if (refs.isConnected) refs.replaceWith(referenceNote(result)); });
      var user = select("New user", "user", targets.map(function (item) { return [ui.userName(item), String(item.id)]; }));
      var system = select("Machine", "system", [["Linux", "linux"], ["Windows", "windows"], ["Mac", "macos"], ["Phone or tablet", "phone"]]);
      var method = select("How it joins", "method", [["One-time key", "key"], ["The new user signs in", "login"]]);
      var help = ui.element("p", "pkg-field-help");body.appendChild(help);
      function target() { return targets.find(function (item) { return String(item.id) === user.value; }); }
      function explain() {
        var phone = system.value === "phone";if (phone) method.value = "login";method.disabled = phone;
        // Headscale lets these logins take a tagged entry back in place.
        var claimed = tagged && (node.registerMethod === "REGISTER_METHOD_AUTH_KEY" ? String(((node.preAuthKey || {}).user || {}).id) === user.value : method.value === "login");
        help.textContent = (method.value === "key" ? "The key works once and expires within an hour." : target().provider === "oidc" ? "The new user signs in with their own account in the browser." : "Tailscale opens a page with a registration key. Enter it under “Register a machine with a registration key” on this page, for the new user.") +
          (claimed ? " In this case the machine keeps its current entry and address." : "");
      }
      [user, system, method].forEach(function (input) { input.addEventListener("change", explain); });explain();
      var next = button("Continue", async function () {
        next.disabled = true;fail();
        try {
          // Compare with the server as it is now, not with the list on screen.
          var before = new Map(((await ui.api("/api/v1/node")).nodes || []).map(function (item) { return [String(item.id), item.nodeKey]; }));
          if (!before.has(id)) throw new Error("This machine no longer exists. Refresh the list.");
          var origin = await ui.coordinationOrigin();
          if (method.value === "key") {
            var data = await ui.api("/api/v1/preauthkey", {method: "POST", body: {user: user.value, reusable: false, ephemeral: false, expiration: new Date(Date.now() + 3600000).toISOString()}});
            if (!data.preAuthKey || !data.preAuthKey.key) throw new Error("The server did not return the complete key. Try again.");
            key = data.preAuthKey;
          }
          if (closed) { dropKey();return; }
          connect(target(), system.value, origin, before);
        } catch (error) { fail(error);next.disabled = false; }
      }, "pkg-primary");
      footer.appendChild(next);
    }

    function connect(user, system, origin, before) {
      var parts = [], keyId = key && String(key.id), deadline = Date.now() + 3600000;
      if (system === "phone") {
        parts.push(ui.element("p", "", "On the phone or tablet, open Tailscale, log out, then connect again with this server address and sign in as " + ui.userName(user) + "."), ui.element("pre", "pkg-command", origin));
      } else {
        var program = {linux: "sudo tailscale", windows: "tailscale", macos: "/Applications/Tailscale.app/Contents/MacOS/Tailscale"}[system];
        var command = function (secret) { return program + " up --login-server=" + origin + (key ? " --auth-key=" + secret : "") + " --force-reauth"; };
        var shown = ui.element("pre", "pkg-command", command("<one-time key>")), copy = button(key ? "Copy command (includes key)" : "Copy command", function () { ui.copy(command(key && key.key), copy); }, "pkg-primary");
        var actions = ui.element("div", "pkg-actions");actions.appendChild(copy);
        if (key) {
          var reveal = button("Show key", function () { var hidden = reveal.getAttribute("aria-pressed") !== "true";shown.textContent = command(hidden ? key.key : "<one-time key>");reveal.textContent = hidden ? "Hide key" : "Show key";reveal.setAttribute("aria-pressed", String(hidden)); });
          reveal.setAttribute("aria-pressed", "false");actions.appendChild(reveal);
        }
        parts.push(ui.element("p", "", "Run this command on " + name + " itself. Its VPN connection drops while it joins again, so do not run it through that connection."), shown, actions,
          ui.element("p", "pkg-field-help", "If Tailscale answers that other settings must be mentioned, run the full command it prints. It keeps the machine’s own settings, such as announced routes."));
      }
      var status = ui.element("p", "pkg-note", "Waiting for " + name + " to join as " + ui.userName(user) + "…");status.setAttribute("role", "status");parts.push(status);
      show(parts, [button("Cancel", function () { dialog.close(); })]);
      async function check() {
        try {
          var list = (await ui.api("/api/v1/node")).nodes || [];if (closed) return;
          var changed = list.filter(function (item) { return ownedBy(item, user.id) && before.get(String(item.id)) !== item.nodeKey; });
          var match = changed.find(function (item) { return sameMachine(item, node); });
          if (match) { joined = true;key = null;finish(match);return; }
          var stray = keyId && changed.find(function (item) { return String((item.preAuthKey || {}).id) === keyId; });
          if (stray) {
            joined = true;key = null;status.textContent = "The key was used on another machine, " + nodeName(stray) + " (" + addresses(stray) + "). It now belongs to " + ui.userName(user) + ". " + name + " has not changed.";
            footer.replaceChildren(button("Close", function () { dialog.close(); }));load();return;
          }
        } catch (_) { /* A brief server restart must not end the wait. */ }
        if (closed) return;
        if (keyId && Date.now() > deadline) { status.textContent = "The key has expired. Start again to create another one.";return; }
        timer = setTimeout(check, 3000);
      }
      timer = setTimeout(check, 1500);
    }

    function finish(entry) {
      load();
      var owner = users.find(function (item) { return ownedBy(entry, item.id); }) || entry.user, ownerName = ui.userName(owner);
      if (String(entry.id) === id) {
        show([ui.element("p", "pkg-note", name + " now belongs to " + ownerName + ". It kept its entry and its address, " + addresses(entry) + ".")], [button("Close", function () { dialog.close(); }, "pkg-primary")]);return;
      }
      var facts = ui.element("dl", "pkg-facts"), refs = ui.element("div");
      fact(facts, "New address", addresses(entry));fact(facts, "Old address", addresses(node));
      show([ui.element("p", "pkg-note", name + " joined as " + ownerName + ". Choose what to carry over."), facts, refs], [button("Finish later", function () { dialog.close(); })]);
      references(node).then(function (result) { if (refs.isConnected) refs.replaceWith(referenceNote(result)); });
      function check(label, checked, help) {
        var row = ui.element("label", "pkg-check"), input = ui.element("input");input.type = "checkbox";input.checked = checked;row.append(input, document.createTextNode(label));body.appendChild(row);
        if (help) body.appendChild(ui.element("p", "pkg-field-help", help));return input;
      }
      var approved = node.approvedRoutes || [], routes = approved.length ? check("Approve the same routes: " + approved.join(", "), true, "Only routes the machine announces now are approved.") : null;
      var remove = check("Delete the old entry (#" + id + ", " + addresses(node) + ")", false, "This cannot be undone.");
      var rename = nodeName(entry) !== name ? check("Name the new entry " + name, false, "Available with the deletion: two entries cannot share a name.") : null;
      var submit = button("Apply", async function () {
        var deleting = remove.checked, done = [];submit.disabled = true;fail();
        try {
          var list = (await ui.api("/api/v1/node")).nodes || [], current = list.find(function (item) { return String(item.id) === String(entry.id); }), old = list.find(function (item) { return String(item.id) === id; });
          if (!current || !sameMachine(current, node) || !ownedBy(current, owner.id)) throw new Error("The new entry is no longer there. Nothing was deleted.");
          if (routes && routes.checked) {
            var wanted = approved.filter(function (route) { return (current.availableRoutes || []).includes(route); }), missing = approved.filter(function (route) { return !wanted.includes(route); });
            if (wanted.length) { await ui.api("/api/v1/node/" + encodeURIComponent(entry.id) + "/approve_routes", {method: "POST", body: {routes: Array.from(new Set((current.approvedRoutes || []).concat(wanted)))}});done.push("Routes approved: " + wanted.join(", ") + "."); }
            if (missing.length) done.push("Not announced, so not approved: " + missing.join(", ") + ".");
          }
          if (deleting && old) { await ui.api("/api/v1/node/" + encodeURIComponent(id), {method: "DELETE"});done.push("Old entry deleted."); }
          if (deleting && rename && rename.checked) { await ui.api("/api/v1/node/" + encodeURIComponent(entry.id) + "/rename/" + encodeURIComponent(name), {method: "POST"});done.push("Name kept."); }
          expanded.add(String(entry.id));await load();dialog.close();ui.message([name + " now belongs to " + ownerName + "."].concat(done).join(" "));
        } catch (error) { await load();fail(new Error((done.length ? done.join(" ") + " Then: " : "") + error.message));submit.disabled = false; }
      }, "pkg-primary");
      function update() {
        if (rename) { rename.disabled = !remove.checked;rename.checked = remove.checked; }
        submit.textContent = remove.checked ? "Apply and delete old entry" : "Apply";submit.className = "pkg-button " + (remove.checked ? "pkg-danger" : "pkg-primary");
      }
      remove.addEventListener("change", update);update();footer.appendChild(submit);
    }
    if (registered) finish(registered);else choose();
    dialog.showModal();(body.querySelector("select, input") || footer.querySelector("button")).focus();
  }
  function device(node) {
    var id = String(node.id), name = nodeName(node), card = ui.element("details", "pkg-entry");card.dataset.nodeId = id;card.open = expanded.has(id);
    var summary = ui.element("summary"), dot = ui.element("span", "pkg-state-dot" + (node.online ? " pkg-state-dot-online" : ""));dot.setAttribute("aria-hidden", "true");summary.appendChild(dot);
    summary.addEventListener("click", function () { if (card.open) expanded.delete(id);else expanded.add(id); });
    var title = ui.element("span", "pkg-entry-name", name);title.appendChild(ui.element("span", "pkg-entry-id", "#" + id));summary.appendChild(title);
    summary.appendChild(ui.element("span", "pkg-entry-meta", (node.online ? "Online" : "Offline") + " · " + (node.ipAddresses || []).join(" · ")));card.appendChild(summary);
    var content = ui.element("div", "pkg-entry-body"), facts = ui.element("dl", "pkg-facts");
    fact(facts, "User", userName(node));fact(facts, "Hostname", node.name || name);fact(facts, "Addresses", (node.ipAddresses || []).join(", ") || "Not assigned");
    fact(facts, "Last seen", node.online ? "Online now" : (Date.parse(node.lastSeen) > 0 ? ui.date(node.lastSeen) : "Never"));fact(facts, "Created", ui.date(node.createdAt));fact(facts, "Expiry", Date.parse(node.expiry) > 0 ? ui.date(node.expiry) : "No expiry");
    fact(facts, "Tags", nodeTags(node).join(", ") || "None");content.appendChild(facts);
    var actions = ui.element("div", "pkg-actions");
    action(actions, "Rename machine", function () {
      ui.formDialog("Rename " + name, "", [{name: "name", label: "Machine name", value: name}], "Save name", async function (value) {
        await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/rename/" + encodeURIComponent(value.name), {method: "POST"});await load();ui.message("Machine renamed.");
      });
    });
    action(actions, "Edit tags", function () {
      ui.formDialog("Tags for " + name, nodeTags(node).length ? "Separate tags with commas. At least one tag is required." : "Adding tags removes user ownership. This cannot be undone.", [{name: "tags", label: "Tags", value: nodeTags(node).join(", "), maxLength: 1000}], "Save tags", async function (value) {
        var tags = value.tags.split(",").map(function (tag) { return tag.trim(); }).filter(Boolean);
        await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/tags", {method: "POST", body: {tags: tags}});await load();ui.message("Machine tags saved.");
      });
    });
    action(actions, "Change user", function () { transfer(node); });
    var newer = newerEntry(node);
    if (newer) {
      content.appendChild(ui.element("p", "pkg-field-help", "This machine also joined as " + userName(newer) + " (#" + newer.id + ", " + addresses(newer) + ")."));
      action(actions, "Finish user change", function () { transfer(node, newer); });
    }
    action(actions, "Expire machine", function () {
      ui.formDialog("Expire " + name + "?", "Authentication will be required again.", [], "Expire machine", async function () {
        await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/expire", {method: "POST"});await load();ui.message("Machine expired.");
      }, true);
    });
    action(actions, "Delete machine", function () {
      ui.formDialog("Delete " + name + "?", "The machine must register again to reconnect.", [], "Delete machine", async function () {
        await ui.api("/api/v1/node/" + encodeURIComponent(id), {method: "DELETE"});await load();ui.message("Machine deleted.");
      }, true);
    });content.appendChild(actions);
    var routes = Array.from(new Set((node.availableRoutes || []).concat(node.subnetRoutes || [], node.approvedRoutes || [])));
    if (routes.length) {
      content.appendChild(ui.element("h3", "", "Subnet routes"));var form = ui.element("form"), inputs = [];
      routes.forEach(function (route) { var label = ui.element("label", "pkg-check"), checkbox = ui.element("input");checkbox.type = "checkbox";checkbox.value = route;checkbox.checked = (node.approvedRoutes || []).includes(route);inputs.push(checkbox);label.append(checkbox, document.createTextNode(route));form.appendChild(label); });
      var save = ui.element("button", "pkg-button", "Save approved routes");save.type = "submit";form.appendChild(save);
      form.addEventListener("submit", async function (event) {
        event.preventDefault();save.disabled = true;
        try { await ui.api("/api/v1/node/" + encodeURIComponent(id) + "/approve_routes", {method: "POST", body: {routes: inputs.filter(function (input) { return input.checked; }).map(function (input) { return input.value; })}});await load();ui.message("Approved routes saved."); }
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
    $("group-users").setAttribute("aria-pressed", String(grouped));$("device-count").textContent = filtered.length + " of " + nodes.length + " machines · " + filtered.filter(function (node) { return node.online; }).length + " online";$("devices").replaceChildren();
    if (!filtered.length) { $("devices").appendChild(ui.element("p", "pkg-empty", nodes.length ? "No machines match these filters." : "Create an enrollment key to connect your first machine."));return; }
    if (!grouped) { filtered.forEach(function (node) { $("devices").appendChild(device(node)); });return; }
    var groups = new Map();filtered.forEach(function (node) { var id = userId(node);if (!groups.has(id)) groups.set(id, {name: userName(node), nodes: []});groups.get(id).nodes.push(node); });
    Array.from(groups.entries()).sort(function (a, b) { return a[1].name.localeCompare(b[1].name, undefined, {sensitivity: "base"}); }).forEach(function (entry) {
      var id = entry[0], group = entry[1], details = ui.element("details", "pkg-device-group");details.dataset.groupUserId = id;details.open = Boolean(query) || !collapsed.has(id);
      var summary = ui.element("summary"), title = ui.element("span", "pkg-entry-name", group.name);summary.appendChild(title);
      summary.addEventListener("click", function () { if (query) return;if (details.open) collapsed.add(id);else collapsed.delete(id);ui.remember("headscale-package-collapsed-users", JSON.stringify(Array.from(collapsed))); });
      summary.appendChild(ui.element("span", "pkg-entry-meta", group.nodes.length + " machines · " + group.nodes.filter(function (node) { return node.online; }).length + " online"));details.appendChild(summary);
      group.nodes.forEach(function (node) { details.appendChild(device(node)); });$("devices").appendChild(details);
    });
  }
  async function load() {
    var version = ++loading;$("refresh-devices").disabled = true;
    try {
      var data = await Promise.all([ui.api("/api/v1/node"), ui.api("/api/v1/user")]);if (version !== loading) return;nodes = data[0].nodes || [];users = data[1].users || [];
      var previous = $("device-user").value || page.url.searchParams.get("user") || "";
      $("device-user").replaceChildren(new Option("All users", ""));$("register-user").replaceChildren();
      users.forEach(function (user) { $("device-user").appendChild(new Option(ui.userName(user), String(user.id))); });
      var manualUsers = users.filter(manualUser);
      manualUsers.forEach(function (user) { $("register-user").appendChild(new Option(ui.userName(user), String(user.id))); });
      if (!manualUsers.length) $("register-user").appendChild(new Option("No local users", ""));
      if (nodes.some(function (node) { return userId(node) === "tagged"; })) $("device-user").appendChild(new Option("Tagged machines", "tagged"));
      if (nodes.some(function (node) { return userId(node) === "none"; })) $("device-user").appendChild(new Option("Unassigned machines", "none"));
      $("device-user").value = previous;$("register-submit").disabled = !manualUsers.length;render();
    } catch (error) { if (version === loading) { ui.message(error.message, true);$("devices").replaceChildren(ui.element("p", "pkg-empty", "Machines could not be loaded. Try Refresh.")); } }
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
      if (!user || !manualUser(user)) throw new Error("Choose a local user.");
      await ui.api("/api/v1/node/register?user=" + encodeURIComponent(user.name) + "&key=" + encodeURIComponent($("registration-key").value.trim()), {method: "POST"});$("registration-key").value = "";await load();ui.message("Machine registered.");
    }
    catch (error) { ui.message(error.message, true); }
    finally { $("register-submit").disabled = !users.some(manualUser); }
  });return load();
});
