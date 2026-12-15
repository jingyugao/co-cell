"""Pack pinned Linux/amd64 harnesses, or install a local/S3 release into a Box shared mount."""
import argparse
import base64
import errno
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit
from urllib.request import urlopen

import agent_image
from claude_plugins import open_directory, package_plugins, plugin_tree

PRODUCT = Path(__file__).resolve().parents[2] / "box-wrap"
MAX_SIZE = 2 * 1024**3
HARNESS_ARTIFACTS = ("codexLinuxX64", "claudeAcp", "hindsightHooks", "connectorWs")


def file_hash(path, algorithm="sha256"):
    with path.open("rb") as source:
        return hashlib.file_digest(source, algorithm)


def matches_pin(path, pin):
    if "integrity" in pin:
        algorithm, digest = pin["integrity"].split("-", 1)
        return base64.b64encode(file_hash(path, algorithm).digest()).decode() == digest
    return file_hash(path).hexdigest() == pin["sha256"]


def prepare(artifacts):
    artifacts.mkdir(parents=True, exist_ok=True)
    pins = json.loads((PRODUCT / "runtime-packages.json").read_text())
    for name in HARNESS_ARTIFACTS:
        pin = pins[name]
        target = artifacts / pin["file"]
        if target.is_file() and matches_pin(target, pin):
            continue
        with tempfile.TemporaryDirectory(dir=artifacts) as temp:
            staged = Path(temp) / pin["file"]
            with urlopen(pin["url"], timeout=60) as source, staged.open("xb") as output:
                shutil.copyfileobj(source, output)
            if not matches_pin(staged, pin):
                raise ValueError(f"Incorrect vendor artifact digest for {name}")
            staged.replace(target)


def copy_members(archive, destination, prefix="", only=None, *, allowed=None):
    total = count = 0
    for entry in archive:
        if not entry.name.startswith(prefix):
            continue
        name = entry.name[len(prefix):]
        if not name or (only is not None and name not in only):
            continue
        parts = PurePosixPath(name)
        if parts.is_absolute() or ".." in parts.parts or not parts.parts:
            raise ValueError("Invalid path in release archive")
        if allowed and not allowed(parts.as_posix()):
            raise ValueError("Unexpected path in layer")
        target = destination / parts
        count += 1
        if count > 4096:
            raise ValueError("Too many release archive entries")
        if entry.isdir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        total += entry.size
        if not entry.isfile() or total > MAX_SIZE:
            raise ValueError("Unsupported release archive entry")
        target.parent.mkdir(parents=True, exist_ok=True)
        with archive.extractfile(entry) as src, target.open("xb") as out:
            shutil.copyfileobj(src, out)
        target.chmod(0o755 if entry.mode & 0o111 else 0o644)


