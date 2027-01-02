window.HeadscalePackage.register("apps", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t, state = null, shown = "", pending = 0;
  var opened;
  try { opened = new Set(JSON.parse(ui.stored("headscale-package-opened-app-users", "[]"))); } catch (_) { opened = new Set(); }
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
  async function choose(kind, id, access, controls) {
    controls.forEach(function (control) { control.disabled = true; });pending += 1;ui.message("");
    try { show(await ui.api("/api/v1/package/apps/access", {method: "PUT", body: {kind: kind, id: id, access: access}})); }
    catch (error) { ui.message(error.message, true);people(state);await load(true); }
    finally { pending -= 1; }
  }
  function label(item, detail) {
    var node = ui.element("span", "pkg-access-name");
    node.append(ui.element("span", "pkg-entry-name", item.name), typeof detail === "string" ? ui.element("span", "pkg-access-detail", detail) : detail);return node;
  }
  function toggle(kind, item, on, name) {
    var input = ui.element("input", "pkg-switch");
    input.type = "checkbox";input.setAttribute("role", "switch");input.checked = on;input.value = kind + ":" + item.id;input.setAttribute("aria-label", name || item.name);
    input.disabled = item.exists === false && !on;
    input.addEventListener("change", function () { choose(kind, item.id, input.checked ? "allow" : "auto", [input]); });
    return input;
  }
  function row(kind, item, on, detail) {
    var node = ui.element("div", "pkg-access-row");node.setAttribute("data-" + (kind === "device" ? "node" : kind) + "-id", item.id);
    node.append(label(item, detail), toggle(kind, item, on));return node;
  }
  function device(item) {
    var node = ui.element("div", "pkg-access-device"), choices = ui.element("div", "pkg-access-choice");node.setAttribute("data-node-id", item.id);
    var access = ui.element("span", "pkg-access-detail pkg-access-state" + (item.access ? " pkg-access-on" : item.waiting ? " pkg-access-waiting" : ""), item.access ? t("Access") : item.waiting ? t("Waiting for your choice") : t("No access"));
    choices.setAttribute("role", "group");choices.setAttribute("aria-label", item.name);
    // Buttons, not radios: with the arrow keys, going from Auto to Block would give access on the way.
    [["auto", t("Auto")], ["allow", t("Allow")], ["deny", t("Block")]].forEach(function (entry) {
      var button = ui.element("button", "pkg-access-" + entry[0], entry[1]);button.type = "button";button.setAttribute("aria-pressed", String(item.choice === entry[0]));
      button.addEventListener("click", function () { if (item.choice !== entry[0]) choose("device", item.id, entry[0], Array.from(choices.children)); });choices.appendChild(button);
    });
    node.append(label(item, access), choices);return node;
  }
  // The switch stays beside the button that opens the devices: one control cannot hold another.
  function user(item, devices, listed, found) {
    var node = ui.element("div", "pkg-access-user"), head = ui.element("div", "pkg-access-row"), count = devices.filter(function (entry) { return entry.access; }).length;
    var waiting = devices.filter(function (entry) { return entry.waiting; }).length, detail = ui.element("span", "pkg-access-detail", devices.length ? t("{count} of {total} with access", {count: count, total: devices.length}) : t("No devices"));
    if (!item.on && devices.some(function (entry) { return entry.inherited; })) detail.append(" · " + t("through a group"));
    node.setAttribute("data-user-id", item.id);node.appendChild(head);
    var name = label(item, detail);
    if (waiting) name.firstChild.append(ui.element("span", "pkg-badge pkg-access-badge", t("{count} waiting", {count: waiting})));
    if (devices.length) {
      var button = ui.element("button", "pkg-access-open"), list = ui.element("div", "pkg-access-devices"), open = found || opened.has(item.id);
      detail.id = "access-of-user-" + item.id;button.type = "button";button.setAttribute("aria-label", t("Devices of {name}", {name: item.name}));button.setAttribute("aria-describedby", detail.id);
      var set = function (value) { button.setAttribute("aria-expanded", String(value));list.hidden = !value; };
      button.addEventListener("click", function () {
        var value = list.hidden;set(value);
        if (!found) { if (value) opened.add(item.id);else opened.delete(item.id);remember(); }
      });
      list.append.apply(list, listed.map(device));button.appendChild(name);head.appendChild(button);node.appendChild(list);set(open);
    } else { name.classList.add("pkg-access-alone");head.appendChild(name); }
    head.appendChild(toggle("user", item, item.on));return node;
  }
  function plain(text) { return String(text).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase(); }
  function remember() {
    ui.remember("headscale-package-opened-app-users", JSON.stringify(Array.from(opened)));
    $("apps-expand").textContent = opened.size ? t("Collapse all") : t("Expand all");
  }
  function fill(name, items, empty) {
    $("apps-" + name + "-part").hidden = !items.length && !empty;
    $("apps-" + name).replaceChildren.apply($("apps-" + name), items.length || !empty ? items : [ui.element("p", "pkg-empty", empty)]);
  }
  function people(data) {
    var query = plain($("apps-search").value.trim()), owned = new Map(data.users.map(function (item) { return [item.id, []]; })), others = [];
    function match(text) { return plain(text).includes(query); }
    data.devices.forEach(function (item) { (owned.get(item.userId) || others).push(item); });
    opened.forEach(function (id) { if (!(owned.get(id) || []).length) opened.delete(id); });
    var users = data.users.map(function (item) {
      var devices = owned.get(item.id), whole = match(item.name), listed = whole ? devices : devices.filter(function (entry) { return match(entry.name); });
      return whole || listed.length ? user(item, devices, listed, !whole) : null;
    }).filter(Boolean);
    var groups = data.groups.filter(function (item) { return match(item.name); }).map(function (item) {
      return row("group", item, item.on, !item.exists ? t("This group is no longer in the access policy") : item.members.length ? item.members.join(", ") : t("No members"));
    });
    var rest = others.filter(function (item) { return match(item.name); }).map(function (item) {
      return row("device", item, item.access, item.tagged ? t("Tagged device") : t("No user"));
    });
    fill("users", users, query ? "" : t("No users yet."));
    fill("groups", groups, query ? "" : data.groupsReadable ? t("No groups in the access policy.") : t("The groups of the access policy cannot be read here."));
    fill("others", rest, "");
    $("apps-none").hidden = !query || users.length + groups.length + rest.length > 0;
    $("apps-expand").hidden = Boolean(query) || data.devices.length === others.length;remember();
  }
  function effects(data) {
    var list = [
      t("This does not replace the Cloudron VPN: it adds a second way in. Keep the VPN chosen in Cloudron and the devices that use it as they are. It only opens the apps: web browsing does not go through it."),
      t("Access is one badge for all your apps that require the VPN: a device with access could, by cheating, reach one that is not listed. The login of each app stays the second lock."),
      t("Open each app at its usual address. If an allowed device still gets “VPN required”, turn on “Use Tailscale DNS settings” in its Tailscale app and turn off the secure DNS provider chosen in its browser. On Apple devices, also try without iCloud Private Relay."),
      t("A device without access keeps its usual path, including from the IP addresses allowed in Cloudron."),
      t("While this Headscale app is stopped, connected devices cannot find the listed apps, whatever their access. Disconnecting Headscale on a device brings back its usual path."),
      t("In the logs of Cloudron and of the apps, these visits come from the address of this app, not of the device.")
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
    people(data);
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
      if (force || JSON.stringify(data) !== shown && !pending) show(data);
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
  $("apps-search").addEventListener("input", function () { if (state) people(state); });
  $("apps-expand").addEventListener("click", function () {
    var open = !opened.size;opened.clear();
    if (open) state.devices.forEach(function (item) { if (item.userId) opened.add(item.userId); });
    people(state);
  });
  $("apps-form").addEventListener("submit", function (event) { event.preventDefault();if (state) confirm(true); });
  $("apps-off").addEventListener("click", function () { confirm(false); });
  ["apps-domains", "apps-resolver", "apps-user"].forEach(function (id) { $(id).addEventListener("input", changed); });
  page.guard(dirty);page.every(function () { if (!pending) load(false); }, 5000);
  return load(true);
});
