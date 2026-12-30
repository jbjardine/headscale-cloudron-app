window.HeadscalePackage.register("policy", function (ui, page) {
  "use strict";
  var $ = page.id, t = ui.t, n = ui.n;
  var state = {base: null, draft: null, revision: null, rollback: false, implicit: false, users: [], nodes: [], nodesLoaded: false, savedIpv6: [], routes: [], conflict: false, preview: null, busy: false};
  var clone = function (value) { return JSON.parse(JSON.stringify(value)); };
  var same = function (a, b) { return JSON.stringify(a) === JSON.stringify(b); };
  var own = function (obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); };
  var list = function (value) { return Array.isArray(value) ? value : []; };
  var readable = function (value) { return Array.isArray(value) ? value.join(", ") || t("None") : value == null ? t("Not specified") : typeof value === "object" ? JSON.stringify(value) : String(value); };
  function button(label, fn, danger) { var b = ui.element("button", "pkg-button" + (danger ? " pkg-danger" : ""), label);b.type = "button";b.addEventListener("click", fn);return b; }
  var SEPARATOR = t("; ");
  function pair(label, value) { return t("{label}: {value}", {label: label, value: value}); }
  function term(label) { return ui.element("strong", "", t("{label}: ", {label: label})); }
  function both(items) { return items.reduce(function (first, last) { return t("{first} and {last}", {first: first, last: last}); }); }
  function fact(parent, label, value) { var p = ui.element("p");p.append(term(label), document.createTextNode(readable(value)));parent.appendChild(p); }
  // Sources, machines or routes: "None" has its own text, as some languages make it agree.
  function factList(parent, label, values) {
    if (Array.isArray(values) && !values.length) { var p = ui.element("p");p.append(ui.phrase("<1/>None", [term(label)]));parent.appendChild(p); }
    else fact(parent, label, values);
  }
  function hasDraft() { return state.draft !== null && !same(state.base, state.draft); }
  function sectionOK(key, kind) {
    if (!own(state.draft || {}, key)) return true;
    var value = state.draft[key];return kind === "object" ? Boolean(value && typeof value === "object" && !Array.isArray(value)) : Array.isArray(value);
  }
  function policyControls() {
    var ready = state.draft !== null && !state.busy && !state.conflict;
    [["add-group", "groups", "object"], ["add-grant", "grants", "array"], ["add-acl", "acls", "array"], ["add-ssh", "ssh", "array"], ["add-ipv4-off", "nodeAttrs", "array"]].forEach(function (entry) { $(entry[0]).disabled = !ready || !sectionOK(entry[1], entry[2]); });
    // Without IPv6 on the network, a machine that loses IPv4 has no address left.
    if (state.ipv6Off) $("add-ipv4-off").disabled = true;
    page.root.querySelectorAll("[data-policy-edit]").forEach(function (control) { control.disabled = !ready; });
    $("preview-policy").disabled = !ready || !hasDraft();$("restore-policy").disabled = !ready || !state.rollback;
    $("refresh-policy").disabled = state.busy;
    $("policy-state").textContent = state.conflict ? t("The policy changed on the server. Your draft is retained; reload before making further changes.") : state.draft === null ? (state.busy ? t("Loading policy…") : t("Policy unavailable.")) : hasDraft() ? t("Unapplied changes in this browser. Preview them before applying.") : t("Showing the saved policy. No changes pending.");
    $("allow-all-warning").hidden = !state.implicit;
  }
  // Redrawing the lists removes the button that had focus. The returned function
  // puts focus on the entry or section concerned once the dialog is closed.
  function changed(selector) {
    if (state.preview) ui.message("");
    state.preview = null;$("policy-preview").hidden = true;renderPolicy();
    return function () { reveal(selector && page.root.querySelector(selector), "nearest"); };
  }
  function reveal(node, block) {
    if (!node || !node.isConnected) return;
    if (!node.hasAttribute("tabindex")) node.tabIndex = -1;
    node.scrollIntoView({block: block || "center"});node.focus({preventScroll: true});
  }
  function announce(text, failed) { ui.message(text, failed);reveal($("message")); }
  function unsupported(section) { return t("The {section} section has an unsupported format and cannot be changed safely.", {section: section}); }
  function failure(error, context) {
    if (error.status === 409) { state.conflict = true;state.preview = null;$("policy-preview").hidden = true;policyControls();ui.message(t("The active policy changed since this draft was loaded. Reload it before applying; your current draft has not been applied."), true); }
    else ui.message(context ? pair(context, error.message) : error.message, true);
  }
  function snapshot(data) {
    if (!data || !data.document || typeof data.document !== "object" || Array.isArray(data.document) || data.revision == null) throw new Error(t("The server returned an invalid policy snapshot."));
    state.base = clone(data.document);state.draft = clone(data.document);state.revision = data.revision;
    state.savedIpv6 = list(data.savedIpv6);state.rollback = Boolean(data.rollbackAvailable);state.implicit = Boolean(data.implicitAllowAll);state.conflict = false;state.preview = null;$("policy-preview").hidden = true;renderPolicy();
  }
  async function loadPolicy() {
    state.busy = true;policyControls();
    try { snapshot(await ui.api("/api/v1/package/policy"));ui.message(""); }
    catch (error) { failure(error, t("Policy could not be loaded")); }
    finally { state.busy = false;policyControls(); }
  }
  function modal(title, description, submitText, build, onSubmit, dangerous, pendingText) {
    var dialog = ui.element("dialog", "pkg-dialog"), form = ui.element("form"), heading = ui.element("h2", "", title);
    heading.id = "policy-dialog-title";dialog.setAttribute("aria-labelledby", heading.id);form.appendChild(heading);
    if (description) form.appendChild(ui.element("p", "pkg-muted", description));
    var body = ui.element("div");form.appendChild(body);var values = build ? build(body) : null;
    var error = ui.element("p", "pkg-notice pkg-error");error.hidden = true;error.setAttribute("role", "alert");form.appendChild(error);
    var pending = ui.element("p", "pkg-note", pendingText || "");pending.hidden = true;pending.setAttribute("role", "status");form.appendChild(pending);var inFlight = false;
    dialog.addEventListener("cancel", function (event) { if (inFlight) event.preventDefault(); });
    var actions = ui.element("div", "pkg-actions pkg-dialog-footer"), cancel = button(t("Cancel"), function () { dialog.close(); });
    var submit = ui.element("button", "pkg-button " + (dangerous ? "pkg-danger" : "pkg-primary"), submitText);submit.type = "submit";actions.append(cancel, submit);form.appendChild(actions);
    dialog.appendChild(form);document.body.appendChild(dialog);dialog.addEventListener("close", function () { dialog.remove(); }, {once: true});
    form.addEventListener("submit", async function (event) {
      event.preventDefault();submit.disabled = true;cancel.disabled = true;error.hidden = true;inFlight = true;pending.hidden = !pendingText;
      // Browsers let a second Escape through a cancelled first one, except with closedby.
      dialog.setAttribute("closedby", "none");
      var done;
      try { done = await onSubmit(values);dialog.close(); }
      catch (failure) { if (!failure.inField) { error.textContent = failure.message;error.hidden = false; } }
      finally { inFlight = false;dialog.removeAttribute("closedby");pending.hidden = true;submit.disabled = false;cancel.disabled = false; }
      if (!error.hidden) { submit.focus({preventScroll: true});error.scrollIntoView({block: "nearest"}); }
      if (typeof done === "function") done();
    });
    dialog.showModal();var first = form.querySelector("input:not([type=hidden]), select, textarea");(first || cancel).focus();return dialog;
  }
  function confirmAction(title, description, action, callback, dangerous, pendingText) { return modal(title, description, action, null, callback, dangerous, pendingText); }
  function field(parent, label, name, value, options) {
    options = options || {};var id = "policy-field-" + name, l = ui.element("label", "pkg-label", label), input = ui.element(options.multiline ? "textarea" : "input");
    l.htmlFor = id;input.id = id;if (options.multiline) input.rows = options.rows || 3;else input.type = "text";
    input.value = value || "";if (options.required) input.required = true;parent.append(l, input);
    if (options.help) parent.appendChild(ui.element("p", "pkg-field-help", options.help));return input;
  }
  function selectField(parent, label, name, entries, value) {
    var id = "policy-field-" + name, l = ui.element("label", "pkg-label", label), select = ui.element("select");l.htmlFor = id;select.id = id;
    entries.forEach(function (entry) { select.appendChild(new Option(entry[0], entry[1])); });
    if (value && !entries.some(function (entry) { return entry[1] === value; })) select.appendChild(new Option(t("{value} (existing)", {value: value}), value));
    select.value = value || entries[0][1];parent.append(l, select);return select;
  }
  function userRef(user) {
    var providerId = typeof user.providerId === "string" ? user.providerId : "";
    if (providerId) return providerId.includes("@") ? providerId : providerId + "@";
    if ((!user.provider || user.provider === "cli") && user.name) return user.name.includes("@") ? user.name : user.name + "@";
    return "";
  }
  function usersOptions() {
    return state.users.map(function (user) {
      var ref = userRef(user), name = ui.userName(user);
      if (state.users.some(function (other) { return other !== user && ui.userName(other) === name; })) name += " (" + user.name + ")";
      return {label: ref ? name : t("{name} (identity unavailable)", {name: name}), value: ref, disabled: !ref, group: t("People")};
    });
  }
  function sourceOptions(ssh) {
    var options = usersOptions();Object.keys(sectionOK("groups", "object") ? (state.draft.groups || {}) : {}).forEach(function (name) { options.push({label: t("Group: {name}", {name: name.replace(/^group:/, "")}), value: name, group: t("Groups")}); });
    // Headscale does not accept an address as an SSH source.
    return ssh ? options : options.concat(machineOptions(), tagOptions());
  }
  // Compare addresses in one canonical form; a policy may spell IPv6 differently.
  function hostAddress(value) {
    var v4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/32)?$/.exec(value), v6 = /^([0-9a-f:.]*:[0-9a-f:.]*)(?:\/128)?$/i.exec(value);
    if (v4) return v4[1];
    if (!v6) return "";
    try { return new URL("http://[" + v6[1] + "]/").hostname.slice(1, -1); } catch (_) { return ""; }
  }
  function nodeName(node) { return node.givenName || node.name || t("Machine {id}", {id: node.id}); }
  function nodeAddresses(node) { return list(node.ipAddresses).map(hostAddress).filter(Boolean); }
  function family(address) { return address.includes(":") ? "IPv6" : "IPv4"; }
  function vpnAddress(address) { return address.startsWith("fd7a:115c:a1e0:") && address !== "fd7a:115c:a1e0::53" || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address) && address !== "100.100.100.100"; }
  // Split address:port the way Headscale does: optional brackets, last colon.
  function splitPort(value) {
    var bracket = /^\[([^\]]+)\](\/\d+)?:(.+)$/.exec(value);
    if (bracket) return {host: bracket[1] + (bracket[2] || ""), ports: bracket[3]};
    var colon = value.lastIndexOf(":");
    return colon < 1 ? {host: value, ports: ""} : {host: value.slice(0, colon), ports: value.slice(colon + 1)};
  }
  // The single address a selector stands for, directly or through a named address.
  function exactAddress(value) {
    var hosts = (state.draft || {}).hosts;
    return hostAddress(value) || (hosts && typeof hosts === "object" && own(hosts, value) && typeof hosts[value] === "string" ? hostAddress(hosts[value]) : "");
  }
  // While IPv6 is off, the server keeps the IPv6 address of each machine.
  var directory = {nodes: null, saved: null, map: null};
  function nodeAt(address) {
    if (directory.nodes !== state.nodes || directory.saved !== state.savedIpv6) {
      directory = {nodes: state.nodes, saved: state.savedIpv6, map: new Map()};
      var kept = new Map(state.savedIpv6.map(function (item) { return [item.id + " " + item.machineKey, hostAddress(item.ipv6)]; }));
      state.nodes.forEach(function (node) {
        var own = nodeAddresses(node), saved = kept.get(node.id + " " + node.machineKey);
        if (saved && !own.some(function (item) { return family(item) === "IPv6"; })) own.push(saved);
        own.forEach(function (item) { if (!directory.map.has(item)) directory.map.set(item, node); });
      });
    }
    return address && directory.map.get(address) || null;
  }
  // Group the addresses of one machine; every other selector stays on its own.
  function selectorItems(values, withPorts) {
    var items = [];
    values.forEach(function (value, index) {
      var parts = withPorts && typeof value === "string" ? splitPort(value) : {host: value, ports: ""};
      var address = typeof value === "string" ? hostAddress(parts.host) : "", ports = parts.ports, alias = "";
      var node = nodeAt(address);
      if (!address && typeof value === "string" && (node = nodeAt(exactAddress(parts.host)))) { alias = parts.host;address = exactAddress(alias); }
      if (!node) {
        if (!address && typeof value === "string" && vpnAddress(exactAddress(parts.host))) { alias = parts.host;address = exactAddress(alias); }
        items.push({indexes: [index], value: value, address: address, ports: ports, aliases: alias ? [alias] : [], unknown: Boolean(address && state.nodesLoaded && vpnAddress(address))});return;
      }
      var item = items.find(function (other) { return other.node === node && other.ports === ports; });
      if (!item) items.push(item = {indexes: [], node: node, ports: ports, addresses: [], aliases: []});
      item.indexes.push(index);item.addresses.push(address);if (alias) item.aliases.push(alias);
    });
    items.forEach(function (item) {
      if (item.unknown) item.label = item.aliases.length ? t("{address} (alias {alias}, no current device)", {address: item.address, alias: item.aliases[0]}) : t("{address} (no current device)", {address: item.address});
      if (!item.node) return;
      var families = Array.from(new Set(item.addresses.map(family))), all = Array.from(new Set(nodeAddresses(item.node).map(family)));
      item.name = nodeName(item.node);if (item.aliases.length) item.name = t("{name} (alias {aliases})", {name: item.name, aliases: item.aliases.join(", ")});
      item.missing = all.filter(function (name) { return !families.includes(name); });item.only = item.missing.length ? t("{family} only", {family: families[0]}) : "";
      item.label = item.name + (item.only ? " (" + item.only + ")" : "");
    });
    return items;
  }
  function selectorText(values, withPorts, verbose) {
    if (!Array.isArray(values)) return readable(values);
    return selectorItems(values, withPorts).map(function (item) {
      if (!item.label) return typeof item.value === "string" ? item.value : readable(item.value);
      return withPort(item.label + (verbose && item.node ? " [" + item.addresses.join(", ") + "]" : ""), item.ports);
    }).join(SEPARATOR) || t("None");
  }
  function withPort(name, ports) { return ports ? t("{name}, port {ports}", {name: name, ports: ports}) : name; }
  function unknownNote(parent, items) {
    var addresses = Array.from(new Set(items.filter(function (item) { return item.unknown; }).map(function (item) { return item.address; })));
    if (addresses.length) parent.appendChild(ui.element("p", "pkg-note pkg-policy-unknown", t("No registered machine has {addresses}. If Headscale gives that address to another machine, this entry will apply to it.", {addresses: addresses.reduce(function (first, last) { return t("{first} or {last}", {first: first, last: last}); })})));
  }
  function machineOptions() {
    return state.nodes.filter(function (node) { return nodeAddresses(node).length; }).map(function (node) {
      return {label: nodeName(node), value: "machine:" + node.id, values: nodeAddresses(node), group: t("Machines")};
    }).sort(function (a, b) { return a.label.localeCompare(b.label, undefined, {numeric: true, sensitivity: "base"}); });
  }
  function tags() {
    var owners = (state.draft || {}).tagOwners;var all = owners && typeof owners === "object" && !Array.isArray(owners) ? Object.keys(owners) : [];
    state.nodes.forEach(function (node) { all = all.concat(list(node.tags), list(node.validTags), list(node.forcedTags)); });
    return Array.from(new Set(all.filter(function (tag) { return typeof tag === "string" && tag.startsWith("tag:"); })));
  }
  function tagOptions() { return tags().map(function (tag) { return {label: t("Devices tagged {tag}", {tag: tag.slice(4)}), value: tag, group: t("Tags")}; }); }
  function destinationOptions(ssh) {
    var options = [{label: t("Their own devices"), value: "autogroup:self"}];
    if (!ssh) {
      options = options.concat(machineOptions());
      Object.keys(sectionOK("hosts", "object") ? (state.draft.hosts || {}) : {}).forEach(function (host) { if (!nodeAt(exactAddress(host))) options.push({label: host, value: host, group: t("Named addresses")}); });
    }
    return options.concat(tagOptions());
  }
  function advancedOptions() {
    var details = ui.element("details", "pkg-policy-advanced");details.appendChild(ui.element("summary", "", t("Advanced options")));return details;
  }
  function arrayInput(parent, key, label, obj, help) {
    var original = own(obj, key) ? obj[key] : undefined;
    if (original !== undefined && (!Array.isArray(original) || original.some(function (item) { return typeof item !== "string"; }))) throw new Error(t("The existing {field} field has an unsupported format and cannot be edited safely.", {field: key}));
    var area = field(parent, label, key, list(original).join("\n"), {multiline: true, help: help || t("One value per line.")});
    return {element: area, initial: area.value, original: original};
  }
  function valuesFrom(input) { return input.value.split("\n").map(function (value) { return value.trim(); }).filter(Boolean); }
  function choiceList(parent, advanced, key, label, obj, options, settings) {
    settings = settings || {};
    var data = arrayInput(advanced, key, settings.rawLabel || t("{label} (policy syntax)", {label: label.replace(/\s*\?$/, "")}), obj, settings.help);
    var box = ui.element("div", "pkg-policy-choice");parent.appendChild(box);
    var choices = [[t("Choose…"), ""]].concat(options.map(function (option) { return [option.label, option.value]; }));
    var select = selectField(box, label, "pick-" + key, choices, "");
    options.forEach(function (option, index) { select.options[index + 1].disabled = Boolean(option.disabled); });
    var headings = {};
    Array.from(select.options).slice(1).forEach(function (node, index) {
      var name = options[index].group;if (!name) return;
      if (!headings[name]) { headings[name] = ui.element("optgroup");headings[name].label = name;select.appendChild(headings[name]); }
      headings[name].appendChild(node);
    });
    // Arrow keys change a closed list at once, so they only browse it. A choice
    // made with the pointer or in the open list is added directly.
    var browsing = false, add = button(t("Add"), function () { finish();select.focus(); });add.hidden = true;
    add.setAttribute("aria-label", t("Add to: {label}", {label: label}));
    var pickRow = ui.element("div", "pkg-policy-pick");select.replaceWith(pickRow);pickRow.append(select, add);
    var feedback = ui.element("p", "pkg-policy-field-error");feedback.id = select.id + "-error";feedback.hidden = true;
    feedback.setAttribute("role", "alert");select.setAttribute("aria-describedby", feedback.id);box.appendChild(feedback);
    var selected = ui.element("ul", "pkg-policy-selected");box.appendChild(selected);
    var portBox, port;
    if (settings.ports) {
      portBox = ui.element("div", "pkg-policy-port");portBox.hidden = true;box.appendChild(portBox);
      port = field(portBox, t("Port or range"), key + "-port", "");port.placeholder = "443";
      port.addEventListener("input", function () { port.setCustomValidity(""); });
      portBox.appendChild(button(settings.ports === "destination" ? t("Add another destination") : t("Add another port"), function () {
        try { finish(); } catch (error) { port.setCustomValidity(error.message);port.reportValidity(); }
      }));
    }
    function labelFor(value) {
      var option = options.find(function (item) { return item.value === value; });
      if (option) return option.label;
      if (value.startsWith("group:")) return t("Group: {name}", {name: value.slice(6)});
      if (value.startsWith("tag:")) return t("Devices tagged {tag}", {tag: value.slice(4)});
      var service = /^(tcp|udp):(\d.*)$/.exec(value);
      return service ? t("{protocol} port {ports}", {protocol: service[1].toUpperCase(), ports: service[2]}) : value;
    }
    function render() {
      var values = valuesFrom(data.element);selected.replaceChildren();selected.hidden = !values.length;
      select.options[0].text = values.length ? t("Add another…") : t("Choose…");
      if (values.length) { feedback.hidden = true;select.removeAttribute("aria-invalid"); }
      selectorItems(values, settings.ports === "destination").forEach(function (entry) {
        var item = ui.element("li", entry.unknown ? "pkg-policy-unknown" : ""), name = entry.label ? withPort(entry.label, entry.ports) : labelFor(entry.value), remove = button("×", function () {
          var next = valuesFrom(data.element).filter(function (_, index) { return !entry.indexes.includes(index); });data.element.value = next.join("\n");render();select.focus();
        });
        remove.setAttribute("aria-label", t("Remove {name}", {name: name}));item.append(ui.element("span", "", name), remove);selected.appendChild(item);
      });
    }
    function needsPort() { return portBox && select.value && (settings.ports === "destination" || select.value === "tcp:" || select.value === "udp:"); }
    function finish() {
      var value = select.value;
      if (!value) return;
      var picked = options.find(function (option) { return option.value === value; }), additions = picked && picked.values || [value];
      if (needsPort()) {
        var ports = port.value.trim(), numbers = ports.split("-").map(Number);
        var maximum = numbers[numbers.length - 1];
        if (!/^\d+(?:-\d+)?$/.test(ports) || numbers[0] < 1 || maximum > 65535 || numbers[0] > maximum) {
          port.focus();throw new Error(t("Enter a port between 1 and 65535, or a range such as 8000-8100."));
        }
        additions = additions.map(function (addition) {
          if (settings.ports !== "destination") return addition + ports;
          return (hostAddress(addition).includes(":") ? "[" + addition + "]" : addition) + ":" + ports;
        });
      }
      var values = valuesFrom(data.element);additions.forEach(function (addition) { if (!values.includes(addition)) values.push(addition); });
      data.element.value = values.join("\n");select.value = "";select.removeAttribute("aria-invalid");browsing = false;add.hidden = true;
      if (portBox) { port.value = "";port.setCustomValidity("");portBox.hidden = true; }
      render();
    }
    select.addEventListener("pointerdown", function () { browsing = false; });
    select.addEventListener("keydown", function (event) {
      if (event.key === "Enter" && select.value && !needsPort()) { event.preventDefault();finish();return; }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (/^(Arrow|Page|Home$|End$)/.test(event.key) || (event.key.length === 1 && event.key !== " ")) browsing = true;
    });
    select.addEventListener("change", function () {
      feedback.hidden = true;
      if (portBox) { port.setCustomValidity("");portBox.hidden = !needsPort(); }
      add.hidden = !browsing || !select.value || needsPort();
      if (!browsing && !needsPort()) finish();
    });
    data.element.addEventListener("input", render);render();
    data.finish = function () {
      // An option reached with the arrow keys was only looked at.
      if (browsing && select.value && !needsPort()) {
        feedback.textContent = t("Press Add to include “{choice}”, or set the list back to “{empty}”.", {choice: select.selectedOptions[0].text, empty: select.options[0].text});
        feedback.hidden = false;select.focus();var error = new Error(feedback.textContent);error.inField = true;throw error;
      }
      finish();
    };
    data.requireChoice = function () {
      feedback.textContent = settings.requiredMessage;feedback.hidden = false;
      select.setAttribute("aria-invalid", "true");select.focus();
      var error = new Error(settings.requiredMessage);error.inField = true;throw error;
    };
    return data;
  }
  function setArray(result, key, data, required) {
    if (data.finish) data.finish();
    var values = valuesFrom(data.element);
    if (required && !values.length) {
      if (data.requireChoice) data.requireChoice();
      throw new Error(t("Choose a value for this rule."));
    }
    if (data.element.value === data.initial && data.original !== undefined) return;
    if (values.length || required || data.original !== undefined) result[key] = values;
  }
  function groupEditor(name) {
    if (!sectionOK("groups", "object")) { ui.message(unsupported("groups"), true);return; }
    var exists = name !== null, original = exists ? state.draft.groups[name] : [];
    if (!Array.isArray(original) || original.some(function (value) { return typeof value !== "string"; })) { ui.message(t("This group has an unsupported format and cannot be edited safely."), true);return; }
    modal(exists ? t("Edit group {name}", {name: name.replace(/^group:/, "")}) : t("Add group"), t("Choose the people who belong to this group."), t("Save to draft"), function (body) {
      var advanced = advancedOptions();
      var groupName = field(body, t("Group name"), "group-name", exists ? name.replace(/^group:/, "") : "", {required: true});if (exists) groupName.readOnly = true;
      var members = choiceList(body, advanced, "members", t("Group members"), {members: original}, usersOptions(), {rawLabel: t("Member selectors"), help: t("One identity per line. Existing references stay in place until edited."), requiredMessage: t("Choose at least one group member.")});
      body.appendChild(advanced);
      return {name: groupName, members: members};
    }, function (values) {
      var shortName = values.name.value.trim().replace(/^group:/, "");if (!shortName) throw new Error(t("Enter a group name."));var key = "group:" + shortName;
      if (!exists && state.draft.groups && own(state.draft.groups, key)) throw new Error(t("A group with this name already exists."));
      var out = {};setArray(out, "members", values.members, true);
      if (!state.draft.groups) state.draft.groups = {};state.draft.groups[key] = out.members || clone(original);return changed(entrySelector("groups", key));
    });
  }
  function ruleEditor(type, line) {
    if (!sectionOK(type, "array")) { ui.message(unsupported(type), true);return; }
    var exists = line !== null, original = exists ? line.rule : {};
    if (!original || typeof original !== "object" || Array.isArray(original)) { ui.message(t("This rule has an unsupported format and cannot be edited safely."), true);return; }
    try {
      var title = type === "acls" ? (exists ? t("Edit ACL") : t("Add ACL")) : type === "ssh" ? (exists ? t("Edit SSH access") : t("Allow SSH access")) : (exists ? t("Edit access rule") : t("Allow access"));
      modal(title, t("Save the rule, then review and apply it when you’re ready."), t("Save to draft"), function (body) {
        var controls = {}, ssh = type === "ssh", acl = type === "acls", advanced = advancedOptions();
        controls[NAME] = field(body, t("Rule name (optional)"), "name", customName(original), {help: t("Shown instead of the rule number. It does not change what the rule allows.")});
        controls[NAME].maxLength = NAME_LENGTH;controls[NAME].placeholder = t("Proxmox access");controls.nameInitial = controls[NAME].value;
        if (exists && line.indexes.length > 1) body.appendChild(ui.element("p", "pkg-note", customName(original) ? t("{rule} is saved as {count} rules, split by IP version. Your changes apply to all of them: saving replaces them with one rule for the same addresses.", {rule: ruleName(type, line), count: line.indexes.length})
          : t("{rules} are the same rule, split by IP version. Your changes apply to all of them: saving replaces them with one rule for the same addresses.", {rules: ruleName(type, line)})));
        if (!ssh && allowsAll(state.draft)) body.appendChild(ui.element("p", "pkg-notice pkg-policy-warning", LAST_OPEN));
        if (ssh || acl) { controls.action = selectField(advanced, t("Sign-in requirement"), "action", ssh ? [[t("Allow access"), "accept"], [t("Check identity again"), "check"]] : [[t("Allow access"), "accept"]], original.action || "accept");controls.actionInitial = controls.action.value; }
        controls.src = choiceList(body, advanced, "src", t("Who can connect?"), original, sourceOptions(ssh), {rawLabel: t("Source selectors"), requiredMessage: t("Choose who can connect.")});
        controls.dst = choiceList(body, advanced, "dst", t("Which devices can they reach?"), original, destinationOptions(ssh), {rawLabel: t("Destination selectors"), ports: acl ? "destination" : "", help: acl ? t("One destination:port per line. For IPv6 use [address]:port.") : t("One device, tag or supported selector per line."), requiredMessage: t("Choose which devices they can reach.")});
        if (acl) {
          controls.proto = selectField(body, t("Protocol"), "proto", [[t("Headscale default"), ""], ["TCP", "tcp"], ["UDP", "udp"], ["ICMP", "icmp"], [t("IPv6 ICMP"), "ipv6-icmp"], [t("Other protocol…"), "__other__"]], original.proto || "");
          controls.protoInitial = controls.proto.value;
          controls.protoOther = field(body, t("Other protocol name or number"), "proto-other", controls.proto.value === "__other__" ? String(original.proto || "") : "", {help: t("Used when Other protocol is selected.")});
          controls.protoOther.parentNode.querySelector('label[for="policy-field-proto-other"]').hidden = controls.proto.value !== "__other__";controls.protoOther.hidden = controls.proto.value !== "__other__";
          controls.proto.addEventListener("change", function () { var other = controls.proto.value === "__other__";controls.protoOther.hidden = !other;body.querySelector('label[for="policy-field-proto-other"]').hidden = !other; });
        }
        if (type === "grants") {
          controls.ip = choiceList(body, advanced, "ip", t("Which service or port?"), original, [
            {label: t("Secure web (HTTPS, port 443)"), value: "tcp:443"}, {label: t("Home Assistant (port 8123)"), value: "tcp:8123"},
            {label: t("SSH port (TCP 22)"), value: "tcp:22"}, {label: t("Custom TCP port…"), value: "tcp:"}, {label: t("Custom UDP port…"), value: "udp:"}
          ], {rawLabel: t("IP protocols and ports"), ports: "service", help: t("One entry per line, such as tcp:443, udp:53 or *."), requiredMessage: t("Choose a service or port to allow.")});
          controls.via = arrayInput(advanced, "via", t("Route via tags (optional)"), original, t("One tag per line."));
          var app = own(original, "app") ? JSON.stringify(original.app, null, 2) : "";
          controls.app = field(advanced, t("Application capabilities (optional)"), "app", app, {multiline: true, rows: 4, help: t("JSON object mapping each capability to its values.")});controls.appInitial = app;
        }
        if (ssh) {
          controls.users = choiceList(body, advanced, "users", t("Which system accounts?"), original, [
            {label: t("Regular accounts (except root)"), value: "autogroup:nonroot"}, {label: t("System administrator (root)"), value: "root"}
          ], {rawLabel: t("System account names or selectors"), requiredMessage: t("Choose a system account for SSH.")});
          controls.checkPeriod = field(advanced, t("Check period (optional)"), "checkPeriod", original.checkPeriod || "", {help: t("For check rules, use a duration such as 12h or always.")});
          controls.acceptEnv = arrayInput(advanced, "acceptEnv", t("Accepted environment variables (optional)"), original, t("One environment variable or pattern per line."));
        }
        var extra = Object.keys(original).filter(function (key) { return !(key in controls); });if (extra.length) advanced.appendChild(ui.element("p", "pkg-note", t("Other fields remain unchanged: {fields}.", {fields: extra.join(", ")})));
        if (!ssh) {
          var label = ui.element("label", "pkg-check"), reverse = controls.reverse = ui.element("input");reverse.type = "checkbox";reverse.id = "policy-field-reverse";
          var opposites = exists ? oppositeRules(type, line) : [], single = opposites.length === 1 && opposites[0].plain ? opposites[0] : null, help = ui.element("p", "pkg-field-help");
          controls.opposite = single;reverse.checked = Boolean(single && single.inStep);
          label.append(reverse, document.createTextNode(single ? t("Update the reverse rule too ({rule})", {rule: ruleName(type, single)}) : t("Also allow the reverse direction")));
          if (single) help.textContent = n(ruleCount([single]), "{rule} already allows the reverse direction: {access}.", "{rule} already allow the reverse direction: {access}.", {rule: ruleName(type, single), access: ruleText(type, single.rule)}) + " " +
            (single.indexes.length > 1 ? t("Tick this to make them match your changes, as one rule. Otherwise they stay as they are.") : t("Tick this to make it match your changes. Otherwise it stays as it is."));
          else help.textContent = (opposites.length ? n(ruleCount(opposites), "{rules} already allows the reverse direction and will not change.", "{rules} already allow the reverse direction and will not change.", {rules: ruleNames(type, opposites)}) + " " : "") +
            t("Adds a second rule so that the destinations can also open connections to the sources, on the same services. Replies never need it.");
          help.id = "policy-field-reverse-help";reverse.setAttribute("aria-describedby", help.id);body.append(label, help);
        }
        body.appendChild(advanced);
        return controls;
      }, function (controls) {
        var result = clone(original), ssh = type === "ssh", acl = type === "acls";
        if ((ssh || acl) && (!exists || controls.action.value !== controls.actionInitial)) result.action = controls.action.value;
        setArray(result, "src", controls.src, true);setArray(result, "dst", controls.dst, true);
        function optionalText(key) { var current = controls[key].value;if (exists && current === String(original[key] || "")) return;var value = current.trim();if (value) result[key] = value;else if (own(original, key)) delete result[key]; }
        if (acl && (!exists || controls.proto.value !== controls.protoInitial || (controls.proto.value === "__other__" && controls.protoOther.value !== String(original.proto || "")))) {
          var proto = controls.proto.value === "__other__" ? controls.protoOther.value.trim() : controls.proto.value;
          if (controls.proto.value === "__other__" && !proto) throw new Error(t("Enter the protocol name or number."));
          if (proto) result.proto = proto;else delete result.proto;
        }
        if (type === "grants") {
          setArray(result, "ip", controls.ip, false);setArray(result, "via", controls.via, false);
          if (controls.app.value !== controls.appInitial) {
            if (!controls.app.value.trim()) delete result.app;
            else { var app;try { app = JSON.parse(controls.app.value); } catch (_) { throw new Error(t("Application capabilities must be a JSON object.")); }
              if (!app || Array.isArray(app) || typeof app !== "object") throw new Error(t("Application capabilities must be a JSON object."));result.app = app; }
          }
          if (!list(result.ip).length && (!result.app || !Object.keys(result.app).length)) setArray(result, "ip", controls.ip, true);
        }
        if (ssh) { setArray(result, "users", controls.users, true);optionalText("checkPeriod");setArray(result, "acceptEnv", controls.acceptEnv, false); }
        if (controls[NAME].value !== controls.nameInitial) { result[NAME] = controls[NAME].value;result[NAME] = customName(result);if (!result[NAME]) delete result[NAME]; }
        var opposite = controls.reverse && controls.reverse.checked ? reverseRule(type, result) : null;
        // An existing reverse rule keeps its own name; a new one is told apart from this
        // rule. The name is saved in the policy, so it is the same in every language.
        if (opposite && controls.opposite) { if (own(controls.opposite.rule, NAME)) opposite[NAME] = controls.opposite.rule[NAME]; }
        else if (opposite && customName(result)) opposite[NAME] = clip(customName(result), NAME_LENGTH - t(" (reverse)").length) + t(" (reverse)");
        if (!Array.isArray(state.draft[type])) state.draft[type] = [];
        var changes = exists ? [{indexes: line.indexes, rule: result}] : [], extra = exists ? [] : [result];
        if (opposite && controls.opposite) changes.push({indexes: controls.opposite.indexes, rule: opposite});
        else if (opposite && !ruleLines(type).some(function (item) { return equivalent(type, item.rule, opposite); }) && !equivalent(type, result, opposite)) extra.push(opposite);
        replaceLines(type, changes, extra);
        return changed(lineSelector(type, result));
      });
    } catch (error) { ui.message(error.message, true); }
  }
  var LAST_OPEN = t("Today every machine can reach every other machine. Once you apply this, only the connections in your rules are allowed. Everything else between machines stops.");
  function allowsAll(document) { return document.acls == null && document.grants == null; }
  var NAME = ui.RULE_NAME, NAME_LENGTH = ui.RULE_NAME_LENGTH, customName = ui.ruleName;
  function clip(text, length) { return Array.from(text).slice(0, length).join("").trim(); }
  var KINDS = {acls: "ACL", grants: "Grant", ssh: "SSH"};
  // How a sentence refers to a rule: by its name, or by its position without one.
  function ruleName(type, line) {
    var name = customName(line.rule), numbers = line.indexes.map(function (index) { return index + 1; });
    if (name) return type === "ssh" ? t("{kind} rule “{name}”", {kind: KINDS[type], name: name}) : t("{kind} “{name}”", {kind: KINDS[type], name: name});
    var positions = numbers.length > 1 ? both([numbers.slice(0, -1).join(", "), numbers[numbers.length - 1]]) : numbers[0];
    return type === "ssh" ? n(numbers.length, "{kind} rule {numbers}", "{kind} rules {numbers}", {kind: KINDS[type], numbers: positions}) : n(numbers.length, "{kind} {numbers}", "{kind}s {numbers}", {kind: KINDS[type], numbers: positions});
  }
  function ruleNames(type, lines) { return both(lines.map(function (line) { return ruleName(type, line); })); }
  function readsPlural(line) { return line.indexes.length > 1 && !customName(line.rule); }
  // One or several, for the sentence that names these rules.
  function ruleCount(lines) { return lines.length > 1 || readsPlural(lines[0]) ? 2 : 1; }
  // What a rule allows in each IP version. A machine address belongs to one of
  // them; any other selector counts in both.
  function reach(type, rule) {
    function side(values, ports) {
      var result = {IPv4: new Set(), IPv6: new Set(), machines: new Set(), exact: new Set()};
      values.forEach(function (value) {
        var part = ports ? splitPort(value) : {host: value, ports: ""}, address = exactAddress(part.host), node = nodeAt(address);
        var key = JSON.stringify([node ? "machine " + node.id : address || part.host, part.ports]);
        (address ? [family(address)] : ["IPv4", "IPv6"]).forEach(function (name) { result[name].add(key); });
        result.machines.add(key);result.exact.add(JSON.stringify([address || part.host, part.ports]));
      });
      return result;
    }
    var keys = function (set) { return Array.from(set).sort(); }, src = side(rule.src, false), dst = side(rule.dst, type === "acls");
    var rest = Object.keys(rule).filter(function (name) { return name !== "src" && name !== "dst"; }).sort().map(function (name) { return [name, name === "ip" && Array.isArray(rule.ip) ? rule.ip.slice().sort() : rule[name]]; });
    return {src: src, dst: dst, key: JSON.stringify([keys(src.machines), keys(dst.machines), rest]), exact: JSON.stringify([keys(src.exact), keys(dst.exact)]),
      pairs: ["IPv4", "IPv6"].map(function (name) { return keys(src[name]).reduce(function (all, from) { return all.concat(keys(dst[name]).map(function (to) { return from + to; })); }, []); })};
  }
  // Rules that differ only by the IP version of the same machines are one line
  // here. The saved policy keeps them apart until the line is changed. They are
  // joined only if one rule with all their addresses allows exactly the same,
  // and if none of them repeats what another already allows.
  function ruleLines(type) {
    var lines = [];
    list(state.draft[type]).forEach(function (rule, index) {
      var mine = type !== "ssh" && endpoints(type, rule) ? reach(type, rule) : null, joined = null, pairs = null;
      var line = mine && lines.find(function (other) {
        if (other.key !== mine.key || other.exacts.includes(mine.exact)) return false;
        if (mine.pairs.some(function (found, position) { return found.some(function (pair) { return other.pairs[position].includes(pair); }); })) return false;
        joined = clone(other.rule);["src", "dst"].forEach(function (side) { rule[side].forEach(function (value) { if (!joined[side].includes(value)) joined[side].push(value); }); });
        pairs = reach(type, joined).pairs;
        return pairs.every(function (found, position) { return found.length === other.pairs[position].length + mine.pairs[position].length; });
      });
      if (!line) { lines.push({indexes: [index], rule: rule, key: mine && mine.key, exacts: mine ? [mine.exact] : [], pairs: mine && mine.pairs});return; }
      line.indexes.push(index);line.rule = joined;line.exacts.push(mine.exact);line.pairs = pairs;
    });
    return lines;
  }
  // Put one rule in place of a line, or remove the line. Returns the rule's selector.
  function replaceLines(type, changes, extra) {
    var entries = state.draft[type].map(function (entry) { return {entry: entry}; });
    changes.forEach(function (change) { change.indexes.forEach(function (index, position) { entries[index] = position || !change.rule ? null : {entry: change.rule}; }); });
    var next = entries.filter(Boolean).map(function (item) { return item.entry; }).concat(extra || []);
    state.draft[type].splice.apply(state.draft[type], [0, state.draft[type].length].concat(next));
  }
  function lineSelector(type, rule) {
    var position = state.draft[type].indexOf(rule), line = ruleLines(type).find(function (item) { return item.indexes.includes(position); });
    return entrySelector(type, line ? line.indexes[0] : position);
  }
  function otherAddresses(type, rule) {
    var result = clone(rule), missing = new Set();
    ["src", "dst"].forEach(function (side) {
      var ports = type === "acls" && side === "dst";
      selectorItems(result[side], ports).forEach(function (item) {
        if (!item.only) return;
        nodeAddresses(item.node).forEach(function (address) {
          if (!item.missing.includes(family(address))) return;
          missing.add(family(address));result[side].push(ports ? (address.includes(":") ? "[" + address + "]" : address) + ":" + item.ports : address);
        });
      });
    });
    return {rule: result, families: Array.from(missing).sort()};
  }
  function ruleText(type, rule) {
    if (!rule || typeof rule !== "object") return readable(rule);
    return selectorText(rule.src, false) + " → " + selectorText(rule.dst, type === "acls") + (type === "grants" && own(rule, "ip") ? " (" + readable(rule.ip) + ")" : "");
  }
  function entrySelector(type, key) { return '[data-policy-entry="' + CSS.escape(type + ":" + key) + '"]'; }
  // The two ends of a rule in one comparable form, without its ports.
  function endpoints(type, rule) {
    if (!rule || !Array.isArray(rule.src) || !Array.isArray(rule.dst) || rule.src.concat(rule.dst).some(function (value) { return typeof value !== "string"; })) return null;
    function key(values) { return Array.from(new Set(values.map(function (value) { return exactAddress(value) || value; }))).sort().join("\n"); }
    return {src: key(rule.src), dst: key(type === "acls" ? rule.dst.map(function (value) { return splitPort(value).host; }) : rule.dst)};
  }
  function equivalent(type, a, b) {
    function key(rule) {
      var ends = endpoints(type, rule);if (!ends) return JSON.stringify(rule);
      var rest = Object.keys(rule).filter(function (name) { return name !== "src" && name !== "dst" && !name.startsWith("#"); }).sort().map(function (name) { return [name, name === "ip" ? list(rule.ip).slice().sort() : rule[name]]; });
      return JSON.stringify([ends, type === "acls" ? Array.from(new Set(rule.dst.map(function (value) { var part = splitPort(value);return (exactAddress(part.host) || part.host) + " " + part.ports; }))).sort() : 0, rest]);
    }
    return key(a) === key(b);
  }
  // Rules that already allow the opposite direction, whatever their ports.
  function oppositeRules(type, line) {
    var rule = line.rule, ends = endpoints(type, rule), known = (type === "acls" ? ["action", "proto", "src", "dst"] : ["src", "dst", "ip"]).concat(NAME), mirror = null;
    if (!ends) return [];
    try { mirror = reverseRule(type, rule); } catch (_) { /* This rule has no automatic reverse. */ }
    return ruleLines(type).map(function (item) {
      var other = item.rule, candidate = endpoints(type, other);
      if (item.indexes[0] === line.indexes[0] || !candidate || candidate.src !== ends.dst || candidate.dst !== ends.src) return null;
      return {indexes: item.indexes, rule: other, plain: Object.keys(other).every(function (name) { return known.includes(name); }), inStep: Boolean(mirror && equivalent(type, other, mirror))};
    }).filter(Boolean);
  }
  function reverseRule(type, rule) {
    var src = list(rule.src), dst = list(rule.dst), ports = "";
    if (own(rule, "app") || own(rule, "via")) throw new Error(t("The reverse direction is not available for a rule with application capabilities or route tags. Add it as a separate rule."));
    if (type === "acls") {
      var parts = dst.map(splitPort);ports = parts[0].ports;
      if (parts.some(function (part) { return part.ports !== ports; })) throw new Error(t("The reverse direction needs the same port for every destination. Add it as a separate rule."));
      dst = parts.map(function (part) { return part.host; });
    }
    if (dst.includes("autogroup:self")) throw new Error(t("“Their own devices” already covers both directions. Remove it or clear the reverse direction."));
    if (src.some(function (value) { return value.startsWith("autogroup:"); }) || dst.some(function (value) { return value.startsWith("autogroup:"); })) throw new Error(t("The reverse direction is not available with automatic groups. Add it as a separate rule."));
    var result = type === "acls" ? {action: rule.action} : {};
    result.src = dst;
    result.dst = type === "acls" ? src.map(function (value) { return (hostAddress(value).includes(":") ? "[" + hostAddress(value) + "]" : value) + ":" + ports; }) : src.slice();
    if (type === "acls" && own(rule, "proto")) result.proto = rule.proto;
    if (type === "grants") result.ip = clone(rule.ip);
    return result;
  }
  var IPV4_OFF = "disable-ipv4";
  function turnsOffIPv4(entry) { return Boolean(entry && typeof entry === "object" && Array.isArray(entry.attr) && entry.attr.includes(IPV4_OFF)); }
  // Only an entry that holds nothing else may have its targets changed here.
  function onlyIPv4(entry) { return Object.keys(entry).every(function (key) { return key === "target" || key === "attr"; }) && entry.attr.every(function (attr) { return attr === IPV4_OFF; }); }
  // Find the user of a policy reference in the order Headscale uses: provider
  // identifier first, then a single match by email or name.
  function resolveUser(reference) {
    var name = reference.replace(/@$/, ""), matches = [];
    for (var i = 0;i < state.users.length;i += 1) {
      var user = state.users[i];
      if (user.providerId && user.providerId === name) return user;
      if (user.email === name || user.name === name) matches.push(user);
    }
    return matches.length > 1 ? null : matches[0];
  }
  function addressBits(address) {
    if (!address.includes(":")) return address.split(".").map(function (part) { return Number(part).toString(2).padStart(8, "0"); }).join("");
    var halves = address.split("::"), left = halves[0] ? halves[0].split(":") : [], right = halves[1] ? halves[1].split(":") : [];
    var middle = halves.length > 1 ? Array(8 - left.length - right.length).fill("0") : [];
    return left.concat(middle, right).map(function (part) { return parseInt(part, 16).toString(2).padStart(16, "0"); }).join("");
  }
  // An OIDC reference is a URL and also contains a slash, so match networks only.
  function network(value) {
    var match = /^([0-9a-f:.]+)\/(\d{1,3})$/i.exec(value), address = match && hostAddress(match[1]);
    return address ? {bits: addressBits(address), length: Number(match[2])} : null;
  }
  function targetedNodes(targets) {
    var found = new Set(), hosts = state.draft.hosts && typeof state.draft.hosts === "object" ? state.draft.hosts : {}, unclear = [];
    function add(target) {
      if (own(hosts, target)) target = String(hosts[target]);
      var address = hostAddress(target), range = address ? null : network(target), user;
      function match(test) { state.nodes.forEach(function (node) { if (test(node)) found.add(node); }); }
      if (target === "*") match(function () { return true; });
      else if (address) match(function (node) { return nodeAddresses(node).includes(address); });
      else if (range) match(function (node) { return nodeAddresses(node).map(addressBits).some(function (bits) { return bits.length === range.bits.length && bits.slice(0, range.length) === range.bits.slice(0, range.length); }); });
      else if (target.startsWith("tag:")) match(function (node) { return list(node.tags).includes(target); });
      else if (target.startsWith("group:")) list((state.draft.groups || {})[target]).forEach(function (member) { if (!String(member).startsWith("group:")) add(String(member)); });
      else if (target === "autogroup:member" || target === "autogroup:tagged") match(function (node) { return Boolean(list(node.tags).length) === (target === "autogroup:tagged"); });
      else if (target.includes("@") && (user = resolveUser(target)) !== null) { if (user) match(function (node) { return !list(node.tags).length && node.user && String(node.user.id) === String(user.id); }); }
      else unclear.push(target);
    }
    list(targets).forEach(function (target) { if (typeof target === "string") add(target); });
    return {nodes: Array.from(found), unclear: Array.from(new Set(unclear))};
  }
  function ipv4OffEditor(index) {
    if (!sectionOK("nodeAttrs", "array")) { ui.message(unsupported("nodeAttrs"), true);return; }
    var exists = index !== null, original = exists ? state.draft.nodeAttrs[index] : {};
    try {
      modal(exists ? t("Edit VPN IPv4 choice") : t("Turn off VPN IPv4"), t("Save the choice, then review and apply it when you’re ready."), t("Save to draft"), function (body) {
        var advanced = advancedOptions();
        var target = choiceList(body, advanced, "target", t("For which machines?"), original, sourceOptions(false).concat([{label: t("Everyone (all machines)"), value: "*", group: t("Whole network")}]), {rawLabel: t("Target selectors"), requiredMessage: t("Choose the machines concerned.")});
        body.appendChild(ui.element("p", "pkg-note", t("These machines lose their 100.x address in the VPN. Other machines reach them, and they reach others, only over VPN IPv6. Saved 100.x addresses, rules and gateway services that use only their IPv4 stop working, and so do programs that do not support IPv6.")));
        body.appendChild(ui.element("p", "pkg-field-help", t("Their normal internet access does not change, and their internet provider does not need to offer IPv6. Approved IPv4 routes stay in place.")));
        body.appendChild(advanced);return target;
      }, function (target) {
        var out = {};setArray(out, "target", target, true);var targets = out.target || clone(original.target);
        if (state.ipv6Off) throw new Error(t("IPv6 is off for the whole network. Without IPv4 these machines would leave the VPN."));
        if (!state.nodesLoaded) throw new Error(t("The machine list could not be loaded, so their IPv6 addresses cannot be checked. Reload the page and try again."));
        var affected = targetedNodes(targets);
        if (affected.unclear.length) throw new Error(t("Cannot tell which machines this covers: {targets}. Choose them from the list instead.", {targets: affected.unclear.join(", ")}));
        var without = affected.nodes.filter(function (node) { var addresses = nodeAddresses(node);return addresses.length && !addresses.some(function (address) { return family(address) === "IPv6"; }); });
        if (without.length) throw new Error(t("No VPN IPv6 address on: {machines}. Without IPv4 they would leave the VPN.", {machines: without.map(nodeName).join(", ")}));
        if (!Array.isArray(state.draft.nodeAttrs)) state.draft.nodeAttrs = [];
        var position = exists ? index : state.draft.nodeAttrs.length;
        if (exists) state.draft.nodeAttrs[index].target = targets;else state.draft.nodeAttrs.push({target: targets, attr: [IPV4_OFF]});
        return changed(entrySelector("nodeAttrs", position));
      });
    } catch (error) { ui.message(error.message, true); }
  }
  function removeIPv4Off(index) {
    confirmAction(t("Turn VPN IPv4 back on?"), t("The machines get their 100.x address back after you preview and apply the draft, unless another entry also covers them."), t("Turn on in draft"), function () {
      var entries = state.draft.nodeAttrs, entry = entries[index];
      if (onlyIPv4(entry)) entries.splice(index, 1);else entry.attr = entry.attr.filter(function (attr) { return attr !== IPV4_OFF; });
      if (!entries.length && !own(state.base, "nodeAttrs")) delete state.draft.nodeAttrs;
      return changed("#ip-versions-title");
    });
  }
  // Positions of the draft entries that the saved policy does not contain, and
  // the number of saved entries that the draft no longer contains.
  function draftChanges(type) {
    var saved = list((state.base || {})[type]).slice(), added = new Set();
    list(state.draft[type]).forEach(function (entry, index) { var match = saved.findIndex(function (candidate) { return same(candidate, entry); });if (match >= 0) saved.splice(match, 1);else added.add(index); });
    return {added: added, removed: saved.length};
  }
  function heading(item, text, pending, type, key) {
    var title = ui.element("h4", "", text);if (pending) title.append(" ", ui.element("span", "pkg-badge pkg-policy-pending", t("Not applied yet")));
    title.dataset.policyEntry = type + ":" + key;title.tabIndex = -1;item.appendChild(title);
  }
  function draftBar(container, types) {
    if (types.every(function (type) { return JSON.stringify(state.base[type]) === JSON.stringify(state.draft[type]); })) return;
    var bar = ui.element("div", "pkg-notice pkg-policy-warning pkg-policy-draft"), removed = types.reduce(function (count, type) { return count + (type === "groups" ? 0 : draftChanges(type).removed); }, 0);
    bar.appendChild(ui.element("p", "", t("This section shows your draft. Nothing changes on your network until you preview and apply it.") +
      (removed ? " " + n(removed, "{count} saved entry is changed or removed here and still applies until then.", "{count} saved entries are changed or removed here and still apply until then.") : "")));
    var open = button(t("Preview draft"), preview);open.dataset.policyEdit = "";open.disabled = state.conflict || state.busy;bar.appendChild(open);container.appendChild(bar);
  }
  function named(control, label) { control.setAttribute("aria-label", label);return control; }
  function renderIPv4Off() {
    var container = $("ipv4-off-list"), others = 0, changes = draftChanges("nodeAttrs"), pending = !same(list(state.base.nodeAttrs), list(state.draft.nodeAttrs));container.replaceChildren();
    if (!sectionOK("nodeAttrs", "array")) container.appendChild(ui.element("p", "pkg-empty", t("Unsupported nodeAttrs section; it is preserved and editing is disabled.")));
    list(state.draft.nodeAttrs).forEach(function (entry, index) {
      if (!turnsOffIPv4(entry)) { others += 1;return; }
      var item = ui.element("div", "pkg-policy-item"), only = onlyIPv4(entry), affected = targetedNodes(entry.target);
      heading(item, t("VPN IPv4 off"), changes.added.has(index), "nodeAttrs", index);var who = selectorText(entry.target, false);var line = ui.element("p");line.append(term(t("For")), document.createTextNode(selectorText(entry.target, false).split(SEPARATOR).map(function (value) { return value === "*" ? t("Everyone (all machines)") : value; }).join(SEPARATOR)));item.appendChild(line);
      if (state.nodesLoaded) {
        var machines = affected.nodes.map(nodeName), targets = affected.unclear.join(", ");
        if (!affected.unclear.length) factList(item, t("Machines concerned"), machines);
        else fact(item, t("Machines concerned"), machines.length ? t("{machines}. This list may be incomplete: {targets} could not be identified", {machines: machines.join(", "), targets: targets}) : t("None. This list may be incomplete: {targets} could not be identified", {targets: targets}));
      }
      unknownNote(item, selectorItems(list(entry.target), false));
      if (!only) item.appendChild(ui.element("p", "pkg-field-help", t("This entry also holds other settings. They are kept if you turn IPv4 back on; its machines can only be changed in the policy file.")));
      var actions = ui.element("div", "pkg-actions");if (only) actions.appendChild(named(button(t("Edit"), function () { ipv4OffEditor(index); }), t("Edit VPN IPv4 off for {targets}", {targets: who})));
      actions.appendChild(named(button(t("Turn IPv4 back on"), function () { removeIPv4Off(index); }), t("Turn IPv4 back on for {targets}", {targets: who})));
      Array.from(actions.children).forEach(function (b) { b.dataset.policyEdit = "";b.disabled = state.conflict || state.busy; });item.appendChild(actions);container.appendChild(item);
    });
    if (!container.children.length) container.appendChild(ui.element("p", "pkg-empty", state.ipv6Off ? t("IPv6 is off for the whole network, so IPv4 cannot be turned off here.") : pending ? t("In this draft, IPv4 and IPv6 are on for every machine. Not applied yet.") : t("IPv4 and IPv6 are both on for every machine.")));
    draftBar(container, ["nodeAttrs"]);
    $("node-attrs-kept").hidden = !others;$("node-attrs-kept").textContent = n(others, "{count} other node attribute entry is kept unchanged.", "{count} other node attribute entries are kept unchanged.");
  }
  function removeGroup(name) {
    confirmAction(t("Remove {name}?", {name: name}), t("Rules that reference this group are not changed. The server will validate the draft before application."), t("Remove from draft"), function () { delete state.draft.groups[name];return changed("#access-title"); }, true);
  }
  function removeRule(type, line) {
    var opposites = type === "ssh" ? [] : oppositeRules(type, line), count = line.indexes.length, text = [];
    if (count > 1) text.push(readsPlural(line) ? t("They are the same rule, split by IP version, and are removed together.") : t("It is saved as {count} rules, split by IP version. All are removed together.", {count: count}));
    text.push(t("The removal only takes effect after you preview and apply the draft."));
    if (opposites.length) text.push(n(ruleCount(opposites), "The reverse direction stays allowed by {rules}.", "The reverse direction stays allowed by {rules}.", {rules: ruleNames(type, opposites)}));
    confirmAction(n(ruleCount([line]), "Remove {rule}?", "Remove {rule}?", {rule: ruleName(type, line)}), text.join(" "), t("Remove from draft"), function () { replaceLines(type, [{indexes: line.indexes, rule: null}]);return changed(type === "ssh" ? "#ssh-title" : "#access-title"); }, true);
  }
  // One entry per machine, with a badge when only one of its addresses is covered.
  function selectorFact(parent, label, values, withPorts) {
    if (!Array.isArray(values) || !values.length) { factList(parent, label, values);return; }
    var line = ui.element("p");line.append(term(label));
    selectorItems(values, withPorts).forEach(function (item, index) {
      if (index) line.append(SEPARATOR);
      line.append(withPort(item.name || item.label || (typeof item.value === "string" ? item.value : readable(item.value)), item.label && item.ports));
      if (item.only) line.append(" ", ui.element("span", "pkg-badge pkg-policy-partial", item.only));
    });
    parent.appendChild(line);
  }
  function ruleCard(type, line, pending) {
    var rule = line.rule, item = ui.element("div", "pkg-policy-item"), title = customName(rule) || ruleName(type, line), full = pair(title, ruleText(type, rule)), object = Boolean(rule && typeof rule === "object" && !Array.isArray(rule));
    heading(item, title, pending, type, line.indexes[0]);
    if (!object) item.appendChild(ui.element("p", "", readable(rule)));
    else {
      if (rule.action) fact(item, t("Action"), rule.action);selectorFact(item, t("Sources"), rule.src, false);selectorFact(item, t("Destinations"), rule.dst, type === "acls");
      if (type === "grants") { if (own(rule, "ip")) fact(item, t("IP protocols / ports"), rule.ip);if (own(rule, "via")) fact(item, t("Via"), rule.via);if (own(rule, "app")) fact(item, t("Application capabilities"), rule.app); }
      if (type === "acls") fact(item, t("Protocol"), rule.proto || t("Headscale default"));
      if (type === "ssh") { fact(item, t("System accounts"), rule.users);if (own(rule, "checkPeriod")) fact(item, t("Check period"), rule.checkPeriod);if (own(rule, "acceptEnv")) fact(item, t("Accepted environment"), rule.acceptEnv); }
    }
    if (line.indexes.length > 1) item.appendChild(ui.element("p", "pkg-field-help", t("Saved as {count} rules, split by IP version. Edit and Remove act on all of them.", {count: line.indexes.length})));
    if (rule && typeof rule === "object") unknownNote(item, selectorItems(list(rule.src), false).concat(selectorItems(list(rule.dst), type === "acls")));
    var actions = ui.element("div", "pkg-actions");actions.append(named(button(t("Edit"), function () { ruleEditor(type, line); }), t("Edit {name}", {name: full})));
    var completed = object && type !== "ssh" && endpoints(type, rule) ? otherAddresses(type, rule) : {families: []};
    if (completed.families.length) {
      var label = t("Also cover {families}", {families: both(completed.families)});
      actions.append(named(button(label, function () { replaceLines(type, [{indexes: line.indexes, rule: completed.rule}]);changed(lineSelector(type, completed.rule))(); }), pair(label, full)));
    }
    actions.append(named(button(t("Remove"), function () { removeRule(type, line); }, true), t("Remove {name}", {name: full})));
    Array.from(actions.children).forEach(function (b) { b.dataset.policyEdit = "";b.disabled = state.conflict || state.busy; });item.appendChild(actions);return item;
  }
  function renderPolicy() {
    policyControls();if (!state.draft) return;
    var groups = $("groups"), access = $("access-rules"), ssh = $("ssh-rules");groups.replaceChildren();access.replaceChildren();ssh.replaceChildren();
    var map = state.draft.groups && typeof state.draft.groups === "object" && !Array.isArray(state.draft.groups) ? state.draft.groups : {};
    Object.keys(map).forEach(function (name) {
      var item = ui.element("div", "pkg-policy-item");heading(item, name, !own(state.base.groups || {}, name) || !same(state.base.groups[name], map[name]), "groups", name);fact(item, t("Members"), map[name]);var actions = ui.element("div", "pkg-actions");
      actions.append(named(button(t("Edit"), function () { groupEditor(name); }), t("Edit {name}", {name: name})), named(button(t("Remove"), function () { removeGroup(name); }, true), t("Remove {name}", {name: name})));Array.from(actions.children).forEach(function (b) { b.dataset.policyEdit = "";b.disabled = state.conflict || state.busy; });item.appendChild(actions);groups.appendChild(item);
    });
    if (!groups.children.length) groups.appendChild(ui.element("p", "pkg-empty", sectionOK("groups", "object") ? t("No local groups.") : t("Unsupported groups format; the section is preserved and editing is disabled.")));
    ["grants", "acls"].forEach(function (type) { var added = draftChanges(type).added;ruleLines(type).forEach(function (line) { access.appendChild(ruleCard(type, line, line.indexes.some(function (index) { return added.has(index); }))); }); });
    if (!sectionOK("grants", "array") || !sectionOK("acls", "array")) access.appendChild(ui.element("p", "pkg-note", t("An access section has an unsupported format. It is preserved and adding entries to it is disabled.")));
    if (!access.children.length) access.appendChild(ui.element("p", "pkg-empty", t("No explicit access rules.")));
    draftBar(access, ["groups", "grants", "acls"]);var addedSSH = draftChanges("ssh").added;
    ruleLines("ssh").forEach(function (line) { ssh.appendChild(ruleCard("ssh", line, addedSSH.has(line.indexes[0]))); });
    if (!ssh.children.length) ssh.appendChild(ui.element("p", "pkg-empty", sectionOK("ssh", "array") ? t("No Tailscale SSH rules.") : t("Unsupported SSH section; it is preserved and editing is disabled.")));
    draftBar(ssh, ["ssh"]);renderIPv4Off();
  }
  function describe(type, value, key) {
    if (type === "groups") return t("Group {name} — members: {members}", {name: key, members: readable(value)});
    if (!value || typeof value !== "object") return type + " — " + readable(value);
    if (type === "nodeAttrs") {
      var targets = selectorText(value.target, false, true);
      return turnsOffIPv4(value) && onlyIPv4(value) ? t("VPN IPv4 off — for: {targets}", {targets: targets}) : t("Node attributes: {attributes} — for: {targets}", {attributes: readable(value.attr), targets: targets});
    }
    var name = customName(value), kind = KINDS[type];
    var parts = [t("{rule} — sources: {sources} → destinations: {destinations}", {rule: name ? t("{kind} “{name}”", {kind: kind, name: name}) : kind, sources: selectorText(value.src, false, true), destinations: selectorText(value.dst, type === "acls", true)})];
    if (type === "grants") {
      parts.push(t("IP: {value}", {value: readable(value.ip)}));
      if (own(value, "via")) parts.push(t("via: {value}", {value: readable(value.via)}));
      if (own(value, "app")) parts.push(t("app: {value}", {value: readable(value.app)}));
    } else {
      parts.push(t("action: {value}", {value: readable(value.action)}));
      if (type === "acls") parts.push(t("protocol: {value}", {value: readable(value.proto || t("default"))}));
      else {
        parts.push(t("accounts: {value}", {value: readable(value.users)}));
        if (own(value, "checkPeriod")) parts.push(t("check period: {value}", {value: readable(value.checkPeriod)}));
        if (own(value, "acceptEnv")) parts.push(t("environment: {value}", {value: readable(value.acceptEnv)}));
      }
    }
    return parts.join(SEPARATOR);
  }
  function summary() {
    var removed = [], added = [], oldGroups = state.base.groups || {}, newGroups = state.draft.groups || {};
    Array.from(new Set(Object.keys(oldGroups).concat(Object.keys(newGroups)))).forEach(function (key) {
      if (own(oldGroups, key) && (!own(newGroups, key) || !same(oldGroups[key], newGroups[key]))) removed.push(describe("groups", oldGroups[key], key));
      if (own(newGroups, key) && (!own(oldGroups, key) || !same(oldGroups[key], newGroups[key]))) added.push(describe("groups", newGroups[key], key));
    });
    ["grants", "acls", "ssh", "nodeAttrs"].forEach(function (type) {
      var before = list(state.base[type]).slice(), after = list(state.draft[type]).slice();
      before.forEach(function (rule) { var match = after.findIndex(function (candidate) { return same(rule, candidate); });if (match >= 0) after.splice(match, 1);else removed.push(describe(type, rule)); });
      after.forEach(function (rule) { added.push(describe(type, rule)); });
    });
    var target = $("change-summary");target.replaceChildren();
    [[t("Added"), added, "pkg-policy-preview-add"], [t("Removed"), removed, "pkg-policy-preview-remove"]].forEach(function (entry) {
      var section = ui.element("div", "pkg-policy-item " + entry[2]);section.appendChild(ui.element("h4", "", entry[0] + " (" + entry[1].length + ")"));
      if (!entry[1].length) section.appendChild(ui.element("p", "pkg-muted", t("None")));else { var ul = ui.element("ul", "pkg-policy-list");entry[1].forEach(function (item) { ul.appendChild(ui.element("li", "", item)); });section.appendChild(ul); }target.appendChild(section);
    });
  }
  function broadRules(document) {
    var names = [];
    function contains(values, target) { return list(values).some(function (value) { return typeof value === "string" && value.trim().toLowerCase() === target; }); }
    list(document.acls).forEach(function (rule, index) {
      if (rule && typeof rule.action === "string" && rule.action.trim().toLowerCase() === "accept" && contains(rule.src, "*") && contains(rule.dst, "*:*") ) names.push(ruleName("acls", {rule: rule, indexes: [index]}));
    });
    list(document.grants).forEach(function (rule, index) {
      if (rule && contains(rule.src, "*") && contains(rule.dst, "*") && contains(rule.ip, "*")) names.push(ruleName("grants", {rule: rule, indexes: [index]}));
    });
    return names;
  }
  async function preview() {
    if (!hasDraft() || state.conflict || state.busy) return;state.busy = true;policyControls();var target = null;
    try {
      var candidate = clone(state.draft), revision = state.revision;
      var result = await ui.api("/api/v1/package/policy/preview", {method: "POST", body: {revision: revision, document: candidate}});
      if (!same(candidate, state.draft) || revision !== state.revision) throw new Error(t("The draft changed during validation. Preview it again."));
      if (typeof result.diff !== "string") throw new Error(t("The server did not return a policy diff."));state.preview = {document: candidate, revision: revision};summary();$("policy-diff").textContent = result.diff || t("No textual changes.");
      var wide = broadRules(candidate), wideWarning = $("wide-rule-warning");wideWarning.hidden = !wide.length;
      wideWarning.textContent = t("A broad explicit rule remains ({rules}). ACLs and grants are cumulative: a narrow grant does not remove access provided by another rule. Review these rules and the server diff; this warning does not cover every broad rule.", {rules: wide.join(", ")});
      var warning = $("preview-warning");warning.hidden = !result.implicitAllowAllBefore;
      var ends = result.implicitAllowAllBefore && !result.implicitAllowAllAfter;warning.className = ends ? "pkg-notice pkg-policy-warning" : "pkg-note";
      warning.textContent = ends ? LAST_OPEN + " " + t("The list below does not name the connections that stop. Check that you keep access to administration and recovery.") : t("Every machine can still reach every other machine, because the policy has no access rule.");
      $("policy-preview").hidden = false;target = $("preview-title");ui.message(t("Server validation passed. Review the changes before applying."));
    } catch (error) { failure(error, t("Preview failed"));target = $("message"); }
    finally { state.busy = false;policyControls(); }
    reveal(target, "start");
  }
  function apply() {
    if (!state.preview || !same(state.preview.document, state.draft) || state.conflict) return;
    confirmAction(t("Apply this policy?"), t("This saves the network and SSH policy and briefly restarts Headscale. Connections may be interrupted while the server restarts. Confirm that the preview and access to administration and recovery have been checked."), t("Apply policy"), async function () {
      state.busy = true;policyControls();try { var data = await ui.api("/api/v1/package/policy", {method: "PUT", body: {revision: state.preview.revision, document: state.preview.document}});snapshot(data);return function () { announce(t("Policy applied. The saved version is shown below.")); }; }
      catch (error) { failure(error, t("Application failed"));throw error; }finally { state.busy = false;policyControls(); }
    }, false, t("Updating the policy, restarting Headscale and waiting for the health check…"));
  }
  function restore() {
    if (!state.rollback || state.conflict) return;
    confirmAction(t("Restore the previous policy?"), t("This restores the previous policy file and briefly restarts Headscale. Connections may be interrupted while the server restarts. If the previous policy was more open, restoration may reopen access between devices. Check its rules and recovery access. Rules removed with a deleted device come back too, and another device may since have received its address. Any draft in this browser will be discarded."), t("Restore previous version"), async function () {
      state.busy = true;policyControls();try { snapshot(await ui.api("/api/v1/package/policy/restore", {method: "POST", body: {revision: state.revision}}));return function () { announce(t("Previous policy applied. The saved version is shown below.")); }; }
      catch (error) { failure(error, t("Restore failed"));throw error; }finally { state.busy = false;policyControls(); }
    }, true, t("Restoring the policy, restarting Headscale and waiting for the health check…"));
  }
  function renderRoutes() {
    var container = $("routes-list");container.replaceChildren();
    if (!state.routes.length) { container.appendChild(ui.element("p", "pkg-empty", t("No machines with routes were returned.")));return; }
    state.routes.forEach(function (node) {
      var available = list(node.availableRoutes), approved = list(node.approvedRoutes), serving = list(node.subnetRoutes), all = Array.from(new Set(available.concat(approved, serving)));
      if (!all.length) return;
      var item = ui.element("div", "pkg-policy-item"), form = ui.element("form"), inputs = [];
      item.appendChild(ui.element("h4", "", (node.name || t("Machine {id}", {id: node.id})) + " (#" + node.id + ")"));factList(item, t("Announced"), available);factList(item, t("Approved"), approved);factList(item, t("Serving"), serving);
      var paths = ui.element("div", "pkg-policy-routes"), exits = ["0.0.0.0/0", "::/0"], exitInput = null, exitTouched = false;
      all.filter(function (route) { return !exits.includes(route); }).forEach(function (route) {
        var label = ui.element("label", "pkg-check"), box = ui.element("input");box.type = "checkbox";box.value = route;box.checked = approved.includes(route);box.disabled = !available.includes(route) && !box.checked;
        label.append(box, document.createTextNode(available.includes(route) ? t("{route} — subnet", {route: route}) : t("{route} — subnet (not currently announced)", {route: route})));paths.appendChild(label);inputs.push(box);
      });
      if (all.some(function (route) { return exits.includes(route); })) {
        var exitLabel = ui.element("label", "pkg-check"), anyApproved = exits.some(function (route) { return approved.includes(route); });
        var allApproved = exits.every(function (route) { return approved.includes(route); });
        var bothAllowed = exits.every(function (route) { return available.includes(route) || approved.includes(route); });
        exitInput = ui.element("input");exitInput.type = "checkbox";exitInput.checked = anyApproved;exitInput.indeterminate = anyApproved && !allApproved;exitInput.disabled = !bothAllowed && !anyApproved;
        exitInput.addEventListener("change", function () {
          if (exitInput.checked && !bothAllowed) { exitInput.checked = anyApproved;exitInput.indeterminate = anyApproved && !allApproved;ui.message(t("Both exit routes must be announced or already approved before enabling an exit node."), true);return; }
          exitTouched = true;exitInput.indeterminate = false;
        });
        exitLabel.append(exitInput, document.createTextNode(t("Approve exit node (IPv4 and IPv6)")));paths.appendChild(exitLabel);
        var detail = !bothAllowed ? t("Both exit routes must be announced or already approved before enabling this exit node.") : anyApproved && !allApproved ? t("Only one exit route is approved. Choose whether to approve both or remove the approval before saving.") : t("Headscale approves or removes both exit routes together.");
        paths.appendChild(ui.element("p", "pkg-field-help", detail));
      }
      form.appendChild(paths);
      var save = ui.element("button", "pkg-button", t("Save approvals"));save.type = "submit";form.appendChild(save);
      form.addEventListener("submit", function (event) {
        event.preventDefault();
        if (exitInput && exitInput.indeterminate && !exitTouched) { ui.message(t("Choose whether to approve or remove both exit routes before saving."), true);return; }
        var selected = inputs.filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
        if (exitInput) {
          if (exitTouched && exitInput.checked) selected = selected.concat(exits);
          else if (!exitTouched) selected = selected.concat(approved.filter(function (route) { return exits.includes(route); }));
        }
        if (same(selected.slice().sort(), approved.slice().sort())) { ui.message(t("No route approval changes."));return; }
        var name = node.name || t("machine {id}", {id: node.id});
        confirmAction(t("Save route approvals?"), selected.length ? t("Approvals take effect immediately for {name}. Requested approvals: {routes}. Access permissions are configured separately.", {name: name, routes: selected.join(", ")})
          : t("Approvals take effect immediately for {name}. Requested approvals: none. Access permissions are configured separately.", {name: name}), t("Save approvals"), async function () {
          save.disabled = true;try { var data = await ui.api("/api/v1/package/routes", {method: "PUT", body: {nodeId: node.id, revision: node.revision, approvedRoutes: selected}});if (!Array.isArray(data.nodes)) throw new Error(t("The server did not return the updated routes."));state.routes = data.nodes;renderRoutes();ui.message(t("Route approvals saved. The server's current state is shown.")); }
          catch (error) { if (error.status === 409) { save.dataset.stale = "true";ui.message(t("Routes changed on the server. Reload routes before saving approvals."), true); } else ui.message(t("Route approvals could not be saved: {reason}", {reason: error.message}), true);throw error; }
          finally { save.disabled = save.dataset.stale === "true"; }
        });
      });item.appendChild(form);container.appendChild(item);
    });
    if (!container.children.length) container.appendChild(ui.element("p", "pkg-empty", t("No announced or approved routes.")));
  }
  async function loadRoutes() {
    $("refresh-routes").disabled = true;try { var data = await ui.api("/api/v1/package/routes");if (!Array.isArray(data.nodes)) throw new Error(t("Invalid routes response."));state.routes = data.nodes;renderRoutes(); }
    catch (error) { $("routes-list").replaceChildren(ui.element("p", "pkg-empty", t("Routes could not be loaded. Try Reload routes.")));ui.message(error.message, true); }
    finally { $("refresh-routes").disabled = false; }
  }
  $("add-group").addEventListener("click", function () { groupEditor(null); });$("add-grant").addEventListener("click", function () { ruleEditor("grants", null); });
  $("add-acl").addEventListener("click", function () { ruleEditor("acls", null); });$("add-ssh").addEventListener("click", function () { ruleEditor("ssh", null); });$("add-ipv4-off").addEventListener("click", function () { ipv4OffEditor(null); });
  $("preview-policy").addEventListener("click", preview);$("apply-policy").addEventListener("click", apply);$("restore-policy").addEventListener("click", restore);
  $("refresh-policy").addEventListener("click", function () {
    var refocus = function () { $("refresh-policy").focus(); };
    if (hasDraft()) confirmAction(t("Discard this draft?"), t("Reloading replaces the local draft with the active policy."), t("Discard and reload"), async function () { await loadPolicy();return refocus; }, true);else loadPolicy().then(refocus);
  });
  $("refresh-routes").addEventListener("click", function () { ui.message("");loadRoutes(); });
  page.guard(hasDraft);
  var loaded = Promise.allSettled([ui.api("/api/v1/user"), ui.api("/api/v1/node")]).then(function (results) {
    if (results[0].status === "fulfilled") state.users = list(results[0].value.users);
    if (results[1].status === "fulfilled") { state.nodes = list(results[1].value.nodes);state.nodesLoaded = true; }
    renderPolicy();
    if (results.some(function (result) { return result.status === "rejected"; })) ui.message(t("Some users or machines could not be loaded. Existing entries are preserved; reload the page to retry the pickers."), true);
  });
  var versions = ui.api("/api/v1/package/ip-versions").then(function (data) {
    state.ipv6Off = data.editable !== false && data.ipv6 === false;policyControls();if (state.draft !== null) renderIPv4Off();
  }).catch(function () { /* The choice then relies on the addresses of the machines. */ });
  return Promise.all([loaded, loadPolicy(), loadRoutes(), versions]);
});
