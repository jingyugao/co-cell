import io
import json
import os
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import harness_release as release


class ClaudePluginReleaseTest(unittest.TestCase):
    def test_package_pinned_tree_and_local_catalog(self):
        golden = "sha256:7091551dacf0b7169ecc9fcadf17a3e291097048bfa1e6e34fd817b83761f244"
        with TemporaryDirectory() as temp:
            root = Path(temp)
            assets = root / "assets"
            plugin = assets / "plugins/team/tools/demo"
            (plugin / ".claude-plugin").mkdir(parents=True)
            (plugin / ".claude-plugin/plugin.json").write_text('{"name":"demo"}\n')
            (plugin / "empty").mkdir()
            worker = plugin / "worker"
            worker.write_text("#!/bin/sh\nexit 0\n")
            worker.chmod(0o700)
            declaration = dict(id="demo", marketplace="team", path="plugins/team/tools/demo", digest=golden, enabled=True)
            manifest = {"apiVersion": "agents.cellbox.io/v1alpha1", "kind": "AgentConfiguration", "metadata": {"name": "test"},
                        "spec": {"agents": {"claudeCode": {"plugins": [declaration]}}}}
            (assets / "agent.yaml").write_text(json.dumps(manifest))
            node = root / "node"
            node.write_text("#!/bin/sh\ncase $2 in process.versions.node) echo 22.18.0;; *) echo linux-x64;; esac\n")
            node.chmod(0o755)
            pins = json.loads((release.PRODUCT / "runtime-packages.json").read_text())
            for name in release.HARNESS_ARTIFACTS:
                with tarfile.open(root / pins[name]["file"], "w:gz") as vendor:
                    entry = {"claudeAcp": "claude-agent-acp", "codexLinuxX64": "package/vendor/x86_64-unknown-linux-musl/bin/codex",
                             "connectorWs": "package/index.js"}.get(name)
                    if entry:
                        vendor.add(node, entry)
                    if name == "claudeAcp":
                        version = b'#!/bin/sh\n[ "$1" = "--version" ] && echo "2.1.328 (Claude Code)"\n'
                        binary = tarfile.TarInfo("claude")
                        binary.size, binary.mode = len(version), 0o755
                        vendor.addfile(binary, io.BytesIO(version))
            archive = root / "release.tar.gz"
            with patch.object(release, "matches_pin", return_value=True):
                release.pack(root, node, archive, assets)
                first = archive.read_bytes()
                with tarfile.open(archive) as bundle:
                    self.assertEqual(bundle.getmember("co-cell").mode, 0o755)
                    self.assertEqual(bundle.getmember("commands/co-cell").mode, 0o755)
                    self.assertEqual(bundle.getmember("commands/cocell").mode, 0o755)
                    self.assertEqual(bundle.extractfile("commands/co-cell").read(),
                                     bundle.extractfile("commands/cocell").read())
                    self.assertIn(b'co-cell" serve', bundle.extractfile("launch").read())
                    self.assertEqual(bundle.extractfile("product/cocell/project-cli.mjs").read(),
                                     (release.PRODUCT / "project-cli.mjs").read_bytes())
                    self.assertEqual(bundle.extractfile("acp/native-writer.mjs").read(),
                                     (release.PRODUCT / "acp/native-writer.mjs").read_bytes())
                    self.assertEqual(bundle.extractfile("acp/background-tasks.mjs").read(),
                                     (release.PRODUCT / "acp/background-tasks.mjs").read_bytes())
                    path = declaration["path"]
                    self.assertTrue(bundle.getmember(path + "/empty").isdir())
                    self.assertEqual(bundle.getmember(path + "/worker").mode, 0o755)
                    self.assertEqual(bundle.extractfile(path + "/worker").read(), worker.read_bytes())
                    index = json.load(bundle.extractfile("plugins/team/.claude-plugin/marketplace.json"))
                    self.assertEqual(index["plugins"], [{"name": "demo", "source": "./tools/demo"}])
                    self.assertNotIn("assets/" + path + "/worker", bundle.getnames())
                    self.assertEqual(bundle.extractfile("claude/VERSION").read().strip(), b"2.1.328")
                # Host umask, mtimes and source ownership-write bits do not affect packaged modes.
                worker.chmod(0o555)
                os.utime(worker, (100, 100))
                old_umask = os.umask(0o077)
                try:
                    release.pack(root, node, archive, assets)
                finally:
                    os.umask(old_umask)
                self.assertEqual(first, archive.read_bytes())
                for change in ("mode", "link", "parent link", "fifo", "digest"):
                    with self.subTest(change=change):
                        worker.chmod(0o755)
                        if change == "mode":
                            worker.chmod(0o644)
                        elif change == "link":
                            (plugin / "alias").symlink_to(worker)
                        elif change == "parent link":
                            parent = assets / "plugins/team/tools"
                            parent.rename(root / "outside")
                            parent.symlink_to(root / "outside")
                        elif change == "fifo":
                            os.mkfifo(plugin / "pipe")
                        else:
                            worker.write_text("changed")
                        try:
                            with self.assertRaises((ValueError, OSError)):
                                release.pack(root, node, archive, assets)
                            self.assertEqual(first, archive.read_bytes())
                        finally:
                            if change == "link":
                                (plugin / "alias").unlink()
                            if change == "fifo":
                                (plugin / "pipe").unlink()
                            if change == "parent link":
                                parent.unlink()
                                (root / "outside").rename(parent)


if __name__ == "__main__":
    unittest.main()
