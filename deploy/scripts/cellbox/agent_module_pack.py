"""Produce an uncompressed module layer for `oras push --artifact-type`."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import tarfile

from agent_modules import MAX_LAYER, legacy_harness, module_path, platform_exports, platform_files


def add_file(archive, name, data, executable=False):
    entry = tarfile.TarInfo(str(module_path(name)))
    entry.size = len(data)
    entry.mode = 0o755 if executable else 0o644
    archive.addfile(entry, io.BytesIO(data))


def pack_module(source, output):
    with tarfile.open(output, 'w') as archive:
        for path in sorted(source.rglob('*')):
            if path.is_symlink() or not (path.is_file() or path.is_dir()):
                raise ValueError('module source contains an unsupported entry')
            if path.is_file():
                if path.stat().st_size > MAX_LAYER:
                    raise ValueError('module file exceeds 4 MiB')
                add_file(archive, path.relative_to(source).as_posix(), path.read_bytes(), path.stat().st_mode & 0o111)
    if output.stat().st_size > MAX_LAYER:
        raise ValueError('module layer exceeds 4 MiB')


def pack_platform(bundle, output, version):
    with bundle.open('rb') as source:
        digest = 'sha256:' + hashlib.file_digest(source, 'sha256').hexdigest()
        source.seek(0)
        with tarfile.open(fileobj=source, mode='r|gz') as base, tarfile.open(output, 'w') as archive:
            default_entry = platform_exports['harness']
            wanted = {*platform_files, default_entry, legacy_harness}
            entries = {}
            for entry in base:
                if entry.name in wanted:
                    if entry.name in entries or not entry.isfile() or entry.size > MAX_LAYER:
                        raise ValueError('invalid platform file in base Harness')
                    entries[entry.name] = (base.extractfile(entry).read(), entry.mode & 0o111)
            command = default_entry if default_entry in entries else legacy_harness
            remaining = {*platform_files, command} - entries.keys()
            if remaining:
                raise ValueError('Harness is missing platform files: ' + ', '.join(sorted(remaining)))
            manifest = {'apiVersion': 'cocell.io/agent-module/v1', 'name': 'cocell', 'version': version,
                        'requires': {'platform': 'linux/amd64', 'host': 'cellbox-v1', 'baseDigest': digest},
                        'exports': {**platform_exports, 'harness': command}}
            add_file(archive, 'module.yaml', json.dumps(manifest, indent=2).encode() + b'\n')
            for path in sorted((*platform_files, command)):
                add_file(archive, path, *entries[path])
    if output.stat().st_size > MAX_LAYER:
        raise ValueError('platform module layer exceeds 4 MiB')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--base', type=Path, help='Registered CoCell Harness archive')
    source.add_argument('--directory', type=Path, help='Module directory containing module.yaml')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--version', help='Platform Module version')
    args = parser.parse_args()
    if args.base:
        if not args.version:
            parser.error('--base requires --version')
        pack_platform(args.base, args.output, args.version)
    else:
        if not (args.directory / 'module.yaml').is_file():
            parser.error('--directory must contain module.yaml')
        if args.output.resolve().is_relative_to(args.directory.resolve()):
            parser.error('--output must be outside the module directory')
        pack_module(args.directory, args.output)
