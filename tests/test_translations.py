"""Every text of the console exists in each language file, with the same variables."""
import ast
from html.parser import HTMLParser
import itertools
import json
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
LANGUAGES = sorted((WEB / "lang").glob("*.json"))
STRING = r'"((?:[^"\\]|\\.)*)"'
VOID = {"input", "br", "img", "hr"}
ATTRIBUTES = ("placeholder", "title", "aria-label")
# Names, values and code, the same in every language.
UNTRANSLATED = {"Headscale", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "Accept", "Content-Type", "Escape"}


class Page(HTMLParser):
    """A page as nested lists: [tag, attributes, children]."""

    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.root = ["root", {}, []]
        self.open = [self.root]
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        node = [tag, dict(attrs), []]
        self.open[-1][2].append(node)
        if tag not in VOID and tag not in ("meta", "link"):
            self.open.append(node)

    def handle_endtag(self, tag):
        if tag not in VOID and self.open[-1][0] == tag:
            self.open.pop()

    def handle_data(self, data):
        self.open[-1][2].append(data)


def find(node, tag):
    if node[0] == tag:
        return node
    for child in node[2]:
        found = find(child, tag) if isinstance(child, list) else None
        if found:
            return found
    return None


def text_of(node):
    return "".join(child if isinstance(child, str) else text_of(child) for child in node[2])


def readable(text):
    return any(character.isalpha() for character in text)


def describe(node, count):
    """The notation of describe() in web/language.js."""
    out = ""
    for child in node[2]:
        if isinstance(child, str):
            out += re.sub(r"\s+", " ", child)
            continue
        count[0] += 1
        number = count[0]
        out += f"<{number}>{describe(child, count)}</{number}>" if readable(text_of(child)) else f"<{number}/>"
    return out


def html_texts(node):
    for name in ATTRIBUTES:
        if readable(node[1].get(name) or ""):
            yield node[1][name]
    if any(isinstance(child, str) and child.strip() for child in node[2]):
        text = describe(node, [0]).strip()
        if readable(re.sub(r"</?\d+/?>", "", text)):
            yield text
        pending = [child for child in node[2] if isinstance(child, list)]
        while pending:
            child = pending.pop()
            yield from (child[1][name] for name in ATTRIBUTES if readable(child[1].get(name) or ""))
            pending += [item for item in child[2] if isinstance(item, list)]
        return
    for child in node[2]:
        if isinstance(child, list):
            yield from html_texts(child)


def page_texts(path):
    root = Page(path.read_text()).root
    title = text_of(find(root, "title")).split(" · ")
    return {text for text in title if text != "Headscale"} | set(html_texts(find(root, "main")))


def unquote(text):
    return json.loads('"' + text + '"')


def script_texts(path):
    """The literal texts given to t(), phrase() and n(); for n(), the plural one."""
    source = path.read_text()
    single = re.findall(r"\b(?:t|phrase)\(\s*" + STRING, source)
    counted = re.findall(r"\bn\([^\"]*?,\s*" + STRING + r",\s*" + STRING, source)
    return {unquote(text) for text in single}, {unquote(many): unquote(one) for one, many in counted}


def unwrapped(path):
    """Texts that look readable but are not given to a translation function."""
    source = re.sub(r"(?m)^\s*//.*$", "", path.read_text())
    source = re.sub(r"\bn\([^\"]*?,\s*" + STRING + r",\s*" + STRING, "n(", source)
    source = re.sub(r"\b(?:t|phrase|register)\(\s*" + STRING, "t(", source)
    found = {unquote(text) for text in re.findall(STRING, source)}
    return {text for text in found - UNTRANSLATED if re.search(r"[A-Z][a-z]+|[a-z]+ [a-z]+ [a-z]+|^ ?[a-z]+ [a-z]+ ?$|^ [a-z]+ $|[“”…]", text)
            and not re.match(r"^(\.?pkg-|[#.\[:]|/web|/api|[MA]\d|button:|a\[|details|input)|^[a-z]+[A-Z]\w*$", text)}


def variables(text):
    return sorted(re.findall(r"\{\+?\w+\}|</?\d+/?>", text))


def shared_scripts():
    return sorted(path for path in WEB.glob("*.js") if path.name != "language.js")


