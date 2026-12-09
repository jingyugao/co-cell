"""Offline Linux integration check using the pinned Harness, sibling Cellbox and bubblewrap."""
import base64
import json
import os
from pathlib import Path
from queue import Empty, Queue
import re
import shutil
import subprocess
import tarfile
import tempfile
from threading import Thread
import time

import harness_release as release
from claude_plugins import open_directory, plugin_tree


def fixture(assets, name, enabled):
    path = "plugins/fixture-market/" + name
    root = assets / path
    (root / ".claude-plugin").mkdir(parents=True)
    (root / ".claude-plugin/plugin.json").write_text(json.dumps({"name": name, "version": "1.0.0"}))
    (root / "skills/offline-check").mkdir(parents=True)
    (root / "skills/offline-check/SKILL.md").write_text("---\ndescription: Offline fixture\n---\nFixture only.\n")
    record = """import json, os, sys
from pathlib import Path
root = Path(os.environ["CLAUDE_PLUGIN_ROOT"])
def record(event):
    (Path("/work") / (root.name + "." + event)).write_text(json.dumps({"root": str(root), "uid": os.geteuid()}))
"""
    (root / "hook.py").write_text(record + 'record("hook")\n')
    (root / "hooks").mkdir()
    hook = {"type": "command", "command": '/usr/bin/python3 "${CLAUDE_PLUGIN_ROOT}/hook.py"'}
    (root / "hooks/hooks.json").write_text(json.dumps({"hooks": {"SessionStart": [{"hooks": [hook]}]}}))
    (root / "mcp.py").write_text(record + """
for line in sys.stdin:
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        record("mcp")
        result = {"protocolVersion": req["params"]["protocolVersion"], "serverInfo": {"name": "fixture", "version": "1"}, "capabilities": {"tools": {}}}
    elif method == "tools/list":
        result = {"tools": []}
    else:
        print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "error": {"code": -32601, "message": "unknown method"}}), flush=True)
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": req["id"], "result": result}), flush=True)
""")
    server = {"command": "/usr/bin/python3", "args": ["${CLAUDE_PLUGIN_ROOT}/mcp.py"]}
    (root / ".mcp.json").write_text(json.dumps({"mcpServers": {"offline": server}}))
    with open_directory(root) as fd:
        return dict(id=name, marketplace="fixture-market", path=path, digest=plugin_tree(fd), enabled=enabled)


def native_inventory(cmd, work):
    with (work / "stderr").open("w") as stderr, subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True) as proc:
        messages = Queue()

        def read():
            for line in proc.stdout:
                messages.put(json.loads(line))
            messages.put(None)

        Thread(target=read, daemon=True).start()

        def control(subtype):
            proc.stdin.write(json.dumps({"type": "control_request", "request_id": subtype, "request": {"subtype": subtype}}) + "\n")
            proc.stdin.flush()
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                try:
                    message = messages.get(timeout=max(0, deadline - time.monotonic()))
                except Empty:
                    break
                if message is None:
                    raise RuntimeError("Claude exited during " + subtype + ": " + (work / "stderr").read_text()[-1500:])
                reply = message.get("response", {})
                if reply.get("request_id") == subtype:
                    assert reply["subtype"] == "success", reply
                    return reply["response"]
            raise TimeoutError(subtype)

        try:
            init = control("initialize")
            names = {command["name"] for command in init["commands"]}
            assert "demo:offline-check" in names and "off:offline-check" not in names, names
            deadline = time.monotonic() + 15
            while True:
                servers = {s["name"]: s for s in control("mcp_status")["mcpServers"]}
                assert "plugin:off:offline" not in servers, servers
                if servers.get("plugin:demo:offline", {}).get("status") == "connected":
                    return init["claude_code_version"]
                if time.monotonic() >= deadline:
                    raise TimeoutError(str(servers))
                time.sleep(0.1)
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=4)
            except subprocess.TimeoutExpired:
                proc.kill()


