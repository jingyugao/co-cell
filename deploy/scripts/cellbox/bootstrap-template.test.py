from contextlib import ExitStack, nullcontext, redirect_stderr, redirect_stdout
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.request


SCRIPT = Path(__file__).with_name("bootstrap-template.py")
IMAGE = "registry.example/cocell@sha256:" + "a" * 64
PROFILE = {
    "id": "profile-small",
    "provider": "resumable-k8s-pod",
    "capabilities": {"mountedGuest": True, "mountedWorkloadSetup": True, "mountedReleaseTools": True, "mountedDebugHome": True},
}
MOUNTED_GUEST_COMMAND = (
    "docker run -w /home/agent/workspace "
    f"--entrypoint /opt/cellbox/bin/cellbox-container-agent {IMAGE} mounted-workload"
)
SUBMITTED = (202, {"id": "operation-123", "kind": "template-build"})
SUCCEEDED = (200, {"status": "succeeded", "result": {"revisionId": "revision-456"}})
REVISION = {
    "id": "revision-456",
    "status": "active",
    "templateId": "template-system",
    "profileId": "profile-small",
    "userVersion": "2.3.4",
    "buildOperationId": "operation-123",
    "baseImage": IMAGE,
    "resolvedBaseImage": IMAGE,
    "image": IMAGE,
}
POLL_PATH = "/v1/operations/operation-123?waitMs=10000"
READBACK_PATH = "/v1/template-revisions/revision-456"
SUBMIT_PATH = "/v1/templates/template-system/revisions"
DIRECT_URL = "https://publish.example/cellbox"


