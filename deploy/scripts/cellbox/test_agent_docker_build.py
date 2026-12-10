"""Reject unsafe or credential-bearing output before the trusted publisher uses it."""
import io
from pathlib import Path
import tarfile
import tempfile
import unittest

from agent_docker_build import extract_export


class DockerExportTest(unittest.TestCase):
    def test_export_rejects_links_special_files_paths_and_secret_bytes(self):
        for name, kind, content, error in [
            ('../AGENTS.md', tarfile.REGTYPE, b'traversal', 'unsupported path'),
            ('docs/link', tarfile.SYMTYPE, b'', 'unsupported path'),
            ('docs/hardlink', tarfile.LNKTYPE, b'', 'unsupported path'),
            ('docs/device', tarfile.CHRTYPE, b'', 'unsupported path'),
            ('root/.claude.json', tarfile.REGTYPE, b'{}', 'unsupported path'),
            ('docs/fixture-canary', tarfile.REGTYPE, b'public', 'contains a BuildKit secret'),
            ('AGENTS.md', tarfile.REGTYPE, b'prefix fixture-canary suffix', 'contains a BuildKit secret'),
        ]:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                archive = root / 'payload.tar'
                member = tarfile.TarInfo(name)
                member.type = kind
                member.size = len(content)
                with tarfile.open(archive, 'w') as result:
                    result.addfile(member, io.BytesIO(content))
                with self.assertRaisesRegex(ValueError, error):
                    extract_export(archive, root / 'export', [b'fixture-canary'])
                self.assertFalse((root / 'AGENTS.md').exists())
