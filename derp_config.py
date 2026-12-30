#!/usr/bin/env python3
"""Advertise Cloudron's public STUN port without changing its container listener."""
import copy
import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

import yaml


MANAGED_MAP = "/run/headscale/cloudron-derp.yaml"
CONTAINER_STUN_PORT = 3478  # containerPort of DERP_PORT in CloudronManifest.json.


def _child(mapping, key):
    if not isinstance(mapping, yaml.MappingNode):
        raise ValueError("not a mapping")
    return next((value for name, value in mapping.value if name.value == key), None)


def _line_start(text, index):
    return text.rfind("\n", 0, index) + 1


def _edit_list(text, node, values):
    """Drop or append plain entries of a block list; other changes replace it."""
    kept = [item for item in node.value if isinstance(item, yaml.ScalarNode) and item.value in values]
    if node.flow_style or not kept or [item.value for item in kept] != values[:len(kept)]:
        start = node.start_mark.index
        end = node.end_mark.index if node.flow_style else node.value[-1].end_mark.index
        before = text[:start].rstrip()
        # Bring an emptied block list back to the line of its key.
        text_before = before + " " if before.endswith(":") else text[:start]
        return text_before + json.dumps(values) + text[end:]
    newline = text.find("\n", kept[-1].end_mark.index)
    end = len(text) if newline < 0 else newline
    lines = "".join("\n" + " " * node.start_mark.column + "- " + json.dumps(value) for value in values[len(kept):])
    spans = [(end, end, lines)]
    for item in node.value:
        if item not in kept:
            newline = text.find("\n", item.end_mark.index)
            spans.append((_line_start(text, item.start_mark.index), len(text) if newline < 0 else newline + 1, ""))
    for start, stop, replacement in sorted(spans, reverse=True):
        text = text[:start] + replacement + text[stop:]
    return text


def _edit_value(text, path, value):
    parent = yaml.compose(text, Loader=yaml.SafeLoader)
    for key in path[:-1]:
        parent = _child(parent, key)
    node = _child(parent, path[-1])
    if node is None:
        # A new key goes above its first sibling, at the same indentation.
        if parent.flow_style or not parent.value:
            raise ValueError("no block mapping to extend")
        first = parent.value[0][0].start_mark
        start = _line_start(text, first.index)
        return text[:start] + " " * first.column + path[-1] + ": " + json.dumps(value) + "\n" + text[start:]
    if isinstance(value, list) and isinstance(node, yaml.SequenceNode) and node.value:
        return _edit_list(text, node, value)
    start, end = node.start_mark.index, node.end_mark.index
    return text[:start] + (" " if start == end else "") + json.dumps(value) + text[end:]


def _same(left, right):
    return yaml.safe_dump(left) == yaml.safe_dump(right)


def edit(text, changes):
    """Set values in YAML text, keeping its comments and layout where possible.

    changes maps key paths (tuples) to values. The result is always parsed and
    compared with the intended document; when a targeted edit cannot express it,
    the whole document is written again. Returns the text and whether the layout
    was kept.
    """
    expected = copy.deepcopy(yaml.safe_load(text))
    for path, value in changes.items():
        parent = expected
        for key in path[:-1]:
            parent = parent.setdefault(key, {})
        parent[path[-1]] = value
    result = text
    try:
        for path, value in changes.items():
            result = _edit_value(result, path, value)
        if _same(yaml.safe_load(result), expected):
            return result, True
    except (ValueError, AttributeError, IndexError, yaml.YAMLError):
        pass
    return yaml.safe_dump(expected, sort_keys=False), False


def public_stun_port(environment):
    """Cloudron removes DERP_PORT when the port is switched off for the app."""
    port = environment.get("DERP_PORT")
    if port is None and environment.get("CLOUDRON") == "1":
        return "0"
    return port


def unreached_listener(server, public_port):
    """The STUN listener that Cloudron's port does not lead to, or None.

    Cloudron forwards its public port to CONTAINER_STUN_PORT on the container's
    own address, whatever config.yaml says.
    """
    if public_port is None or not str(public_port).isdigit() or not int(public_port):
        return None
    listener = str(server.get("stun_listen_addr") or "0.0.0.0:%d" % CONTAINER_STUN_PORT)
    host, _, port = listener.rpartition(":")
    return None if host in ("", "0.0.0.0", "[::]") and port == str(CONTAINER_STUN_PORT) else listener


def plan(text, public_port, map_path=MANAGED_MAP):
    """Return (new config text, runtime map or None, whether the layout was kept)."""
    config = yaml.safe_load(text)
    derp = config.get("derp") or {}
    server = derp.get("server") or {}
    paths = derp.get("paths") or []
    if public_port is None:
        if map_path not in paths:
            return text, None, True
        public_port = server.get("stun_listen_addr", "0.0.0.0:3478").rsplit(":", 1)[-1]
    if not str(public_port).isdigit() or not 0 <= int(public_port) <= 65535:
        raise ValueError("Invalid Cloudron DERP_PORT")
    if not server.get("enabled"):
        if map_path not in paths:
            return text, None, True
        text, kept = edit(text, {("derp", "paths"): [item for item in paths if item != map_path],
                                 ("derp", "server", "automatically_add_embedded_derp_region"): True})
        return text, None, kept
    # An explicit, independently managed DERP map remains the operator's choice.
    if not server.get("automatically_add_embedded_derp_region", True) and map_path not in paths:
        return text, None, True
    origin = urlsplit(config["server_url"])
    if origin.scheme not in ("http", "https") or not origin.hostname or origin.username or origin.password:
        raise ValueError("Invalid Headscale server_url for the DERP map")
    region_id = int(server.get("region_id", 999))
    node = {"name": str(region_id), "regionid": region_id, "hostname": origin.hostname,
            "derpport": origin.port or (443 if origin.scheme == "https" else 80),
            "stunport": int(public_port) if int(public_port) else -1,
            "ipv4": server.get("ipv4") or "", "ipv6": server.get("ipv6") or ""}
    region = {"regionid": region_id, "regioncode": server.get("region_code", "headscale"),
              "regionname": server.get("region_name", "Headscale Embedded DERP"), "nodes": [node]}
    kept = True
    if server.get("automatically_add_embedded_derp_region", True) or map_path not in paths:
        text, kept = edit(text, {("derp", "server", "automatically_add_embedded_derp_region"): False,
                                 ("derp", "paths"): paths if map_path in paths else paths + [map_path]})
    return text, yaml.safe_dump({"regions": {region_id: region}}, sort_keys=False), kept


def configure(path, public_port, map_path=MANAGED_MAP):
    path = Path(path)
    text = path.read_text()
    updated, runtime_map, _ = plan(text, public_port, map_path)
    if runtime_map is not None:
        target = Path(map_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(runtime_map)
        backup = path.with_name(path.name + ".before-cloudron-derp")
        if updated != text and not backup.exists():
            # config.yaml may hold an OIDC client secret.
            with os.fdopen(os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
                handle.write(text)
    if updated != text:
        path.write_text(updated)
    return runtime_map is not None


if __name__ == "__main__":
    configure(sys.argv[1], public_stun_port(os.environ))
