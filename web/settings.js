window.HeadscalePackage.register("settings", function (ui, page) {
  "use strict";
  var $ = page.id;
  $("login-server").value = "";$("login-server").placeholder = "Loading…";$("theme").value = ui.stored("headscale-package-theme", "light");
  $("theme").addEventListener("change", function () { ui.theme($("theme").value); });
  async function connection() {
    $("test-connection").disabled = true;$("server-status").textContent = "Checking connection…";
    try {
      await ui.api("/api/v1/user");$("server-status").replaceChildren(ui.element("span", "pkg-badge pkg-badge-active", "Connected"), document.createTextNode("Headscale is responding."));
      $("connection-checked").textContent = "Last checked: " + ui.date(new Date().toISOString());ui.message("");
    } catch (error) { $("server-status").textContent = "Connection unavailable";ui.message(error.message, true); }
    finally { $("test-connection").disabled = false; }
  }
  $("test-connection").addEventListener("click", connection);
  var versions = ui.packageInfo().then(function (data) {
    $("versions").replaceChildren();[["App package", data.version], ["Headscale", data.headscaleVersion], ["Upstream UI", data.upstreamUiVersion]].forEach(function (entry) {
      $("versions").append(ui.element("dt", "", entry[0]), ui.element("dd", "", entry[1] || "Unknown"));
    });
  }).catch(function (error) { $("versions").textContent = "Versions unavailable";ui.message(error.message, true); });
  var serverAddress = ui.coordinationOrigin().then(function (value) { $("login-server").value = value; })
    .catch(function () { $("login-server").placeholder = "Server address unavailable"; });
  // The console can run in a second app; ports, files and restarts belong to the main one.
  var mainApp = ui.packageInfo().then(function (info) {
    if (!info.consoleSeparated) return "";
    var name = "your main Headscale app" + (info.coordinationOrigin ? " (" + new URL(info.coordinationOrigin).host + ")" : "");
    $("main-app-note").textContent = "This app only shows the console. For the port, the terminal, files and restarts mentioned below, use " + name + " in Cloudron.";$("main-app-note").hidden = false;
    $("separate-text").textContent = "This app is the console of " + name + ". You can put it behind the Cloudron VPN, or return to one app.";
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
  var mainName = "", changedElsewhere = "Nothing was saved: the configuration changed in the meantime. The current settings are shown now; make your change again.";
  // Cloudron owns the public port; the app only learns it when it starts.
  function showPort(data) {
    var port = data.stunPort, problem = $("relay-port-problem"), where = "in Cloudron, under Location → Port bindings of " + (mainName || "this app");
    $("relay-port").textContent = port ? "UDP " + port + (data.running ? " · not tested" : "") : "Off in Cloudron";
    $("relay-port-help").textContent = port ? "Devices use this port to find a direct path to each other. It is set " + where + ". Also allow UDP " + port + " in your hosting provider’s firewall: Cloudron cannot open it there." :
      "The relay still works over HTTPS, but devices get no help from it to find a direct path. To turn the port on, enable “DERP STUN Port” " + where + ". Cloudron then restarts that app.";
    problem.hidden = !data.stunUnreached;
    problem.textContent = data.stunUnreached ? "This port gets no answer: Cloudron forwards it to port 3478, but Headscale is set to listen on " + data.stunUnreached + ". In config.yaml, set derp.server.stun_listen_addr to \"0.0.0.0:3478\", then restart " + (mainName || "the app") + "." : "";
    $("relay-check").hidden = !data.running;$("relay-command").textContent = "tailscale debug derp " + data.regionId;
    page.root.querySelectorAll(".relay-port-answer").forEach(function (node) { node.hidden = !port; });$("relay-check-off").hidden = Boolean(port);
  }
  function showRelay(data) {
    var badge = ui.element("span", "pkg-badge"), text;
    if (data.editable === false) {
      $("relay-form").hidden = true;badge.textContent = "Managed by hand";
      $("relay-status").replaceChildren(badge, document.createTextNode(data.reason));return;
    }
    relay = data;$("relay-form").hidden = false;
    if (data.running === null) { badge.textContent = "Unknown";text = "Headscale did not report the relay state."; }
    else if (data.running !== data.enabled) { badge.textContent = data.running ? "On" : "Off";text = "The saved setting is not active yet. Save again to restart Headscale."; }
    else if (data.running) {
      badge.textContent = "On";text = "The relay runs on this server. " + (data.publicRelays ? "Devices can also use Tailscale’s public relays." : data.otherMaps ? "Devices can also use your other configured relays." : "It is the only relay your devices can use.") +
        (data.stunUnreached ? " Its STUN port gets no answer." : data.stunPort ? "" : " Its STUN port is off in Cloudron.");
    }
    else { badge.textContent = "Off";text = data.publicRelays ? "Devices use Tailscale’s public relays." : "Devices use your other configured relays."; }
    if (data.running) badge.className += " pkg-badge-active";
    $("relay-status").replaceChildren(badge, document.createTextNode(text));
    $("relay-enabled").checked = data.enabled;$("relay-ipv4").value = data.ipv4;$("relay-ipv6").value = data.ipv6;$("relay-public").checked = data.publicRelays;
    // A running open relay may be deliberate; one that is being turned on starts closed.
    $("relay-access").hidden = data.verifyClients;$("relay-verify").checked = data.verifyClients || !data.enabled;
    addressError("ipv4");addressError("ipv6");
    showPort(data);
    $("relay-other").hidden = !data.otherMaps;$("relay-other").textContent = "Your " + (data.otherMaps === 1 ? "other relay map stays" : data.otherMaps + " other relay maps stay") + " as configured.";
    relayChanged();
  }
  async function loadRelay() {
    mainName = await mainApp;
    try { showRelay(await ui.api("/api/v1/package/relay")); }
    catch (error) { $("relay-form").hidden = true;$("relay-status").textContent = "Relay settings unavailable: " + error.message; }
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
      ["ipv4", "ipv6"].forEach(function (name) { addressError(name, errors[name]); });
      if (errors.ipv4 || errors.ipv6) { $(errors.ipv4 ? "relay-ipv4" : "relay-ipv6").focus();return; }
    } catch (error) { relayResult(error.message, true);return; }
    finally { checking = false; }
    var effects = "";
    if (alone) effects = "This server becomes the only relay: devices that cannot connect directly lose contact whenever it is down. ";
    else if (!values.enabled && relay.enabled) effects = "Devices connected through this relay lose that path and switch to " + (values.publicRelays ? "Tailscale’s public relays" : "your other configured relays") + ". ";
    var saved = null, conflict = false;
    var dialog = ui.formDialog("Restart Headscale?", effects + "Headscale restarts to apply the relay settings, usually within a few seconds. If it does not start, the previous settings are put back, which can take a minute more.", [], "Save and restart", async function () {
      try {
        saved = await ui.api("/api/v1/package/relay", {method: "PUT", body: values});
        showRelay(saved);
        await loadIpVersions();  // Both cards depend on config.yaml.
      } catch (error) {
        if (error.status !== 409) throw error;
        conflict = true;await loadRelay();
      }
    }, false, "Checking the settings, then restarting Headscale. Keep this page open.");
    // After the dialog has given the focus back.
    if (dialog) dialog.addEventListener("close", function () {
      if (conflict) relayResult(changedElsewhere, true);
      if (saved) relayResult("Relay settings saved. Headscale restarted." + (saved.layoutKept === false ? " config.yaml was rewritten without its comments; the previous file still has them." : ""));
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
    root.querySelector("ul").replaceChildren.apply(root.querySelector("ul"), items.map(function (item) { return ui.element("li", "", item); }));
  }
  function showIpVersions(data) {
    var badge = ui.element("span", "pkg-badge"), text;
    ipVersions = data;$("ipv-form").hidden = data.editable === false;
    if (data.editable === false) {
      badge.textContent = "Unavailable";$("ipv-status").replaceChildren(badge, document.createTextNode(data.reason));return;
    }
    badge.textContent = data.ipv6 ? "IPv4 and IPv6" : "IPv4 only";
    if (data.ipv6) text = "Devices can use both addresses.";
    else if (data.leftover) text = data.leftover + (data.leftover === 1 ? " device still has" : " devices still have") + " an IPv6 address, because the range was removed by hand.";
    else text = "Devices have one address each." + (data.saved && data.saved.devices ? " Their former IPv6 addresses are saved, for " + data.saved.devices + (data.saved.devices === 1 ? " device." : " devices.") : "");
    $("ipv-status").replaceChildren(badge, document.createTextNode((data.notice ? data.notice + " " : "") + text));
    fillList($("ipv-blocking"), data.ipv6 ? "Before you can turn IPv6 off, correct the following. These would stop working:" : "Before you can turn IPv6 on, remove these addresses from your rules:", data.blocking);
    fillList($("ipv-mentions"), data.mentions.length + (data.mentions.length === 1 ? " setting names" : " settings name") + " an IPv6 address", data.mentions);
    $("ipv-change").textContent = data.ipv6 ? "Use IPv4 only" : "Turn IPv6 back on";$("ipv-change").disabled = data.blocking.length > 0;
  }
  async function loadIpVersions() {
    try { showIpVersions(await ui.api("/api/v1/package/ip-versions")); }
    catch (error) { $("ipv-form").hidden = true;$("ipv-status").textContent = "IP versions unavailable: " + error.message; }
  }
  $("ipv-change").addEventListener("click", function () {
    var off = ipVersions.ipv6, devices = ipVersions.devices, saved = null, conflict = false, effects = off ? [
      devices ? (devices === 1 ? "Your device keeps its IPv4 address and loses its IPv6 address." : "Your " + devices + " devices keep their IPv4 addresses and lose their IPv6 addresses.") : "New devices get an IPv4 address only.",
      "Anything that uses an IPv6 address of your private network stops working: bookmarks, scripts, IPv6 routes.",
      "config.yaml, the database and the IPv6 address of each device are saved first, so you can turn IPv6 back on with the same addresses."
    ] : [
      ipVersions.saved && ipVersions.saved.devices ? "Each device gets its former IPv6 address back." : "Each device gets an IPv6 address.",
      "Devices added since then get a free address that no rule names.",
      "config.yaml and the database are saved first."
    ];
    if (devices) effects.push("Not tested: exit nodes, Windows, Mac and phones, and devices that are offline during the change. Check those afterwards.");
    ipResult("");
    var dialog = ui.formDialog(off ? "Use IPv4 only?" : "Turn IPv6 back on?", "Headscale stops for a few seconds. If the result is not as expected, the previous setting and addresses come back.", [], off ? "Use IPv4 only" : "Turn IPv6 on", async function () {
      try { saved = await ui.api("/api/v1/package/ip-versions", {method: "PUT", body: {revision: ipVersions.revision, ipv6: !off}});showIpVersions(saved);await refreshRevision(); }
      catch (error) {
        conflict = error.status === 409;await loadIpVersions();
        if (!conflict || ipVersions.blocking && ipVersions.blocking.length) { conflict = false;throw error; }
      }
    }, false, "Saving the addresses, then restarting Headscale. Keep this page open.");
    if (!dialog) return;
    var list = ui.element("ul", "pkg-ipv-effects");effects.forEach(function (item) { list.append(ui.element("li", "", item)); });
    dialog.querySelector("form > p").after(list);
    dialog.addEventListener("close", function () {
      if (conflict) ipResult(changedElsewhere, true);
      if (saved) ipResult(off ? "IPv6 is off. Every device kept its IPv4 address." : "IPv6 is on. Every address was checked.");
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
