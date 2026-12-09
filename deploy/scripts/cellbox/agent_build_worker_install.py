#!/usr/bin/python3 -I
"""Fixed entry point for the isolated cocell skill installer."""
import base64
import json
from pathlib import Path, PurePosixPath
import re
import sys


def main():
    if len(sys.argv) != 5 or sys.argv[1:3] != ['skill', 'install']:
        raise ValueError('expected cocell skill install <input> <destination>')
    data = json.loads(Path(sys.argv[3]).read_text())
    destination = Path(sys.argv[4])
    for entry in data['files']:
        name = entry['path']
        path = PurePosixPath(name)
        if not name or path.is_absolute() or any(p in ('', '.', '..') for p in name.split('/')) or '\\' in name:
            raise ValueError('invalid skill path')
        output = destination.joinpath(*path.parts)
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(base64.b64decode(entry['content'], validate=True))
        output.chmod(0o755 if entry.get('executable') else 0o644)
    if not (destination / 'SKILL.md').is_file():
        raise ValueError('skill lacks SKILL.md')
    print('Installed skill', data['name'])


if __name__ == '__main__':
    main()
