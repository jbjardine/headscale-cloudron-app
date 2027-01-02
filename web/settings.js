window.HeadscalePackage.register("settings", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t;
  $("login-server").value = "";$("login-server").placeholder = t("Loading…");ui.themeSelect($("theme"));
  ui.languageSelect($("language"));
  async function connection() {
    $("test-connection").disabled = true;$("server-status").textContent = t("Checking connection…");
    try {
      await ui.api("/api/v1/user");$("server-status").replaceChildren(ui.element("span", "pkg-badge pkg-badge-active", t("Connected")), document.createTextNode(t("Headscale is responding.")));
      $("connection-checked").textContent = t("Last checked: {date}", {date: ui.date(new Date().toISOString())});ui.message("");
    } catch (error) { $("server-status").textContent = t("Connection unavailable");ui.message(error.message, true); }
    finally { $("test-connection").disabled = false; }
  }
  $("test-connection").addEventListener("click", connection);
  var versions = ui.packageInfo().then(function (data) {
    $("versions").replaceChildren();[[t("App package"), data.version], ["Headscale", data.headscaleVersion], [t("Upstream UI"), data.upstreamUiVersion]].forEach(function (entry) {
      $("versions").append(ui.element("dt", "", entry[0]), ui.element("dd", "", entry[1] || t("Unknown")));
    });
  }).catch(function (error) { $("versions").textContent = t("Versions unavailable");ui.message(error.message, true); });
  var serverAddress = ui.coordinationOrigin().then(function (value) { $("login-server").value = value; })
    .catch(function () { $("login-server").placeholder = t("Server address unavailable"); });
  // The console can run in a second app; ports, files and restarts belong to the main one.
  var mainApp = ui.packageInfo().then(function (info) {
    if (!info.consoleSeparated) return "";
    var name = info.coordinationOrigin ? t("your main Headscale app ({host})", {host: new URL(info.coordinationOrigin).host}) : t("your main Headscale app");
    $("main-app-note").textContent = t("This app only shows the console. For the port, the terminal, files and restarts mentioned below, use {app} in Cloudron.", {app: name});$("main-app-note").hidden = false;
    $("separate-text").textContent = t("This app is the console of {app}. You can put it behind the Cloudron VPN, or return to one app.", {app: name});
    return name;
  }).catch(function () { return ""; });
  var relay = null;
  function relayValues() {
    var enabled = $("relay-enabled").checked;
    // Fields that are hidden keep their saved value.
    return {revision: relay.revision, enabled: enabled, ipv4: enabled ? $("relay-ipv4").value.trim() : relay.ipv4, ipv6: enabled ? $("relay-ipv6").value.trim() : relay.ipv6,
      publicRelays: $("relay-public").checked, verifyClients: relay.verifyClients || (enabled && $("relay-verify").checked)};
  }
  function relayChanged() {
    var values = relayValues();
    $("relay-options").hidden = !values.enabled;
    $("relay-save").disabled = relay.running === relay.enabled && Object.keys(values).every(function (key) { return values[key] === relay[key]; });
  }
  function addressError(name, text) {
    var input = $("relay-" + name), note = $("relay-" + name + "-error");
    if (text) input.setAttribute("aria-invalid", "true"); else input.removeAttribute("aria-invalid");
    note.textContent = text || "";note.hidden = !text;
  }
  function relayResult(text, failed) {
    var node = $("relay-result");
    node.textContent = text;node.hidden = !text;node.classList.toggle("pkg-error", Boolean(failed));
    if (text) { node.focus({preventScroll: true});node.scrollIntoView({block: "center"}); }
  }
  var mainName = "", changedElsewhere = t("Nothing was saved: the configuration changed in the meantime. The current settings are shown now; make your change again.");
  // Cloudron owns the public port; the app only learns it when it starts.
  function showPort(data) {
    var port = data.stunPort, problem = $("relay-port-problem"), app = mainName || t("this app");
    $("relay-port").textContent = !port ? t("Off in Cloudron") : data.running ? t("UDP {port} · not tested", {port: port}) : "UDP " + port;
    $("relay-port-help").textContent = port ? t("Devices use this port to find a direct path to each other. It is set in Cloudron, under Location → Port bindings of {app}. Also allow UDP {port} in your hosting provider’s firewall: Cloudron cannot open it there.", {app: app, port: port}) :
      t("The relay still works over HTTPS, but devices get no help from it to find a direct path. To turn the port on, enable “DERP STUN Port” in Cloudron, under Location → Port bindings of {app}. Cloudron then restarts that app.", {app: app});
    problem.hidden = !data.stunUnreached;
    problem.textContent = data.stunUnreached ? t("This port gets no answer: Cloudron forwards it to port 3478, but Headscale is set to listen on {address}. In config.yaml, set derp.server.stun_listen_addr to \"0.0.0.0:3478\", then restart {app}.", {address: data.stunUnreached, app: mainName || t("the app")}) : "";
    $("relay-check").hidden = !data.running;$("relay-command").textContent = "tailscale debug derp " + data.regionId;
    page.root.querySelectorAll(".relay-port-answer").forEach(function (node) { node.hidden = !port; });$("relay-check-off").hidden = Boolean(port);
  }
  function showRelay(data) {
    var badge = ui.element("span", "pkg-badge"), text;
    if (data.editable === false) {
      $("relay-more").hidden = true;badge.textContent = t("Managed by hand");
      $("relay-status").replaceChildren(badge, document.createTextNode(ui.serverText(data.reason)));return;
    }
    relay = data;$("relay-form").hidden = false;$("relay-more").hidden = false;
    // What needs attention is never folded away.
    if (data.stunUnreached || data.running && !data.verifyClients) $("relay-more").open = true;
    if (data.running === null) { badge.textContent = t("Unknown");text = t("Headscale did not report the relay state."); }
    else if (data.running !== data.enabled) { badge.textContent = data.running ? t("On") : t("Off");text = t("The saved setting is not active yet. Save again to restart Headscale."); }
    else if (data.running) {
      badge.textContent = t("On");text = [t("The relay runs on this server."),
        data.publicRelays ? t("Devices can also use Tailscale’s public relays.") : data.otherMaps ? t("Devices can also use your other configured relays.") : t("It is the only relay your devices can use."),
        data.stunUnreached ? t("Its STUN port gets no answer.") : data.stunPort ? "" : t("Its STUN port is off in Cloudron.")].filter(Boolean).join(" ");
    }
    else { badge.textContent = t("Off");text = data.publicRelays ? t("Devices use Tailscale’s public relays.") : t("Devices use your other configured relays."); }
    if (data.running) badge.className += " pkg-badge-active";
    $("relay-status").replaceChildren(badge, document.createTextNode(text));
    $("relay-enabled").checked = data.enabled;$("relay-ipv4").value = data.ipv4;$("relay-ipv6").value = data.ipv6;$("relay-public").checked = data.publicRelays;
    // A running open relay may be deliberate; one that is being turned on starts closed.
    $("relay-access").hidden = data.verifyClients;$("relay-verify").checked = data.verifyClients || !data.enabled;
    addressError("ipv4");addressError("ipv6");
    showPort(data);
    $("relay-other").hidden = !data.otherMaps;$("relay-other").textContent = ui.n(data.otherMaps, "Your other relay map stays as configured.", "Your {count} other relay maps stay as configured.");
    relayChanged();
  }
  async function loadRelay() {
    mainName = await mainApp;
    try { showRelay(await ui.api("/api/v1/package/relay")); }
    catch (error) { $("relay-more").hidden = true;$("relay-status").textContent = t("Relay settings unavailable: {reason}", {reason: error.message}); }
  }
  ["relay-enabled", "relay-ipv4", "relay-ipv6", "relay-public", "relay-verify"].forEach(function (id) { $(id).addEventListener("input", relayChanged); });
  ["ipv4", "ipv6"].forEach(function (name) { $("relay-" + name).addEventListener("input", function () { addressError(name); }); });
  $("relay-copy").addEventListener("click", function () { ui.copy($("relay-command").textContent, $("relay-copy")); });
  var checking = false;
  $("relay-form").addEventListener("submit", async function (event) {
    event.preventDefault();
    if (checking) return;
    checking = true;relayResult("");
    var values = relayValues(), alone = values.enabled && !values.publicRelays && !relay.otherMaps;
    try {
      var errors = (await ui.api("/api/v1/package/relay", {method: "POST", body: {ipv4: values.ipv4, ipv6: values.ipv6}})).errors;
      ["ipv4", "ipv6"].forEach(function (name) { addressError(name, ui.serverText(errors[name])); });
      if (errors.ipv4 || errors.ipv6) { $(errors.ipv4 ? "relay-ipv4" : "relay-ipv6").focus();return; }
    } catch (error) { relayResult(error.message, true);return; }
    finally { checking = false; }
    var effects = "";
    if (alone) effects = t("This server becomes the only relay: devices that cannot connect directly lose contact whenever it is down.") + " ";
    else if (!values.enabled && relay.enabled) effects = (values.publicRelays ? t("Devices connected through this relay lose that path and switch to Tailscale’s public relays.") :
      t("Devices connected through this relay lose that path and switch to your other configured relays.")) + " ";
    var saved = null, conflict = false;
    var dialog = ui.formDialog(t("Restart Headscale?"), effects + t("Headscale restarts to apply the relay settings, usually within a few seconds. If it does not start, the previous settings are put back, which can take a minute more."), [], t("Save and restart"), async function () {
      try {
        saved = await ui.api("/api/v1/package/relay", {method: "PUT", body: values});
        showRelay(saved);
        await loadIpVersions();  // Both cards depend on config.yaml.
      } catch (error) {
        if (error.status !== 409) throw error;
        conflict = true;await loadRelay();
      }
    }, false, t("Checking the settings, then restarting Headscale. Keep this page open."));
    // After the dialog has given the focus back.
    if (dialog) dialog.addEventListener("close", function () {
      if (conflict) relayResult(changedElsewhere, true);
      if (saved) relayResult(t("Relay settings saved. Headscale restarted.") + (saved.layoutKept === false ? " " + t("config.yaml was rewritten without its comments; the previous file still has them.") : ""));
    });
  });
  // IPv6 for the whole network.
  var ipVersions = null;
  function ipResult(text, failed) {
    var node = $("ipv-result");
    node.textContent = text;node.hidden = !text;node.classList.toggle("pkg-error", Boolean(failed));
    if (text) { node.focus({preventScroll: true});node.scrollIntoView({block: "center"}); }
  }
  function fillList(root, title, items) {
    root.hidden = !items.length;root.firstElementChild.textContent = title;
    root.querySelector("ul").replaceChildren.apply(root.querySelector("ul"), items.map(function (item) { return ui.element("li", "", ui.serverText(item)); }));
  }
  function showIpVersions(data) {
    var badge = ui.element("span", "pkg-badge"), text;
    ipVersions = data;$("ipv-form").hidden = data.editable === false;
    if (data.editable === false) {
      badge.textContent = t("Unavailable");$("ipv-status").replaceChildren(badge, document.createTextNode(ui.serverText(data.reason)));return;
    }
    badge.textContent = data.ipv6 ? t("IPv4 and IPv6") : t("IPv4 only");
    if (data.ipv6) text = t("Devices can use both addresses.");
    else if (data.leftover) text = ui.n(data.leftover, "{count} device still has an IPv6 address, because the range was removed by hand.", "{count} devices still have an IPv6 address, because the range was removed by hand.");
    else text = t("Devices have one address each.") + (data.saved && data.saved.devices ? " " + ui.n(data.saved.devices, "Their former IPv6 addresses are saved, for {count} device.", "Their former IPv6 addresses are saved, for {count} devices.") : "");
    $("ipv-status").replaceChildren(badge, document.createTextNode((data.notice ? ui.serverText(data.notice) + " " : "") + text));
    fillList($("ipv-blocking"), data.ipv6 ? t("Before you can turn IPv6 off, correct the following. These would stop working:") : t("Before you can turn IPv6 on, remove these addresses from your rules:"), data.blocking);
    fillList($("ipv-mentions"), ui.n(data.mentions.length, "{count} setting names an IPv6 address", "{count} settings name an IPv6 address"), data.mentions);
    $("ipv-change").textContent = data.ipv6 ? t("Use IPv4 only") : t("Turn IPv6 back on");$("ipv-change").disabled = data.blocking.length > 0;
  }
  async function loadIpVersions() {
    try { showIpVersions(await ui.api("/api/v1/package/ip-versions")); }
    catch (error) { $("ipv-form").hidden = true;$("ipv-status").textContent = t("IP versions unavailable: {reason}", {reason: error.message}); }
  }
  $("ipv-change").addEventListener("click", function () {
    var off = ipVersions.ipv6, devices = ipVersions.devices, saved = null, conflict = false, effects = off ? [
      devices ? ui.n(devices, "Your device keeps its IPv4 address and loses its IPv6 address.", "Your {count} devices keep their IPv4 addresses and lose their IPv6 addresses.") : t("New devices get an IPv4 address only."),
      t("Anything that uses an IPv6 address of your private network stops working: bookmarks, scripts, IPv6 routes."),
      t("config.yaml, the database and the IPv6 address of each device are saved first, so you can turn IPv6 back on with the same addresses.")
    ] : [
      ipVersions.saved && ipVersions.saved.devices ? t("Each device gets its former IPv6 address back.") : t("Each device gets an IPv6 address."),
      t("Devices added since then get a free address that no rule names."),
      t("config.yaml and the database are saved first.")
    ];
    if (devices) effects.push(t("Not tested: exit nodes, Windows, Mac and phones, and devices that are offline during the change. Check those afterwards."));
    ipResult("");
    var dialog = ui.formDialog(off ? t("Use IPv4 only?") : t("Turn IPv6 back on?"), t("Headscale stops for a few seconds. If the result is not as expected, the previous setting and addresses come back."), [], off ? t("Use IPv4 only") : t("Turn IPv6 on"), async function () {
      try { saved = await ui.api("/api/v1/package/ip-versions", {method: "PUT", body: {revision: ipVersions.revision, ipv6: !off}});showIpVersions(saved);await refreshRevision(); }
      catch (error) {
        conflict = error.status === 409;await loadIpVersions();
        if (!conflict || ipVersions.blocking && ipVersions.blocking.length) { conflict = false;throw error; }
      }
    }, false, t("Saving the addresses, then restarting Headscale. Keep this page open."));
    if (!dialog) return;
    var list = ui.element("ul", "pkg-ipv-effects");effects.forEach(function (item) { list.append(ui.element("li", "", item)); });
    dialog.querySelector("form > p").after(list);
    dialog.addEventListener("close", function () {
      if (conflict) ipResult(changedElsewhere, true);
      if (saved) ipResult(off ? t("IPv6 is off. Every device kept its IPv4 address.") : t("IPv6 is on. Every address was checked."));
    });
  });
  // An IP version change rewrites config.yaml: keep what is typed in the relay form.
  async function refreshRevision() {
    if (!relay) return;
    try { relay.revision = (await ui.api("/api/v1/package/relay")).revision; }
    catch (_) { /* The next save asks to start again. */ }
  }
  return Promise.all([versions, serverAddress, connection(), loadRelay(), loadIpVersions()]);
});
