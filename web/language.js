// Loaded in <head>, before the page shows. English is the source text and needs no
// file; web/lang/<code>.json holds every other language, keyed by that text.
// The theme is set here too, so that a page never starts in the wrong one.
(function () {
  "use strict";
  var STORE = "headscale-package-color-mode", dark = matchMedia("(prefers-color-scheme: dark)");
  // Before 1.3.2 the console stored "light" by itself: only the other choices came from the person.
  function choice() {
    try {
      var value = localStorage.getItem(STORE) || localStorage.getItem("headscale-package-theme").replace("light", "system");
      if (["light", "dark", "system"].includes(value)) return value;
    } catch (_) { /* Nothing stored, or private browsing. */ }
    return "system";
  }
  var chosen = choice();
  function show() { document.documentElement.dataset.theme = chosen === "system" ? (dark.matches ? "dark" : "light") : chosen; }
  show();dark.addEventListener("change", show);
  window.HeadscaleTheme = {
    get choice() { return chosen; },
    choose: function (value) { chosen = value;show();try { localStorage.setItem(STORE, value); } catch (_) { /* Kept for this page only. */ } }
  };
})();
(function () {
  "use strict";
  var STORE = "headscale-package-language", names = {en: "English", fr: "Français"};
  var root = document.documentElement, texts = {}, messages = {}, templates = [], plural;
  function own(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }

  function choice() {
    var value;
    try { value = localStorage.getItem(STORE); } catch (_) { /* Private browsing can disable storage. */ }
    return value && own(names, value) ? value : "auto";
  }
  function preferred(test) { return Array.from(navigator.languages || [navigator.language || ""]).find(test); }
  function base(tag) { return tag.toLowerCase().split("-")[0]; }
  var chosen = choice(), browser = preferred(function (tag) { return own(names, base(tag)); });
  var code = chosen !== "auto" ? chosen : browser ? base(browser) : "en";
  // Dates follow the regional format of the browser when it matches the language.
  var locale = preferred(function (tag) { return base(tag) === code; }) || (chosen === "auto" ? undefined : code);

  function fill(text, values) {
    return values ? text.replace(/\{(\w+)\}/g, function (all, name) { return own(values, name) ? String(values[name]) : all; }) : text;
  }
  function t(text, values) { return fill(typeof texts[text] === "string" && own(texts, text) ? texts[text] : text, values); }
  // The plural English text is the key; its translation has one text per plural form.
  function n(count, one, other, values) {
    var forms = own(texts, other) ? texts[other] : null, form = plural.select(count);
    var text = forms && typeof forms === "object" ? forms[form] || forms.other : form === "one" ? one : other;
    return fill(text, Object.assign({count: count}, values));
  }

  // "Open <1>Settings</1> or <2/>": numbered nodes keep their place in each language.
  function build(template, nodes, values) {
    var fragment = document.createDocumentFragment(), open = [fragment], position = 0, tag = /<(\/?)(\d+)(\/?)>/g, match;
    function text(end) { if (end > position) open[open.length - 1].append(fill(template.slice(position, end), values)); }
    while ((match = tag.exec(template))) {
      text(match.index);position = tag.lastIndex;
      if (match[1]) { open.pop();continue; }
      var node = nodes[match[2] - 1];open[open.length - 1].append(node);
      if (!match[3]) { node.replaceChildren();open.push(node); }
    }
    text(template.length);return fragment;
  }
  function phrase(text, nodes, values) { return build(t(text), nodes, values); }

  // The same notation for a piece of a page. tests/test_translations.py mirrors it.
  function readable(text) { return /\p{L}/u.test(text); }
  function describe(node, nodes) {
    return Array.from(node.childNodes).map(function (child) {
      if (child.nodeType === Node.TEXT_NODE) return child.data.replace(/\s+/g, " ");
      if (child.nodeType !== Node.ELEMENT_NODE) return "";
      var number = nodes.push(child);
      return readable(child.textContent) ? "<" + number + ">" + describe(child, nodes) + "</" + number + ">" : "<" + number + "/>";
    }).join("");
  }
  function translate(node) {
    ["placeholder", "title", "aria-label"].forEach(function (name) { if (node.hasAttribute(name)) node.setAttribute(name, t(node.getAttribute(name))); });
    var sentence = Array.from(node.childNodes).some(function (child) { return child.nodeType === Node.TEXT_NODE && child.data.trim(); });
    if (!sentence) { Array.from(node.children).forEach(translate);return; }
    node.querySelectorAll("[placeholder], [title], [aria-label]").forEach(function (child) {
      ["placeholder", "title", "aria-label"].forEach(function (name) { if (child.hasAttribute(name)) child.setAttribute(name, t(child.getAttribute(name))); });
    });
    var nodes = [], text = describe(node, nodes).trim();
    if (own(texts, text) && typeof texts[text] === "string") node.replaceChildren(build(texts[text], nodes));
  }
  function page(node) { if (code !== "en") translate(node); }

  // Texts composed by the server arrive in English. "{name}" stands for any value,
  // and "{+name}" for a value that is itself a server text.
  function message(text) {
    if (code === "en" || typeof text !== "string") return text;
    if (own(messages, text)) return messages[text];
    for (var i = 0; i < templates.length; i++) {
      var match = templates[i].pattern.exec(text);if (!match) continue;
      var values = {};
      templates[i].names.forEach(function (name, index) { values[name.replace("+", "")] = name[0] === "+" ? message(match[index + 1]) : match[index + 1]; });
      return fill(templates[i].text.replace(/\{\+/g, "{"), values);
    }
    return text;
  }
  function template(source) {
    var parts = [];
    var pattern = source.split(/(\{\+?\w+\})/).map(function (part, index) {
      if (index % 2) { parts.push(part.slice(1, -1));return "([\\s\\S]+?)"; }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("");
    return {pattern: new RegExp("^" + pattern + "$"), names: parts, text: messages[source], size: source.replace(/\{\+?\w+\}/g, "").length};
  }

  function use(data) {
    texts = data.texts;messages = data.messages;
    // The most specific text wins when several could match.
    templates = Object.keys(messages).filter(function (source) { return /\{\+?\w+\}/.test(source); }).map(template)
      .sort(function (a, b) { return b.size - a.size; });
  }
  plural = new Intl.PluralRules(code);root.lang = code;
  var ready = Promise.resolve();
  if (code !== "en") {
    root.classList.add("pkg-translating");
    // Without its file, the console stays usable in English.
    ready = fetch("/web/lang/" + code + ".json", {credentials: "same-origin", signal: AbortSignal.timeout(5000)})
      .then(function (response) { return response.json(); }).then(use)
      .catch(function () { code = "en";locale = undefined;root.lang = "en";plural = new Intl.PluralRules("en"); });
  }
  window.HeadscaleLanguage = {
    ready: ready, names: names, choice: chosen, t: t, n: n, phrase: phrase, message: message, page: page,
    get code() { return code; }, get locale() { return locale; },
    choose: function (value) { try { if (value === "auto") localStorage.removeItem(STORE);else localStorage.setItem(STORE, value); } catch (_) { /* As above. */ } }
  };
})();
