#!/usr/bin/env python3
"""Submit one explicit system template/revision build and print its selectors."""

from contextlib import contextmanager
import http.client
import json
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request


def request(base: str, path: str, client: str, method: str = "GET", payload: dict | None = None,
            *, timeout: float = 30) -> tuple[int, dict | list | None]:
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(base + path, data=data, method=method,
                                 headers={"X-Cellbox-Client-ID": client, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        error.close()
        return error.code, None


@contextmanager
def cellbox_api(client: str):
    publish_url = os.environ.get("COCELL_CELLBOX_PUBLISH_API_URL", "").strip()
    if publish_url:
        base = publish_url.rstrip("/")
        status, _ = request(base, "/healthz", client)
        if status != 200:
            raise RuntimeError(f"Cellbox publish API health check failed (HTTP {status})")
        yield base
        return

    context = os.environ.get("COCELL_KUBE_CONTEXT", "k3s")
    namespace = os.environ.get("COCELL_CELLBOX_NAMESPACE", "cell-box")
    local_port = int(os.environ.get("COCELL_CELLBOX_LOCAL_PORT", "0"))
    if local_port == 0:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            local_port = sock.getsockname()[1]
    process = subprocess.Popen(("kubectl", "--context", context, "--namespace", namespace, "port-forward",
                                "service/cellbox-api", f"{local_port}:8090", "--address", "127.0.0.1"),
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base = f"http://127.0.0.1:{local_port}"
    try:
        for _ in range(50):
            if process.poll() is not None:
                raise RuntimeError("Cellbox port-forward failed")
            try:
                status, _ = request(base, "/healthz", client, timeout=2)
                if status == 200:
                    break
            except (OSError, http.client.HTTPException):
                pass
            time.sleep(0.1)
        else:
            raise RuntimeError("Cellbox did not respond through the local port-forward")
        yield base
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def submit_once(base: str, path: str, client: str, payload: dict, expected_status: int, failure: str) -> dict:
    # An interrupted response can mean the server accepted the POST.
    try:
        status, body = request(base, path, client, "POST", payload)
    except (OSError, http.client.HTTPException, ValueError) as error:
        raise RuntimeError(failure) from error
    if status != expected_status or not isinstance(body, dict) or not isinstance(body.get("id"), str) or not body["id"]:
        raise RuntimeError(failure)
    return body


def read_build_resource(base: str, path: str, client: str, deadline: float, failure: str) -> dict | None:
    """Read with up to two retries for transient transport errors. None means the deadline expired."""
    for attempt in range(3):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        try:
            status, body = request(base, path, client, timeout=min(30, remaining))
        except (OSError, http.client.HTTPException, ValueError) as error:
            cause = error.reason if isinstance(error, urllib.error.URLError) else error
            temporary = isinstance(cause, (TimeoutError, ConnectionError, http.client.IncompleteRead)) or (
                isinstance(cause, socket.gaierror) and cause.errno == socket.EAI_AGAIN
            )
            if attempt == 2 or not temporary:
                raise RuntimeError(failure) from error
            time.sleep(min(1, max(0, deadline - time.monotonic())))
            continue
        if time.monotonic() >= deadline:
            return None
        if status != 200 or not isinstance(body, dict):
            raise RuntimeError(f"{failure} (HTTP {status})")
        return body


def confirm_revision(base: str, client: str, operation_id: str, family_id: str,
                     profile: str, version: str, image: str) -> str:
    deadline = time.monotonic() + 1800
    operation_path = f"/v1/operations/{operation_id}?waitMs=10000"
    while True:
        operation = read_build_resource(base, operation_path, client, deadline,
                                        f"Cannot read submitted build operation {operation_id}; inspect it without resubmitting")
        if operation is None:
            raise RuntimeError(f"Timed out waiting for build operation {operation_id}; inspect it without resubmitting")
        status = operation.get("status")
        if status == "succeeded":
            result = operation.get("result")
            revision_id = result.get("revisionId") if isinstance(result, dict) else None
            if not isinstance(revision_id, str) or not revision_id:
                raise RuntimeError(f"Build operation {operation_id} ended succeeded without a revision ID")
            break
        if status in ("failed", "cancelled"):
            raise RuntimeError(f"Build operation {operation_id} ended {status}; inspect logs")
        if status not in ("queued", "running", "cancelling"):
            raise RuntimeError(f"Build operation {operation_id} returned an unexpected status")

    revision = read_build_resource(base, f"/v1/template-revisions/{revision_id}", client, deadline,
                                   f"Cannot read built revision {revision_id} from operation {operation_id}")
    if revision is None:
        raise RuntimeError(f"Timed out confirming revision {revision_id} from operation {operation_id}")
    expected = {
        "id": revision_id, "status": "active", "templateId": family_id,
        "profileId": profile, "userVersion": version, "buildOperationId": operation_id,
        "baseImage": image, "resolvedBaseImage": image, "image": image,
    }
    for field, value in expected.items():
        if revision.get(field) != value:
            raise RuntimeError(f"Built revision {revision_id} from operation {operation_id} has unexpected {field}")
    return revision_id


def write_selector(path: str, template_id: str, revision_id: str) -> None:
    """Atomically write confirmed selectors without exposing them to other users."""
    destination = Path(path).expanduser()
    parent = destination.parent
    if not parent.is_dir():
        raise RuntimeError("COCELL_CELLBOX_SELECTOR_OUTPUT parent directory must exist")
    descriptor, temporary = tempfile.mkstemp(prefix=".cellbox-selector-", dir=parent)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump({"templateId": template_id, "revisionId": revision_id}, output)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, destination)
        os.chmod(destination, 0o600)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main() -> int:
    publish_harness = sys.argv[2:] == ["--publish-harness"]
    if len(sys.argv) != 2 and not publish_harness:
        raise SystemExit("usage: bootstrap-template.py IMMUTABLE_SANDBOX_IMAGE [--publish-harness]")
    image = sys.argv[1]
    if not re.fullmatch(r"[^\s@]+@sha256:[a-f0-9]{64}", image):
        raise SystemExit("Expected an immutable repository@sha256:digest image")
    image_tag = os.environ.get("COCELL_SANDBOX_IMAGE_TAG", "")
    if not re.fullmatch(r"v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", image_tag):
        raise SystemExit("COCELL_SANDBOX_IMAGE_TAG must use vMAJOR.MINOR.PATCH, for example v0.0.1")
    version = image_tag.removeprefix("v")
    warm_slots_value = os.environ.get("COCELL_CELLBOX_WARM_SLOTS", "1")
    if not re.fullmatch(r"[0-9]+", warm_slots_value):
        raise SystemExit("COCELL_CELLBOX_WARM_SLOTS must be a non-negative integer")
    warm_slots = int(warm_slots_value)
    profile = os.environ.get("CELLBOX_PROFILE", "").strip()
    client = os.environ.get("CELLBOX_CLIENT_ID", "").strip()
    family_id = os.environ.get("CELLBOX_TEMPLATE_ID", "").strip()
    selected_revision = os.environ.get("CELLBOX_REVISION_ID", "").strip()
    create = os.environ.get("COCELL_CELLBOX_CREATE_TEMPLATE") == "1"
    if not profile or not client:
        raise SystemExit("Set CELLBOX_PROFILE and CELLBOX_CLIENT_ID before template bootstrap")
    if family_id and selected_revision:
        raise SystemExit("Set at most one of CELLBOX_TEMPLATE_ID and CELLBOX_REVISION_ID")
    if not family_id and not selected_revision and not create:
        raise SystemExit("Set CELLBOX_TEMPLATE_ID or explicitly set COCELL_CELLBOX_CREATE_TEMPLATE=1")
    if (family_id or selected_revision) and create:
        raise SystemExit("Use an existing template/revision selector or COCELL_CELLBOX_CREATE_TEMPLATE, not both")
    with cellbox_api(client) as base:
        status, profiles = request(base, "/v1/profiles", client)
        configured_profile = None
        if status == 200 and isinstance(profiles, list):
            configured_profile = next((p for p in profiles if isinstance(p, dict) and p.get("id") == profile), None)
        if configured_profile is None:
            raise RuntimeError("Configured CELLBOX_PROFILE is not available in Cellbox")
        if configured_profile.get("provider") != "resumable-k8s-pod":
            raise RuntimeError("Configured CELLBOX_PROFILE must use the resumable-k8s-pod provider")
        capabilities = configured_profile.get("capabilities")
        required_capabilities = ("mountedGuest", "mountedWorkloadSetup", "mountedReleaseTools", "mountedDebugHome")
        if not isinstance(capabilities, dict) or not all(capabilities.get(name) is True for name in required_capabilities):
            raise RuntimeError("Configured profile must support mounted Guest, workload setup, release tools and credential HOME (mountedReleaseTools required, exact image trust alone is unsupported)")
        run_command = f"docker run -w /home/agent/workspace --entrypoint /opt/cellbox/bin/cellbox-container-agent {shlex.quote(image)} mounted-workload"

        if selected_revision:
            status, revision = request(base, "/v1/template-revisions/" + selected_revision, client)
            if status != 200 or not isinstance(revision, dict) or not revision.get("templateId"):
                raise RuntimeError("Configured CELLBOX_REVISION_ID was not found for this client")
            family_id = revision["templateId"]
        elif family_id:
            status, template = request(base, "/v1/templates/" + family_id, client)
            if status != 200 or not isinstance(template, dict):
                raise RuntimeError("Configured CELLBOX_TEMPLATE_ID was not found for this client")

        if publish_harness:
            from deploy_harness import deploy
            try:
                deploy()
            except Exception as error:
                raise RuntimeError(f"Harness publication failed before template submission: {error}") from error

        if create:
            template = submit_once(
                base, "/v1/templates", client,
                {"name": os.environ.get("COCELL_CELLBOX_TEMPLATE_NAME", "cocell-system"),
                 "description": "CoCell system runtime", "defaultWarmSlots": warm_slots},
                201, "Template create did not return a confirmed ID; inspect the catalog before retrying",
            )
            family_id = template["id"]
            print(f"Created template family {family_id}", flush=True)

        operation = submit_once(
            base, f"/v1/templates/{family_id}/revisions", client,
            {"userVersion": version, "baseImage": image, "profileId": profile,
             "warmSlots": warm_slots, "runCommand": run_command},
            202, "Revision build submission was not confirmed; inspect Cellbox operations before retrying",
        )
        operation_id = operation["id"]
        print(f"Build operation: {operation_id}", flush=True)
        if operation.get("kind") != "template-build":
            raise RuntimeError(f"Accepted operation {operation_id} is not a template-build")
        revision_id = confirm_revision(base, client, operation_id, family_id, profile, version, image)
        selector_output = os.environ.get("COCELL_CELLBOX_SELECTOR_OUTPUT", "").strip()
        if selector_output:
            write_selector(selector_output, family_id, revision_id)
        print("Build succeeded. Pin the tested revision in deploy.env and .env:")
        print(f"CELLBOX_REVISION_ID={revision_id}")
        print(f"# Optional moving family selector: CELLBOX_TEMPLATE_ID={family_id}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as error:  # Do not print HTTP bodies or credential material.
        print(f"Cellbox template bootstrap stopped: {error}", file=sys.stderr)
        sys.exit(1)
