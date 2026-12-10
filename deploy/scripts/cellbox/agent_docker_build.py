"""Run a frozen Draft through BuildKit and import only its Release export."""
from contextlib import suppress
import json
import os
from pathlib import Path
import re
import resource
import selectors
import shutil
import signal
import stat
import subprocess
import tarfile
import tomllib

MAX_EXPORT = 16 * 1024**2
MAX_FILES = 512
MAX_TAR = MAX_EXPORT + 2 * 1024**2
SECRET_ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}')
SKILL = re.compile(r'[a-z0-9][a-z0-9-]{0,63}')
CONFIGS = {'codex/config.toml', 'codex/sol.config.toml', 'codex/terra.config.toml', 'claude/settings.json'}


def validate_config(config):
    if not isinstance(config, dict) or set(config) - {'socket', 'secrets'}:
        raise ValueError('invalid Docker worker configuration')
    socket = config.get('socket')
    if not isinstance(socket, str) or not Path(socket).is_absolute():
        raise ValueError('Docker worker requires an absolute Unix socket path')
    secrets = config.get('secrets', {})
    if not isinstance(secrets, dict) or any(not SECRET_ID.fullmatch(key) or not isinstance(path, str)
                                          or not Path(path).is_absolute() for key, path in secrets.items()):
        raise ValueError('invalid Docker BuildKit secret configuration')


def socket_available(config):
    try:
        return stat.S_ISSOCK(Path(config['socket']).lstat().st_mode)
    except OSError:
        return False


def secret_args(config, spec, directory, read_regular):
    ids = spec.get('secrets', [])
    if (not isinstance(ids, list) or len(ids) > 8
            or any(not isinstance(key, str) or not SECRET_ID.fullmatch(key) for key in ids)
            or len(set(ids)) != len(ids)):
        raise ValueError('invalid Docker BuildKit secret IDs')
    args, values = [], []
    for key in ids:
        path = config.get('secrets', {}).get(key)
        if not path:
            raise ValueError('Docker BuildKit secret is not registered: ' + key)
        info = Path(path).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise ValueError('BuildKit secret files must be private and root-owned')
        data = read_regular(Path(path), 64 * 1024)
        value = data.rstrip(b'\r\n')
        if len(value) < 8:
            raise ValueError('Docker BuildKit secret is too short')
        snapshot = directory / key
        with os.fdopen(os.open(snapshot, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as dest:
            dest.write(data)
        args.extend(['--secret', 'type=file,id=' + key + ',src=' + str(snapshot)])
        values.append(value)
    return args, values


def file_limit():
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_TAR, MAX_TAR))


def run_buildkit(config, context, temp, spec, log, budget, read_regular, sanitize):
    if not socket_available(config):
        raise ValueError('Docker BuildKit Unix socket is unavailable')
    agentfile = context / 'Agentfile'
    if not agentfile.is_file():
        raise ValueError('Docker build requires Agentfile at the Draft root')
    # Use the daemon's built-in Dockerfile frontend. An external frontend is executable build code.
    for line in agentfile.read_text(encoding='utf-8-sig').splitlines():
        if line.strip() and not line.lstrip().startswith('#'):
            break
        if re.match(r'^\s*#\s*syntax\s*=', line, re.I):
            raise ValueError('Docker Agentfile uses the built-in frontend; remove the syntax directive')
    docker_home = temp / 'docker-client'
    docker_home.mkdir(mode=0o700)
    secret_dir = temp / 'docker-secrets'
    secret_dir.mkdir(mode=0o700)
    try:
        args, secrets = secret_args(config, spec, secret_dir, read_regular)
        command = ['/usr/bin/docker', '--host', 'unix://' + config['socket'], 'buildx', 'build',
                   '--builder', 'default', '--platform', 'linux/amd64', '--target', 'release',
                   '--progress', 'plain', '--output', 'type=tar,dest=-', '--file', str(agentfile)]
        if config.get('secrets'):
            # Cache keys exclude secret values. Re-run on a daemon configured for secrets.
            command.append('--no-cache')
        command.extend([*args, str(context)])
        archive = temp / 'docker-export.tar'
        log('BuildKit started (linux/amd64, target release)' + ('; secret build output hidden' if secrets else ''))
        with archive.open('xb') as output, subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=output,
                stderr=subprocess.PIPE, env={'PATH': '/usr/bin:/bin', 'HOME': str(docker_home),
                'DOCKER_CONFIG': str(docker_home)}, start_new_session=True, preexec_fn=file_limit) as child:
            try:
                with selectors.DefaultSelector() as selector:
                    selector.register(child.stderr, selectors.EVENT_READ)
                    pending, count = b'', 0
                    while selector.get_map():
                        for key, _ in selector.select(min(0.25, budget.remaining())):
                            data = os.read(key.fd, 8192)
                            if not data:
                                selector.unregister(key.fd)
                                data = b'\n'
                            if secrets or count >= 160:
                                continue
                            *lines, pending = (pending + data).split(b'\n')
                            pending = pending[:2000]
                            for line in lines[:160 - count]:
                                if line.strip():
                                    log(sanitize(line[:2000].decode('utf-8', 'replace')))
                                    count += 1
                    while child.poll() is None:
                        try:
                            child.wait(timeout=min(0.25, budget.remaining()))
                        except subprocess.TimeoutExpired:
                            pass
            finally:
                if child.poll() is None:
                    # Closing the BuildKit client session cancels the daemon solve as well.
                    with suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
        budget.remaining()
        if child.returncode:
            raise ValueError('BuildKit build failed; check the Agentfile and build log')
        return archive, secrets
    finally:
        for path in secret_dir.iterdir():
            path.unlink()


