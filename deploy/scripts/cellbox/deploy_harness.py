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


def enabled(name):
    value = os.environ.get(name, "0")
    if value not in ("0", "1"):
        raise ValueError(f"{name} must be 0 or 1")
    return value == "1"


def publish_remote(host, shared, bundle, digest, ref, mirror=None, *, sudo=False):
    if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.@-]*", host):
        raise ValueError("Use an SSH hostname or alias for COCELL_HARNESS_PUBLISH_HOST")
    options = ["-oBatchMode=yes", "-oConnectTimeout=15"]
    expected = harness_release.deployment_receipt(digest, ref, shared, mirror)
    if sudo:
        with tempfile.TemporaryFile(dir=bundle.parent) as stream:
            stream.write(expected + b"\n")
            with bundle.open("rb") as source:
                shutil.copyfileobj(source, stream)
            stream.seek(0)
            output = subprocess.check_output(["ssh", *options, "-T", host,
                                              "sudo -n /usr/local/sbin/cocell-publish-harness"],
                                             stdin=stream, timeout=900)
        if output.splitlines()[-1:] != [expected]:
            raise RuntimeError("Missing or incorrect Harness publisher receipt")
        return
    ssh = ["ssh", *options, host]
    stage = subprocess.check_output([*ssh, 'test "$(id -u)" = 0 && mktemp -d /tmp/cocell-harness.XXXXXXXXXX'],
                                    text=True, timeout=30).strip()
    if not re.fullmatch(r"/tmp/cocell-harness\.[a-zA-Z0-9]{10}", stage):
        raise RuntimeError("Unexpected publisher staging directory")
    try:
        # Only upload the carrier for a new version. publish() revalidates cached
        # trees and can rebuild missing receipts directly from the installed tree.
        files = [Path(__file__).with_name(name) for name in
                 ("harness_release.py", "agent_image.py", "claude_plugins.py")]
        for root in ([mirror, shared] if mirror else [shared]):
            version = root / "harness/versions" / digest
            probe = subprocess.run([*ssh, shlex.join(["test", "-d", str(version)])], timeout=30)
            if probe.returncode == 1:
                files.append(bundle)
                break
            probe.check_returncode()
        subprocess.run(["scp", *options, *files, f"{host}:{stage}/"], check=True, timeout=900)
        command = ["python3", f"{stage}/harness_release.py", "publish", f"{stage}/{bundle.name}",
                   "--shared-root", str(shared), "--sha256", digest, "--expected-ref", json.dumps(ref)]
        if mirror:
            command.extend(["--mirror-root", str(mirror)])
        else:
            expected = harness_release.publication_receipt(digest, ref)
        output = subprocess.check_output([*ssh, "umask 022 && " + shlex.join(command)], timeout=900)
        if output.splitlines()[-1:] != [expected]:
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

    sudo = enabled("COCELL_HARNESS_PUBLISH_SUDO")
    if sudo and not host:
        raise ValueError("Sudo publication requires COCELL_HARNESS_PUBLISH_HOST")
    mirror = None
    if enabled("COCELL_HARNESS_MIRROR_SHARED"):
        if not mounts or not mounts.get("publisherHostPath"):
            raise ValueError("Mirroring requires separate hostPath and publisherHostPath")
        mirror = Path(mounts["hostPath"])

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
            publish_remote(host, shared, bundle, digest, ref, mirror, sudo=sudo)
        else:
            previous = os.umask(0o022)
            try:
                receipt = harness_release.publish_deployment(str(bundle), digest, shared, mirror, ref)
                if receipt != harness_release.deployment_receipt(digest, ref, shared, mirror):
                    raise RuntimeError("Missing or incorrect Harness publisher receipt")
            finally:
                os.umask(previous)
