window.HeadscalePackage.register("apps", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t, state = null, shown = "", pending = 0;
  // The state itself stays in English: the page compares it.
  var stateNames = {disabled: t("Off"), connecting: t("Connecting"), running: t("On"), error: t("Error")};
  function domains() { return $("apps-domains").value.split(/[\s,;]+/).filter(Boolean); }
  function setup(enabled) { return {enabled: enabled, headscaleUserId: $("apps-user").value, domains: domains(), resolver: $("apps-resolver").value.trim()}; }
  function dirty() {
    if (!state) return false;
    var saved = state.settings, now = setup(saved.enabled);
    return now.domains.join("\n") !== saved.domains.join("\n") || now.resolver !== saved.resolver || Boolean(saved.headscaleUserId) && now.headscaleUserId !== saved.headscaleUserId;
  }
  function changed() {
    $("apps-save").disabled = !state || !state.available || (state.settings.enabled && !state.problem && !dirty());
    $("apps-save").textContent = state && state.settings.enabled ? t("Save") : t("Turn on");$("apps-off").hidden = !state || !state.settings.enabled;
  }
  async function choose(kind, id, access, control) {
    control.disabled = true;pending += 1;ui.message("");
    try { show(await ui.api("/api/v1/package/apps/access", {method: "PUT", body: {kind: kind, id: id, access: access}})); }
    catch (error) { ui.message(error.message, true);await load(true); }
    finally { pending -= 1; }
  }
  function row(name, detail, kind, id) {
    var node = ui.element("div", "pkg-access-row"), text = ui.element("div", "pkg-access-name"), title = ui.element("span", "pkg-entry-name", name);
    node.setAttribute("data-" + (kind === "device" ? "node" : kind) + "-id", id);title.id = "access-" + kind + "-" + id.replace(/[^\w-]/g, "_");text.append(title, ui.element("span", "pkg-access-detail", detail));node.appendChild(text);
    return {node: node, title: title};
  }
  function toggle(kind, item, detail) {
    var line = row(item.name, detail, kind, item.id), input = ui.element("input", "pkg-switch");
    input.type = "checkbox";input.setAttribute("role", "switch");input.checked = item.on;input.value = kind + ":" + item.id;input.setAttribute("aria-labelledby", line.title.id);
    input.disabled = item.exists === false && !item.on;
    input.addEventListener("change", function () { choose(kind, item.id, input.checked ? "allow" : "auto", input); });
    line.node.appendChild(input);return line.node;
  }
  function device(item) {
    var line = row(item.name, item.tagged ? t("Tagged device, without a user") : item.user || t("No user"), "device", item.id);
    var badge = ui.element("span", "pkg-badge" + (item.access ? " pkg-badge-active" : ""), item.access ? t("Access") : item.waiting ? t("Waiting for your choice") : t("No access"));
    var select = ui.element("select");select.setAttribute("aria-labelledby", line.title.id);
    [[item.tagged ? t("No access (default)") : t("Same as its user or group"), "auto"], [t("Always allow"), "allow"], [t("Always block"), "deny"]].forEach(function (entry) { select.append(new Option(entry[0], entry[1])); });
    select.value = item.choice;
    select.addEventListener("change", function () { choose("device", item.id, select.value, select); });
    line.node.append(badge, select);return line.node;
  }
  function fill(root, items, empty) { root.replaceChildren.apply(root, items.length ? items : [ui.element("p", "pkg-empty", empty)]); }
  function effects(data) {
    var list = [
      t("This does not replace the Cloudron VPN: it adds a second way in. Keep the VPN chosen in Cloudron and the devices that use it as they are. It only opens the apps: web browsing does not go through it."),
      t("Access is one badge for all your apps that require the VPN: a device with access could, by cheating, reach one that is not listed. The login of each app stays the second lock."),
      t("Open each app at its usual address. If an allowed device still gets “VPN required”, turn off the secure DNS provider chosen in its browser. On Apple devices, also try without iCloud Private Relay."),
      t("A device without access keeps its usual path, including from the IP addresses allowed in Cloudron."),
      t("While this Headscale app is stopped, connected devices cannot find the listed apps, whatever their access. Disconnecting Headscale on a device brings back its usual path."),
      t("In the logs of Cloudron and of the apps, these visits come from the address of this app, not of the device."),
      t("Tried with Linux devices only. Check a Mac, Windows, iPhone or Android device before you rely on it.")
    ];
    if (data.ruleNeeded) list.push(t("Your access rules keep devices from asking the node. The rule “Cloudron apps access” will be added: it opens only this node, which then checks each device."));
    return list;
  }
  function items(list) { return list.map(function (text) { return ui.element("li", "", text); }); }
  function show(data) {
    var first = !state, edited = !first && dirty();
    state = data;shown = JSON.stringify(data);
    var status = data.status, count = data.devices.filter(function (item) { return item.access; }).length;
    var text = !data.settings.enabled ? t("Your apps stay as Cloudron protects them.") : status.state === "running" ? ui.n(count, "{count} device has access.", "{count} devices have access.") : ui.serverText(status.message);
    $("apps-status").replaceChildren(ui.element("span", "pkg-badge" + (status.state === "running" ? " pkg-badge-active" : ""), stateNames[status.state] || t("Unknown")), document.createTextNode(text));
    $("apps-problem").textContent = ui.serverText(data.problem);$("apps-problem").hidden = !data.problem;
    fill($("apps-users"), data.users.map(function (item) { return toggle("user", item, ui.n(item.devices, "{count} device", "{count} devices")); }), t("No users yet."));
    fill($("apps-groups"), data.groups.map(function (item) {
      return toggle("group", item, !item.exists ? t("This group is no longer in the access policy") : item.members.length ? item.members.join(", ") : t("No members"));
    }), data.groupsReadable ? t("No groups in the access policy.") : t("The groups of the access policy cannot be read here."));
    fill($("apps-devices"), data.devices.map(device), t("No devices yet."));
    $("apps-effects").replaceChildren.apply($("apps-effects"), items(effects(data)));
    if (!edited) {
      $("apps-user").replaceChildren.apply($("apps-user"), data.users.map(function (item) { return new Option(item.name, item.id); }));
      if (data.settings.headscaleUserId) $("apps-user").value = data.settings.headscaleUserId;
      $("apps-domains").value = data.settings.domains.join("\n");$("apps-resolver").value = data.settings.resolver;
    }
    changed();
  }
  async function load(force) {
    try {
      var data = await ui.api("/api/v1/package/apps");
      // Rebuilding a list would close the menu someone is using.
      var active = document.activeElement;
      if (force || JSON.stringify(data) !== shown && !pending && !(active && active.matches(".pkg-access-row select"))) show(data);
    } catch (error) {
      if (error.name === "AbortError") return;
      if (!state || force) $("apps-status").textContent = t("App access unavailable: {reason}", {reason: error.message});
    }
  }
  function confirm(enabled) {
    var saved = null, values = setup(enabled), fresh = enabled && !state.settings.enabled, count = state.devices.filter(function (item) { return item.access; }).length;
    if (!enabled) values.domains = state.settings.domains;
    var text = !enabled ? t("Every device returns to its usual path. Your choices are kept. Headscale restarts, usually within a few seconds.") :
      (fresh ? ui.n(count, "{count} device will have access.", "{count} devices will have access.") + " " : "") + t("If the list of apps changed, Headscale restarts once or twice, usually within a few seconds each time. If something fails, the previous settings come back.");
    ui.message("");pending += 1;
    var dialog = ui.formDialog(!enabled ? t("Turn off app access?") : fresh ? t("Turn on app access?") : t("Save app access?"), text, [], !enabled ? t("Turn off") : fresh ? t("Turn on") : t("Save"), async function () {
      saved = await ui.api("/api/v1/package/apps", {method: "PUT", body: values});
      $("apps-domains").value = state.settings.domains.join("\n");$("apps-resolver").value = state.settings.resolver;$("apps-user").value = state.settings.headscaleUserId;
      show(saved);
    }, false, t("Connecting the node, then restarting Headscale. This can take a minute; keep this page open."));
    if (!dialog) { pending -= 1;return; }
    if (fresh) {
      var list = ui.element("ul", "pkg-access-effects");list.append.apply(list, items(effects(state)));dialog.querySelector("form > p").after(list);
    }
    dialog.addEventListener("close", function () {
      pending -= 1;
      if (!saved) return;
      ui.message((!enabled ? t("App access is off.") : t("App access is on.")) + (saved.layoutKept === false ? " " + t("config.yaml was rewritten without its comments; the previous file still has them.") : ""));
    });
  }
  $("apps-form").addEventListener("submit", function (event) { event.preventDefault();if (state) confirm(true); });
  $("apps-off").addEventListener("click", function () { confirm(false); });
  ["apps-domains", "apps-resolver", "apps-user"].forEach(function (id) { $(id).addEventListener("input", changed); });
  page.guard(dirty);page.every(function () { if (!pending) load(false); }, 5000);
  return load(true);
});