def script(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\nset -eu\n" + contents + "\n")
    path.chmod(0o755)


def pack_tree(root, output, *, include=None):
    """Create the same normalized archive used by the Harness packer."""
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as out:
        staged = Path(out.name)
    try:
        with staged.open("wb") as stream, gzip.GzipFile(filename="", fileobj=stream, mode="wb", mtime=0, compresslevel=1) as gz, tarfile.open(fileobj=gz, mode="w|") as archive:
            total = 0
            entries = sorted(path for path in root.rglob("*") if path.is_file() or path.is_relative_to(root / "plugins"))
            if include:
                entries = [path for path in entries if include(path.relative_to(root).as_posix())]
            if len(entries) > 4096:
                raise ValueError("Too many release archive entries")
            for path in entries:
                if path.is_symlink():
                    raise ValueError("Release must not contain symbolic links")
                entry = tarfile.TarInfo(path.relative_to(root).as_posix())
                if path.is_dir():
                    entry.type = tarfile.DIRTYPE
                    entry.mode = 0o755
                    archive.addfile(entry)
                    continue
                if not path.is_file() or path.stat().st_nlink != 1:
                    raise ValueError("Release contains an unsafe file")
                entry.size = path.stat().st_size
                total += entry.size
                if total > MAX_SIZE:
                    raise ValueError("Release exceeds the unpacked size limit")
                entry.mode = 0o755 if path.stat().st_mode & stat.S_IXUSR else 0o644
                with path.open("rb") as source:
                    archive.addfile(entry, source)
        os.replace(staged, output)
    finally:
        staged.unlink(missing_ok=True)


def tool_assets(root):
    # Keep source-relative imports intact, including the tool dispatcher's policy modules.
    for name in ("tool-client.mjs", "project-cli.mjs", "api-resource-client.mjs", "glab-http.mjs", "lark-http.mjs", "hindsight-http.mjs", "cli-gateway.mjs",
                 "protected-tool.mjs", "tool-credential-bootstrap.mjs"):
        dest = root / "product/cocell" / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PRODUCT / name, dest)
    (root / "protocol").mkdir()
    bootstrap = Path("protocol/tool-credential-bootstrap.mjs")
    shutil.copyfile(PRODUCT.parents[1] / bootstrap, root / bootstrap)
    for name in ("tool-working-directory.mjs", "tool-runtime-identity.mjs", "dynamic-tool-config.mjs"):
        dest = root / "util" / name
        dest.parent.mkdir(exist_ok=True)
        shutil.copyfile(PRODUCT.parents[1] / "util" / name, dest)
    script(root / "bin/co-cell", 'root=${0%/*}/..\nexport COCELL_HARNESS_BIN="$root/bin"\n'
           'exec "$root/bin/node" "$root/product/cocell/tool-client.mjs" "$@"')
    # Cellbox resolves cmd[0] against the release root.
    script(root / "co-cell", 'exec "${0%/*}/bin/co-cell" "$@"')
    # These command names take precedence over dynamically published tools.
    for name in ("co-cell", "cocell"):
        script(root / "commands" / name, 'exec "${0%/*}/../bin/co-cell" "$@"')
    proxy = root / "cellbox/tools/cocell-proxy.mjs"
    proxy.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(PRODUCT / "tools/cocell-proxy", proxy)
    script(root / "protected/cocell-proxy", 'root=${0%/*}/..\nexec "$root/bin/node" "$root/cellbox/tools/cocell-proxy.mjs" "$@"')


