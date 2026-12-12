import json
from pathlib import Path
import tarfile
import tempfile
import unittest

import agent_image as image
import harness_release as release


class LayerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        base = Path(directory.name)
        self.root, self.registry = base / "root", base / "layers"
        for entries in image.ENTRIES.values():
            for path in entries:
                release.script(self.root / path, "exit 0")
        for path in ("agent.yaml", "launcher.mjs", "acp/host.mjs", "product/cocell/tool-client.mjs", "bin/co-cell", "codex/bin/codex"):
            release.script(self.root / path, "exit 0")
        pins = json.loads((release.PRODUCT / "runtime-packages.json").read_bytes())
        self.ref = image.publish(self.root, self.registry, b"release", release.pack_tree, initial=(pins, "22.18.0"))
        self.engine = json.loads((self.root / image.ENGINE_FILE).read_bytes())
        self.blobs = self.registry / "blobs"

    def test_application_changes_reuse_engine_and_cannot_retarget_release(self):
        (self.root / "codex/bin/codex").write_text("changed adapter")
        second = image.publish(self.root, self.registry, b"second", release.pack_tree)
        self.assertEqual(second["engineDigest"], self.ref["engineDigest"])
        self.assertNotEqual(second["digest"], self.ref["digest"])
        descriptor = json.loads((self.blobs / second["digest"]).read_bytes())
        self.assertNotIn("engines", descriptor)
        self.assertEqual(descriptor["requires"]["engines"]["claude-code"], "2.1.328")
        with tarfile.open(self.blobs / descriptor["payloadDigest"]) as archive:
            self.assertFalse(any(image.engine_path(name) for name in archive.getnames()))
            self.assertIn("codex/bin/codex", archive.getnames())
        with self.assertRaisesRegex(ValueError, "revision"):
            image.publish(self.root, self.registry, b"release", release.pack_tree)
        mounted = self.root.parent / "mount"
        image.materialize(self.registry, second, mounted, release.copy_members)
        self.assertEqual((mounted / "codex/bin/codex").read_text(), "changed adapter")

    def test_manifest_rejects_duplicate_ids_escape_missing_files_and_incompatible_requirements(self):
        engines = self.engine["engines"]
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            image.validate_engine(self.root, dict(self.engine, engines=engines + engines[:1]))
        with self.assertRaisesRegex(ValueError, "entry"):
            image.validate_engine(self.root, dict(self.engine, engines=[dict(engines[0], entries=["../node"]), *engines[1:]]))
        versions = image.validate_engine(self.root, self.engine)
        app = json.loads((self.blobs / self.ref["digest"]).read_bytes())
        app["requires"]["engines"]["node"] = "21.0.0"
        with self.assertRaisesRegex(ValueError, "Incompatible"):
            image.validate_image(self.root, app, versions, self.ref["revision"], app["payloadDigest"])
        (self.root / "bin/node").unlink()
        with self.assertRaisesRegex(ValueError, "entry"):
            image.validate_engine(self.root, self.engine)

    def test_corrupt_manifest_and_payload_abort_before_mount(self):
        for key in (self.ref["digest"], self.engine["payloadDigest"]):
            blob = self.blobs / key
            original = blob.read_bytes()
            blob.chmod(0o644)
            blob.write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                image.materialize(self.registry, self.ref, self.root.parent / "mount", release.copy_members)
            blob.write_bytes(original)

    def test_worker_seals_original_release_digest_and_reuses_platform(self):
        import hashlib
        import agent_build_worker as worker
        from test_agent_build_worker import build_fixture

        with build_fixture() as (job, directory, versions, config):
            records = job.parent.parent / "records"
            (records / ".receipts").mkdir(parents=True)
            config["records"] = str(records)
            for path in ("launch", "protected/setup"):
                release.script(self.root / path, "exit 0")
            base = config["bases"]["base"]
            release.pack_tree(self.root, Path(base["bundle"]))
            base["sha256"] = release.file_hash(Path(base["bundle"])).hexdigest()
            meta = json.dumps(dict(name="Test", description="", agentfile="FROM base", runtime="{}")).encode()
            (job / "publication.json").write_bytes(meta)
            request = json.loads((job / "request.json").read_bytes())
            request.update(baseDigest=base["sha256"], models={}, publicationDigest=hashlib.sha256(meta).hexdigest())
            (job / "request.json").write_bytes(image.encode(request))
            worker.process_job(directory, job.name, config)
            status = json.loads((job / "status.json").read_bytes())
            self.assertEqual(status["state"], "succeeded", status)
            raw = next(records.glob("*/release.json")).read_bytes()
            receipt = json.loads((records / "layers/agent-images" / image.digest(raw)).read_bytes())
            self.assertEqual(receipt["engineDigest"], self.ref["engineDigest"])
            self.assertEqual(receipt["revision"], "sha256:" + status["releaseDigest"])
            self.assertIn("features.multi_agent=false", (versions / status["harnessRevision"] / "codex/bin/codex").read_text())