class PageTextTests(unittest.TestCase):
    # Words that the scripts compare or that stay in English on purpose.
    KEPT = {
        "Active", "Expired", "Used",  # Key states, shown through stateName().
        "AbortError", "Page changed", "View unavailable",  # Never displayed.
        "Language",  # Also in English, for whoever cannot read the current language.
        "Enter", "Grant", "…", "IPv4", "IPv6", "Linux", "Windows", "Mac",
    }

    def setUp(self):
        self.texts, self.counted = set(), {}
        for path in WEB.glob("*.html"):
            self.texts |= page_texts(path)
        for path in shared_scripts():
            single, counted = script_texts(path)
            self.texts |= single
            self.counted |= counted

    def test_scripts_translate_what_they_show(self):
        for path in shared_scripts():
            with self.subTest(script=path.name):
                self.assertEqual({text for text in unwrapped(path) - self.KEPT if not text.startswith("X-") and "tailscale" not in text.lower() and text != "use strict"}, set())

    def test_every_text_has_a_translation(self):
        for path in LANGUAGES:
            texts = json.loads(path.read_text())["texts"]
            with self.subTest(language=path.stem):
                self.assertEqual((self.texts | set(self.counted)) - set(texts), set(), "Add these texts")
                self.assertEqual(set(texts) - self.texts - set(self.counted), set(), "Remove these texts")

    def test_translations_keep_variables_and_plural_forms(self):
        for path in LANGUAGES:
            data = json.loads(path.read_text())
            for source, text in (data["texts"] | data["messages"]).items():
                with self.subTest(language=path.stem, text=source):
                    self.assertEqual(isinstance(text, dict), source in self.counted)
                    for form in text.values() if isinstance(text, dict) else [text]:
                        self.assertTrue(form.strip())
                        ignored = {"{count}"} if isinstance(text, dict) else set()
                        self.assertEqual({name.replace("+", "") for name in variables(source)} - ignored,
                                         {name.replace("+", "") for name in variables(form)} - ignored)
                    if isinstance(text, dict):
                        self.assertIn("other", text)


