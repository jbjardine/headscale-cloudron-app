window.HeadscalePackage.register("users", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t;
  var users = [], nodes = [], keys = [], expanded = new Set(), loading = 0, loaded = false, stale = false;
  var selected = page.url.searchParams.get("user");if (selected) expanded.add(selected);
  var outdated = t("The list could not be refreshed and may be out of date.");
  function userId(item) { return String((item.user || {}).id || ""); }
  function link(text, href) { var node = ui.element("a", "pkg-button", text);node.href = href;return node; }
  function fact(list, label, value) { list.append(ui.element("dt", "", label), ui.element("dd", "", value)); }
  async function expire(key) {
    try { await ui.api("/api/v1/preauthkey/expire", {method: "POST", body: {id: String(key.id)}});await reload(t("Key expired. Existing machines remain registered.")); }
    catch (error) { ui.message(error.message, true); }
  }
  function render() {
    var query = $("user-search").value.trim().toLowerCase(), sort = $("user-sort").value;
    var filtered = users.filter(function (user) { return [ui.userName(user), user.name, user.email, user.id].join(" ").toLowerCase().includes(query); });
    filtered.sort(function (a, b) {
      if (sort === "id") return String(a.id).localeCompare(String(b.id), undefined, {numeric: true});
      if (sort === "created") return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
      return ui.userName(a).localeCompare(ui.userName(b), undefined, {sensitivity: "base"});
    });
    $("user-count").textContent = filtered.length === users.length ? ui.n(users.length, "{count} user", "{count} users") : ui.n(users.length, "{shown} of {count} user", "{shown} of {count} users", {shown: filtered.length});$("users").replaceChildren();
    if (!filtered.length) { $("users").appendChild(ui.element("p", "pkg-empty", users.length ? t("No users match your search.") : t("Create a user to register your first machine.")));return; }
    var rows = ui.element("div", "pkg-rows pkg-rows-plain");
    filtered.forEach(function (user) {
      var id = String(user.id), name = ui.userName(user), devices = nodes.filter(function (node) { return userId(node) === id; });
      var allKeys = keys.filter(function (key) { return userId(key) === id; }), active = allKeys.filter(function (key) { return ui.keyState(key) === "Active"; });
      var card = ui.element("details", "pkg-entry pkg-row");card.dataset.userId = id;card.open = expanded.has(id);
      var summary = ui.element("summary"), title = ui.element("span", "pkg-entry-name", name);summary.appendChild(title);
      summary.addEventListener("click", function () { if (card.open) expanded.delete(id);else expanded.add(id); });
      summary.append(ui.element("span", "pkg-entry-cell", ui.n(devices.length, "{count} machine", "{count} machines")), ui.element("span", "pkg-entry-cell", active.length ? ui.n(active.length, "{count} active key", "{count} active keys") : ""));card.appendChild(summary);
      var content = ui.element("div", "pkg-entry-body"), facts = ui.element("dl", "pkg-facts");
      fact(facts, t("Username"), user.name || name);fact(facts, t("Email"), user.email || t("Not set"));fact(facts, t("Created"), ui.date(user.createdAt));fact(facts, t("ID"), id);content.appendChild(facts);
      var actions = ui.element("div", "pkg-actions");actions.append(link(t("View machines"), "/web/devices.html?user=" + encodeURIComponent(id)), link(t("Create enrollment key"), "/web/keys.html?user=" + encodeURIComponent(id)));
      if (user.provider !== "oidc") {
        var rename = ui.element("button", "pkg-button", t("Rename user"));rename.type = "button";
        rename.addEventListener("click", function () {
          ui.formDialog(t("Rename {name}", {name: name}), t("Machines and keys are kept."), [{name: "name", label: t("Username"), value: user.name || name, maxLength: 100}], t("Save name"), async function (value) {
            await ui.api("/api/v1/user/" + encodeURIComponent(id) + "/rename/" + encodeURIComponent(value.name), {method: "POST"});await reload(t("User renamed."));
          });
        });
        actions.appendChild(rename);
      }
      var remove = ui.element("button", "pkg-button pkg-danger", t("Delete user"));remove.type = "button";remove.disabled = devices.length > 0;
      if (devices.length) remove.title = t("Remove this user's machines before deleting the user.");
      remove.addEventListener("click", function () {
        ui.formDialog(t("Delete {name}?", {name: name}), t("The user and their keys will be removed."), [], t("Delete user"), async function () {
          await ui.api("/api/v1/user/" + encodeURIComponent(id), {method: "DELETE"});await reload(t("User deleted."));
        }, true);
      });actions.appendChild(remove);content.appendChild(actions);content.appendChild(ui.element("h3", "", t("Active enrollment keys")));
      if (active.length) content.appendChild(ui.keyTable(active.slice(-5), expire));else content.appendChild(ui.element("p", "pkg-muted", t("No active enrollment keys for this user.")));
      if (allKeys.length) { var history = ui.element("a", "pkg-inline-link", ui.n(allKeys.length, "View the enrollment key", "View all {count} enrollment keys"));history.href = "/web/keys.html?user=" + encodeURIComponent(id);content.appendChild(history); }
      card.appendChild(content);rows.appendChild(card);
    });
    $("users").appendChild(rows);
  }
  async function load() {
    var version = ++loading;$("refresh-users").disabled = true;
    try {
      var data = await Promise.all([ui.api("/api/v1/user"), ui.api("/api/v1/node"), ui.api("/api/v1/preauthkey")]);if (version !== loading) return;
      users = data[0].users || [];nodes = data[1].nodes || [];keys = data[2].preAuthKeys || [];loaded = true;stale = false;render();
      if ($("message").classList.contains("pkg-error")) ui.message("");
    } catch (error) {
      if (version !== loading) return;
      stale = loaded;ui.message(loaded ? outdated + " " + error.message : error.message, true);
      if (!loaded) $("users").replaceChildren(ui.element("p", "pkg-empty", t("Users could not be loaded. Try Refresh.")));
    }
    finally { if (version === loading) $("refresh-users").disabled = false; }
  }
  async function reload(done) { await load();ui.message(stale ? done + " " + outdated : done, stale); }
  $("user-search").addEventListener("input", render);$("user-sort").addEventListener("change", render);$("refresh-users").addEventListener("click", load);
  $("new-user").addEventListener("click", function () {
    ui.formDialog(t("Create a user"), "", [{name: "name", label: t("Username"), maxLength: 100}, {name: "email", label: t("Email (optional)"), type: "email", required: false}], t("Create user"), async function (values) {
      var data = await ui.api("/api/v1/user", {method: "POST", body: values});expanded.add(String(data.user.id));await reload(t("User created."));
    });
  });
  return load();
});