def export_path(path, directory):
    parts = path.split('/')
    if (len(path.encode()) > 512 or len(parts) > 32 or re.search(r'[\\:%\x00-\x1f\x7f]', path)
            or any(part in ('', '.', '..') or part.lower() == '.git' for part in parts)):
        return False
    first = parts[0]
    if directory and first in {'codex', 'claude'}:
        return len(parts) == 1
    if first == 'docs':
        return directory or len(parts) > 1
    if first == 'skills':
        return ((directory and len(parts) <= 2) or len(parts) >= 3) and (
            len(parts) == 1 or SKILL.fullmatch(parts[1]))
    if first == 'plugins':
        return directory or len(parts) >= 5
    return not directory and (path == 'AGENTS.md' or path in CONFIGS)


def extract_export(archive, target, secrets):
    target.mkdir()
    seen, total, count = set(), 0, 0
    with tarfile.open(archive, 'r:') as tar:
        for entry in tar:
            if entry.isdir() and entry.name == '.':
                continue
            name = entry.name.removeprefix('./')
            plain_file = entry.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
            if (not (entry.isdir() or plain_file) or entry.mode & 0o7000 or
                    not export_path(name, entry.isdir()) or name.lower() in seen):
                raise ValueError('unsupported path or entry in Docker Release export')
            seen.add(name.lower())
            if len(seen) > 2048:
                raise ValueError('Docker Release export has too many entries')
            if any(value in name.encode() for value in secrets):
                raise ValueError('Docker Release export contains a BuildKit secret')
            dest = target / name
            if entry.isdir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            total += entry.size
            count += 1
            if count > MAX_FILES or total > MAX_EXPORT:
                raise ValueError('Docker Release export exceeds 512 files or 16 MiB')
            data = tar.extractfile(entry).read()
            if len(data) != entry.size:
                raise ValueError('truncated Docker Release export')
            if any(value in data for value in secrets):
                raise ValueError('Docker Release export contains a BuildKit secret')
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open('xb') as output:
                output.write(data)
            dest.chmod(0o755 if entry.mode & 0o100 else 0o644)
    if not count:
        raise ValueError('empty Docker Release export')


def apply_assets(export, root, builtin_skills):
    assets = root / 'assets'
    for name in ('AGENTS.md', 'docs'):
        src = export / name
        if src.is_dir():
            shutil.copytree(src, assets / name, dirs_exist_ok=True)
        elif src.is_file():
            (assets / name).write_bytes(src.read_bytes())
    for skill in (export / 'skills').glob('*'):
        if skill.name in builtin_skills or not (skill / 'SKILL.md').is_file():
            raise ValueError('Docker skill conflicts with a built-in skill or lacks SKILL.md')
        shutil.copytree(skill, assets / 'skills' / skill.name)
    for name in sorted(CONFIGS):
        src = export / name
        if src.is_file():
            value = src.read_bytes()
            if name.endswith('.toml'):
                tomllib.loads(value.decode('utf-8'))
            elif not isinstance(json.loads(value), dict):
                raise ValueError('Claude settings must be a JSON object')
            dest = assets / 'draft' / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(value)
    (assets / 'cocell-skill-disabled').unlink(missing_ok=True)