def product_assets(root, assets):
    if assets is not None and (assets.is_symlink() or not assets.is_dir()):
        raise ValueError("Expected a Profile assets directory containing agent.yaml")
    manifest = (PRODUCT if assets is None else assets) / "agent.yaml"
    with os.fdopen(os.open(manifest, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
            raise ValueError(f"Expected a regular deployment manifest: {manifest}")
        manifest_data = source.read(1024**2 + 1)
        if len(manifest_data) > 1024**2:
            raise ValueError("Deployment manifest exceeds size limit")
        with (root / "agent.yaml").open("xb") as target:
            target.write(manifest_data)
    tool_assets(root)
    for name in ("coordinator-codex.mjs", "oss-archive-restore.mjs", "install-retain-hooks.mjs", "cellbox-connector.mjs"):
        shutil.copyfile(PRODUCT / name, root / "product/cocell" / name)
    connector = Path("protocol/cellbox-connector.mjs")
    shutil.copyfile(PRODUCT.parents[1] / connector, root / connector)
    for name, target in (("cocell-archive-restore", "product/cocell/oss-archive-restore.mjs"),
                         ("setup", "product/cocell/install-retain-hooks.mjs")):
        script(root / "protected" / name, 'root=${0%/*}/..\nexec "$root/bin/node" "$root/' + target + '" "$@"')
    shutil.copytree(PRODUCT / "skills", root / "product/cocell/skills")
    for name in ("sol.config.toml", "terra.config.toml"):
        target = root / "assets/codex-profiles" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PRODUCT / "codex" / name, target)
    if assets is None:
        return
    for name in ("AGENTS.md", "docs", "skills", "cli"):
        src = assets / name
        if not src.exists() and not src.is_symlink():
            continue
        entries = [src, *sorted(src.rglob("*"))]
        for item in entries:
            if item.is_symlink() or not (item.is_file() or item.is_dir()):
                raise ValueError(f"Unsupported product asset: {item}")
            if item == src and (name == "AGENTS.md") != item.is_file():
                raise ValueError(f"Unexpected product asset type: {item}")
            if item.is_file():
                target = root / "assets" / item.relative_to(assets)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(item, target)
        if name == "skills":
            for skill in src.iterdir():
                if not skill.is_dir() or not (skill / "SKILL.md").is_file():
                    raise ValueError(f"Expected skills/<name>/SKILL.md: {skill}")
        if name == "cli":
            for cli in src.iterdir():
                if cli.is_dir():
                    continue  # directories may contain libraries for a CLI
                if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*\.(mjs|js)", cli.name):
                    raise ValueError(f"Invalid CLI filename: {cli.name}")
                entry = root / "bin" / cli.stem
                if entry.exists() or cli.stem in {"codex", "claude", "claude-agent-acp", "rg"}:
                    raise ValueError(f"Reserved or duplicate CLI name: {cli.stem}")
                script(entry, 'root=${0%/*}/..\nexec "$root/bin/node" "$root/assets/cli/' + cli.name + '" "$@"')


def pack(artifacts, node, output, assets=None):
    pins = json.loads((PRODUCT / "runtime-packages.json").read_text())
    if subprocess.check_output([node, "-p", "process.platform+'-'+process.arch"], text=True).strip() != "linux-x64":
        raise ValueError("This release requires Linux x86-64 Node")
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "bin").mkdir()
        shutil.copy2(node, root / "bin/node")
        for key, folder, prefix, only in [
            ("codexLinuxX64","codex","package/vendor/x86_64-unknown-linux-musl/",None),
            ("claudeAcp","claude","",{"claude-agent-acp","claude"}),
            ("hindsightHooks", "hindsight", "package/", {"package.json", "dist/codex-stop-hook.js", "dist/claude-stop-hook.js"}),
            ("connectorWs", "node_modules/ws", "package/", None),
        ]:
            pin = pins[key]
            source = artifacts / pin["file"]
            if not matches_pin(source, pin):
                raise ValueError(f"Incorrect vendor artifact digest for {key}")
            with tarfile.open(source, "r|gz") as archive:
                copy_members(archive, root / folder, prefix, only)
        (root / "codex/bin/codex").rename(root / "codex/bin/codex-original")
        script(root / "codex/bin/codex", 'exec "${0%/*}/codex-original" "$@"')
        product_assets(root, assets)
        package_plugins(root, assets or PRODUCT, PRODUCT)
        for executable, kind in (("codex", "codex"), ("claude", "claude-code")):
            script(root / "agent-cli" / executable,
                   'root=${0%/*}/..\nexec "$root/bin/node" "$root/agent-cli.mjs" ' + kind + ' "$@"')
        for name in ("launcher.mjs", "harness-entry.mjs", "apply-agent.mjs", "agent-cli.mjs", "release-skills.mjs", "release-shell.mjs",
                     "acp/host.mjs", "acp/server.mjs", "acp/native-history.mjs", "acp/native-writer.mjs", "acp/model-settings.mjs",
                     "acp/questions.mjs", "acp/background-tasks.mjs", "hooks/codex-exec-link.mjs"):
            (root / name).parent.mkdir(exist_ok=True)
            shutil.copyfile(PRODUCT / name, root / name)
        # Older consumers invoking launch reach the same command.
        script(root / "launch", 'exec "${0%/*}/bin/co-cell" serve')
        # Stable content IDs also make publishing an unchanged release idempotent.
        node_version = subprocess.check_output([node, "-p", "process.versions.node"], text=True, timeout=10).strip()
        ref = agent_image.publish(root, output.parent / "layers", None, pack_tree, initial=(pins, node_version))
        # Build the legacy carrier from the independently addressed layers.
        mounted = root / ".mounted"
        agent_image.materialize(output.parent / "layers", ref, mounted, copy_members)
        pack_tree(mounted, output)
    digest = file_hash(output).hexdigest()
    print(digest, flush=True)
    return digest, ref


def build_image(bundle, image):
    with tempfile.TemporaryDirectory(prefix="cocell-harness-image-") as temp:
        context = Path(temp)
        archive = context / "harness.tar.gz"
        shutil.copyfile(bundle, archive)
        revision = file_hash(archive).hexdigest()
        subprocess.run([
            "docker", "build", "--network=none", "--platform=linux/amd64",
            "--file", str(PRODUCT / "Harness.Dockerfile"), "--tag", image,
            "--build-arg", f"HARNESS_REVISION={revision}", str(context),
        ], check=True)
    print(revision)


