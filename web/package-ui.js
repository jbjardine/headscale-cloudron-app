(function () {
  "use strict";
  if (window.HeadscalePackage) return;

  var language = window.HeadscaleLanguage, t = language.t;
  var activeView, pendingNavigation, reversingHistory, packageInfoRequest, lastControl, messageSettled;
  var pageFactories = new Map(), loadedScripts = new Map(), savedScroll = new Map();
  var pages = [
    ["users", function () { return t("Users"); }, [["circle", {cx:9, cy:8, r:3}], ["path", {d:"M3 21v-2a7 7 0 0 1 12 0v2 M16 5a3 3 0 0 1 0 6 M21 21v-2a6 6 0 0 0-3-5"}]]],
    ["devices", function () { return t("Devices"); }, [["rect", {x:3, y:4, width:18, height:13, rx:2}], ["path", {d:"M8 21h8m-4-4v4"}]]],
    ["keys", function () { return t("Connect a device"); }, [["path", {d:"M10 15H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v3M5 19h8m-4-4v4m9-7v8m-4-4h8"}]]],
    ["policy", function () { return t("Access policy"); }, [["path", {d:"M12 22c5-2 8-5.5 8-10V5l-8-3-8 3v7c0 4.5 3 8 8 10Z M9 12l2 2 4-4"}]]],
    ["apps", function () { return t("App access"); }, [["rect", {x:4, y:11, width:16, height:10, rx:2}], ["path", {d:"M8 11V7a4 4 0 0 1 7.5-2M12 15v2"}]]],
    ["gateway", function () { return t("Tailscale gateway"); }, [["path", {d:"M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4"}]]],
    ["settings", function () { return t("Settings"); }, [["path", {d:"M4 7h16M4 17h16"}], ["circle", {cx:9, cy:7, r:3}], ["circle", {cx:15, cy:17, r:3}]]]
  ];
  var nativeFetch = window.fetch.bind(window);
  window.fetch = async function (input, options) {
    var requestView = activeView;
    var url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, window.location.href);
    var method = ((options && options.method) || input.method || "GET").toUpperCase();
    if (url.origin === window.location.origin && url.pathname.startsWith("/web/api/") && !["GET", "HEAD", "OPTIONS"].includes(method)) {
      options = Object.assign({}, options);
      var headers = new Headers(options.headers || input.headers);
      headers.set("X-Headscale-UI", "1");
      options.headers = headers;
    }
    var response = await nativeFetch(input, options);
    if (response.ok && method === "POST" && url.origin === window.location.origin && url.pathname === "/web/api/v1/preauthkey" && !window.location.pathname.endsWith("/keys.html")) {
      response.clone().json().then(function (data) {
        if (requestView === activeView && data.preAuthKey && data.preAuthKey.key) showCreatedKey(data.preAuthKey);
      }).catch(function () { /* The caller handles request failures. */ });
    }
    return response;
  };

  async function api(path, options) {
    options = Object.assign({ credentials: "same-origin" }, options);
    if (options.body && typeof options.body !== "string") {
      options.headers = Object.assign({ "Content-Type": "application/json" }, options.headers);
      options.body = JSON.stringify(options.body);
    }
    var response = await window.fetch("/web" + path, options);
    var data;
    try { data = await response.json(); } catch (_) { data = {}; }
    if (response.redirected && new URL(response.url).pathname.startsWith("/login")) {
      throw new Error(t("The session expired. Reload the page to sign in again."));
    }
    if (!response.ok) { var failure = new Error(data.message ? language.message(data.message) : t("Request failed (HTTP {status})", {status: response.status}));failure.status = response.status;failure.source = data.message;throw failure; }
    return data;
  }

  function packageInfo() {
    if (!packageInfoRequest) packageInfoRequest = api("/api/v1/package/info").catch(function (error) {
      packageInfoRequest = null;
      throw error;
    });
    return packageInfoRequest;
  }

  function coordinationOrigin() {
    return packageInfo().then(function (info) {
      var value = info.coordinationOrigin;
      if (typeof value !== "string") throw new Error(t("Headscale server address is unavailable."));
      var url;
      try { url = new URL(value); } catch (_) { throw new Error(t("Headscale server address is unavailable.")); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
          url.pathname !== "/" || url.search || url.hash ||
          (info.consoleSeparated && url.origin === window.location.origin)) {
        throw new Error(t("Headscale server address is unavailable."));
      }
      return url.origin;
    });
  }

  function element(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // Headscale ignores policy members that start with "#", so the name of an access
  // rule is kept in the rule and follows it through every move, save and restore.
  var RULE_NAME = "#name", RULE_NAME_LENGTH = 80;
  function ruleName(rule) {
    var value = rule && typeof rule === "object" && Object.prototype.hasOwnProperty.call(rule, RULE_NAME) ? rule[RULE_NAME] : "";
    if (typeof value !== "string") return "";
    return Array.from(value.replace(/[\s\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, " ").trim()).slice(0, RULE_NAME_LENGTH).join("").trim();
  }

  function userName(user) {
    return user.displayName || user.name || user.email || t("User {id}", {id: user.id});
  }

  // Finds the ID in a pasted command, registration page address or bare code.
  function registrationCode(text) {
    if (/\bauth\s+approve\b/.test(text)) throw new Error(t("This command approves an SSH connection, not a new device. Run it on the Headscale server."));
    var match = /hskey-authreq-[\w-]{24}(?![\w-])/.exec(text);
    if (!match) throw new Error(t("No complete registration code found. Paste the whole command shown by Headscale; the code in it starts with hskey-authreq-."));
    return match[0];
  }

  var copyLabels = new WeakMap();
  async function copy(text, button) {
    // A second click must not take "Copied" for the button's own text.
    var label = copyLabels.get(button) || {text: button.textContent};
    copyLabels.set(button, label);
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = t("Copied");
    } catch (_) {
      button.textContent = t("Select and copy the text");
    }
    window.clearTimeout(label.timer);
    label.timer = window.setTimeout(function () { button.textContent = label.text;copyLabels.delete(button); }, 2000);
  }

  function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\''") + "'";
  }

  function showCreatedKey(key) {
    var previous = document.getElementById("pkg-created-key");
    if (previous) previous.close();
    var dialog = element("dialog", "pkg-dialog");
    dialog.id = "pkg-created-key";
    dialog.setAttribute("aria-labelledby", "pkg-key-title");
    var heading = element("h2", "", t("Key created"));
    heading.id = "pkg-key-title";
    dialog.appendChild(heading);
    dialog.appendChild(element("p", "pkg-muted", t("Displayed once. Copy before closing.")));
    var label = element("label", "pkg-label", t("Your enrollment key"));
    label.htmlFor = "pkg-key-value";
    dialog.appendChild(label);
    var secret = element("input", "pkg-secret");
    secret.id = "pkg-key-value";
    secret.type = "password";
    secret.readOnly = true;
    secret.autocomplete = "off";
    secret.value = key.key;
    dialog.appendChild(secret);
    var actions = element("div", "pkg-actions");
    var copyButton = element("button", "pkg-button pkg-primary", t("Copy key"));
    copyButton.type = "button";
    copyButton.addEventListener("click", function () { copy(secret.value, copyButton); });
    actions.appendChild(copyButton);
    var reveal = element("button", "pkg-button", t("Show key"));
    reveal.type = "button";
    reveal.setAttribute("aria-controls", secret.id);
    reveal.setAttribute("aria-pressed", "false");
    reveal.addEventListener("click", function () {
      var hidden = secret.type === "password";
      secret.type = hidden ? "text" : "password";
      reveal.textContent = hidden ? t("Hide key") : t("Show key");
      reveal.setAttribute("aria-pressed", String(hidden));
    });
    actions.appendChild(reveal);
    dialog.appendChild(actions);
    var origin = null;
    dialog.appendChild(element("h3", "", t("Connection command")));
    var command = element("pre", "pkg-command", t("Loading server address…"));
    dialog.appendChild(command);
    var commandCopy = element("button", "pkg-button", t("Copy connection command (includes key)"));
    commandCopy.type = "button";
    commandCopy.disabled = true;
    commandCopy.addEventListener("click", function () {
      copy("tailscale up --login-server=" + shellQuote(origin) + " --auth-key=" + shellQuote(secret.value), commandCopy);
    });
    dialog.appendChild(commandCopy);
    coordinationOrigin().then(function (value) {
      if (!dialog.isConnected) return;
      origin = value;
      command.textContent = "tailscale up --login-server=" + shellQuote(origin) + " --auth-key=" + shellQuote(t("<your enrollment key>"));
      commandCopy.disabled = false;
    }).catch(function () {
      if (dialog.isConnected) command.textContent = t("Server address unavailable. Reload before copying a connection command.");
    });
    dialog.appendChild(element("p", "pkg-note", t("Key expiry does not disconnect registered machines.")));
    var footer = element("div", "pkg-actions pkg-dialog-footer");
    var close = element("button", "pkg-button", t("Close"));
    close.type = "button";
    close.addEventListener("click", function () { dialog.close(); });
    footer.appendChild(close);
    dialog.appendChild(footer);
    dialog.addEventListener("close", function () { secret.value = ""; dialog.remove(); }, { once: true });
    document.body.appendChild(dialog);
    dialog.showModal();
    copyButton.focus();
  }

  function date(value, fallback) {
    var parsed = value && new Date(value);
    return parsed && !isNaN(parsed.getTime()) ? parsed.toLocaleString(language.locale, {dateStyle: "medium", timeStyle: "short"}) : (fallback || "—");
  }

  // "3 days ago", in the language of the page.
  function ago(value) {
    var seconds = (Date.parse(value) - Date.now()) / 1000, units = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]];
    var unit = units.find(function (item) { return Math.abs(seconds) >= item[1]; }) || ["minute", 60];
    return new Intl.RelativeTimeFormat(language.locale, {numeric: "auto"}).format(Math.round(seconds / unit[1]) || -1, unit[0]);
  }

  function keyState(key) {
    if (key.expiration && new Date(key.expiration).getTime() <= Date.now()) return "Expired";
    return key.used && !key.reusable ? "Used" : "Active";
  }

  // The state itself stays in English: the pages compare it.
  function stateName(state) { return {Active: t("Active"), Expired: t("Expired"), Used: t("Used")}[state]; }

  function keyTable(keys, onExpire) {
    var wrap = element("div", "pkg-table-wrap");
    var table = element("table", "pkg-table");
    var labels = [t("Key"), t("Registration type"), t("Enrollment expiry"), t("Status"), t("Action")];
    var head = element("thead"), header = element("tr"), body = element("tbody");
    labels.forEach(function (text) { var th = element("th", "", text);th.scope = "col";header.appendChild(th); });
    head.appendChild(header);table.appendChild(head);
    keys.slice().reverse().forEach(function (key) {
      var state = keyState(key), row = element("tr");
      var cells = [element("td", "pkg-key-id", "#" + key.id), element("td", "", key.reusable ? t("Reusable") : t("One registration")),
        element("td", "", key.expiration ? date(key.expiration) : t("No expiry")), element("td"), element("td")];
      if (key.ephemeral) cells[1].appendChild(element("span", "pkg-badge", t("Temporary machines")));
      cells[3].appendChild(element("span", "pkg-badge" + (state === "Active" ? " pkg-badge-active" : ""), stateName(state)));
      if (state === "Active" && onExpire) {
        var button = element("button", "pkg-button pkg-small-button", t("Expire"));button.type = "button";
        button.setAttribute("aria-label", t("Expire enrollment key {id}", {id: key.id}));
        button.addEventListener("click", async function () {
          button.disabled = true;
          try { await onExpire(key); } finally { if (button.isConnected) button.disabled = false; }
        });
        cells[4].appendChild(button);
      } else { cells[4].textContent = "—"; }
      cells.forEach(function (cell, i) { cell.dataset.label = labels[i];row.appendChild(cell); });
      body.appendChild(row);
    });
    table.appendChild(body);wrap.appendChild(table);return wrap;
  }

  function message(text, error, root) {
    var node = (root || document).querySelector("#message");
    if (!node) return;
    node.textContent = text;node.className = "pkg-notice" + (error ? " pkg-error" : "");node.hidden = !text;
  }

  function formDialog(title, description, fields, action, callback, dangerous, pendingText) {
    var dialog = element("dialog", "pkg-dialog"), form = element("form");
    var heading = element("h2", "", title);heading.id = "pkg-action-title";dialog.setAttribute("aria-labelledby", heading.id);
    form.appendChild(heading);form.appendChild(element("p", "pkg-muted", description));
    var inputs = {};
    fields.forEach(function (field) {
      var label = element("label", "pkg-label", field.label), input = element("input");
      input.id = "pkg-field-" + field.name;label.htmlFor = input.id;input.type = field.type || "text";
      input.value = field.value || "";input.required = field.required !== false;input.maxLength = field.maxLength || 200;
      form.appendChild(label);form.appendChild(input);inputs[field.name] = input;
    });
    var error = element("p", "pkg-notice pkg-error");error.hidden = true;error.setAttribute("role", "alert");form.appendChild(error);
    var pending = element("p", "pkg-note");pending.hidden = true;pending.tabIndex = -1;pending.setAttribute("role", "status");form.appendChild(pending);
    var actions = element("div", "pkg-actions pkg-dialog-footer");
    var cancel = element("button", "pkg-button", t("Cancel"));cancel.type = "button";cancel.addEventListener("click", function () { dialog.close(); });
    var submit = element("button", "pkg-button " + (dangerous ? "pkg-danger" : "pkg-primary"), action);submit.type = "submit";
    actions.append(cancel, submit);form.appendChild(actions);dialog.appendChild(form);document.body.appendChild(dialog);
    dialog.addEventListener("close", function () { dialog.remove(); }, {once: true});
    var running = false;
    function busy(value) {
      running = value;submit.disabled = value;cancel.disabled = value;form.setAttribute("aria-busy", String(value));
      // Browsers let a second Escape through a cancelled first one, except with closedby.
      if (value) dialog.setAttribute("closedby", "none"); else dialog.removeAttribute("closedby");
      pending.hidden = !value;pending.textContent = value ? pendingText || t("Working…") : "";
    }
    dialog.addEventListener("cancel", function (event) { if (running) event.preventDefault(); });
    form.addEventListener("submit", async function (event) {
      event.preventDefault();if (running) return;
      busy(true);error.hidden = true;pending.focus();
      try {
        var values = {};Object.keys(inputs).forEach(function (name) { values[name] = inputs[name].value.trim(); });
        await callback(values);dialog.close();
      } catch (failure) {
        busy(false);
        if (dialog.open) { error.textContent = failure.message;error.hidden = false;submit.focus({preventScroll: true});error.scrollIntoView({block: "nearest"}); }
        else if (failure.name !== "AbortError") message(t("“{action}” failed: {reason}", {action: title, reason: failure.message}), true);
      }
    });
    dialog.showModal();(Object.values(inputs)[0] || cancel).focus();return dialog;
  }

  // Pages own #message and may replace its text and class; the button stays outside it.
  function dismissible(main) {
    var note = main.querySelector("#message");
    if (!note) return;
    var wrap = element("div", "pkg-message"), dismiss = element("button", "pkg-message-dismiss", "×");
    dismiss.type = "button";dismiss.setAttribute("aria-label", t("Dismiss message"));note.tabIndex = -1;
    note.before(wrap);wrap.append(note, dismiss);
    dismiss.addEventListener("click", function (event) {
      note.textContent = "";note.hidden = true;
      if (event.detail) return;
      if (lastControl && lastControl.node.isConnected) lastControl.node.focus({preventScroll: true});
      if (focusLost() || document.activeElement === dismiss) main.focus({preventScroll: true});
    });
  }

  // Keep the control in use, and anything reached by keyboard, clear of the message.
  var messageSize = new ResizeObserver(function () {
    var wrap = activeView.main.querySelector(".pkg-message"), root = document.documentElement;
    if (!wrap || !wrap.offsetHeight) { root.style.removeProperty("--pkg-message-space");return; }
    var note = wrap.firstElementChild;note.tabIndex = note.scrollHeight > note.clientHeight ? 0 : -1;
    root.style.setProperty("--pkg-message-space", wrap.offsetHeight + 24 + "px");
    window.clearTimeout(messageSettled);
    messageSettled = window.setTimeout(function () {
      var position = window.scrollY;
      requestAnimationFrame(function () { requestAnimationFrame(function () {
        // Leave a scroll started by the person or the page alone.
        if (window.scrollY !== position || !wrap.isConnected || !lastControl || !lastControl.node.isConnected) return;
        var box = lastControl.node.getBoundingClientRect(), covered = wrap.getBoundingClientRect();
        if (box.height && box.top < covered.bottom && box.bottom > covered.top) window.scrollBy(0, box.top - covered.bottom - 12);
      }); });
    }, 50);
  });

  function focusLost() {
    var active = document.activeElement;
    return !active || active === document.body || Boolean(active.closest("dialog:not([open])"));
  }

  function controlName(node) {
    return [node.tagName, node.id, node.getAttribute("aria-label") || (node.type === "checkbox" ? node.value : node.textContent)].join("|");
  }

  function sameControls(scope, name) {
    return Array.from(scope.querySelectorAll("a[href], button, input, select, textarea, summary")).filter(function (node) { return controlName(node) === name; });
  }

  function rememberControl(event) {
    var node = event.target;
    if (!(node instanceof Element) || node.closest("dialog, .pkg-message")) return;
    if (event.type === "pointerdown") { if (lastControl && !lastControl.node.contains(node)) lastControl = null;return; }
    if (!activeView || node === activeView.main || !activeView.main.contains(node)) { lastControl = null;return; }
    var card = node.closest("[data-node-id], [data-user-id], [data-group-user-id]");
    var key = card && ["data-node-id", "data-user-id", "data-group-user-id"].find(function (name) { return card.hasAttribute(name); });
    var region = (card || node).parentElement.closest("[id]"), name = controlName(node), same = sameControls(card || region, name);
    lastControl = {node: node, region: region, card: card && "[" + key + "=\"" + CSS.escape(card.getAttribute(key)) + "\"]",
      summary: Boolean(card) && node.parentElement === card && node.matches("summary"), name: name, index: same.indexOf(node), count: same.length};
  }

  function replacement(control) {
    if (control.node.isConnected) return control.node;
    var scope = control.card ? control.region.querySelector(control.card) : control.region;
    if (!scope) return null;
    var same = control.summary ? [] : sameControls(scope, control.name);
    return same.length && same.length === control.count ? same[control.index] : control.card ? scope.querySelector(":scope > summary") : null;
  }

  // Lists are rebuilt after a change. Put focus back only when that removed it.
  function restoreFocus(reveal) {
    var control = lastControl;
    if (!control || !focusLost() || document.querySelector("dialog[open]")) return;
    var next = replacement(control);
    if (next && next.disabled) return;
    if (next) next.focus({preventScroll: true});
    if (!focusLost()) { if (reveal) next.scrollIntoView({block: "nearest"});return; }
    var note = activeView.main.querySelector("#message"), target = note && !note.hidden ? note : control.region;
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({preventScroll: true});
  }

  function watchFocus(view) {
    var waiting = false, observer = new MutationObserver(function () {
      if (!lastControl) return;
      if (lastControl.node.disabled || !lastControl.node.isConnected) lastControl.lost = true;
      if (!lastControl.lost || waiting) return;
      // Let the page finish rendering and show its result first.
      waiting = true;
      window.setTimeout(function () {
        waiting = false;
        if (view !== activeView || !lastControl || !lastControl.lost) return;
        restoreFocus(false);
        if (lastControl && !lastControl.node.disabled && !focusLost()) lastControl.lost = false;
      });
    });
    observer.observe(view.main, {childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"]});
    view.controller.signal.addEventListener("abort", function () { observer.disconnect(); }, {once: true});
  }

  function stored(name, fallback) { try { return localStorage.getItem(name) || fallback; } catch (_) { return fallback; } }
  function remember(name, value) { try { localStorage.setItem(name, value); } catch (_) { /* Private browsing can disable storage. */ } }
  var themes = {
    light: [function () { return t("Light"); }, [["circle", {cx:12,cy:12,r:4}], ["path", {d:"M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"}]]],
    system: [function () { return t("Automatic"); }, [["circle", {cx:12,cy:12,r:9}], ["path", {d:"M12 3a9 9 0 0 1 0 18Z", fill:"currentColor"}]]],
    dark: [function () { return t("Dark"); }, [["path", {d:"M20.5 15.5A9 9 0 0 1 8.5 3.5a9 9 0 1 0 12 12Z"}]]]
  };
  function theme(value) { window.HeadscaleTheme.choose(value);showTheme(); }
  function showTheme() {
    var value = window.HeadscaleTheme.choice;
    var menu = document.querySelector(".pkg-theme"), summary = menu.querySelector("summary"), setting = activeView && activeView.main.querySelector("#theme");
    if (setting) setting.value = value;
    showChoice(menu, value, value === "system" ? t("Auto") : themes[value][0]());
    summary.querySelectorAll("svg").forEach(function (old) { old.remove(); });summary.prepend(icon(themes[value][1]));
  }
  // A line of the menu with its current choice written on it. It opens the list of choices.
  function choiceMenu(className, label, choices, choose) {
    var menu = element("details", "pkg-preference " + className), summary = element("summary"), list = element("div", "pkg-preference-list");
    summary.append(element("span", "pkg-preference-name", label), element("span", "pkg-preference-value"));list.setAttribute("role", "group");list.setAttribute("aria-label", label);
    choices.forEach(function (choice) {
      var button = element("button", "pkg-preference-choice"), text = element("span", "", choice[1]);button.type = "button";button.dataset.value = choice[0];if (choice[4]) text.lang = choice[4];
      if (choice[2]) button.append(icon(choice[2]));
      if (choice[3]) text.append(element("small", "", choice[3]));
      button.append(text);button.addEventListener("click", function () { menu.open = false;summary.focus();choose(choice[0]); });list.append(button);
    });
    menu.append(summary, list);
    menu.addEventListener("keydown", function (event) { if (event.key === "Escape" && menu.open) { event.preventDefault();menu.open = false;summary.focus(); } });
    menu.addEventListener("focusout", function (event) { if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false; });
    document.addEventListener("click", function (event) { if (!menu.contains(event.target)) menu.open = false; });
    return menu;
  }
  function showChoice(menu, value, text) {
    menu.querySelector(".pkg-preference-value").textContent = text;
    menu.querySelectorAll("button").forEach(function (button) { button.setAttribute("aria-pressed", String(button.dataset.value === value)); });
  }
  function themeSelect(select) {
    ["system", "light", "dark"].forEach(function (value) { select.append(new Option(themes[value][0](), value)); });
    select.value = window.HeadscaleTheme.choice;select.addEventListener("change", function () { theme(select.value); });return select;
  }

  function icon(shapes) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    Object.entries({viewBox:"0 0 24 24", fill:"none", stroke:"currentColor", "stroke-width":"1.8", "stroke-linecap":"round", "stroke-linejoin":"round", "aria-hidden":"true", focusable:"false"}).forEach(function (entry) { svg.setAttribute(entry[0], entry[1]); });
    shapes.forEach(function (shape) { var part = document.createElementNS(ns, shape[0]);Object.entries(shape[1]).forEach(function (entry) { part.setAttribute(entry[0], entry[1]); });svg.appendChild(part); });
    return svg;
  }

  function route(url) {
    if (url.origin !== location.origin) return null;
    var value = url.pathname.replace(/\/$/, "");
    if (["/web", "/web/index.html", "/web/users"].includes(value)) return "users";
    if (value === "/web/console.html") return "console";
    var entry = pages.find(function (item) { return value === "/web/" + item[0] + ".html"; });
    return entry ? entry[0] : null;
  }

  function pageTitle(text) { return text.split(" · ").map(function (part) { return t(part); }).join(" · "); }

  function updateNavigation(name) {
    document.querySelectorAll(".pkg-sidebar nav a").forEach(function (link) {
      var target = route(new URL(link.href));
      if (target === name) link.setAttribute("aria-current", "page");
      else if (name === "console" && target === "settings") link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    });
  }

  function decorate(main) {
    main.id = "main-content";main.tabIndex = -1;
    var heading = main.querySelector(":scope > h1");
    if (!heading) return;
    var description = heading.nextElementSibling, mast = element("header", "pkg-mast");
    var title = element("div", "pkg-mast-title");
    heading.before(mast);mast.appendChild(title);title.appendChild(heading);
    if (description && description.matches("p.pkg-muted")) title.appendChild(description);
    var actions = main.querySelector(":scope > .pkg-mast-actions");if (actions) mast.appendChild(actions);
    dismissible(main);
  }

  function mount(view) {
    var init = pageFactories.get(view.name);
    if (view.ready || !init) return view.ready;
    var ui = Object.create(window.HeadscalePackage);
    ui.api = function (path, options) {
      if (view.controller.signal.aborted) return Promise.reject(new DOMException("Page changed", "AbortError"));
      options = Object.assign({}, options);
      if (["GET", "HEAD"].includes((options.method || "GET").toUpperCase())) options.signal = view.controller.signal;
      return api(path, options);
    };
    ui.message = function (value, failed) { if (!view.controller.signal.aborted) message(value, failed, view.main); };
    ui.showCreatedKey = function (key) { if (view === activeView) showCreatedKey(key); };
    ui.formDialog = function () { if (view === activeView) return formDialog.apply(null, arguments); };
    view.ready = Promise.resolve(init(ui, {
      root: view.main,
      get url() { return view.url; },
      id: function (id) { return view.main.querySelector("#" + CSS.escape(id)); },
      every: function (callback, ms) {
        var interval = window.setInterval(callback, ms);
        view.controller.signal.addEventListener("abort", function () { clearInterval(interval); }, {once: true});
      },
      guard: function (isDirty) { view.isDirty = isDirty; },
      replaceUrl: function (url) {
        if (view !== activeView) return;
        history.replaceState(history.state, "", url);view.url = new URL(url, location.href);
      }
    }));
    return view.ready;
  }

  function register(name, init) {
    pageFactories.set(name, init);
    if (activeView && activeView.name === name) mount(activeView);
  }

  function loadScript(name) {
    if (pageFactories.has(name)) return Promise.resolve();
    if (!loadedScripts.has(name)) {
      loadedScripts.set(name, new Promise(function (resolve, reject) {
        var script = element("script");script.src = "/web/" + name + ".js";
        script.addEventListener("load", resolve, {once:true});script.addEventListener("error", reject, {once:true});document.head.appendChild(script);
      }).catch(function (error) { loadedScripts.delete(name);throw error; }));
    }
    return loadedScripts.get(name);
  }

  function prepare(main, url, position) {
    language.page(main);
    decorate(main);
    return {main: main, url: url, name: route(url), position: position, controller: new AbortController()};
  }

  function activate(view) {
    var previous = activeView;
    if (previous) {
      savedScroll.set(previous.position, window.scrollY);
      previous.controller.abort();
      document.querySelectorAll("dialog.pkg-dialog[open]").forEach(function (dialog) { dialog.close(); });
      previous.main.replaceWith(view.main);
    }
    activeView = view;lastControl = null;
    messageSize.disconnect();
    var wrap = view.main.querySelector(".pkg-message");if (wrap) messageSize.observe(wrap);
    updateNavigation(view.name);watchFocus(view);mount(view);
  }

  async function visit(url, position, fromHistory) {
    if (pendingNavigation) pendingNavigation.abort();
    var controller = new AbortController();pendingNavigation = controller;
    var name = route(url), navigationRail = document.querySelector(".pkg-sidebar nav");
    var alreadyDirty = activeView.isDirty && activeView.isDirty();
    navigationRail.setAttribute("aria-busy", "true");
    try {
      var fetchUrl = new URL(url);fetchUrl.hash = "";
      var response = await nativeFetch(fetchUrl, {credentials: "same-origin", signal: controller.signal});
      if (!response.ok || response.redirected) throw new Error("View unavailable");
      var doc = new DOMParser().parseFromString(await response.text(), "text/html");
      var main = doc.querySelector("main.pkg-main");
      if (!main) throw new Error("View unavailable");
      await loadScript(name);
      if (controller.signal.aborted) return;
      var view = prepare(main, url, position);
      controller.signal.addEventListener("abort", function () { view.controller.abort(); }, {once: true});
      await mount(view);
      if (controller.signal.aborted) return;
      if (!alreadyDirty && !mayLeave()) {
        controller.abort();
        if (fromHistory) restoreHistory(position);
        return;
      }
      if (!fromHistory) { savedScroll.delete(position);history.pushState({headscalePosition: position}, "", url); }
      document.title = pageTitle(doc.title);
      activate(view);
      var anchor = url.hash && document.getElementById(url.hash.slice(1));
      if (anchor) anchor.scrollIntoView();else window.scrollTo(0, fromHistory ? savedScroll.get(position) || 0 : 0);
      main.focus({preventScroll:true});
    } catch (error) {
      if (!controller.signal.aborted) {
        if (fromHistory) window.location.reload();else window.location.assign(url);
      }
    } finally {
      if (pendingNavigation === controller) { pendingNavigation = null;navigationRail.removeAttribute("aria-busy"); }
    }
  }

  function mayLeave() {
    return !activeView.isDirty || !activeView.isDirty() || window.confirm(t("Leave this page and discard your unsaved changes?"));
  }

  function restoreHistory(position) {
    if (Number.isInteger(position) && position !== activeView.position) { reversingHistory = true;history.go(activeView.position - position); }
    else history.pushState({headscalePosition: activeView.position}, "", activeView.url);
  }

  function chooseLanguage(value) {
    if (!mayLeave()) return false;
    activeView.isDirty = null;
    language.choose(value);window.location.reload();return true;
  }

  // Each language is written in its own name, so it can be found from any other.
  function languageSelect(select) {
    select.append(new Option(t("Automatic"), "auto"));
    Object.keys(language.names).forEach(function (code) { var option = new Option(language.names[code], code);option.lang = code;select.append(option); });
    select.value = language.choice;
    select.addEventListener("change", function () { if (!chooseLanguage(select.value)) select.value = language.choice; });
    return select;
  }

  function navigation() {
    var sidebar = document.querySelector(".pkg-sidebar"), main = document.querySelector(".pkg-main");
    var initial = new URL(location.href);
    if (!sidebar || !main || !route(initial)) return;
    var brand = element("a", "pkg-brand");brand.href = "/web/users.html";
    var mark = element("span", "pkg-mark");
    mark.appendChild(icon([["circle", {cx:6,cy:6,r:2}], ["circle", {cx:18,cy:6,r:2}], ["circle", {cx:12,cy:18,r:2}], ["path", {d:"M8 6h8m-9 2 4 8m6-8-4 8"}]]));
    brand.append(mark, document.createTextNode("Headscale"));
    var nav = element("nav");nav.setAttribute("aria-label", t("Main navigation"));
    pages.forEach(function (entry) {
      var link = element("a");link.href = "/web/" + entry[0] + ".html";
      link.append(icon(entry[2]), element("span", "", entry[1]()));nav.appendChild(link);
    });
    var preferences = element("div", "pkg-preferences");
    preferences.append(
      choiceMenu("pkg-theme", t("Theme"), ["system", "light", "dark"].map(function (value) { return [value, themes[value][0](), themes[value][1], value === "system" ? t("Follows your device") : ""]; }), theme),
      choiceMenu("pkg-language", t("Language"), [["auto", t("Automatic"), null, t("Follows your browser")]].concat(Object.keys(language.names).map(function (code) { return [code, language.names[code], null, "", code]; })), chooseLanguage)
    );
    var globe = preferences.querySelector(".pkg-language summary");globe.title = "Language" + (language.code === "en" ? "" : " · " + t("Language"));globe.prepend(icon([["circle", {cx:12,cy:12,r:9}], ["path", {d:"M3 12h18M12 3c5 5.5 5 12.5 0 18-5-5.5-5-12.5 0-18Z"}]]));
    showChoice(preferences.querySelector(".pkg-language"), language.choice, language.names[language.code]);
    // On a phone, the pages, theme and language stay folded behind this button.
    var menu = element("button", "pkg-button pkg-menu-button");menu.type = "button";menu.append(icon([["path", {d:"M4 7h16M4 12h16M4 17h16"}]]), element("span", "", t("Menu")));
    nav.id = "pkg-navigation";menu.setAttribute("aria-controls", nav.id);
    function openMenu(open) {
      if (!open && menu.offsetParent && (nav.contains(document.activeElement) || preferences.contains(document.activeElement))) menu.focus({preventScroll: true});
      sidebar.classList.toggle("pkg-menu-open", open);menu.setAttribute("aria-expanded", String(open));
    }
    menu.addEventListener("click", function () { openMenu(!sidebar.classList.contains("pkg-menu-open")); });
    nav.addEventListener("click", function (event) { if (event.target.closest("a") && !event.metaKey && !event.ctrlKey) openMenu(false); });
    sidebar.addEventListener("keydown", function (event) { if (event.key === "Escape" && !event.defaultPrevented) openMenu(false); });
    document.addEventListener("click", function (event) { if (!sidebar.contains(event.target)) openMenu(false); });
    openMenu(false);
    sidebar.replaceChildren(brand, menu, nav, preferences);document.title = pageTitle(document.title);
    var skip = element("a", "pkg-skip-link", t("Skip to content"));skip.href = "#main-content";document.body.prepend(skip);
    var column = element("div", "pkg-page"), footer = element("footer", "pkg-footer");
    var versions = element("div", "pkg-footer-inner");footer.setAttribute("aria-label", t("Versions"));footer.appendChild(versions);
    main.before(column);column.append(main, footer);
    packageInfo().then(function (info) {
      [[t("Package"), info.version], ["Headscale", info.headscaleVersion], [t("Upstream UI"), info.upstreamUiVersion]].forEach(function (entry) {
        if (!entry[1]) return;
        var item = element("span");item.append(document.createTextNode(entry[0] + " "), element("b", "", entry[1]));versions.appendChild(item);
      });
    }).catch(function () { /* The versions remain available in Settings after retrying. */ });
    var position = Number.isInteger(history.state && history.state.headscalePosition) ? history.state.headscalePosition : 0;
    history.replaceState({headscalePosition: position}, "", initial);
    history.scrollRestoration = "manual";
    activate(prepare(main, initial, position));showTheme();

    document.addEventListener("click", function (event) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
      var link = event.target.closest("a[href]");
      if (!link || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
      var url = new URL(link.href);
      if (!route(url) || (url.hash && url.pathname === location.pathname && url.search === location.search)) return;
      event.preventDefault();
      if (url.href === location.href || !mayLeave()) return;
      visit(url, activeView.position + 1, false);
    });
    window.addEventListener("popstate", function (event) {
      if (reversingHistory) { reversingHistory = false;return; }
      var url = new URL(location.href), position = event.state && event.state.headscalePosition;
      if (!route(url)) { location.reload();return; }
      if (url.pathname === activeView.url.pathname && url.search === activeView.url.search) { activeView.url = url;return; }
      if (!mayLeave()) {
        restoreHistory(position);
        return;
      }
      visit(url, Number.isInteger(position) ? position : activeView.position, true);
    });
    document.addEventListener("focusin", rememberControl);
    document.addEventListener("pointerdown", rememberControl, true);
    // Also covers dialogs that a page builds itself.
    document.addEventListener("close", function (event) { if (event.target.matches("dialog")) restoreFocus(true); }, true);
    window.addEventListener("beforeunload", function (event) {
      if (activeView.isDirty && activeView.isDirty()) { event.preventDefault();event.returnValue = ""; }
    });
  }

  window.HeadscalePackage = { api: api, element: element, userName: userName, ruleName: ruleName, RULE_NAME: RULE_NAME, RULE_NAME_LENGTH: RULE_NAME_LENGTH, registrationCode: registrationCode, copy: copy, showCreatedKey: showCreatedKey,
    date: date, ago: ago, keyState: keyState, keyTable: keyTable, message: message, formDialog: formDialog,
    stored: stored, remember: remember, themeSelect: themeSelect, register: register, packageInfo: packageInfo,
    coordinationOrigin: coordinationOrigin, t: t, n: language.n, phrase: language.phrase, serverText: language.message, stateName: stateName, languageSelect: languageSelect };
  language.ready.then(navigation).finally(function () { document.documentElement.classList.remove("pkg-translating"); });
})();
