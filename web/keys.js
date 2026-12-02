window.HeadscalePackage.register("keys", function (ui, page) {
  "use strict";
  var $ = page.id;
  var loadingVersion = 0;
  var userLoadingVersion = 0;
  var serverOrigin = null;
  var keyOptionsReady;
  var devices = {
    ios: {instructions: "Tap your profile icon in Tailscale, then Log in or your current account. Tap ⋯ and choose Use a custom coordination server. Paste the address below and tap Log in."},
    android: {instructions: "Tap your profile icon in Tailscale, then Log in or your current account. Tap ⋮ and choose Use an alternate server. Paste the address below and tap Log in."},
    macos: {instructions: "Open the Terminal app on this Mac, paste the command below, then press Return.", command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale"},
    windows: {instructions: "Open PowerShell on this PC, paste the command below, then press Enter.", command: "tailscale"},
    linux: {instructions: "Open a terminal on this computer, paste the command below, then press Enter.", command: "sudo tailscale"}
  };

  function showInstructions() {
    var platform = $("connect-platform").value;
    var device = devices[platform];
    $("connect-steps").hidden = !device;
    if (!device) return;
    $("connect-action").textContent = device.command ? "Run the connection command" : "Enter the server address";
    $("connect-instructions").textContent = device.instructions;
    $("connect-address-row").hidden = Boolean(device.command);
    $("connect-command-row").hidden = !device.command;
    $("connect-command").textContent = device.command ? (serverOrigin ? device.command + " login --login-server=" + serverOrigin : "Server address unavailable") : "";
    $("connect-help").href = "https://tailscale.com/docs/how-to/set-up-custom-coordination-server?tab=" + platform;
  }

  function message(text, error) {
    $("message").textContent = text;
    $("message").className = "pkg-notice" + (error ? " pkg-error" : "");
    $("message").hidden = !text;
  }

  async function loadUsers(selected) {
    var version = ++userLoadingVersion;
    $("user").disabled = true;$("create-key").disabled = true;
    var data = await ui.api("/api/v1/user");
    if (version !== userLoadingVersion) return;
    var users = data.users || [];
    $("user").replaceChildren();
    if (!users.length) $("user").appendChild(new Option("Create a user first", ""));
    users.forEach(function (user) { $("user").appendChild(new Option(ui.userName(user), String(user.id))); });
    if (selected && users.some(function (user) { return String(user.id) === String(selected); })) $("user").value = selected;
    $("user").disabled = !users.length;
    $("create-key").disabled = !users.length;
    await loadKeys();
  }

  async function loadKeys() {
    var version = ++loadingVersion;
    var user = $("user").value;
    if (!user) return;
    $("key-list").textContent = "Loading keys…";
    try {
      var data = await ui.api("/api/v1/preauthkey?user=" + encodeURIComponent(user));
      if (version !== loadingVersion) return;
      var keys = data.preAuthKeys || [];
      if (!keys.length) { $("key-list").textContent = "No keys yet. Create one above to connect your first machine."; return; }
      $("key-list").replaceChildren(ui.keyTable(keys, async function (key) {
        try { await ui.api("/api/v1/preauthkey/expire", { method: "POST", body: { id: String(key.id) } });await loadKeys();message("Key expired. Existing machines remain registered."); }
        catch (error) { message(error.message, true); }
      }));
    } catch (error) { if (version === loadingVersion) { $("key-list").textContent = "Keys could not be loaded.";message(error.message, true); } }
  }

  $("purpose").addEventListener("change", function () {
    var purpose = $("purpose").value;
    $("reusable").checked = purpose !== "machine";
    $("ephemeral").checked = purpose === "cloud";
    $("lifetime").value = purpose === "machine" ? "168" : "2160";
  });
  $("user").addEventListener("change", loadKeys);
  $("create-user").addEventListener("click", async function () {
    var name = $("username").value.trim().toLowerCase();
    if (!name) { $("username").focus();message("Enter a username first.", true);return; }
    $("create-user").disabled = true;
    try { var data = await ui.api("/api/v1/user", { method: "POST", body: { name: name } });await loadUsers(data.user.id);$("username").value = "";$("new-user").open = false;message("User created."); }
    catch (error) { message(error.message, true); }
    finally { $("create-user").disabled = false; }
  });
  $("key-form").addEventListener("submit", async function (event) {
    event.preventDefault();$("create-key").disabled = true;message("");
    var tags = $("tags").value.split(",").map(function (tag) { return tag.trim(); }).filter(Boolean);
    try {
      var data = await ui.api("/api/v1/preauthkey", { method: "POST", body: {
        user: $("user").value, expiration: new Date(Date.now() + Number($("lifetime").value) * 3600000).toISOString(),
        reusable: $("reusable").checked, ephemeral: $("ephemeral").checked, aclTags: tags
      } });
      if (!data.preAuthKey || !data.preAuthKey.key) throw new Error("The server did not return the complete key. Check the key list before creating another one.");
      ui.showCreatedKey(data.preAuthKey);
      await loadKeys();
    } catch (error) { message(error.message, true); }
    finally { $("create-key").disabled = !$("user").value; }
  });
  $("connect-address").textContent = "Loading server address…";
  $("copy-connect-address").disabled = true;$("copy-connect-command").disabled = true;
  var serverAddress = ui.coordinationOrigin().then(function (value) {
    serverOrigin = value;$("connect-address").textContent = value;
    $("connect-preview-note").hidden = !["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
    $("copy-connect-address").disabled = false;$("copy-connect-command").disabled = false;showInstructions();
  }).catch(function () {
    $("connect-address").textContent = "Server address unavailable";showInstructions();
    message("Server address unavailable. Reload before connecting a device.", true);
  });
  $("connect-platform").addEventListener("change", showInstructions);
  $("copy-connect-address").addEventListener("click", function () { ui.copy($("connect-address").textContent, this); });
  $("copy-connect-command").addEventListener("click", function () { ui.copy($("connect-command").textContent, this); });
  showInstructions();

  var selected = page.url.searchParams.get("user");
  function loadKeyOptions() {
    if (!keyOptionsReady) keyOptionsReady = loadUsers(selected).catch(function (error) { keyOptionsReady = null;message(error.message, true); });
    return keyOptionsReady;
  }
  $("key-options").addEventListener("toggle", function () { if (this.open) loadKeyOptions(); });
  if (selected) { $("key-options").open = true;return Promise.all([serverAddress, loadKeyOptions()]); }
  return serverAddress;
});
