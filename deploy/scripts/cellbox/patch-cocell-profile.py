#!/usr/bin/env python3
"""Emit Helm overrides for CoCell's image, startup command and admitted tools."""

from copy import deepcopy
import json
import os
import re
import sys

from mount_config import load_mount_config

profile_id, image, sample_path = sys.argv[1:]
if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", image):
    raise SystemExit("CoCell requires an immutable repository@sha256:digest image")
values = json.load(sys.stdin)
if not values["api"].get("manageSecrets", True):
    raise SystemExit("This profile updater requires api.manageSecrets=true; update externally managed Cellbox config through its owner")
config = values["api"]["config"]
profiles = [profile for profile in config.get("profiles", []) if profile["id"] == profile_id]
if len(profiles) != 1:
    raise SystemExit("Configure exactly one CoCell profile in the Cellbox Helm values first")
profile = profiles[0]
if profile["provider"] != "resumable-k8s-pod":
    raise SystemExit("CoCell requires a resumable Kubernetes profile")
before = deepcopy(profile)
with open(sample_path, encoding="utf-8") as stream:
    sample = json.load(stream)
read_only_path = os.environ.get("COCELL_DEBUG_READ_ONLY_HOST_PATH", "")
read_write_path = os.environ.get("COCELL_DEBUG_READ_WRITE_HOST_PATH", "")
if read_only_path or read_write_path:
    raise SystemExit("Project Secret management requires isolated debug homes; remove debug host mount options")
shared = load_mount_config()
if shared is not None:
    if shared["enabled"]:
        if shared["nodeName"] != profile["nodeName"]:
            raise SystemExit("Mount config nodeName must match the Cellbox profile nodeName")
        profile["sharedReadOnlyHostPath"] = shared["hostPath"]
        if shared.get("publisherHostPath"):
            profile["harnessHostPath"] = shared["publisherHostPath"] + "/harness"
        else:
            profile.pop("harnessHostPath", None)
    else:
        profile.pop("sharedReadOnlyHostPath", None)
        profile.pop("harnessHostPath", None)
if not profile.get("sharedReadOnlyHostPath"):
    raise SystemExit("CoCell requires a shared read-only release directory")
profile["mountGuest"] = True
profile["image"] = image
profile["autoTrustImportedImages"] = True
profile.pop("debugReadOnlyHostPath", None)
profile["debugReadWriteHostPath"] = profile["sharedReadOnlyHostPath"] + "/runtime/debug-homes"
for key in ("trustedToolImages", "mountedToolRuntimeImages", "debugHomeImages"):
    images = profile.setdefault(key, [])
    if image not in images:
        images.append(image)

guest = profile.setdefault("guest", {})
for key in ("agent", "debug", "workspace", "command"):
    guest[key] = sample["guest"][key]
guest.pop("debugHome", None)
env = guest.setdefault("env", {})
env["CELLBOX_WORKLOAD_RELEASES"] = "/var/lib/cellbox/shared/harness"
env["CELLBOX_WORKLOAD_SETUP"] = "true"
env["CELLBOX_RELEASE_TOOLS"] = "cocell_tool,cocell_archive_restore"
if os.environ.get("CELLBOX_GUEST_UPDATE_PUBLIC_KEY"):
    env["CELLBOX_GUEST_UPDATE_PUBLIC_KEY"] = os.environ["CELLBOX_GUEST_UPDATE_PUBLIC_KEY"]
env.pop("COCELL_LAUNCHER_SHARED_DIRECTORY", None)
guest.setdefault("credentialSources", {})["cocell_tool_runtime"] = "/var/lib/cellbox/shared/runtime/tool-configs/{boxId}.json"
# All CoCell protected entrypoints are part of the mounted Harness release.
guest["tools"] = [*sample["guest"]["tools"], {
    "id": "cocell_tool",
    "executable": "/opt/cellbox/tools/cocell-proxy",
    "args": ["--dynamic", "-"],
    "passThroughArgs": True,
    "credentialEnv": {"COCELL_TOOL_RUNTIME": "cocell_tool_runtime"},
    "workspaceRead": True,
    "workspaceWrite": False,
}]
json.dump({} if profile == before else {"api": {"config": config}}, sys.stdout)
