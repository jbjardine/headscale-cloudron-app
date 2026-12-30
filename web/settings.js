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
  function showRelay(data) {
    var badge = ui.element("span", "pkg-badge"), text;
    if (data.editable === false) {
      $("relay-form").hidden = true;badge.textContent = "Managed by hand";
      $("relay-status").replaceChildren(badge, document.createTextNode(data.reason));return;
    }
    relay = data;$("relay-form").hidden = false;
    if (data.running === null) { badge.textContent = "Unknown";text = "Headscale did not report the relay state."; }
    else if (data.running !== data.enabled) { badge.textContent = data.running ? "On" : "Off";text = "The saved setting is not active yet. Save again to restart Headscale."; }
    else if (data.running) { badge.textContent = "On";text = data.publicRelays ? "Devices can use this relay and Tailscale’s public relays." : data.otherMaps ? "Devices can use this relay and your other configured relays." : "This is the only relay your devices can use."; }
    else { badge.textContent = "Off";text = data.publicRelays ? "Devices use Tailscale’s public relays." : "Devices use your other configured relays."; }
    if (data.running) badge.className += " pkg-badge-active";
    $("relay-status").replaceChildren(badge, document.createTextNode(text));
    $("relay-enabled").checked = data.enabled;$("relay-ipv4").value = data.ipv4;$("relay-ipv6").value = data.ipv6;$("relay-public").checked = data.publicRelays;
    // A running open relay may be deliberate; one that is being turned on starts closed.
    $("relay-access").hidden = data.verifyClients;$("relay-verify").checked = data.verifyClients || !data.enabled;
    addressError("ipv4");addressError("ipv6");
    $("relay-stun").textContent = data.stunPort ? "Open UDP port " + data.stunPort + " in your server’s firewall. Devices use it to find a direct path (STUN). The app cannot check whether the port is reachable from the internet." :
      "The STUN port is disabled in Cloudron, so it is not offered to devices. The relay still works over HTTPS. To help devices find a direct path, enable the DERP STUN port in this app’s Cloudron settings.";
    $("relay-other").hidden = !data.otherMaps;$("relay-other").textContent = "Your " + (data.otherMaps === 1 ? "other relay map stays" : data.otherMaps + " other relay maps stay") + " as configured.";
    relayChanged();
  }
  async function loadRelay() {
    try { showRelay(await ui.api("/api/v1/package/relay")); }
    catch (error) { $("relay-form").hidden = true;$("relay-status").textContent = "Relay settings unavailable";ui.message(error.message, true); }
  }
  ["relay-enabled", "relay-ipv4", "relay-ipv6", "relay-public", "relay-verify"].forEach(function (id) { $(id).addEventListener("input", relayChanged); });
  ["ipv4", "ipv6"].forEach(function (name) { $("relay-" + name).addEventListener("input", function () { addressError(name); }); });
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
    var saved = null;
    var dialog = ui.formDialog("Restart Headscale?", effects + "Headscale restarts to apply the relay settings, usually within a few seconds. If it does not start, the previous settings are put back, which can take a minute more.", [], "Save and restart", async function () {
      try {
        saved = await ui.api("/api/v1/package/relay", {method: "PUT", body: values});
        showRelay(saved);
      } catch (error) {
        if (error.status === 409) loadRelay();
        throw error;
      }
    }, false, "Checking the settings, then restarting Headscale. Keep this page open.");
    // After the dialog has given the focus back.
    if (dialog) dialog.addEventListener("close", function () {
      if (saved) relayResult("Relay settings saved. Headscale restarted." + (saved.layoutKept === false ? " config.yaml was rewritten without its comments; the previous file still has them." : ""));
    });
  });
  return Promise.all([versions, serverAddress, connection(), loadRelay()]);
});
