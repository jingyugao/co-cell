"""Exercise the packaged workload with fake engines in an offline Linux namespace."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import harness_release as release


class PackagedServeTest(unittest.TestCase):
    def test_offline_workload(self):
        node = shutil.which('node')
        bwrap = shutil.which('bwrap')
        sandbox = [bwrap, '--unshare-net'] if bwrap else []
        for path in ('/usr', '/bin', '/lib', '/lib64'):
            sandbox.extend(['--ro-bind-try', path, path])
        if not node or not bwrap or subprocess.run(sandbox + ['--', '/bin/true'],
                capture_output=True).returncode:
            self.skipTest('Node and bubblewrap network namespaces are required')

        with TemporaryDirectory(prefix='cocell-serve-test-') as temp:
            root = Path(temp)
            bundle = os.environ.get('COCELL_TEST_PACKED_HARNESS')
            if bundle is None:
                # Package the installed WS dependency and stub only the vendor inputs.
                repo = release.PRODUCT.parents[1]
                ws = Path(subprocess.check_output([node, '-p', "require.resolve('ws/package.json')"],
                                                  cwd=repo, text=True).strip()).parent
                pins = json.loads((release.PRODUCT / 'runtime-packages.json').read_text())
                for name in release.HARNESS_ARTIFACTS:
                    with tarfile.open(root / pins[name]['file'], 'w:gz') as vendor:
                        if name == 'connectorWs':
                            for path in sorted(ws.rglob('*')):
                                if path.is_file():
                                    vendor.add(path, 'package/' + path.relative_to(ws).as_posix())
                        for entry in {
                            'codexLinuxX64': ['package/vendor/x86_64-unknown-linux-musl/bin/codex'],
                            'claudeAcp': ['claude', 'claude-agent-acp'],
                        }.get(name, []):
                            placeholder = b'#!/bin/sh\nexit 99\n'
                            info = tarfile.TarInfo(entry)
                            info.size, info.mode = len(placeholder), 0o755
                            vendor.addfile(info, io.BytesIO(placeholder))
                bundle = root / 'harness.tar.gz'
                with patch.object(release, 'matches_pin', return_value=True):
                    release.pack(root, node, bundle)
            unpacked = root / 'release'
            unpacked.mkdir()
            with tarfile.open(bundle, 'r|gz') as archive:
                release.copy_members(archive, unpacked)

            for path in ('home', 'shared'):
                (root / path).mkdir()
            # OpenSSH resolves the current uid even for offline key validation.
            (root / 'passwd').write_text(f'agent:x:{os.getuid()}:{os.getgid()}::/home/agent:/bin/sh\n')
            fixture = '/fixture/serve.test.mjs'
            for mode in ('codex', 'acp'):
                release.script(root / mode, 'exec /release/bin/node ' + fixture + ' ' + mode + ' "$@"')
            release.script(root / 'guest', 'case "$3" in\n'
                           '@connector) exec cat /home/agent/credential;;\n'
                           '@bootstrap-identity) exec cat /home/agent/bootstrap-identity;;\n'
                           'esac\nprintf "%s\\n" "$@"')
            result = subprocess.run(sandbox + [
                '--die-with-parent', '--unshare-pid', '--proc', '/proc', '--dev', '/dev',
                '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin:/release/bin',
                '--setenv', 'HOME', '/home/agent', '--setenv', 'COCELL_TEST_PACKED_SERVE', '1',
                '--bind', str(root / 'home'), '/home/agent',
                '--bind', str(root / 'shared'), '/var/lib/cellbox/shared',
                '--ro-bind', str(root / 'passwd'), '/etc/passwd',
                '--ro-bind', str(unpacked), '/release',
                '--ro-bind', str(root / 'codex'), '/release/codex/bin/codex',
                '--ro-bind', str(root / 'acp'), '/release/claude/claude-agent-acp',
                '--ro-bind', str(root / 'guest'), '/opt/cellbox/bin/cellbox-container-agent',
                '--ro-bind', str(release.PRODUCT / 'serve.test.mjs'), fixture,
                '--chdir', '/home/agent', '--', '/release/bin/node', '--test', fixture,
            ], timeout=35, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
