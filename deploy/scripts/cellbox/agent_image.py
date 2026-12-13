"""Content-addressed layers. Only the compatibility mount combines their trees."""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import tempfile
import tarfile

SHA = r"sha256:[0-9a-f]{64}"
ENTRIES = {
    "node": ["bin/node"],
    "ws": ["node_modules/ws/index.js"],
    "codex": ["codex/bin/codex-original"],
    "claude-acp": ["claude/claude-agent-acp"],
    "claude-code": ["claude/claude"],
}
HEALTH = {
    "codex": dict(protocol="ws", endpoint="ws://127.0.0.1:4500", method="initialize", timeoutMs=5000),
    "claude-code": dict(protocol="http", endpoint="http://127.0.0.1:4501/health", method="GET", timeoutMs=5000),
}
ENGINE_FILE = "engine-layer.json"


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def file_digest(path):
    with path.open("rb") as stream:
        return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()


def engine_path(name):
    return (name == "bin/node" or name.startswith("node_modules/ws/")
            or name in ENTRIES["claude-code"] or name in ENTRIES["claude-acp"] or name.startswith("codex/") and name != "codex/bin/codex")


def check_path(root, name, executable=True):
    path = PurePosixPath(name)
    if (not path.parts or path.is_absolute() or ".." in path.parts or str(path) != name or "\\" in name
            or not (root / path).resolve().is_relative_to(root.resolve())
            or not (root / path).is_file() or executable and not os.access(root / path, os.X_OK)):
        raise ValueError("Invalid layer entry: " + name)


def validate_engine(root, manifest):
    if (type(manifest["schemaVersion"]) is not int or manifest["schemaVersion"] != 1
            or manifest["platform"] != "linux-x64" or not re.fullmatch(SHA, manifest["payloadDigest"])):
        raise ValueError("Unsupported engine layer")
    versions = {}
    for entry in manifest["engines"]:
        name = entry["id"]
        if name in versions or name not in ENTRIES:
            raise ValueError("Duplicate or unsupported engine ID")
        if (not re.fullmatch(r"\d+\.\d+\.\d+", entry["version"])
                or not re.fullmatch(SHA + r"|sha512-[A-Za-z0-9+/]{86}==", entry["integrity"])):
            raise ValueError("Invalid engine version or integrity")
        if entry["entries"] != ENTRIES[name]:
            raise ValueError("Invalid layer entry")
        for path in entry["entries"]:
            check_path(root, path, name != "ws")
        versions[name] = entry["version"]
    if versions.keys() != ENTRIES.keys() or tuple(map(int, versions["node"].split("."))) < (22, 18, 0):
        raise ValueError("Incomplete or incompatible engine layer")
    if file_digest(root / "bin/node") != next(e["integrity"] for e in manifest["engines"] if e["id"] == "node"):
        raise ValueError("Node digest mismatch")
    return versions


def engine_manifest(root, pins, node_version, payload):
    engines = []
    for name, key in [("node", None), ("codex", "codexLinuxX64"), ("claude-acp", "claudeAcp"),
                      ("claude-code", "claudeAcp"), ("ws", "connectorWs")]:
        pin = pins[key] if key else None
        engines.append(dict(id=name, version=pin["cliVersion" if name == "claude-code" else "version"] if pin else node_version,
                            integrity=(pin.get("integrity") or "sha256:" + pin["sha256"]) if pin else file_digest(root / "bin/node"),
                            entries=ENTRIES[name]))
    return dict(schemaVersion=1, platform="linux-x64", payloadDigest=file_digest(payload), engines=engines)


def application(versions, release_digest, payload_digest):
    return dict(schemaVersion=1, releaseDigest=release_digest, payloadDigest=payload_digest,
                entrypoint=["bin/co-cell", "serve"],
                requires=dict(os="linux", arch="x64", nodeRange=">=22.18.0", nodePath="bin/node",
                              engines=versions, systemLibs=["glibc", "libstdc++"],
                              commands=["sh", "cat", "mkdir", "ln", "chmod", "rm", "mv", "mktemp"],
                              writablePaths=["$HOME", "$WORKSPACE", "/tmp"]),
                health=HEALTH, readiness=dict(local="CELLBOX_WORKLOAD_READY_FILE", heartbeatTimeoutMs=30000,
                                              requiredEngines=list(HEALTH)),
                inputs=dict(startupVersion=1, identity=["projectId", "boxId", "boxGeneration"],
                            credentialSlots=["cocell_tool_runtime"], gatewayOrigin="https"))


