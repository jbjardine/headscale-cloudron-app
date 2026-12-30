window.HeadscalePackage.register("keys", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t;
  var loadingVersion = 0;
  var userLoadingVersion = 0;
  var serverOrigin = null;
  var keyOptionsReady;
  var deviceUsers = [];
  var deviceUserLoadingVersion = 0;
  var devices = {
    ios: {instructions: t("Tap your profile icon in Tailscale, then Log in or your current account. Tap ⋯ and choose Use a custom coordination server. Paste the address below and tap Log in.")},
    android: {instructions: t("Tap your profile icon in Tailscale, then Log in or your current account. Tap ⋮ and choose Use an alternate server. Paste the address below and tap Log in.")},
    macos: {instructions: t("Open the Terminal app on this Mac, paste the command below, then press Return."), command: "/Applications/Tailscale.app/Contents/MacOS/Tailscale"},
    windows: {instructions: t("Open PowerShell on this PC, paste the command below, then press Enter."), command: "tailscale"},
    linux: {instructions: t("Open a terminal on this computer, paste the command below, then press Enter."), command: "sudo tailscale"}
  };

  function showInstructions() {
    var platform = $("connect-platform").value;
    var device = devices[platform];
    $("connect-steps").hidden = !device;
    if (!device) return;
    $("connect-action").textContent = device.command ? t("Run the connection command") : t("Enter the server address");
    $("connect-instructions").textContent = device.instructions;
    $("connect-address-row").hidden = Boolean(device.command);
    $("connect-command-row").hidden = !device.command;
    $("connect-command").textContent = device.command ? (serverOrigin ? device.command + " login --login-server=" + serverOrigin : t("Server address unavailable")) : "";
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
    if (!users.length) $("user").appendChild(new Option(t("Create a user first"), ""));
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
    $("key-list").textContent = t("Loading keys…");
    try {
      var data = await ui.api("/api/v1/preauthkey?user=" + encodeURIComponent(user));
      if (version !== loadingVersion) return;
      var keys = data.preAuthKeys || [];
      if (!keys.length) { $("key-list").textContent = t("No keys yet. Create one above to connect your first machine."); return; }
      $("key-list").replaceChildren(ui.keyTable(keys, async function (key) {
        try { await ui.api("/api/v1/preauthkey/expire", { method: "POST", body: { id: String(key.id) } });await loadKeys();message(t("Key expired. Existing machines remain registered.")); }
        catch (error) { message(error.message, true); }
      }));
    } catch (error) { if (version === loadingVersion) { $("key-list").textContent = t("Keys could not be loaded.");message(error.message, true); } }
  }

  $("purpose").addEventListener("change", function () {
    var purpose = $("purpose").value;
    $("reusable").checked = purpose !== "machine";
    $("ephemeral").checked = purpose === "cloud";
    $("lifetime").value = purpose === "machine" ? "168" : "2160";
  });
  $("user").addEventListener("change", function () { message("");loadKeys(); });
  async function createUser(input) {
    var name = input.value.trim().toLowerCase();
    if (!name) { input.focus();throw new Error(t("Enter a username first.")); }
    var data = await ui.api("/api/v1/user", { method: "POST", body: { name: name } });
    input.value = "";return data.user;
  }
  $("create-user").addEventListener("click", async function () {
    $("create-user").disabled = true;
    try { var user = await createUser($("username"));if ($("connect-register").open) loadDeviceUsers(user.id);await loadUsers(user.id);$("new-user").open = false;message(t("User created.")); }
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
      if (!data.preAuthKey || !data.preAuthKey.key) throw new Error(t("The server did not return the complete key. Check the key list before creating another one."));
      ui.showCreatedKey(data.preAuthKey);
      await loadKeys();
    } catch (error) { message(error.message, true); }
    finally { $("create-key").disabled = !$("user").value; }
  });

  function deviceMessage(text, error) {
    $("connect-register-message").textContent = text;
    $("connect-register-message").className = "pkg-notice" + (error ? " pkg-error" : "");
    $("connect-register-message").hidden = !text;
  }
  function showNewDeviceUser() { $("connect-new-user").hidden = $("connect-user").value !== "new"; }
  function showDeviceUsers(selected) {
    var select = $("connect-user");
    select.replaceChildren();
    if (deviceUsers.length > 1) select.appendChild(new Option(t("Choose a user"), ""));
    deviceUsers.forEach(function (user) { select.appendChild(new Option(ui.userName(user), String(user.id))); });
    select.appendChild(new Option(t("Create a new user"), "new"));
    if (Array.from(select.options).some(function (option) { return option.value === String(selected); })) select.value = selected;
    showNewDeviceUser();
  }
  async function loadDeviceUsers(selected) {
    var version = ++deviceUserLoadingVersion;
    $("connect-user").disabled = true;$("connect-add").disabled = true;$("connect-user-retry").hidden = true;
    try {
      var data = await ui.api("/api/v1/user");
      if (version !== deviceUserLoadingVersion) return;
      deviceUsers = (data.users || []).filter(function (user) { return user.provider !== "oidc" && Boolean(user.name); });
      showDeviceUsers(selected);
      $("connect-user").disabled = false;$("connect-add").disabled = false;
    } catch (_) {
      if (version !== deviceUserLoadingVersion) return;
      $("connect-user").replaceChildren(new Option(t("Users could not be loaded"), ""));showNewDeviceUser();
      $("connect-user-retry").hidden = false;
    }
  }
  $("connect-register").addEventListener("toggle", function () { if (this.open) loadDeviceUsers($("connect-user").value); });
  $("connect-user-retry").addEventListener("click", async function () {
    await loadDeviceUsers();
    if (document.activeElement === document.body) (this.hidden ? $("connect-user") : this).focus();
  });
  $("connect-user").addEventListener("change", showNewDeviceUser);
  $("connect-register-form").addEventListener("submit", async function (event) {
    event.preventDefault();$("connect-add").disabled = true;deviceMessage("");
    try {
      var code;
      try { code = ui.registrationCode($("connect-code").value); } catch (error) { $("connect-code").focus();throw error; }
      if ($("connect-user").value === "new") {
        var created = await createUser($("connect-username"));
        deviceUsers.push(created);showDeviceUsers(created.id);
        if (keyOptionsReady) loadUsers($("user").value).catch(function (error) { message(error.message, true); });
      }
      var user = deviceUsers.find(function (item) { return String(item.id) === $("connect-user").value; });
      if (!user) { $("connect-user").focus();throw new Error(t("Choose a Headscale user for this device.")); }
      var data = await ui.api("/api/v1/node/register?user=" + encodeURIComponent(user.name) + "&key=" + encodeURIComponent(code), { method: "POST" });
      $("connect-code").value = "";
      deviceMessage(t("{device} was added for {user}.", {device: data.node.givenName || data.node.name || t("The device"), user: ui.userName(user)}) + " ");
      var link = ui.element("a", "pkg-inline-link", t("View it in Devices"));link.href = "/web/devices.html";
      $("connect-register-message").appendChild(link);
    } catch (error) {
      deviceMessage(/registration cache/i.test(error.source) ? t("Headscale does not recognize this code. It may have expired or already been used. Repeat step 2 to get a new link, then paste the new command.") : error.message, true);
    } finally { $("connect-add").disabled = false; }
  });

  $("connect-address").textContent = t("Loading server address…");
  $("copy-connect-address").disabled = true;$("copy-connect-command").disabled = true;
  var serverAddress = ui.coordinationOrigin().then(function (value) {
    serverOrigin = value;$("connect-address").textContent = value;
    $("connect-preview-note").hidden = !["127.0.0.1", "localhost", "[::1]"].includes(new URL(value).hostname);
    $("copy-connect-address").disabled = false;$("copy-connect-command").disabled = false;showInstructions();
  }).catch(function () {
    $("connect-address").textContent = t("Server address unavailable");showInstructions();
    message(t("Server address unavailable. Reload before connecting a device."), true);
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