class BootstrapTemplateTests(unittest.TestCase):
    def setUp(self):
        resources = ExitStack()
        self.addCleanup(resources.close)
        directory = resources.enter_context(tempfile.TemporaryDirectory())
        self.selector = Path(directory) / "selector.json"
        resources.enter_context(mock.patch.dict(os.environ, {
            "CELLBOX_PROFILE": "profile-small",
            "CELLBOX_CLIENT_ID": "cocell-test",
            "CELLBOX_TEMPLATE_ID": "template-system",
            "COCELL_CELLBOX_LOCAL_PORT": "18090",
            "COCELL_CELLBOX_PUBLISH_API_URL": DIRECT_URL + "/",
            "COCELL_CELLBOX_SELECTOR_OUTPUT": str(self.selector),
            "COCELL_SANDBOX_IMAGE_TAG": "v2.3.4",
        }, clear=True))
        self.port_forward = mock.Mock()
        self.port_forward.poll.return_value = None
        self.popen = resources.enter_context(mock.patch.object(subprocess, "Popen", return_value=self.port_forward))
        self.urlopen = resources.enter_context(mock.patch.object(urllib.request, "urlopen"))
        resources.enter_context(mock.patch.object(time, "sleep"))
        self.stdout = io.StringIO()
        self.stderr = io.StringIO()

    def run_bootstrap(self):
        with mock.patch.object(sys, "argv", [str(SCRIPT), IMAGE]), redirect_stdout(self.stdout), redirect_stderr(self.stderr):
            with self.assertRaises(SystemExit) as exited:
                runpy.run_path(str(SCRIPT), run_name="__main__")
        return exited.exception.code

    def responses(self, *responses, template=(200, {"id": "template-system"}), profile=PROFILE):
        self.urlopen.reset_mock()
        replies = [(200, {"status": "ok"}), (200, [profile]), template, *responses]
        self.urlopen.side_effect = [
            item if isinstance(item, Exception) else self.response(*item)
            for item in replies
        ]

    @staticmethod
    def response(status, payload):
        return nullcontext(SimpleNamespace(status=status, read=lambda: json.dumps(payload).encode()))

    def requests(self):
        return [call.args[0] for call in self.urlopen.call_args_list]

    def paths(self, base=DIRECT_URL):
        return [request.full_url.removeprefix(base) for request in self.requests()]

    def assert_stopped(self, message):
        self.assertEqual(self.run_bootstrap(), 1)
        self.assertIn(message, self.stderr.getvalue())
        self.assertNotIn("CELLBOX_REVISION_ID=", self.stdout.getvalue())
        self.assertFalse(self.selector.exists())

    def test_direct_publish_waits_for_success_and_readback_before_writing_selector(self):
        os.environ["COCELL_CELLBOX_LOCAL_PORT"] = "unused-for-direct-access"
        replies = iter([
            (200, {"status": "ok"}), (200, [PROFILE]), (200, {"id": "template-system"}),
            SUBMITTED, (200, {"status": "running"}), SUCCEEDED, (200, REVISION),
        ])

        def urlopen(request, *, timeout):
            self.assertFalse(self.selector.exists())
            if request.full_url == DIRECT_URL + POLL_PATH:
                self.assertIn("Build operation: operation-123\n", self.stdout.getvalue())
                self.assertNotIn("CELLBOX_REVISION_ID=", self.stdout.getvalue())
                flush.assert_called_once_with()
            return self.response(*next(replies))

        self.urlopen.side_effect = urlopen
        with mock.patch.object(self.stdout, "flush", wraps=self.stdout.flush) as flush:
            self.assertEqual(self.run_bootstrap(), 0, self.stderr.getvalue())
        self.popen.assert_not_called()
        self.assertEqual(self.paths(), [
            "/healthz", "/v1/profiles", "/v1/templates/template-system",
            SUBMIT_PATH, POLL_PATH, POLL_PATH, READBACK_PATH,
        ])
        self.assertEqual([request.method for request in self.requests()],
                         ["GET", "GET", "GET", "POST", "GET", "GET", "GET"])
        for request in self.requests():
            self.assertEqual(request.get_header("X-cellbox-client-id"), "cocell-test")
        self.assertEqual(json.loads(self.requests()[3].data), {
            "userVersion": "2.3.4",
            "baseImage": IMAGE,
            "profileId": "profile-small",
            "warmSlots": 1,
            "runCommand": MOUNTED_GUEST_COMMAND,
        })
        self.assertIn("CELLBOX_REVISION_ID=revision-456\n", self.stdout.getvalue())
        self.assertEqual(json.loads(self.selector.read_text()), {
            "templateId": "template-system",
            "revisionId": "revision-456",
        })
        self.assertEqual(self.selector.stat().st_mode & 0o777, 0o600)

    def test_unavailable_direct_api_does_not_start_port_forward(self):
        self.urlopen.side_effect = urllib.error.HTTPError(DIRECT_URL + "/healthz", 503, "Unavailable", {}, None)
        self.assert_stopped("Cellbox publish API health check failed (HTTP 503)")
        self.assertEqual(self.paths(), ["/healthz"])
        self.popen.assert_not_called()

    def test_port_forward_is_used_and_cleaned_up_without_a_publish_url(self):
        del os.environ["COCELL_CELLBOX_PUBLISH_API_URL"]
        self.responses(SUBMITTED, SUCCEEDED, (200, REVISION))
        self.assertEqual(self.run_bootstrap(), 0, self.stderr.getvalue())
        self.popen.assert_called_once_with(
            ("kubectl", "--context", "k3s", "--namespace", "cell-box", "port-forward",
             "service/cellbox-api", "18090:8090", "--address", "127.0.0.1"),
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        self.port_forward.terminate.assert_called_once_with()
        self.port_forward.wait.assert_called_once_with(timeout=5)
        self.assertEqual(self.paths("http://127.0.0.1:18090")[-3:], [SUBMIT_PATH, POLL_PATH, READBACK_PATH])
        self.assertTrue(self.selector.is_file())

    def test_unconfirmed_revision_submission_is_not_polled_retried_or_pinned(self):
        for failure in ((502, None), urllib.error.URLError(TimeoutError())):
            with self.subTest(failure=failure):
                self.responses(failure)
                self.assert_stopped("Revision build submission was not confirmed")
                self.assertEqual(self.paths(), ["/healthz", "/v1/profiles", "/v1/templates/template-system", SUBMIT_PATH])
                self.assertEqual(self.requests()[-1].method, "POST")

    def test_temporary_get_failures_recover_without_resubmitting(self):
        self.responses(SUBMITTED, urllib.error.URLError(ConnectionResetError()), SUCCEEDED,
                       TimeoutError(), (200, REVISION))
        self.assertEqual(self.run_bootstrap(), 0, self.stderr.getvalue())
        self.assertEqual(self.paths()[3:], [SUBMIT_PATH, POLL_PATH, POLL_PATH, READBACK_PATH, READBACK_PATH])
        self.assertTrue(self.selector.is_file())

    def test_temporary_get_failures_stop_after_bounded_retries(self):
        self.responses(SUBMITTED, TimeoutError(), TimeoutError(), TimeoutError())
        self.assert_stopped("Cannot read submitted build operation operation-123")
        self.assertEqual(self.paths()[3:], [SUBMIT_PATH, POLL_PATH, POLL_PATH, POLL_PATH])

    def test_poll_http_error_is_not_retried(self):
        self.responses(SUBMITTED, urllib.error.HTTPError(DIRECT_URL + POLL_PATH, 503, "Unavailable", {}, None))
        self.assert_stopped("Cannot read submitted build operation operation-123")
        self.assertEqual(self.paths()[3:], [SUBMIT_PATH, POLL_PATH])

    def test_pending_operation_times_out_without_a_selector(self):
        with mock.patch.object(time, "monotonic", return_value=100) as monotonic:
            self.responses(SUBMITTED, (200, {"status": "running"}))
            reply = self.urlopen.side_effect

            def urlopen(request, *, timeout):
                if request.full_url == DIRECT_URL + POLL_PATH:
                    monotonic.return_value += 1800
                return next(reply)

            self.urlopen.side_effect = urlopen
            self.assert_stopped("Timed out waiting for build operation operation-123")
        self.assertEqual(self.paths()[3:], [SUBMIT_PATH, POLL_PATH])

    def test_terminal_operation_without_a_successful_revision_does_not_read_back(self):
        for operation in ({"status": "failed"}, {"status": "cancelled"}, {"status": "succeeded"}):
            with self.subTest(operation=operation):
                self.responses(SUBMITTED, (200, operation))
                self.assert_stopped(f"Build operation operation-123 ended {operation['status']}")
                self.assertEqual(self.paths()[3:], [SUBMIT_PATH, POLL_PATH])

    def test_revision_must_match_the_operation_and_inputs_before_delivery(self):
        other_image = IMAGE[:-1] + "b"
        for field, wrong_value in {
            "id": "another-revision",
            "status": "retired",
            "templateId": "another-template",
            "profileId": "another-profile",
            "userVersion": "2.3.5",
            "buildOperationId": "another-operation",
            "baseImage": other_image,
            "resolvedBaseImage": other_image,
            "image": other_image,
        }.items():
            with self.subTest(field=field):
                self.responses(SUBMITTED, SUCCEEDED, (200, {**REVISION, field: wrong_value}))
                self.assert_stopped(f"unexpected {field}")
                self.assertEqual(self.paths()[3:], [SUBMIT_PATH, POLL_PATH, READBACK_PATH])

    def test_failed_readback_preserves_previous_selector(self):
        self.selector.write_text('{"templateId":"previous","revisionId":"previous"}\n')
        self.responses(SUBMITTED, SUCCEEDED, (404, None))
        self.assertEqual(self.run_bootstrap(), 1)
        self.assertIn("Cannot read built revision revision-456", self.stderr.getvalue())
        self.assertNotIn("CELLBOX_REVISION_ID=", self.stdout.getvalue())
        self.assertEqual(json.loads(self.selector.read_text()), {"templateId": "previous", "revisionId": "previous"})

    def test_new_template_uses_same_default_and_revision_warm_slots(self):
        del os.environ["CELLBOX_TEMPLATE_ID"]
        os.environ["COCELL_CELLBOX_CREATE_TEMPLATE"] = "1"
        for slots in (1, 0):
            with self.subTest(slots=slots):
                if slots == 0:
                    os.environ["COCELL_CELLBOX_WARM_SLOTS"] = "0"
                self.responses(SUBMITTED, SUCCEEDED, (200, REVISION), template=(201, {"id": "template-system"}))
                self.assertEqual(self.run_bootstrap(), 0, self.stderr.getvalue())
                self.assertEqual(self.paths()[2:4], ["/v1/templates", SUBMIT_PATH])
                create, build = self.requests()[2:4]
                self.assertEqual((create.method, build.method), ("POST", "POST"))
                self.assertEqual(json.loads(create.data)["defaultWarmSlots"], slots)
                self.assertEqual(json.loads(build.data)["warmSlots"], slots)

    def test_existing_revision_is_used_to_find_the_family(self):
        del os.environ["CELLBOX_TEMPLATE_ID"]
        os.environ["CELLBOX_REVISION_ID"] = "previous"
        self.responses(SUBMITTED, SUCCEEDED, (200, REVISION), template=(200, {"templateId": "template-system"}))
        self.assertEqual(self.run_bootstrap(), 0, self.stderr.getvalue())
        self.assertEqual(self.paths()[2:4], ["/v1/template-revisions/previous", SUBMIT_PATH])

    def test_wrong_profile_provider_is_rejected_before_a_post(self):
        self.responses(profile={**PROFILE, "provider": "docker"})
        self.assert_stopped("resumable-k8s-pod")
        self.assertEqual(self.paths(), ["/healthz", "/v1/profiles"])

    def test_invalid_version_is_rejected_before_first_family_creation(self):
        del os.environ["CELLBOX_TEMPLATE_ID"]
        os.environ["COCELL_CELLBOX_CREATE_TEMPLATE"] = "1"
        for invalid in ("", "2.3.4", "v02.3.4", "v2.3.4-rc.1", "v2.3.4\n"):
            with self.subTest(version=invalid):
                os.environ["COCELL_SANDBOX_IMAGE_TAG"] = invalid
                self.assertIn("vMAJOR.MINOR.PATCH", str(self.run_bootstrap()))
                self.popen.assert_not_called()
                self.urlopen.assert_not_called()

    def test_invalid_warm_slots_is_rejected_before_network_or_port_forward(self):
        for invalid in ("", "-1", "+1", "1.5", "abc", " 1"):
            with self.subTest(value=invalid):
                os.environ["COCELL_CELLBOX_WARM_SLOTS"] = invalid
                self.assertIn("non-negative integer", str(self.run_bootstrap()))
                self.popen.assert_not_called()
                self.urlopen.assert_not_called()


if __name__ == "__main__":
    unittest.main()
