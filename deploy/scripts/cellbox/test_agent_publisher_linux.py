"""Run with the installed, root-protected Worker on Linux (initial user namespace)."""
import base64
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid

import agent_build_worker as worker


@unittest.skipUnless(worker.in_initial_root_namespace(), 'requires the initial root user namespace')
class LinuxPublisherTest(unittest.TestCase):
    def test_disposable_ci_directory_accepts_a_protected_release(self):
        repo = Path(__file__).resolve().parents[3]
        with tempfile.TemporaryDirectory(dir='/var/lib', prefix='cocell-test-') as directory:
            root = Path(directory)
            shared = root / 'cocell-ci-shared-48694268144'
            subprocess.run(['node', '--input-type=module', '-e',
                            "import { prepareCiSharedRoot } from './scripts/integration/ci/shared-directory.mjs';"
                            "prepareCiSharedRoot(process.argv[1]);", str(shared)], cwd=repo, check=True)
            tree = root / 'release'
            for name in ('launch', 'protected/setup'):
                worker.release.script(tree / name, 'exit 0')
            bundle = root / 'harness.tar.gz'
            worker.release.pack_tree(tree, bundle)
            digest = worker.release.file_hash(bundle).hexdigest()
            command = [sys.executable, str(repo / 'deploy/scripts/cellbox/harness_release.py'), 'publish', str(bundle),
                       '--sha256', digest, '--shared-root', str(shared)]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            harness = shared / 'harness'
            self.assertEqual((harness / 'current').read_text(), digest + '\n')
            for path in (shared, harness, harness / 'versions', harness / 'versions' / digest):
                info = path.stat()
                self.assertEqual(info.st_uid, 0, path)
                self.assertEqual(info.st_mode & 0o022, 0, path)
            for name in ('agents', 'docs', 'skills', 'tools', 'runtime', 'runtime/debug-homes', 'harness/boxes', 'AGENTS.md'):
                info = (shared / name).stat()
                self.assertEqual((info.st_uid, info.st_gid), (1000, 1000), name)
                self.assertTrue(stat.S_IMODE(info.st_mode) & stat.S_IWUSR, name)
            os.chown(shared, 1000, 1000)
            rejected = subprocess.run(command, capture_output=True, text=True)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn(f'Untrusted Harness publication path: {shared}', rejected.stderr)

    def test_installer_identity_and_timeout_kill_the_namespace(self):
        with tempfile.TemporaryDirectory(dir='/var/lib', prefix='cocell-test-') as directory:
            root = Path(directory)
            home = root / 'home'
            home.mkdir()
            os.chown(home, 65534, 65534)
            probe = """import json, os, socket
s = dict(line.split(':', 1) for line in open('/proc/self/status') if ':' in line)
assert os.getuid() == os.getgid() == 65534 and not os.getgroups()
assert all(int(s[k], 16) == 0 for k in ('CapEff','CapPrm','CapBnd','CapAmb','CapInh'))
assert int(s['NoNewPrivs']) == 1 and socket.if_nameindex() == [(1,'lo')]
assert not os.path.exists('/etc/passwd') and not os.path.exists('/run')
print(os.readlink('/proc/self/ns/pid'), os.readlink('/proc/self/ns/net'))
"""
            release = root / 'release'
            release.mkdir()
            output = worker.sandbox(release, home, [], ['/usr/bin/python3', '-I', '-c', probe]).strip()
            self.assertNotIn(os.readlink('/proc/self/ns/pid'), output)
            self.assertNotIn(os.readlink('/proc/self/ns/net'), output)
            slow = """import os,time
open('/home/started','w').close()
if not os.fork():
    time.sleep(1.5)
    open('/home/late','w').close()
time.sleep(3)
"""
            with patch.object(worker, 'STEP_SECONDS', 0.7), self.assertRaises(subprocess.TimeoutExpired):
                worker.sandbox(release, home, [], ['/usr/bin/python3', '-I', '-c', slow])
            self.assertTrue((home / 'started').is_file())
            time.sleep(1.6)
            self.assertFalse((home / 'late').exists())

    def test_approved_install_seals_artifacts_and_recovers_after_harness_rename(self):
        with tempfile.TemporaryDirectory(dir='/var/lib', prefix='cocell-test-') as directory:
            root = Path(directory)
            root.chmod(0o755)
            versions = root / 'store/harness/versions'
            versions.mkdir(parents=True)
            records = root / 'store/records'
            (records / '.receipts').mkdir(parents=True)
            os.chown(records, 0, 1000)
            job = root / 'spool' / str(uuid.uuid4())
            job.mkdir(parents=True)
            base = root / 'base'
            for path in ('codex/bin/codex', 'launch', 'protected/setup'):
                worker.release.script(base / path, 'exit 0')
            (base / 'agent.yaml').write_text('{}')
            bundle = root / 'base.tar.gz'
            worker.release.pack_tree(base, bundle)
            digest = worker.release.file_hash(bundle).hexdigest()
            sha = lambda data: hashlib.sha256(data).hexdigest()
            content = b'# Approved offline skill'
            files = [{'path': 'SKILL.md', 'executable': False, 'content': base64.b64encode(content).decode()}]
            pin = 'sha256:' + sha(json.dumps([{'path': 'SKILL.md', 'executable': False, 'sha256': 'sha256:'+sha(content)}],
                                               separators=(',', ':')).encode())
            step = {'kind': 'skill', 'source': 'catalog:fixture', 'name': 'fixture', 'files': files, 'pin': {'digest': pin}}
            meta = json.dumps({'name': 'Fixture', 'description': '', 'agentfile': 'FROM base', 'runtime': '{"harnesses":{}}'}).encode()
            (job / 'publication.json').write_bytes(meta)
            request = job / 'request.json'
            request.write_text(json.dumps({'base': 'base', 'baseDigest': digest, 'steps': [step], 'models': {},
                                           'multiAgent': False, 'publicationDigest': sha(meta)}))
            config = {'shared': str(root / 'store'), 'records': str(records), 'bases': {'base': {'bundle': str(bundle), 'sha256': digest}}}
            spool = os.open(job.parent, os.O_RDONLY | os.O_DIRECTORY)
            self.addCleanup(os.close, spool)
            with patch.object(worker, 'seal_record', side_effect=OSError('simulated interruption')):
                try:
                    worker.process_job(spool, job.name, config)
                except OSError as error:
                    self.assertEqual(str(error), 'simulated interruption')
                else:
                    self.fail((job / 'status.json').read_text())
            self.assertEqual(json.loads((job / 'status.json').read_text())['state'], 'publishing')
            self.assertEqual(list(records.glob('*/release.json')), [])
            old = time.time() - worker.BUILD_SECONDS - 1
            os.utime(request, (old, old))
            worker.process_job(spool, job.name, config)
            status = json.loads((job / 'status.json').read_text())
            self.assertEqual(status['state'], 'succeeded', status)
            artifact = versions / status['harnessRevision'] / 'assets/skills/fixture/SKILL.md'
            self.assertEqual(artifact.read_bytes(), content)
            manifest, = records.glob('*/release.json')
            self.assertEqual(sha(manifest.read_bytes()), status['releaseDigest'])
            deny = """import os,sys
for path in sys.argv[1:]:
    assert os.path.isfile(path) and os.access(path,os.R_OK)
    try: os.close(os.open(path,os.O_WRONLY))
    except PermissionError: pass
    else: raise AssertionError('writable '+path)
    try: os.rename(path,path+'.replaced')
    except PermissionError: pass
    else: raise AssertionError('replaceable '+path)
"""
            subprocess.run(['/usr/bin/setpriv', '--reuid=1000', '--regid=1000', '--clear-groups', '--no-new-privs',
                            '/usr/bin/python3', '-I', '-c', deny, artifact, manifest, manifest.with_name('runtime.json')], check=True)


if __name__ == '__main__':
    os.umask(0o022)
    unittest.main()