def smoke(scratch):
    if os.geteuid() == 0:
        raise RuntimeError("Run this check as the ordinary agent user")
    assets, work = scratch / "assets", scratch / "work"
    work.mkdir()
    plugins = [fixture(assets, "demo", True), fixture(assets, "off", False)]
    (assets / "agent.yaml").write_text(json.dumps({
        "apiVersion": "agents.cellbox.io/v1alpha1", "kind": "AgentConfiguration", "metadata": {"name": "fixture"},
        "spec": {"agents": {"claudeCode": {"plugins": plugins}}}}))
    bundle = scratch / "harness.tar.gz"
    release.pack(release.PRODUCT / "artifacts", shutil.which("node"), bundle, assets)
    revision = release.file_hash(bundle).hexdigest()
    versions = scratch / "releases/versions"
    tree = versions / revision
    tree.mkdir(parents=True)
    with tarfile.open(bundle, "r|gz") as archive:
        release.copy_members(archive, tree)
    selected = "/releases/versions/" + revision
    guest = scratch / "guest.test"
    cellbox = release.PRODUCT.parents[1].parent / "cell-box"
    subprocess.run(["go", "test", "-c", "-o", guest, "./internal/guest"], cwd=cellbox, check=True,
                   env={**os.environ, "GOPROXY": "off", "GOTOOLCHAIN": "local"}, timeout=120)
    # Both namespaces have empty roots and no network or operator home. Only
    # the first maps the caller to root. The second runs the release's Claude.
    sandbox = ["bwrap", "--die-with-parent", "--new-session", "--unshare-net", "--ro-bind", "/usr", "/usr",
               "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
               "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--ro-bind", versions.parent, "/releases",
               "--bind", work, "/work", "--chdir", "/work", "--clearenv", "--setenv", "PATH", "/usr/bin:/bin"]
    result = subprocess.check_output([*sandbox, "--unshare-user", "--uid", "0", "--gid", "0",
                                      "--ro-bind", guest, "/guest.test", "--setenv", "CELLBOX_TEST_CLAUDE_PLUGIN_RELEASE", selected,
                                      "/guest.test", "-test.run=^TestPackagedClaudePluginRelease$", "-test.v"],
                                     stderr=subprocess.STDOUT, text=True, timeout=30)
    assert not list(work.iterdir()), "Guest executed plugin content during materialization"
    fragment = base64.b64decode(re.search(r"PLUGIN_SETTINGS=(\S+)", result)[1], validate=True)
    policy = json.loads(fragment)
    assert policy == {"enabledPlugins": {"demo@fixture-market": True, "off@fixture-market": False},
                      "extraKnownMarketplaces": {"fixture-market": {"autoUpdate": False, "source": {"source": "directory", "path": selected + "/plugins/fixture-market"}}}}
    managed = scratch / "managed"
    (managed / "managed-settings.d").mkdir(parents=True)
    (managed / "managed-settings.d/50-cellbox-plugins.json").write_bytes(fragment)
    home = scratch / "home"
    home.mkdir()
    cli = [*sandbox, "--dir", "/etc", "--ro-bind", "/etc/passwd", "/etc/passwd", "--ro-bind", "/etc/group", "/etc/group",
           "--ro-bind", managed, "/etc/claude-code", "--bind", home, "/home/fixture", "--setenv", "HOME", "/home/fixture",
           "--setenv", "DISABLE_AUTOUPDATER", "1",
           "--setenv", "ANTHROPIC_API_KEY", "offline-fixture", "--setenv", "ANTHROPIC_BASE_URL", "http://127.0.0.1:9",
           selected + "/claude/claude", "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"]
    version = native_inventory(cli, work)
    expected = {"root": selected + "/plugins/fixture-market/demo", "uid": os.geteuid()}
    assert json.loads((work / "demo.hook").read_text()) == expected
    assert json.loads((work / "demo.mcp").read_text()) == expected
    assert not list(work.glob("off.*"))
    print(f"Claude {version}: demo:offline-check, SessionStart uid={expected['uid']}, plugin:demo:offline connected; disabled plugin absent")
    print(f"CLAUDE_PLUGIN_ROOT={expected['root']}")


if __name__ == "__main__":
    os.umask(0o022)
    with tempfile.TemporaryDirectory(prefix="cocell-native-plugin-") as directory:
        smoke(Path(directory))