class ServerMessageTests(unittest.TestCase):
    """The console translates the texts composed by the server from their English wording."""
    SOURCES = sorted([*ROOT.glob("*.py"), *ROOT.glob("admin/*.py")])
    VALUE = "VALUE"
    SENTENCE = re.compile(r"[A-Za-z]{2,} [a-z]{2,}")
    # The user reads these whatever they look like.
    SHOWN = {"SettingsError", "PairingError", "send_text_response"}
    # Logs, commands and SQL. relay.py answers reply() in plain text, of which the console shows only the status.
    INTERNAL = {"print", "log_message", "reply", "execute", "write"}
    # Caught where they are raised. The gateway's ValueErrors are shown, and so are
    # the reasons that ip_versions.py stores when it refuses a change.
    CAUGHT = {"ValueError", "OSError", "HTTPException"}
    SHOWN_ERRORS = {("gateway_settings.py", "ValueError"), ("ip_versions.py", "OSError"), ("ip_versions.py", "ValueError")}
    EXCLUDED = {
        # Completed by rule_label(): see test_composed_texts.
        "SSH rule", "Node attribute", "Policy test", "SSH test",
        # Caught by GatewayManager.tick(), which shows its own message.
        "Headscale enrollment key was not returned",
        # Caught by IpVersionManager and ConfigManager while they wait for Headscale.
        "an IPv4 address changed", "an IPv6 address is not as planned", "an IPv6 address is left",
        # The name of a rule in the policy file, the same in every language.
        "Cloudron apps access",
        # A name in the relay map, for the devices.
        "Headscale Embedded DERP",
        # HTTP headers and code, not sentences.
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    }

    @classmethod
    def expand(cls, node, scope, tree, seen=()):
        """The texts an expression can give, or None when it is not a text. Unknown parts become VALUE."""
        def part(item):
            return cls.expand(item, scope, tree, seen) or [cls.VALUE]
        if isinstance(node, ast.Constant):
            return [node.value] if isinstance(node.value, str) else None
        if isinstance(node, ast.JoinedStr):
            parts = [part(item.value if isinstance(item, ast.FormattedValue) else item) for item in node.values]
            return ["".join(items) for items in itertools.product(*parts)]
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            if not cls.expand(node.left, scope, tree, seen) and not cls.expand(node.right, scope, tree, seen):
                return None
            return [left + right for left in part(node.left) for right in part(node.right)]
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod) and cls.expand(node.left, scope, tree, seen):
            return [re.sub(r"%[sd]", cls.VALUE, text) for text in part(node.left)]
        if isinstance(node, ast.IfExp):
            return part(node.body) + part(node.orelse) if cls.expand(node.body, scope, tree, seen) else None
        if isinstance(node, ast.BoolOp) and isinstance(node.op, ast.Or):
            found = [text for item in node.values for text in cls.expand(item, scope, tree, seen) or []]
            return found or None
        if isinstance(node, ast.Name) and scope is not None and node.id not in seen:
            names = [argument.arg for argument in scope.args.args if argument.arg != "self"]
            if node.id in names:  # The texts given by the callers.
                position = names.index(node.id)
                given = [call.args[position] for call in ast.walk(tree) if isinstance(call, ast.Call)
                         and getattr(call.func, "attr", getattr(call.func, "id", "")) == scope.name
                         and len(call.args) > position]
            else:
                given = [item.value for item in ast.walk(scope) if isinstance(item, ast.Assign)
                         and any(isinstance(target, ast.Name) and target.id == node.id for target in item.targets)]
            texts = [cls.expand(item, scope if node.id not in names else None, tree, (*seen, node.id)) for item in given]
            if texts and all(texts):
                return [text for items in texts for text in items]
        return None

    @classmethod
    def server_texts(cls, path):
        """Every sentence of a Python file that can reach the console."""
        tree = ast.parse(path.read_text())
        found = set()

        def visit(node, scope, shown=False):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Module)):
                scope = scope if isinstance(node, (ast.ClassDef, ast.Module)) else node
                body = node.body[1:] if ast.get_docstring(node) is not None else node.body
                for child in body:
                    visit(child, scope)
                return
            if isinstance(node, ast.Call):
                name = getattr(node.func, "attr", getattr(node.func, "id", ""))
                if name in cls.INTERNAL or name in cls.CAUGHT and (path.name, name) not in cls.SHOWN_ERRORS:
                    return
                if name == "integer":  # Its label is only the start of a sentence.
                    return
                if isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id == "re":
                    for child in node.args[1:]:  # The first one is a pattern.
                        visit(child, scope)
                    return
                shown = name in cls.SHOWN
            if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == "REJECTION_HINTS" for target in node.targets):
                # Pairs of a pattern and of the advice added after Headscale's reason.
                found.update(cls.VALUE + " " + pair.elts[1].value for pair in node.value.elts)
                return
            texts = cls.expand(node, scope, tree) if isinstance(node, ast.expr) else None
            for text in texts or []:
                if cls.SENTENCE.search(text) or shown and re.search("[A-Za-z]", text.replace(cls.VALUE, "")):
                    found.add(text)
            if texts and not isinstance(node, (ast.JoinedStr, ast.BinOp, ast.IfExp, ast.BoolOp)):
                return
            for child in ast.iter_child_nodes(node):
                # The pieces of a text are part of it; look only into the values between them.
                if not texts or not cls.expand(child.value if isinstance(child, ast.FormattedValue) else child, scope, tree):
                    visit(child, scope, shown and not isinstance(node, ast.Call))
        visit(tree, None)
        # Pages, not messages.
        return {text for text in found if "</" not in text and text not in cls.EXCLUDED}

    @staticmethod
    def templates(messages):
        """template() and use() of web/language.js."""
        found = []
        for source in messages:
            parts = re.split(r"(\{\+?\w+\})", source)
            if len(parts) > 1:
                pattern = "".join(r"([\s\S]+?)" if index % 2 else re.escape(part) for index, part in enumerate(parts))
                found.append((len("".join(parts[::2])), source, re.compile(pattern), [part[1:-1] for part in parts[1::2]]))
        return sorted(found, key=lambda item: -item[0])

    def translate(self, text, messages, templates):
        """message() of web/language.js, with the parts that stay in English."""
        if text in messages:
            return messages[text], []
        for _, source, pattern, names in templates:
            match = pattern.fullmatch(text)
            if not match:
                continue
            values, missing = {}, []
            for name, value in zip(names, match.groups()):
                if name[0] == "+":
                    value, rest = self.translate(value, messages, templates)
                    missing += rest
                elif self.SENTENCE.search(value):
                    missing.append(value)
                values[name.lstrip("+")] = value
            return re.sub(r"\{\+?(\w+)\}", lambda item: values[item.group(1)], messages[source]), missing
        return text, [text] if self.SENTENCE.search(text) else []

    def languages(self):
        for path in LANGUAGES:
            messages = json.loads(path.read_text())["messages"]
            yield path.stem, messages, self.templates(messages)

    def assert_translated(self, texts):
        for language, messages, templates in self.languages():
            for text in sorted(texts):
                with self.subTest(language=language, text=text):
                    self.assertEqual(self.translate(text, messages, templates)[1], [])

    def test_every_server_message_is_translated(self):
        for path in self.SOURCES:
            with self.subTest(file=path.name):
                self.assert_translated(self.server_texts(path))

    def test_the_search_finds_each_kind_of_message(self):
        found = set().union(*map(self.server_texts, self.SOURCES))
        for text in ("Policy file is too large",  # Raised.
                     "Invalid request", "Pairing is unavailable",  # Answered.
                     "Gateway port must be between VALUE and VALUE", "This setup expired. Start again from this app",  # Through a parameter.
                     "Nothing was changed: the relay map at VALUE cannot be downloaded, and Headscale does not start without it",
                     "an unnamed server", "the database file is missing", "VALUE has no IPv4 address",  # Inside another message.
                     "VALUE covers VALUE and others only by IPv6", "Gateway disabled",
                     "VALUE Create this group first, or remove it from the rule."):
            self.assertIn(text, found)

    def test_messages_of_the_gateway_program_and_of_caddy(self):
        source = (ROOT / "gateway/main.go").read_text()
        run = source[source.index("\nfunc run("):source.index("\nfunc main(")]
        texts = set(re.findall(r'errors\.New\("([^"]+)"\)', run)) | set(re.findall(r'Message(?:: | = "running", )"([^"]+)"', run))
        texts |= set(re.findall(r'return nil, errors\.New\("([^"]+)"\)', (ROOT / "gateway/node_identity.go").read_text()))
        self.assertIn("Gateway connected; only configured TCP services are exposed", texts)
        texts.remove("unconfigured destination")  # Closes the connection without a message.
        caddy = re.findall(r'\{"message":"([^"]+)"\}', (ROOT / "Caddyfile.console").read_text())
        self.assertTrue(caddy)
        self.assert_translated(texts | set(caddy))

    def test_composed_texts(self):
        """Real texts with everything that the server joins, down to Headscale's own reasons."""
        self.assert_translated((
            "SSH rule “Admins”", "SSH rule 2", "Node attribute 1", "Policy test 1 names an IPv6 address", "Host alias nas",
            "ACL “Web” covers all devices, nas only by IPv6",
            "Nothing was changed: no free IPv6 address",
            "Nothing was changed. First correct: nas has no IPv4 address; ACL 1 covers nas only by IPv6; ACL “Web” covers "
            "laptop, nas only by IPv6; Node attribute 1 already turns IPv4 off for some devices; they would have no address left",
            "Nothing was changed. First correct: ACL 1 names fd7a:115c:a1e0::9, which no present device had: a new device could receive it",
            'Headscale rejected the policy: multiple errors: group not defined in policy: "group:x"; src=tag not found: "tag:x"; '
            'host not defined in policy: "zz". Create this group first, or remove it from the rule. Add this tag to the policy\'s '
            '"tagOwners" section first; this page cannot edit that section. Use a name from the policy\'s "hosts" section, an IP '
            'address, or a user name ending with @.',
            'Headscale rejected the policy: ACL “Web”: dst="*:99999": port range "99999": port number out of range. '
            'Use ports from 1 to 65535, or * for every port.',
            "Policy update failed; previous policy restored and Headscale is healthy. Headscale rejected the policy: test(s) failed: "
            "alice@ -> nas:80: expected ALLOWED, got DENIED; alice@ -> nas:81 (tcp): expected DENIED, got ALLOWED. The policy's "
            '"tests" section lists access that must stay allowed or denied. Change the rules so that every test passes.',
            'renaming node: "Bad_Name" is not a valid DNS label: "Bad_Name" is not a valid DNS label: contains invalid character \'_\'',
        ))

    def test_each_template_wins_for_its_own_text(self):
        for language, messages, templates in self.languages():
            for _, source, _, _ in templates:
                text = re.sub(r"\{\+?\w+\}", self.VALUE, source)
                with self.subTest(language=language, template=source):
                    self.assertEqual(next(item[1] for item in templates if item[2].fullmatch(text)), source)

    def test_an_unknown_message_is_noticed(self):
        for _, messages, templates in self.languages():
            for text in ("The moon is not available", "Nothing was changed: the moon is in the way", "The moon rose. Try again later.",
                         "Headscale rejected the policy: the moon is in the way; user not found."):
                self.assertTrue(self.translate(text, messages, templates)[1], text)

    def test_translations_keep_the_values(self):
        for language, messages, _ in self.languages():
            for source, text in messages.items():
                with self.subTest(language=language, text=source):
                    self.assertEqual(set(re.findall(r"\{(\w+)\}", source.replace("{+", "{"))), set(re.findall(r"\{(\w+)\}", text)))
