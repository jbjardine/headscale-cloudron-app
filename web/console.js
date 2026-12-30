window.HeadscalePackage.register("console", function (ui, page) {
  "use strict";
  var $ = page.id, api = "/api/v1/package/console";
  var views = ["single", "approve", "connecting", "waiting", "confirm", "separated"];
  var query = page.url.searchParams;

  function show(name) {
    $("loading").hidden = true;
    views.forEach(function (view) { $("view-" + view).hidden = view !== name; });
  }
  function leave(url) { window.location.assign(url); }
  async function post(action, body, button) {
    if (button) button.disabled = true;
    ui.message("");
    try { return await ui.api(api + "/" + action, {method: "POST", body: body || {}}); }
    catch (error) { ui.message(error.message, true);throw error; }
    finally { if (button) button.disabled = false; }
  }
  // Reported by post(); the page stays usable.
  function ignore() {}

  function render(status) {
    page.root.querySelectorAll(".main-origin").forEach(function (node) { node.textContent = new URL(status.appOrigin).host; });
    if (status.state === "separated") show("separated");
    else if (status.state === "pending" && status.viaConsole) show("confirm");
    else if (status.state === "pending") { $("waiting-link").href = status.consoleOrigin + "/web/console.html";show("waiting"); }
    else show("single");
  }

  async function connect() {
    show("connecting");
    // The code works once. Drop it from the address bar and the history.
    var body = {app: query.get("app"), code: query.get("code"), state: query.get("state")};
    page.replaceUrl("/web/console.html");
    try { await post("complete", body); }
    catch (_) { $("connecting-text").textContent = "The console is not connected.";$("connecting-retry").hidden = false;return; }
    $("connecting-text").textContent = "Connected. This app is restarting as the console…";
    for (var attempt = 0; attempt < 40; attempt++) {
      await new Promise(function (resolve) { setTimeout(resolve, 1500); });
      try { if ((await ui.api(api)).viaConsole) { leave("/web/console.html");return; } }
      catch (_) { /* The app is restarting. */ }
    }
    $("connecting-text").textContent = "This is taking longer than expected. Reload this page in a moment.";
  }

  $("start-form").addEventListener("submit", function (event) {
    event.preventDefault();
    post("start", {coordinationOrigin: $("main-address").value}, $("start")).then(function (data) { leave(data.url); }, ignore);
  });
  $("approve").addEventListener("click", function () {
    post("authorize", {console: query.get("console"), state: query.get("state")}, $("approve")).then(function (data) { leave(data.url); }, ignore);
  });
  $("finish").addEventListener("click", function () { post("finish", {}, $("finish")).then(render, ignore); });
  page.root.querySelectorAll(".undo").forEach(function (button) {
    button.addEventListener("click", function () {
      ui.formDialog(button.textContent + "?", "The console will only be available on your main Headscale address, protected by Cloudron sign-in without the VPN.",
        [], button.textContent, async function () {
          var status = await ui.api(api + "/undo", {method: "POST", body: {}});
          if (status.viaConsole) leave(status.appOrigin + "/web/console.html");else render(status);
        }, true);
    });
  });

  return ui.api(api).then(async function (status) {
    if (query.get("code") && !status.viaConsole) { connect();return; }
    if (query.get("console") && status.state !== "separated") {
      var origin;
      try { origin = new URL(query.get("console")); } catch (_) { origin = null; }
      if (origin && origin.origin !== window.location.origin) { $("approve-origin").textContent = origin.origin;show("approve");return; }
    }
    render(status);
    if (status.state === "single") {
      var nodes = await ui.api("/api/v1/node");
      var used = Boolean((nodes.nodes || []).length);
      $("has-machines").hidden = !used;$("start-form").hidden = used;
    }
  }).catch(function (error) { $("loading").hidden = true;ui.message(error.message, true); });
});