def prepare_protected_release(shared, dest, *, check_guest_access=False, ensure_pins=True):
    if os.geteuid() != 0:
        raise ValueError("Publish protected tools as root so Guest can verify their ownership")
    root = shared / "harness"
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    for path in (root, root / "versions"):
        fd = os.open(path, flags)
        try:
            info = os.fstat(fd)
            if info.st_uid != 0 or info.st_mode & 0o022:
                raise ValueError(f"Untrusted Harness directory: {path}")
            if check_guest_access and not info.st_mode & 0o001:
                raise ValueError(f"Guest cannot traverse Harness directory: {path}")
        finally:
            os.close(fd)
    if ensure_pins:
        # CoCell writes Box selections. The runtime directory is created by that same service.
        pins = root / "boxes"
        try:
            pins.mkdir(mode=0o755)
        except FileExistsError:
            if pins.is_symlink() or not pins.is_dir():
                raise ValueError("Unexpected Harness Box selection directory")
        else:
            owner = (shared / "runtime").stat() if (shared / "runtime").is_dir() else shared.stat()
            os.chown(pins, owner.st_uid, owner.st_gid, follow_symlinks=False)
    check_cached_release(dest, check_guest_access)


def check_cached_release(dest, check_guest_access):
    # A cached directory may predate root-owned releases. Never elevate its contents.
    if dest.exists():
        for path in (dest, *dest.rglob("*")):
            info = path.lstat()
            if info.st_uid != os.geteuid() or info.st_mode & 0o022 or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise ValueError(f"Untrusted cached release entry: {path}")
            # pack_tree normalizes modes using only the owner execute bit.
            # Guest runs as a non-root user, except for protected tools.
            if check_guest_access and not path.is_relative_to(dest / "protected"):
                required = 0o005 if stat.S_ISDIR(info.st_mode) or info.st_mode & 0o100 else 0o004
                if info.st_mode & required != required:
                    raise ValueError(f"Guest cannot access cached release entry: {path}")


def publication_receipt(digest, ref):
    return agent_image.encode({"sha256": digest, "ref": ref})


def check_layer_access(layers, digest, ref):
    # CoCell reads these exact paths as a non-root user. Other releases may
    # share the registry and need not be accessible for this publication.
    blobs = layers / "blobs"
    for directory in (layers, blobs, layers / "mounts", layers / "agent-images"):
        mode = directory.lstat().st_mode
        if not stat.S_ISDIR(mode) or not mode & 0o001:
            raise PermissionError(f"CoCell cannot traverse Harness layer directory: {directory}")
    paths = [layers / "mounts" / digest, layers / "agent-images" / ref["revision"], blobs / ref["revision"]]
    for key in ("digest", "engineDigest"):
        descriptor = blobs / ref[key]
        payload = json.loads(descriptor.read_bytes())["payloadDigest"]
        if not re.fullmatch(agent_image.SHA, payload):
            raise ValueError("Invalid layer payload digest")
        paths.extend((descriptor, blobs / payload))
    for path in paths:
        mode = path.lstat().st_mode
        if not stat.S_ISREG(mode) or not mode & 0o004:
            raise PermissionError(f"CoCell cannot read Harness layer: {path}")


def confirm_publication(root, digest, expected_ref, *, selected=True):
    layers = root / "layers"
    mount = layers / "mounts" / digest
    current = root / "current"
    agent_image.verified_layers(layers, expected_ref)
    check_layer_access(layers, digest, expected_ref)
    if (mount.is_symlink() or mount.read_bytes() != agent_image.encode(expected_ref)
            or selected and (current.is_symlink() or current.read_text().strip() != digest)):
        raise ValueError("Harness publication readback mismatch")
    return publication_receipt(digest, expected_ref)