def validate_image(root, image, versions, release_digest, payload_digest):
    if not re.fullmatch(SHA, release_digest) or not re.fullmatch(SHA, payload_digest):
        raise ValueError("Invalid Agent Image digest")
    if encode(image) != encode(application(versions, release_digest, payload_digest)):
        raise ValueError("Incompatible Agent Image manifest or digest mismatch")
    check_path(root, image["entrypoint"][0])
    for path in ("agent.yaml", "launcher.mjs", "acp/host.mjs", "product/cocell/tool-client.mjs"):
        check_path(root, path, False)


def put(path, source, expected):
    """Link a private copy once. Verify even a concurrent winner or cached blob."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        with tempfile.NamedTemporaryFile(dir=path.parent) as stage:
            if isinstance(source, bytes):
                stage.write(source)
            else:
                with source.open("rb") as stream:
                    shutil.copyfileobj(stream, stage)
            stage.flush()
            os.fchmod(stage.fileno(), 0o444)
            if file_digest(Path(stage.name)) != expected:
                raise ValueError("Layer digest mismatch")
            try:
                os.link(stage.name, path)
            except FileExistsError:
                pass
    if path.is_symlink() or not path.is_file() or file_digest(path) != expected:
        raise ValueError("Conflicting layer revision or digest mismatch")


def publish(root, registry, release_bytes, pack_tree, *, initial=None):
    """Freeze a Release -> Image mapping independently from the mounted Harness ID."""
    with tempfile.TemporaryDirectory() as tmp:
        engine, app = Path(tmp) / "engine", Path(tmp) / "app"
        pack_tree(root, engine, include=engine_path)
        if initial:
            manifest = engine_manifest(root, *initial, engine)
            (root / ENGINE_FILE).write_bytes(encode(manifest))
        data = (root / ENGINE_FILE).read_bytes()
        manifest = json.loads(data)
        versions = validate_engine(root, manifest)
        if manifest["payloadDigest"] != file_digest(engine):
            raise ValueError("Engine payload digest mismatch")
        pack_tree(root, app, include=lambda path: path != ENGINE_FILE and not engine_path(path))
        # Standalone bundles have no Builder release.json. Bind all inputs, including
        # scripts and assets that can change without changing agent.yaml.
        if release_bytes is None:
            release_bytes = encode(dict(format=1, engineDigest=digest(data), payloadDigest=file_digest(app)))
        revision = digest(release_bytes)
        image = application(versions, revision, file_digest(app))
        validate_image(root, image, versions, revision, file_digest(app))
        blobs = registry / "blobs"
        put(blobs / revision, release_bytes, revision)
        for payload, descriptor, raw in [(engine, manifest, data), (app, image, encode(image))]:
            put(blobs / digest(raw), raw, digest(raw))
            put(blobs / descriptor["payloadDigest"], payload, descriptor["payloadDigest"])
        ref = dict(registry="file:./layers", repository="agent-images", revision=revision,
                   digest=digest(encode(image)), engineDigest=digest(data))
        put(registry / "agent-images" / revision, encode(ref), digest(encode(ref)))
        return ref


def verified_layers(registry, ref):
    """Verify all content addressed by a trusted Image reference."""
    def blob(key):
        if not isinstance(key, str) or not re.fullmatch(SHA, key):
            raise ValueError("Invalid layer digest")
        path = registry / "blobs" / key
        if path.is_symlink() or not path.is_file() or file_digest(path) != key:
            raise ValueError("Layer digest mismatch")
        return path

    if ref["registry"] != "file:./layers" or ref["repository"] != "agent-images":
        raise ValueError("Unsupported layer registry")
    blob(ref["revision"])
    if (registry / "agent-images" / ref["revision"]).read_bytes() != encode(ref):
        raise ValueError("Agent Image revision conflict")
    raw = blob(ref["engineDigest"]).read_bytes()
    engine = json.loads(raw)
    image = json.loads(blob(ref["digest"]).read_bytes())
    return raw, engine, image, blob(engine["payloadDigest"]), blob(image["payloadDigest"])


def materialize(registry, ref, root, copy_members):
    """Resolve a trusted receipt into a fresh private directory for the existing mount."""
    raw, engine, image, engine_pathname, image_pathname = verified_layers(registry, ref)
    root.mkdir()
    for payload, is_engine in ((engine_pathname, True), (image_pathname, False)):
        with tarfile.open(payload, "r|gz") as archive:
            copy_members(archive, root, allowed=lambda name: name != ENGINE_FILE and engine_path(name) == is_engine)
        if is_engine:
            versions = validate_engine(root, engine)
    validate_image(root, image, versions, ref["revision"], image["payloadDigest"])
    (root / ENGINE_FILE).write_bytes(raw)
