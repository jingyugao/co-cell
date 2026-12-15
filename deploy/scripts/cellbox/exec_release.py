"""Build a private execution-only workload for the mounted Cellbox release selector."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tempfile

from harness_release import PRODUCT, file_hash, pack_tree, tool_assets


def pack(node, server, profile, output):
    version = json.loads((PRODUCT / "runtime-packages.json").read_text())["codexLinuxX64"]["version"]
    if subprocess.check_output([server, "--version"], timeout=5, text=True).strip() != f"codex-exec-server {version}":
        raise ValueError("exec-server version must match the central Codex package")
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        for subdir in ("bin", "assets/cli/init", "protected"):
            (root / subdir).mkdir(parents=True)
        shutil.copy(node, root / "bin/node")
        shutil.copy(server, root / "bin/codex-exec-server")
        tool_assets(root)
        shutil.copy(PRODUCT / "release-shell.mjs", root)
        shutil.copy(PRODUCT / "exec-only.mjs", root)
        # Only site bootstrap assets, never its old launch, agent.yaml or a user's HOME.
        for name in ("initialize.mjs", "gitlab-connect.mjs", "box-init.url"):
            source = profile / "cli/init" / name
            if source.is_symlink() or not source.is_file():
                raise ValueError("Missing or unsafe site initializer")
            shutil.copy(source, root / "assets/cli/init" / name)
        (root / "launch").write_text('#!/bin/sh\nset -eu\nroot=${0%/*}\nexec "$root/bin/node" "$root/exec-only.mjs"\n')
        # Mounted setup is invoked as root. HOME initialization must run only as the workload user.
        (root / "protected/setup").write_text("#!/bin/sh\nexit 0\n")
        for name in ("launch", "protected/setup", "bin/node", "bin/codex-exec-server"):
            (root / name).chmod(0o755)
        pack_tree(root, output)
    return file_hash(output).hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("node", "exec-server", "profile", "output"):
        parser.add_argument("--" + arg, type=Path, required=True)
    args = parser.parse_args()
    print(pack(args.node, args.exec_server, args.profile, args.output))