def publish(source, digest, shared, select_current=True, *, commit=None, expected_ref=None):
    if not re.fullmatch("[a-f0-9]{64}", digest):
        raise ValueError("Expected a SHA-256 digest")
    root = shared / "harness"
    versions = root / "versions"
    if os.geteuid() == 0 and any(line.split()[:2] == ["0", "0"] for line in Path("/proc/self/uid_map").read_text().splitlines()):
        # The publisher must never bootstrap a trusted tree below a replaceable path.
        for path in [*reversed(shared.absolute().parents), shared.absolute(), root, versions]:
            try:
                info = path.lstat()
            except FileNotFoundError:
                if path in (root, versions):
                    continue
                raise
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise ValueError(f"Untrusted Harness publication path: {path}")
    versions.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=root, prefix=".publish-") as temp:
        temp = Path(temp)
        dest = versions / digest
        candidate = dest
        if dest.is_symlink() or (dest.exists() and not dest.is_dir()):
            raise ValueError("Unexpected release version directory")
        if not dest.exists():
            # Verify a private copy before unpacking, including for mounted OSS directories.
            bundle = temp / "bundle"
            if source.startswith("s3://"):
                import boto3
                url = urlsplit(source)
                if not url.netloc or not url.path.lstrip("/") or url.query or url.fragment:
                    raise ValueError("Invalid S3 object")
                boto3.client("s3", endpoint_url=os.environ.get("OSS_ENDPOINT")).download_file(url.netloc, url.path[1:], str(bundle))
            else:
                shutil.copyfile(source, bundle)
            if file_hash(bundle).hexdigest() != digest:
                raise ValueError("Harness bundle checksum mismatch")
            stage = temp / "release"
            stage.mkdir(mode=0o755)
            with tarfile.open(bundle, "r|gz") as archive:
                copy_members(archive, stage)
            if not (stage / "launch").is_file() or not os.access(stage / "launch", os.X_OK):
                raise ValueError("Release has no executable launch entry")
            candidate = stage
        if (candidate / "protected").is_dir():
            prepare_protected_release(shared, dest, check_guest_access=expected_ref is not None,
                                      ensure_pins=select_current or expected_ref is None)
            current = root / "current"
            if select_current and expected_ref is not None and current.exists() and not current.lstat().st_mode & 0o004:
                raise ValueError("CoCell cannot read cached Harness current pointer")
        elif expected_ref is not None:
            check_cached_release(dest, True)
        def install():
            if candidate != dest:
                try:
                    candidate.rename(dest)
                except OSError as error:
                    if error.errno not in (errno.EEXIST, errno.ENOTEMPTY) or not dest.is_dir():
                        raise
                    return False
            return True
        if commit is None:
            if expected_ref is not None and not (candidate / agent_image.ENGINE_FILE).is_file():
                raise ValueError("Sandbox Harness requires an engine layer")
            if (candidate / agent_image.ENGINE_FILE).exists():
                # The compatibility transport remains addressed by its original tar hash.
                verified = temp / "verified"
                pack_tree(candidate, verified)
                if file_hash(verified).hexdigest() != digest:
                    raise ValueError("Mounted release digest mismatch")
                layers = root / "layers"
                mount = layers / "mounts" / digest
                if expected_ref is not None and candidate == dest:
                    try:
                        receipt = confirm_publication(root, digest, expected_ref, selected=select_current)
                    except (FileNotFoundError, ValueError):
                        pass  # Republish missing blobs. Immutable conflicts must fail in put().
                    else:
                        print(f"Harness {digest} already verified; skipping publish")
                        return receipt
                ref = agent_image.publish(candidate, layers, None, pack_tree)
                if expected_ref is not None and ref != expected_ref:
                    raise ValueError("Published Agent Image differs from packed Harness")
                receipt = agent_image.encode(ref)
                agent_image.put(mount, receipt, agent_image.digest(receipt))
                if expected_ref is not None and select_current:
                    check_layer_access(layers, digest, expected_ref)
            if not install() and expected_ref is not None:
                raise ValueError("Concurrent Harness installation; retry to verify the installed version")
        elif not commit(candidate, install):
            # A concurrent publisher won the rename. Verify the actual immutable winner before acknowledging.
            candidate = dest
            commit(dest, install)
        if select_current:
            pointer = temp / "current"
            pointer.write_text(digest + "\n")
            pointer.chmod(0o644)
            pointer.replace(root / "current")
        if expected_ref is not None:
            return confirm_publication(root, digest, expected_ref, selected=select_current)
    print(digest)


def deployment_receipt(digest, ref, shared, mirror):
    # Bind the acknowledgement to the ordered, independently configured roots.
    roots = [str(shared), str(mirror) if mirror else None]
    return agent_image.encode(dict(sha256=digest, ref=ref, roots=agent_image.digest(agent_image.encode(roots))))


