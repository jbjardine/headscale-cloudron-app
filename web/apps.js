window.HeadscalePackage.register("apps", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t, state = null, apps = [], shown = "", pending = 0;
  var opened;
  try { opened = new Set(JSON.parse(ui.stored("headscale-package-opened-app-users", "[]"))); } catch (_) { opened = new Set(); }
  // The state itself stays in English: the page compares it.
  var stateNames = {disabled: t("Off"), connecting: t("Connecting"), running: t("On"), error: t("Error")};
  var hostName = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/;
  function setup(enabled) { return {enabled: enabled, headscaleUserId: $("apps-user").value, domains: apps, resolver: $("apps-resolver").value.trim()}; }
  function dirty() {
    if (!state) return false;
    var saved = state.settings, now = setup(saved.enabled);
    return now.domains.join("\n") !== saved.domains.join("\n") || now.resolver !== saved.resolver || Boolean(saved.headscaleUserId) && now.headscaleUserId !== saved.headscaleUserId;
  }
  function changed() {
    var on = Boolean(state) && state.settings.enabled;
    $("apps-switch").checked = on;$("apps-switch").disabled = !state || !on && !state.available;
    $("apps-unsaved").hidden = !on || !dirty() && !state.problem;$("apps-save").disabled = !state || !state.available;$("apps-cancel").hidden = !dirty();
  }
  function wrong(text) {
    $("apps-domain-error").textContent = text;$("apps-domain-error").hidden = !text;$("apps-domain").setAttribute("aria-invalid", String(Boolean(text)));
    if (text) $("apps-domain").focus();
    return !text;
  }
  function list() {
    $("apps-domains").replaceChildren.apply($("apps-domains"), apps.map(function (name) {
      var node = ui.element("div", "pkg-entry pkg-access-app"), remove = ui.element("button", "pkg-access-remove", "×");
      remove.type = "button";remove.setAttribute("aria-label", t("Remove {name}", {name: name}));remove.title = t("Remove");
      remove.addEventListener("click", function () {
        var index = apps.indexOf(name);apps = apps.filter(function (entry) { return entry !== name; });list();
        ($("apps-domains").querySelectorAll("button")[Math.min(index, apps.length - 1)] || $("apps-domain")).focus();
      });
      node.append(ui.element("span", "pkg-entry-name", name), remove);return node;
    }));
    changed();
  }
  // Several addresses can be pasted at once; what is not an address stays in the field.
  function add() {
    var left = [];
    $("apps-domain").value.split(/[\s,;]+/).filter(Boolean).forEach(function (text) {
      var name = text.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/:?#].*$/, "").replace(/\.+$/, "");
      if (!hostName.test(name) || name.length > 253) left.push(text);else if (!apps.includes(name)) apps = apps.concat(name);
    });
    $("apps-domain").value = left.join(" ");list();
    return wrong(left.length ? t("“{name}” is not an app address. Enter it like cloud.example.com", {name: left[0]}) : "");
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
    var node = ui.element("div", "pkg-entry pkg-access-row");node.setAttribute("data-" + (kind === "device" ? "node" : kind) + "-id", item.id);
    node.append(label(item, detail), toggle(kind, item, on));return node;
  }
  function device(item) {
    var node = ui.element("div", "pkg-entry pkg-access-row pkg-access-device"), choices = ui.element("div", "pkg-access-choice");node.setAttribute("data-node-id", item.id);
    var access = ui.element("span", "pkg-access-state" + (item.waiting ? " pkg-access-waiting" : ""), item.access ? t("Access") : item.waiting ? t("Waiting for your choice") : t("No access"));
    choices.setAttribute("role", "group");choices.setAttribute("aria-label", item.name);
    // Buttons, not radios: with the arrow keys, going from Auto to Block would give access on the way.
    [["auto", t("Auto"), t("Follows the user and its groups")], ["allow", t("Allow"), t("Always allows this device")], ["deny", t("Block"), t("Always blocks this device")]].forEach(function (entry) {
      var button = ui.element("button", "pkg-access-" + entry[0], entry[1]);button.type = "button";button.title = entry[2];button.setAttribute("aria-pressed", String(item.choice === entry[0]));
      button.addEventListener("click", function () { if (item.choice !== entry[0]) choose("device", item.id, entry[0], Array.from(choices.children)); });choices.appendChild(button);
    });
    node.append(ui.element("span", "pkg-state-dot" + (item.access ? " pkg-state-dot-online" : item.waiting ? " pkg-access-dot-waiting" : "")), ui.element("span", "pkg-entry-name", item.name), access, choices);return node;
  }
  // The switch stays beside the button that opens the devices: one control cannot hold another.
  function user(item, devices, listed, found) {
    var node = ui.element("div", "pkg-device-group pkg-access-user"), head = ui.element("div", "pkg-access-row"), count = devices.filter(function (entry) { return entry.access; }).length;
    var waiting = devices.filter(function (entry) { return entry.waiting; }).length;
    var detail = ui.element("span", "pkg-entry-meta", devices.length ? t("{count} of {total} with access", {count: count, total: devices.length}) : t("No devices"));
    if (!item.on && devices.some(function (entry) { return entry.inherited; })) detail.append(" · " + t("through a group"));
    node.setAttribute("data-user-id", item.id);node.appendChild(head);
    var name = ui.element("span", "pkg-entry-name", item.name);
    if (waiting) name.append(ui.element("span", "pkg-badge pkg-access-badge", t("{count} waiting", {count: waiting})));
    if (devices.length) {
      var button = ui.element("button", "pkg-access-open"), inside = ui.element("div", "pkg-access-devices"), open = found || opened.has(item.id);
      detail.id = "access-of-user-" + item.id;button.type = "button";button.setAttribute("aria-label", t("Devices of {name}", {name: item.name}));button.setAttribute("aria-describedby", detail.id);
      var set = function (value) { button.setAttribute("aria-expanded", String(value));inside.hidden = !value; };
      button.addEventListener("click", function () {
        var value = inside.hidden;set(value);
        if (!found) { if (value) opened.add(item.id);else opened.delete(item.id);remember(); }
      });
      inside.append.apply(inside, listed.map(device));button.append(name, detail);head.appendChild(button);node.appendChild(inside);set(open);
    } else { var alone = ui.element("div", "pkg-access-open pkg-access-alone");alone.append(name, detail);head.appendChild(alone); }
    head.appendChild(toggle("user", item, item.on));return node;
  }
  function byName(a, b) { return a.name.localeCompare(b.name, undefined, {numeric: true}); }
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
    data.users.sort(byName);data.devices.sort(byName);data.groups.sort(byName);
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
    fill("groups", groups, query || data.groupsReadable ? "" : t("The groups of the access policy cannot be read here."));
    fill("others", rest, "");
    $("apps-none").hidden = !query || users.length + groups.length + rest.length > 0;
    $("apps-expand").hidden = Boolean(query) || data.devices.length === others.length;remember();
  }
  function limits(data) {
    var list = [
      t("The Cloudron VPN keeps working: this is a second way in, for these apps only. Web browsing does not go through it."),
      t("One access for all your “Require VPN” apps: a device with access could, by cheating, reach one that is not listed. The login of each app stays the second lock."),
      t("While this Headscale app is stopped, connected devices cannot find these apps. Disconnecting Headscale on a device brings back its usual path.")
    ];
    if (data.ruleNeeded) list.push(t("Your access rules keep devices from asking the node. The rule “Cloudron apps access” will be added: it opens only this node, which then checks each device."));
    return list;
  }
  function help(data) {
    return [
      t("An allowed device still shows “VPN required”? Turn on “Use Tailscale DNS settings” in its Tailscale app. Turn off the secure DNS provider chosen in its browser and, on Apple devices, iCloud Private Relay."),
      t("A user or group gives access to the devices it has at that moment. A device added later waits for your choice."),
      t("Auto follows the user and its groups. Allow and Block apply to that device whatever they say.")
    ].concat(limits(data), t("In the logs of Cloudron and of the apps, these visits come from the address of this app, not of the device."));
  }
  function items(texts) { return texts.map(function (text) { return ui.element("li", "", text); }); }
  function show(data) {
    var first = !state, edited = !first && dirty();
    state = data;shown = JSON.stringify(data);
    var status = data.status, count = data.devices.filter(function (item) { return item.access; }).length;
    $("apps-state").textContent = stateNames[status.state] || t("Unknown");$("apps-dot").classList.toggle("pkg-state-dot-online", status.state === "running");
    $("apps-status").textContent = !data.settings.enabled ? t("Add your apps, then turn it on. The Cloudron VPN keeps working.") : status.state === "running" && !count ? t("Nobody has access yet. Choose users or devices below.") : status.state === "running" ? ui.n(count, "{count} device has access.", "{count} devices have access.") : ui.serverText(status.message);
    $("apps-problem").textContent = ui.serverText(data.problem);$("apps-problem").hidden = !data.problem;$("apps-who").hidden = !data.settings.enabled;
    people(data);
    $("apps-help").replaceChildren.apply($("apps-help"), items(help(data)));
    if (!edited) restore();
    changed();
  }
  function restore() {
    var data = state;
      $("apps-user").replaceChildren.apply($("apps-user"), data.users.map(function (item) { return new Option(item.name, item.id); }));
      if (data.settings.headscaleUserId) $("apps-user").value = data.settings.headscaleUserId;
      $("apps-resolver").value = data.settings.resolver;apps = data.settings.domains.slice();list();
  }
  async function load(force) {
    try {
      var data = await ui.api("/api/v1/package/apps");
      if (force || JSON.stringify(data) !== shown && !pending) show(data);
    } catch (error) {
      if (error.name === "AbortError") return;
      if (!state || force) $("apps-state").textContent = t("Error"), $("apps-status").textContent = t("App access unavailable: {reason}", {reason: error.message});
    }
  }
  function confirm(enabled) {
    var saved = null, values = setup(enabled), fresh = enabled && !state.settings.enabled, count = state.devices.filter(function (item) { return item.access; }).length;
    if (!enabled) values.domains = state.settings.domains;
    var text = !enabled ? t("Every device returns to its usual path. Your choices are kept. Headscale restarts, usually within a few seconds.") :
      fresh ? (count ? ui.n(count, "{count} device will have access.", "{count} devices will have access.") : t("Nobody has access yet: you choose right after.")) + " " + t("Headscale restarts once or twice, usually within a few seconds each time. If something fails, the previous settings come back.") :
      t("If the list of apps changed, Headscale restarts once or twice, usually within a few seconds each time. If something fails, the previous settings come back.");
    ui.message("");pending += 1;
    var dialog = ui.formDialog(!enabled ? t("Turn off app access?") : fresh ? t("Turn on app access?") : t("Save app access?"), text, [], !enabled ? t("Turn off") : fresh ? t("Turn on") : t("Save"), async function () {
      saved = await ui.api("/api/v1/package/apps", {method: "PUT", body: values});
      state = null;show(saved);
    }, false, t("Connecting the node, then restarting Headscale. This can take a minute; keep this page open."));
    if (!dialog) { pending -= 1;return; }
    if (fresh) {
      var texts = ui.element("ul", "pkg-access-effects");texts.append.apply(texts, items(limits(state)));dialog.querySelector("form > p").after(texts);
    }
    dialog.addEventListener("close", function () {
      pending -= 1;
      if (!saved) return;
      ui.message((!enabled ? t("App access is off.") : t("App access is on.")) + (saved.layoutKept === false ? " " + t("config.yaml was rewritten without its comments; the previous file still has them.") : ""));
    });
  }
  function turnOn() { if (apps.length) confirm(true);else wrong(t("Add at least one app address")); }
  $("apps-search").addEventListener("input", function () { if (state) people(state); });
  $("apps-expand").addEventListener("click", function () {
    var open = !opened.size;opened.clear();
    if (open) state.devices.forEach(function (item) { if (item.userId) opened.add(item.userId); });
    people(state);
  });
  $("apps-form").addEventListener("submit", function (event) { event.preventDefault();if (state) add(); });
  $("apps-domain").addEventListener("input", function () { wrong(""); });
  // A one-line field would join the pasted lines.
  $("apps-domain").addEventListener("paste", function (event) {
    var text = event.clipboardData.getData("text");
    if (!/[\r\n]/.test(text.trim())) return;
    event.preventDefault();$("apps-domain").setRangeText(text.trim().replace(/\s+/g, " "), $("apps-domain").selectionStart, $("apps-domain").selectionEnd, "end");
  });
  // The switch moves once the change is confirmed and done.
  $("apps-switch").addEventListener("click", function (event) {
    event.preventDefault();
    if (state.settings.enabled) confirm(false);
    else if (add()) turnOn();
  });
  $("apps-save").addEventListener("click", function () { if (add()) turnOn(); });
  $("apps-cancel").addEventListener("click", function () { $("apps-domain").value = "";wrong("");restore();$("apps-domain").focus(); });
  ["apps-resolver", "apps-user"].forEach(function (id) { $(id).addEventListener("input", changed); });
  page.guard(dirty);page.every(function () { if (!pending) load(false); }, 5000);
  return load(true);
});
