"""Publish the mounted Harness before submitting a sandbox template build."""
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile

import harness_release
from mount_config import load_mount_config


def publish_remote(host, shared, bundle, digest, ref):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.@-]*", host):
        raise ValueError("Use an SSH hostname or alias for COCELL_HARNESS_PUBLISH_HOST")
    options = ["-oBatchMode=yes", "-oConnectTimeout=15"]
    ssh = ["ssh", *options, host]
    stage = subprocess.check_output([*ssh, 'test "$(id -u)" = 0 && mktemp -d /tmp/cocell-harness.XXXXXXXXXX'],
                                    text=True, timeout=30).strip()
    if not re.fullmatch(r"/tmp/cocell-harness\.[a-zA-Z0-9]{10}", stage):
        raise RuntimeError("Unexpected publisher staging directory")
    try:
        # Only upload the carrier for a new version. publish() revalidates cached
        # trees and can rebuild missing receipts directly from the installed tree.
        version = shared / "harness/versions" / digest
        probe = subprocess.run([*ssh, shlex.join(["test", "-d", str(version)])], timeout=30)
        files = [Path(__file__).with_name(name) for name in
                 ("harness_release.py", "agent_image.py", "claude_plugins.py")]
        if probe.returncode == 1:
            files.append(bundle)
        else:
            probe.check_returncode()
        subprocess.run(["scp", *options, *files, f"{host}:{stage}/"], check=True, timeout=900)
        command = ["python3", f"{stage}/harness_release.py", "publish", f"{stage}/{bundle.name}",
                   "--shared-root", str(shared), "--sha256", digest, "--expected-ref", json.dumps(ref)]
        output = subprocess.check_output([*ssh, "umask 022 && " + shlex.join(command)], timeout=900)
        if output.splitlines()[-1:] != [harness_release.publication_receipt(digest, ref)]:
            raise RuntimeError("Missing or incorrect Harness publisher receipt")
    finally:
        subprocess.run([*ssh, f"rm -rf -- {stage}"], check=True, timeout=30)


def deploy():
    mounts = load_mount_config()
    root = os.environ.get("COCELL_HARNESS_SHARED_ROOT", "")
    if mounts:
        if not mounts["enabled"]:
            raise ValueError("Sandbox publication requires an enabled sharedDirectory")
        configured = mounts.get("publisherHostPath") or mounts["hostPath"]
        if root and Path(root) != Path(configured):
            raise ValueError("COCELL_HARNESS_SHARED_ROOT conflicts with the configured Harness mount")
        root = configured
    shared = Path(root)
    if not shared.is_absolute() or shared == Path("/") or ".." in shared.parts:
        raise ValueError("Configure mounts.json or an absolute COCELL_HARNESS_SHARED_ROOT")
    host = os.environ.get("COCELL_HARNESS_PUBLISH_HOST", "").strip()
    if not host and (not shared.is_dir() or os.geteuid() != 0):
        raise ValueError("Set COCELL_HARNESS_PUBLISH_HOST or run on the publisher as root with an existing shared root")

    artifacts = harness_release.PRODUCT / "artifacts"
    assets = os.environ.get("COCELL_HARNESS_ASSETS")
    print("Preparing Harness inputs", flush=True)
    harness_release.prepare(artifacts)
    with tempfile.TemporaryDirectory() as directory:
        bundle = Path(directory) / "harness.tar.gz"
        print("Packing Harness", flush=True)
        digest, ref = harness_release.pack(artifacts, Path(shutil.which("node")), bundle,
                                           Path(assets) if assets else None)
        print(f"Publishing Harness to {host or 'localhost'}:{shared}", flush=True)
        if host:
            publish_remote(host, shared, bundle, digest, ref)
        else:
            previous = os.umask(0o022)
            try:
                receipt = harness_release.publish(str(bundle), digest, shared, expected_ref=ref)
                if receipt != harness_release.publication_receipt(digest, ref):
                    raise RuntimeError("Missing or incorrect Harness publisher receipt")
            finally:
                os.umask(previous)
