"""Package declared Claude plugins and their directory marketplaces without installing them."""
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import unicodedata


DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


@contextmanager
def open_directory(base, parts=()):
    fd = os.open(base, DIR)
    try:
        for part in parts:
            child = os.open(part, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


@dataclass
class TreeBudget:
    entries: int = 4096
    bytes: int = 2 * 1024**3

    def add_entry(self):
        self.entries -= 1
        if self.entries < 0:
            raise ValueError("Too many plugin entries")


def plugin_tree(fd, target=None, budget=None):
    """Hash the exact release tree, optionally writing the same bytes to a private stage."""
    records = {}
    budget = budget or TreeBudget()

    def walk(directory, relative, dest):
        budget.add_entry()
        if os.fstat(directory).st_mode & 0o7000:
            raise ValueError(f"Special permission bits on plugin directory: {relative}")
        records[relative] = "d\0" + "0755\0-"
        if dest is not None:
            dest.mkdir(parents=True)
        with os.scandir(directory) as entries:
            for entry in entries:
                name = entry.name
                if "\\" in name or any(unicodedata.category(c) in ("Cc", "Cs") for c in name):
                    raise ValueError(f"Invalid plugin filename: {name!r}")
                rel = name if relative == "." else relative + "/" + name
                if len(rel.encode()) > 4095 or rel.count("/") >= 64:
                    raise ValueError("Plugin tree exceeds release limits")
                output = dest / name if dest is not None else None
                info = entry.stat(follow_symlinks=False)
                if info.st_mode & 0o7000:
                    raise ValueError(f"Special permission bits in plugin: {rel}")
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(name, DIR, dir_fd=directory)
                    try:
                        walk(child, rel, output)
                    finally:
                        os.close(child)
                    continue
                if not stat.S_ISREG(info.st_mode):
                    raise ValueError(f"Expected a regular plugin file: {rel}")
                budget.add_entry()
                with os.fdopen(os.open(name, FILE, dir_fd=directory), "rb") as src:
                    info = os.fstat(src.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o7000:
                        raise ValueError(f"Unsafe plugin file: {rel}")
                    mode = 0o755 if info.st_mode & 0o111 else 0o644
                    h = hashlib.sha256()
                    with (output.open("xb") if output is not None else nullcontext()) as out:
                        while chunk := src.read(1024 * 1024):
                            budget.bytes -= len(chunk)
                            if budget.bytes < 0:
                                raise ValueError("Plugin exceeds release size limit")
                            h.update(chunk)
                            if out is not None:
                                out.write(chunk)
                    if output is not None:
                        output.chmod(mode)
                    records[rel] = f"f\0{mode:04o}\0{h.hexdigest()}"

    walk(fd, ".", target)
    digest = hashlib.sha256()
    for name in sorted(records):
        digest.update(f"{name}\0{records[name]}\n".encode())
    return "sha256:" + digest.hexdigest()


def package_plugins(root, source, product):
    # Use the same installed YAML parser as AgentProfiles for YAML and JSON.
    read_declarations = """
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const plugins = parse(readFileSync(0, 'utf8'))?.spec?.agents?.claudeCode?.plugins;
process.stdout.write(JSON.stringify(plugins === undefined ? [] : plugins));
"""
    with (root / "agent.yaml").open("rb") as manifest:
        declarations = json.loads(subprocess.check_output(
            ["node", "--input-type=module", "-e", read_declarations],
            stdin=manifest, cwd=product.parents[1], timeout=15))
    if not isinstance(declarations, list) or len(declarations) > 64:
        raise ValueError("Expected at most 64 Claude plugins")
    if not declarations:
        return
    # Identify the already digest-verified vendor binary, before staging any
    # plugin. Keep build credentials, user settings and files out of its HOME.
    with tempfile.TemporaryDirectory() as home:
        result = subprocess.check_output([root / "claude/claude", "--version"], cwd=home, text=True, timeout=10,
                                         stdin=subprocess.DEVNULL, env={"HOME": home, "PATH": os.defpath,
                                         "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"})
    version = re.fullmatch(r"(\d+\.\d+\.\d+) \(Claude Code\)", result.strip())
    if not version:
        raise ValueError("Cannot identify the bundled Claude Code version")
    # Generated Profiles can use the product's bundled plugins. A Profile supplying
    # plugins/ owns the whole input tree, including errors and missing entries.
    if not os.path.lexists(source / "plugins"):
        source = product
    catalogs = {}
    ids = set()
    budget = TreeBudget()
    for p in declarations:
        if not isinstance(p, dict) or set(p) != {"id", "marketplace", "path", "digest", "enabled"}:
            raise ValueError("Invalid Claude plugin fields")
        name, market, path, digest = (p[k] for k in ("id", "marketplace", "path", "digest"))
        if not all(isinstance(s, str) for s in (name, market, path, digest)) or type(p["enabled"]) is not bool:
            raise ValueError("Invalid Claude plugin field types")
        parts = path.split("/")
        if (name in ids or any(len(s) > 64 or not SLUG.fullmatch(s) for s in (name, market))
                or not re.fullmatch(r"sha256:[a-f0-9]{64}", digest) or parts[:2] != ["plugins", market]
                or len(parts) < 3 or len(path.encode()) > 4095 or parts[2] == ".claude-plugin" or any(s in ("", ".", "..") for s in parts)
                or "\\" in path or ":" in path or any(unicodedata.category(c) in ("Cc", "Cs") for c in path)):
            raise ValueError(f"Invalid plugin declaration: {name!r}")
        ids.add(name)
        with open_directory(source, parts) as fd:
            actual = plugin_tree(fd, root / path, budget)
        if actual != digest:
            raise ValueError(f"Plugin {name} digest mismatch: expected {digest}, got {actual}")
        catalogs.setdefault(market, []).append({"name": name, "source": "./" + "/".join(parts[2:])})
    for market, entries in catalogs.items():
        dest = root / "plugins" / market / ".claude-plugin"
        dest.mkdir()
        catalog = {"name": market, "owner": {"name": "Release"}, "plugins": sorted(entries, key=lambda e: e["name"])}
        (dest / "marketplace.json").write_text(json.dumps(catalog, sort_keys=True) + "\n", encoding="utf-8")
    (root / "claude/VERSION").write_text(version[1] + "\n", encoding="ascii")