def publish_deployment(source, digest, shared, mirror, ref):
    if not ref:
        raise ValueError("Deployment requires a packed Agent Image")
    if mirror is not None:
        if (shared.is_relative_to(mirror) or mirror.is_relative_to(shared) or shared.samefile(mirror)
                or ((shared / "harness").exists() and (mirror / "harness").exists()
                    and (shared / "harness").samefile(mirror / "harness"))):
            raise ValueError("Expected separate Harness publication roots")
    targets = [mirror, shared] if mirror else [shared]
    # Do not write through pre-existing aliases before checking layer receipts.
    for target in targets:
        layers = target / "harness/layers"
        for path in (layers, layers / "blobs", layers / "agent-images", layers / "mounts"):
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
                raise ValueError("Untrusted Harness layer directory")
    # Serialize the two verifications and current selection, including identical retries.
    fd = os.open(shared, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for target in targets:
            receipt = publish(source, digest, target, select_current=target == shared, expected_ref=ref)
            if receipt != publication_receipt(digest, ref):
                raise ValueError("Missing or incorrect Harness publisher receipt")
        return deployment_receipt(digest, ref, shared, mirror)
    finally:
        os.close(fd)


def publish_stdin(stream, shared, mirror):
    # Only the installed administrator entrypoint supplies roots. SSH forwards no
    # arguments, filenames, executable publisher code or publication switches.
    header = stream.readline(1024)
    request = json.loads(header)
    digest, ref = request["sha256"], request["ref"]
    if (not re.fullmatch("[a-f0-9]{64}", digest)
            or set(ref) != {"registry", "repository", "revision", "digest", "engineDigest"}
            or ref["registry"] != "file:./layers" or ref["repository"] != "agent-images"
            or not all(re.fullmatch(agent_image.SHA, ref[key]) for key in ("revision", "digest", "engineDigest"))
            or header != deployment_receipt(digest, ref, shared, mirror) + b"\n"):
        raise ValueError("Unexpected Harness deployment request or roots")
    with tempfile.TemporaryDirectory() as temp:
        bundle = Path(temp) / "bundle"
        with bundle.open("xb") as target:
            while chunk := stream.read(1 << 20):
                if target.tell() + len(chunk) > MAX_SIZE:
                    raise ValueError("Oversized Harness carrier")
                target.write(chunk)
        if file_hash(bundle).hexdigest() != digest:
            raise ValueError("Harness carrier checksum mismatch")
        return publish_deployment(str(bundle), digest, shared, mirror, ref)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    fetch = commands.add_parser("prepare", help="Download and verify the pinned Harness inputs")
    fetch.add_argument("--artifacts", type=Path, default=PRODUCT / "artifacts")
    plugin = commands.add_parser("plugin-digest", help="Print the SHA-256 pin for a local Claude plugin directory")
    plugin.add_argument("directory", type=Path)
    build = commands.add_parser("pack")
    build.add_argument("--artifacts", type=Path, default=PRODUCT / "artifacts")
    build.add_argument("--node", type=Path, default=shutil.which("node"))
    build.add_argument("--assets", type=Path, default=os.environ.get("COCELL_HARNESS_ASSETS"), help="Profile revision with agent.yaml and optional AGENTS.md, docs/, skills/, cli/, plugins/")
    image = commands.add_parser("image", help="Build a standalone Harness image from a release archive")
    image.add_argument("bundle", type=Path)
    image.add_argument("--image", required=True, help="Docker image tag to build")
    build.add_argument("--output", type=Path, required=True)
    install = commands.add_parser("publish", help="Materialize a verified release and select it for new Boxes")
    install.add_argument("source", help="Path to a release .tar.gz or s3://bucket/key")
    install.add_argument("--sha256", required=True)
    install.add_argument("--shared-root", type=Path, required=True)
    install.add_argument("--expected-ref", type=json.loads, help="Require this packed Agent Image and skip a verified current release")
    install.add_argument("--mirror-root", type=Path)
    receive = commands.add_parser("publish-stdin", help="Installed publisher with administrator-fixed roots")
    receive.add_argument("--shared-root", type=Path, required=True)
    receive.add_argument("--mirror-root", type=Path)
    args = parser.parse_args()
    os.umask(0o022)
    if args.command == "prepare":
        prepare(args.artifacts)
    elif args.command == "plugin-digest":
        with open_directory(args.directory) as directory:
            print(plugin_tree(directory))
    elif args.command == "pack":
        pack(args.artifacts, args.node, args.output, args.assets)
    elif args.command == "image":
        build_image(args.bundle, args.image)
    elif args.command == "publish-stdin":
        print(publish_stdin(sys.stdin.buffer, args.shared_root, args.mirror_root).decode())
    elif args.mirror_root or args.expected_ref is not None:
        receipt = publish_deployment(args.source, args.sha256, args.shared_root, args.mirror_root, args.expected_ref)
        print((receipt if args.mirror_root else publication_receipt(args.sha256, args.expected_ref)).decode())
    else:
        publish(args.source, args.sha256, args.shared_root)
