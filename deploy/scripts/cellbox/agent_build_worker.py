"""Build immutable Agent releases from a root-owned worker configuration."""
import os
import sys

# Keep operator Python paths and site hooks out of the privileged worker.
if __name__ == '__main__' and (not sys.flags.isolated or not sys.flags.no_site):
    os.execv(sys.executable, [sys.executable, '-I', '-S', os.path.abspath(__file__), *sys.argv[1:]])

import argparse
import base64
from contextlib import contextmanager
import datetime
import fcntl
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import resource
import shutil
import signal
import stat
import subprocess
import tarfile
import tempfile
import time
import tomllib
import uuid

def in_initial_root_namespace():
    if os.geteuid() != 0:
        return False
    return any(start == 0 and outside == 0 for start, outside, _ in
               (tuple(map(int, line.split())) for line in Path('/proc/self/uid_map').read_text().splitlines()))


def trusted_path(path, include_file=False):
    path = Path(os.path.abspath(path))
    current = Path('/')
    for part in path.parts[1:]:
        current /= part
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('path is not protected by root: ' + str(current))
        if current != path or not include_file:
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError('expected trusted directory: ' + str(current))
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('expected trusted file: ' + str(current))


SCRIPT_DIR = Path(__file__).absolute().parent
if __name__ == '__main__' and in_initial_root_namespace():
    trusted_path(os.path.realpath(sys.executable), include_file=True)
    for filename in ('agent_build_worker.py', 'agent_build_worker_install.py', 'agent_docker_build.py', 'agent_modules.py',
                     'harness_release.py', 'agent_image.py', 'claude_plugins.py'):
        trusted_path(SCRIPT_DIR / filename, include_file=True)
sys.path.append(str(SCRIPT_DIR))

import harness_release as release
from claude_plugins import open_directory, plugin_tree
from agent_modules import assemble_modules, module_metadata, verify_inputs, verify_platform
import agent_docker_build as docker_build

SLUG = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*\Z')
SHA = re.compile(r'(?:sha256:)?[0-9a-f]{64}\Z')
INSTALLER = Path(__file__).with_name('agent_build_worker_install.py').resolve()
BUILD_SECONDS = 45 * 60
STEP_SECONDS = 180
RESERVED_MARKETS = {'inline', 'builtin', 'skills-dir', 'synced', 'claude-plugin-test', 'constructor',
    'agent-skills', 'anthropic-agent-skills', 'life-sciences', 'knowledge-work-plugins',
    'financial-services-plugins', 'first-party-plugins', 'healthcare', 'claude-community',
    'claude-tag-plugins', 'claude-for-legal', 'claude-for-financial-services',
    'anthropic-plugin-directory', 'claude-plugin-directory'}
FIRST_PARTY = re.compile(r'^(claude|anthropic)(-code)?-(marketplace|plugins)|official-?(anthropic|claude)|(anthropic|claude)-?official')


def relative_path(value):
    if not isinstance(value, str) or not value or value.startswith('/') or '\\' in value or any(p in ('', '.', '..') for p in value.split('/')):
        raise ValueError('invalid relative path')
    return PurePosixPath(value)


def plugin_id(value):
    if not isinstance(value, str) or value.count('@') != 1:
        raise ValueError('invalid plugin identifier')
    name, market = value.split('@')
    if not SLUG.fullmatch(name) or not SLUG.fullmatch(market) or max(len(name), len(market)) > 64:
        raise ValueError('invalid plugin identifier')
    if name == 'constructor' or market in RESERVED_MARKETS or market.startswith('claudeai-') or FIRST_PARTY.search(market):
        raise ValueError('reserved plugin or marketplace identifier')
    return name, market


def existing_plugins(root, plugins):
    if not isinstance(plugins, list) or len(plugins) > 64:
        raise ValueError('invalid base plugin declarations')
    catalog, names, paths = {}, set(), set()
    for plugin in plugins:
        if not isinstance(plugin, dict) or set(plugin) != {'id', 'marketplace', 'path', 'digest', 'enabled'}:
            raise ValueError('invalid base plugin declaration')
        name, market = plugin_id(plugin['id'] + '@' + plugin['marketplace'])
        path = str(relative_path(plugin['path']))
        parts = path.split('/')
        if (len(parts) < 3 or parts[:2] != ['plugins', market] or parts[2] == '.claude-plugin'
                or ':' in path or len(path.encode()) > 4095 or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in path)
                or type(plugin['enabled']) is not bool):
            raise ValueError('invalid base plugin path or settings')
        if name in names or any(path == old or path.startswith(old + '/') or old.startswith(path + '/') for old in paths):
            raise ValueError('duplicate or overlapping base plugin')
        with open_directory(root, parts) as directory:
            actual = plugin_tree(directory)
        if plugin['digest'] != actual:
            raise ValueError('base plugin digest mismatch')
        names.add(name)
        paths.add(path)
        catalog.setdefault(market, []).append({'name': name, 'source': './' + '/'.join(parts[2:])})
    return catalog, names, paths


def validate_plugin(manifest, name, root=None):
    if not isinstance(manifest, dict) or manifest.get('name') != name:
        raise ValueError('plugin name mismatch')
    if manifest.get('dependencies', []) != []:
        raise ValueError('plugin dependencies are not supported')
    # Engine constraints need the exact Cellbox semver implementation. Reject
    # this optional field until the worker can run that verifier.
    if 'engines' in manifest:
        raise ValueError('plugin engine constraints are not supported')
    def check(key, value):
        if isinstance(value, list):
            for item in value:
                check(key, item)
        elif isinstance(value, dict):
            if key in ('hooks', 'mcpServers', 'lspServers', 'monitors'):
                return
            if key != 'commands':
                raise ValueError('invalid inline plugin component')
            for item in value.values():
                if isinstance(item, dict) and 'source' in item:
                    check(key, item['source'])
        else:
            if not isinstance(value, str) or ':' in value:
                raise ValueError('invalid plugin component')
            path = value.removeprefix('./').removesuffix('/')
            if path != '.':
                relative_path(path)
            if root is not None and not (root / path).exists():
                raise ValueError('plugin component missing')
    for key in ('skills', 'agents', 'commands', 'hooks', 'mcpServers', 'lspServers', 'outputStyles', 'workflows', 'themes', 'monitors', 'types'):
        if key in manifest:
            check(key, manifest[key])
    experimental = manifest.get('experimental', {})
    if not isinstance(experimental, dict):
        raise ValueError('invalid plugin experimental configuration')
    for key in ('themes', 'monitors', 'evals'):
        if key in experimental:
            check(key, experimental[key])


def read_regular(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError('unsafe input file')
        data = source.read(limit + 1)
        if len(data) > limit:
            raise ValueError('input too large')
        return data


def read_regular_at(directory, name, limit):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, 'rb') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > limit:
            raise ValueError('unsafe sandbox output')
        data = source.read(limit + 1)
        if len(data) > limit:
            raise ValueError('sandbox output too large')
        return data


def unique_json(data):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError('duplicate JSON key')
            result[key] = value
        return result
    return json.loads(data, object_pairs_hook=pairs)


def write_atomic(directory, name, value):
    temporary = '.' + uuid.uuid4().hex
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=directory)
    try:
        os.fchmod(fd, 0o644)
        with os.fdopen(fd, 'w') as output:
            json.dump(value, output, ensure_ascii=False)
            output.write('\n')
            output.flush()
            os.fsync(output.fileno())
        os.rename(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def base_digest(entry):
    value = entry['sha256'].removeprefix('sha256:')
    if not re.fullmatch(r'[a-f0-9]{64}', value):
        raise ValueError('invalid registered base digest')
    return value


def heartbeat(spool_fd, config):
    bases = [{'name': name, 'digest': base_digest(value)} for name, value in config['bases'].items()]
    write_atomic(spool_fd, 'worker.json', {'bases': bases, 'marketplaces': list(config.get('marketplaces', {})), 'fileDrafts': True,
        'moduleImports': True, 'dockerBuilds': 'docker' in config and 'records' in config and
        docker_build.socket_available(config['docker']),
        'seenAt': datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')})


def installer_limits():
    resource.setrlimit(resource.RLIMIT_CPU, (120, 120))
    resource.setrlimit(resource.RLIMIT_FSIZE, (64 * 1024**2, 64 * 1024**2))
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))
    resource.setrlimit(resource.RLIMIT_NPROC, (256, 256))
    resource.setrlimit(resource.RLIMIT_AS, (8 * 1024**3, 8 * 1024**3))


def stat_at(directory, name):
    try:
        return os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None


class BuildDeadline:
    def __init__(self, job_fd, request_info):
        self.job_fd = job_fd
        self.request_info = request_info
        # The API never rewrites a queued snapshot. Its mtime also survives worker restarts.
        age = max(0, time.time() - request_info.st_mtime)
        self.deadline = time.monotonic() + BUILD_SECONDS - age

    def check_request(self):
        current = stat_at(self.job_fd, 'request.json')
        if current is None or not os.path.samestat(current, self.request_info):
            raise ValueError('build request cancelled')

    def remaining(self):
        self.check_request()
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('overall build deadline exceeded')
        return remaining

    @contextmanager
    def enforce(self):
        # Bound in-process copying, compression and verification too. The publisher is single-threaded.
        def expired(signum, frame):
            raise TimeoutError('overall build deadline exceeded')
        remaining = self.remaining()
        previous = signal.signal(signal.SIGALRM, expired)
        try:
            signal.setitimer(signal.ITIMER_REAL, remaining)
            yield
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, previous)


def sandbox(root, home, mounts, command, output_limit=8000, *, budget=None):
    args = ['/usr/bin/bwrap', '--die-with-parent', '--new-session']
    cwd = '/home'
    if in_initial_root_namespace():
        # Only the publisher sets up namespaces. No build-supplied program runs until
        # the distro setpriv has cleared groups, all capability sets and privilege gains.
        args += ['--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup',
                 '--cap-drop', 'ALL', '--cap-add', 'CAP_SETGID', '--cap-add', 'CAP_SETUID', '--cap-add', 'CAP_SETPCAP']
        command = ['/usr/bin/setpriv', '--reuid=65534', '--regid=65534', '--clear-groups',
                   '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs',
                   '/usr/bin/env', '--chdir=/home', *command]
        cwd = '/'  # The install HOME is 0700 and belongs to the payload uid.
    else:
        args += ['--unshare-all', '--cap-drop', 'ALL']
    args += [
        '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--ro-bind', str(root), '/release', '--bind', str(home), '/home', '--dir', '/markets', '--chdir', cwd, '--clearenv',
        '--setenv', 'HOME', '/home', '--setenv', 'PATH', '/usr/bin:/bin',
        '--setenv', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1', '--setenv', 'DISABLE_AUTOUPDATER', '1']
    for source, target in mounts:
        args.extend(['--ro-bind', str(source), target])
    with tempfile.TemporaryFile() as stream:
        timeout = min(STEP_SECONDS, budget.remaining()) if budget else STEP_SECONDS
        try:
            completed = subprocess.run(args + ['--'] + command, stdout=stream, stderr=stream, timeout=timeout,
                preexec_fn=installer_limits, env={'PATH': '/usr/bin:/bin'})
        except subprocess.TimeoutExpired:
            if budget:
                budget.remaining()
            raise
        size = stream.tell()
        if size > output_limit and output_limit != 8000:
            raise ValueError('isolated command output exceeds limit')
        stream.seek(max(0, size - output_limit))
        output = stream.read().decode('utf-8', 'replace')
    if completed.returncode:
        raise ValueError('isolated installer failed: ' + output)
    return output


def yaml_to_json(root, home, *, budget=None):
    code = "import json,yaml; print(json.dumps(yaml.safe_load(open('/release/agent.yaml'))))"
    output = sandbox(root, home, [], ['/usr/bin/python3', '-I', '-c', code], output_limit=1024**2, budget=budget)
    return unique_json(output)


def read_module_yaml(root, home, paths, *, budget):
    # YAML parsing runs in the same networkless subprocess as native installers.
    code = """
import json, sys, yaml
from pathlib import Path

class Loader(yaml.BaseLoader):
    def compose_node(self, parent, index):
        if self.check_event(yaml.AliasEvent):
            raise ValueError('YAML aliases are disabled')
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        result = super().construct_mapping(node, deep)
        if len(result) != len(node.value):
            raise ValueError('duplicate YAML key')
        return result

def load(path):
    with path.open(encoding='utf-8') as file:
        data = file.read(65537)
    if path.name == 'SKILL.md':
        lines = data.splitlines()
        if not lines or lines[0].strip() != '---':
            return None
        for index, line in enumerate(lines[1:], 1):
            if line.strip() == '---':
                data = '\\n'.join(lines[1:index])
                break
        else:
            return None
    if len(data) > 65536:
        raise ValueError('module YAML exceeds size limit')
    return yaml.load(data, Loader=Loader)

print(json.dumps([load(Path(path)) for path in sys.argv[1:]], allow_nan=False))
"""
    return unique_json(sandbox(root, home, [], ['/usr/bin/python3', '-I', '-c', code,
        *['/release/' + str(path) for path in paths]], output_limit=1024**2, budget=budget))


def pins_for_input(step):
    pin = step.get('pin')
    if not isinstance(pin, dict) or not isinstance(pin.get('digest'), str) or not SHA.fullmatch(pin['digest']):
        raise ValueError('invalid source pin')
    result = {'kind': step['kind'], 'source': step['source'], 'digest': pin['digest']}
    if 'version' in pin:
        if not isinstance(pin['version'], str) or len(pin['version']) > 256:
            raise ValueError('invalid source version')
        result['version'] = pin['version']
    return result


def verify_input_digest(step, files=None):
    expected = pins_for_input(step)['digest'].removeprefix('sha256:')
    if files is None:
        actual = hashlib.sha256(base64.b64decode(step['content'], validate=True)).hexdigest()
    else:
        records = [{'path': item['path'], 'executable': item['executable'],
                    'sha256': 'sha256:' + hashlib.sha256(base64.b64decode(item['content'], validate=True)).hexdigest()}
                   for item in files]
        records.sort(key=lambda record: record['path'].encode('utf-8'))
        encoded = json.dumps(records, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        actual = hashlib.sha256(encoded).hexdigest()
    if actual != expected:
        raise ValueError('source digest mismatch')


def verify_skill_output(target, files):
    expected = {item['path']: item for item in files}
    actual = set()
    for path in target.rglob('*'):
        info = path.lstat()
        if stat.S_ISDIR(info.st_mode):
            continue
        name = path.relative_to(target).as_posix()
        item = expected.get(name)
        if not item or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError('unexpected skill installer output')
        if bool(info.st_mode & 0o111) != item['executable'] or read_regular(path, 32 * 1024**2) != base64.b64decode(item['content'], validate=True):
            raise ValueError('skill installer output differs from pinned input')
        actual.add(name)
    if actual != set(expected):
        raise ValueError('skill installer output is incomplete')


def require_protected_storage(shared):
    if in_initial_root_namespace():
        trusted_path(shared / 'harness/versions')
    for path in (shared, shared / 'harness', shared / 'harness/versions'):
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError('shared release directories must be root-owned and protected')


def frozen_draft(root, request, builtin_skills, context=None):
    if 'draftFiles' not in request and 'draftDigest' not in request:
        return  # Jobs submitted before file drafts.
    files, digest = request.get('draftFiles'), request.get('draftDigest')
    if not isinstance(files, dict) or len(files) > 512 or not isinstance(digest, str):
        raise ValueError('invalid frozen draft')
    encoded = json.dumps(files, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    if hashlib.sha256(encoded).hexdigest() != digest:
        raise ValueError('frozen draft digest mismatch')
    assets = root / 'assets'
    if (assets / 'skills').is_dir() and any(path.name.lower() in builtin_skills for path in (assets / 'skills').iterdir()):
        raise ValueError('base user assets shadow a built-in skill')
    snapshot = context if context is not None else assets / 'draft'
    snapshot.mkdir()
    total, skills = 0, set()
    for path, content in files.items():
        parts = relative_path(path).parts
        first = parts[0]
        if (len(path.encode()) > 256 or any(p.lower() == '.git' for p in parts) or re.search(r'[%:\x00-\x1f\x7f]', path)
                or (path not in {'Agentfile', 'AGENTS.md', 'agent.yaml', 'imports.yaml', 'module.yaml', 'codex/config.toml', 'codex/sol.config.toml', 'codex/terra.config.toml', 'claude/settings.json'}
                    and (first not in {'docs', 'skills', 'plugins', 'hooks', 'cli'} or len(parts) < 2))
                or (first == 'skills' and (len(parts) < 3 or parts[1].lower() in builtin_skills))):
            raise ValueError('invalid or reserved draft path')
        if not isinstance(content, str) or re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', content):
            raise ValueError('draft file must be text')
        data = content.encode('utf-8')
        total += len(data)
        if len(data) > (65536 if path == 'Agentfile' else 1024**2) or total > 5 * 1024**2:
            raise ValueError('frozen draft is too large')
        target = snapshot / path
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as output:
            output.write(data)
        if context is not None:
            continue
        if first == 'skills':
            if not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', parts[1]):
                raise ValueError('invalid draft skill name')
            skills.add(parts[1])
        if path == 'claude/settings.json' and not isinstance(unique_json(data), dict):
            raise ValueError('Claude settings must be a JSON object')
        if path in {'codex/config.toml', 'codex/sol.config.toml', 'codex/terra.config.toml'}:
            tomllib.loads(content)
    if context is not None:
        return
    for name in skills:
        source = snapshot / 'skills' / name
        if not (source / 'SKILL.md').is_file():
            raise ValueError('draft skill requires SKILL.md')
        target = assets / 'skills' / name
        target.parent.mkdir(exist_ok=True)
        shutil.copytree(source, target)
    for name in ('AGENTS.md', 'docs'):
        source = snapshot / name
        if source.is_dir():
            shutil.copytree(source, assets / name, dirs_exist_ok=True)
        elif source.is_file():
            shutil.copyfile(source, assets / name)
    (assets / 'cocell-skill-disabled').unlink(missing_ok=True)


def claude_version(root, home, budget):
    version = sandbox(root, home, [], ['/release/claude/claude', '--version'], budget=budget).strip()
    match = re.fullmatch(r'(\d+)\.(\d+)\.(\d+) \(Claude Code\)', version)
    if not match or int(match[1]) != 2 or (int(match[2]), int(match[3])) < (1, 328):
        raise ValueError('unsupported Claude version for local marketplace')
    return '.'.join(match.groups())


def build(config, request, log, budget, commit):
    base_name, requested_digest = request.get('base'), request.get('baseDigest')
    if not isinstance(base_name, str) or not isinstance(requested_digest, str):
        raise ValueError('invalid build base or digest')
    base = config['bases'].get(base_name)
    if base is None or requested_digest.removeprefix('sha256:') != base_digest(base):
        raise ValueError('base revision is unavailable or changed')
    steps = request.get('steps')
    if not isinstance(steps, list) or len(steps) > 64 or type(request.get('multiAgent')) is not bool:
        raise ValueError('invalid build request')
    docker = request.get('docker')
    if 'docker' in request and (
            not isinstance(docker, dict) or set(docker) - {'mode', 'base', 'secrets'} or docker.get('mode') != 'docker'
            or docker.get('base') != base_name or steps or 'draftFiles' not in request
            or 'docker' not in config or 'records' not in config):
        raise ValueError('invalid or unavailable Docker build')
    shared = Path(config['shared'])
    require_protected_storage(shared)
    with tempfile.TemporaryDirectory(prefix='cocell-agent-build-') as temp:
        temp = Path(temp)
        temp.chmod(0o700)
        bundle = temp / 'base.tar.gz'
        with os.fdopen(os.open(base['bundle'], os.O_RDONLY | os.O_NOFOLLOW), 'rb') as source, bundle.open('xb') as target:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError('unsafe base archive')
            shutil.copyfileobj(source, target)
        if release.file_hash(bundle).hexdigest() != base_digest(base):
            raise ValueError('base archive digest mismatch')
        root = temp / 'release'
        root.mkdir(mode=0o755)
        with tarfile.open(bundle, 'r|gz') as archive:
            release.copy_members(archive, root)
        home = temp / 'home'
        home.mkdir(mode=0o700)
        mappings = [tuple(map(int, line.split())) for line in Path('/proc/self/uid_map').read_text().splitlines()]
        if os.geteuid() == 0 and any(start <= 65534 < start + length for start, _, length in mappings):
            os.chown(home, 65534, 65534)
        manifest = yaml_to_json(root, home, budget=budget)
        agents = manifest.setdefault('spec', {}).setdefault('agents', {})
        claude = agents.setdefault('claudeCode', {})
        catalog, names, plugin_paths = existing_plugins(root, claude.get('plugins', []))
        (root / 'assets').mkdir(exist_ok=True)
        builtin_dir = root / 'product/cocell/skills'
        builtin_skills = {'co-cell'}
        if builtin_dir.is_dir():
            builtin_skills.update(path.name.lower() for path in builtin_dir.iterdir())
        context = temp / 'context' if docker else None
        frozen_draft(root, request, builtin_skills, context)
        imports, modules = [], []
        if docker and (context / 'imports.yaml').is_file():
            # Module imports are trusted by digest independently of Docker's output.
            draft_assets = root / 'assets/draft'
            draft_assets.mkdir(exist_ok=True)
            shutil.copyfile(context / 'imports.yaml', draft_assets / 'imports.yaml')
        imports_path = root / 'assets/draft/imports.yaml'
        if imports_path.is_file() or 'modules' in request:
            if not imports_path.is_file():
                raise ValueError('frozen modules require imports.yaml')
            [imports] = read_module_yaml(root, home, [imports_path.relative_to(root)], budget=budget)
            module_root = root / 'assets/modules'
            module_root.mkdir()
            verify_inputs(imports, request.get('modules'), module_root)
            modules = read_module_yaml(root, home, [f'assets/modules/{item["alias"]}/module.yaml' for item in imports], budget=budget)
            for entry, metadata in zip(imports, modules, strict=True):
                module_metadata(metadata, entry['alias'], base_digest(base))
            verify_platform(module_root / 'cocell', root, modules[0]['exports'])
        instructions = root / 'assets/AGENTS.md'
        if not instructions.exists():
            instructions.write_text('')
        pins = []
        market_snapshots = {}
        version = None

        def claim_claude_plugin(source):
            name, market = plugin_id(source)
            new_path = 'plugins/' + market + '/' + name
            if name in names:
                raise ValueError('duplicate plugin name')
            if len(names) >= 64:
                raise ValueError('too many plugins')
            if any(new_path == old or new_path.startswith(old + '/') or old.startswith(new_path + '/') for old in plugin_paths):
                raise ValueError('overlapping plugin paths')
            return name, market, new_path

        def install_claude_plugin(source, fd, plugin_version):
            nonlocal version
            name, market, new_path = claim_claude_plugin(source)
            if not isinstance(plugin_version, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}', plugin_version):
                raise ValueError('invalid installed plugin version')
            target = root / new_path
            digest = plugin_tree(fd, target)
            validate_plugin(unique_json(read_regular(target / '.claude-plugin/plugin.json', 1024**2)), name, target)
            if version is None:
                version = claude_version(root, home, budget)
            names.add(name)
            plugin_paths.add(new_path)
            catalog.setdefault(market, []).append({'name': name, 'source': './' + name})
            claude.setdefault('plugins', []).append({'id': name, 'marketplace': market, 'path': new_path,
                                                    'digest': digest, 'enabled': True})
            pins.append({'kind': 'plugin', 'source': source, 'digest': digest, 'version': plugin_version})

        if docker:
            archive, secrets = docker_build.run_buildkit(config['docker'], context, temp, docker, log, budget,
                                                         read_regular, lambda line: failure_reason(ValueError(line)))
            export = temp / 'export'
            docker_build.extract_export(archive, export, secrets)
            normalized = temp / 'docker-normalized.tar.gz'
            release.pack_tree(export, normalized)
            export_digest = release.file_hash(normalized).hexdigest()
            pins.append({'kind': 'docker', 'source': 'release', 'digest': 'sha256:' + export_digest})
            log('Verified BuildKit export sha256:' + export_digest)
            docker_build.apply_assets(export, root, builtin_skills)
            plugins = export / 'plugins'
            if plugins.is_dir():
                if not request.get('models', {}).get('claude-code'):
                    raise ValueError('Docker Claude plugin export requires Claude Code')
                for market_dir in sorted(plugins.iterdir()):
                    for plugin in sorted(market_dir.iterdir()):
                        versions = sorted(plugin.iterdir())
                        if len(versions) != 1 or not versions[0].is_dir():
                            raise ValueError('Docker Claude plugin requires one installed version')
                        with open_directory(versions[0]) as fd:
                            install_claude_plugin(plugin.name + '@' + market_dir.name, fd, versions[0].name)
        for index, step in enumerate(steps):
            budget.remaining()
            if not isinstance(step, dict):
                raise ValueError('invalid build step')
            kind, source = step.get('kind'), step.get('source')
            if not isinstance(source, str) or len(source) > 4096:
                raise ValueError('invalid source')
            if kind == 'plugin':
                name, market, _ = claim_claude_plugin(source)
                if market not in market_snapshots:
                    source_market = config.get('marketplaces', {}).get(market)
                    if not source_market:
                        raise ValueError('marketplace is not registered')
                    market_path = Path(os.path.abspath(source_market))
                    if market_path in (Path('/'), Path('/home'), Path('/root'), Path.home()) or (len(market_path.parts) == 3 and market_path.parts[1] == 'home'):
                        raise ValueError('marketplace must be a dedicated snapshot directory')
                    if in_initial_root_namespace():
                        trusted_path(market_path)
                    market_dir = temp / ('market-' + market)
                    with open_directory(source_market) as fd:
                        plugin_tree(fd, market_dir)
                    with open_directory(market_dir, ('.claude-plugin',)) as fd:
                        market_manifest = unique_json(read_regular_at(fd, 'marketplace.json', 1024**2))
                    if market_manifest.get('name') != market:
                        raise ValueError('marketplace name does not match its registration')
                    market_snapshots[market] = market_dir
                    mounts = [(path, '/markets/' + name) for name, path in market_snapshots.items()]
                    log('Adding marketplace ' + market)
                    sandbox(root, home, mounts, ['/release/claude/claude', 'plugin', 'marketplace', 'add', '/markets/' + market], budget=budget)
                mounts = [(path, '/markets/' + name) for name, path in market_snapshots.items()]
                log('Installing plugin ' + source)
                sandbox(root, home, mounts, ['/release/claude/claude', 'plugin', 'install', source], budget=budget)
                with open_directory(home, ('.claude', 'plugins')) as fd:
                    metadata = unique_json(read_regular_at(fd, 'installed_plugins.json', 1024**2))
                plugins = metadata.get('plugins') if isinstance(metadata, dict) else None
                records = plugins.get(source) if isinstance(plugins, dict) else None
                if not isinstance(records, list) or len(records) != 1 or not isinstance(records[0], dict):
                    raise ValueError('unexpected installed plugin records')
                plugin_version = records[0].get('version')
                if not isinstance(plugin_version, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}', plugin_version):
                    raise ValueError('invalid installed plugin version')
                # Reject any replaced ancestor inside the unprivileged install HOME before using its path.
                with open_directory(home, ('.claude', 'plugins', 'cache', market, name, plugin_version)) as fd:
                    install_claude_plugin(source, fd, plugin_version)
            elif kind == 'instructions':
                content = step.get('content')
                if not isinstance(content, str):
                    raise ValueError('invalid instructions content')
                data = base64.b64decode(content, validate=True)
                if len(data) > 1024**2:
                    raise ValueError('instructions too large')
                verify_input_digest(step)
                instructions.write_bytes(data)
                pins.append(pins_for_input(step))
                log('Added instructions ' + source)
            elif kind == 'skill':
                name = step.get('name')
                if not isinstance(name, str) or name in builtin_skills or not re.fullmatch(r'[a-z0-9][a-z0-9-]{0,63}', name):
                    raise ValueError('invalid skill name')
                files = step.get('files')
                if not isinstance(files, list) or not files or len(files) > 1024:
                    raise ValueError('invalid skill files')
                total = 0
                seen = set()
                for item in files:
                    if not isinstance(item, dict) or not isinstance(item.get('content'), str):
                        raise ValueError('invalid skill file content')
                    path = str(relative_path(item.get('path')))
                    if path in seen or type(item.get('executable')) is not bool:
                        raise ValueError('invalid skill file')
                    seen.add(path)
                    total += len(base64.b64decode(item['content'], validate=True))
                if total > 32 * 1024**2 or 'SKILL.md' not in seen:
                    raise ValueError('invalid skill package')
                verify_input_digest(step, files)
                input_path = temp / ('skill-' + str(index) + '.json')
                input_path.write_text(json.dumps({'name': name, 'files': files}))
                input_path.chmod(0o644)
                destination = home / ('skill-' + str(index))
                log('Installing skill ' + name)
                sandbox(root, home, [(INSTALLER, '/cocell'), (input_path, '/input.json')],
                    ['/usr/bin/python3', '-I', '/cocell', 'skill', 'install', '/input.json', '/home/' + destination.name], budget=budget)
                target = root / 'assets/skills' / name
                if target.exists() or target.is_symlink():
                    raise ValueError('skill conflicts with base or earlier step')
                target.parent.mkdir(parents=True, exist_ok=True)
                with open_directory(home, (destination.name,)) as fd:
                    plugin_tree(fd, target)
                verify_skill_output(target, files)
                pins.append(pins_for_input(step))
            else:
                raise ValueError('unsupported build step')
        assembly = None
        if imports:
            def install_plugin(identifier, market, source):
                nonlocal version
                models = request.get('models', {})
                codex_manifest = source / '.codex-plugin/plugin.json'
                claude_manifest = source / '.claude-plugin/plugin.json'
                if not codex_manifest.is_file() and not claude_manifest.is_file():
                    raise ValueError('module Plugin requires a native manifest: ' + identifier)
                plugin_id(identifier + '@' + market)
                codex_version = None
                if codex_manifest.is_file() and models.get('codex'):
                    plugin = unique_json(read_regular(codex_manifest, 1024**2))
                    validate_plugin(plugin, identifier, source)
                    codex_version = plugin.get('version')
                    if not isinstance(codex_version, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}', codex_version):
                        raise ValueError('invalid native Codex plugin version: ' + identifier)
                if not (claude_manifest.is_file() and models.get('claude-code')):
                    if codex_version is None:
                        raise ValueError('module Plugin requires a matching enabled engine: ' + identifier)
                    return codex_version
                if identifier in names or len(names) >= 64:
                    raise ValueError('duplicate or too many plugins: ' + identifier)
                if market in market_snapshots or market in config.get('marketplaces', {}):
                    raise ValueError('module marketplace conflicts with a registered marketplace: ' + market)
                path = f'plugins/{market}/{identifier}'
                if any(path == old or path.startswith(old + '/') or old.startswith(path + '/') for old in plugin_paths):
                    raise ValueError('overlapping plugin paths')
                target = root / path
                with open_directory(source) as directory:
                    digest = plugin_tree(directory, target)
                plugin = unique_json(read_regular(target / '.claude-plugin/plugin.json', 1024**2))
                validate_plugin(plugin, identifier, target)
                names.add(identifier)
                plugin_paths.add(path)
                catalog.setdefault(market, []).append({'name': identifier, 'source': './' + identifier})
                claude.setdefault('plugins', []).append({'id': identifier, 'marketplace': market, 'path': path,
                                                         'digest': digest, 'enabled': True})
                if version is None:
                    version = claude_version(root, home, budget)
                return codex_version

            def validate_skills(skills):
                if not skills:
                    return
                existing = [*sorted(builtin_dir.glob('*/SKILL.md')), *sorted((root / 'assets/skills').glob('*/SKILL.md'))]
                added = [path / 'SKILL.md' for path in skills.values()]
                metadata = read_module_yaml(root, home, [path.relative_to(root) for path in existing + added], budget=budget)
                used = {value['name'].lower() for value in metadata[:len(existing)]
                        if isinstance(value, dict) and isinstance(value.get('name'), str)}
                for name, value in zip(skills, metadata[len(existing):], strict=True):
                    if not isinstance(value, dict) or value.get('name') != name or not isinstance(value.get('description'), str):
                        raise ValueError('module Skill name and description must match its native frontmatter: ' + name)
                    if name in used:
                        raise ValueError('Skill conflict: ' + name)

            codex_hooks = agents.get('codex', {}).get('hooks', {})
            hook_names = {entry['name'].lower() for group in codex_hooks.values() for entry in group}
            assembly = assemble_modules(root, imports, modules, builtin_skills, hook_names, validate_skills, install_plugin)
        for market, entries in catalog.items():
            directory = root / 'plugins' / market / '.claude-plugin'
            directory.mkdir(exist_ok=True)
            (directory / 'marketplace.json').write_text(json.dumps({'name': market, 'owner': {'name': 'Release'}, 'plugins': sorted(entries, key=lambda entry: entry['name'])}, sort_keys=True) + '\n')
        if version:
            (root / 'claude/VERSION').write_text(version + '\n')
        (root / 'agent.yaml').write_text(json.dumps(manifest, sort_keys=True) + '\n')
        executable = root / 'codex/bin/codex'
        original = root / 'codex/bin/codex-original'
        layered = (root / release.agent_image.ENGINE_FILE).is_file()
        if not layered:
            if original.exists():
                raise ValueError('base has incompatible Codex wrapper')
            executable.rename(original)
        enabled = 'true' if request['multiAgent'] else 'false'
        overrides = '-c features.multi_agent=' + enabled + ' -c features.multi_agent_v2=' + enabled + ' -c agents.enabled=' + enabled
        # Codex applies the last override. Insert ours immediately before a
        # literal --, preserving the caller's positional arguments after it.
        release.script(executable, 'first=1\ninserted=0\nfor argument do\n'
            '  if [ "$first" = 1 ]; then set --; first=0; fi\n'
            '  if [ "$argument" = "--" ] && [ "$inserted" = 0 ]; then\n'
            '    set -- "$@" ' + overrides + '\n    inserted=1\n  fi\n'
            '  set -- "$@" "$argument"\ndone\n'
            'if [ "$inserted" = 0 ]; then set -- "$@" ' + overrides + '; fi\n'
            'exec "${0%/*}/codex-original" "$@"')
        output = temp / 'built.tar.gz'
        budget.remaining()
        release.pack_tree(root, output)
        digest = release.file_hash(output).hexdigest()
        log('Verifying immutable release ' + digest)
        def verify_and_commit(candidate, install):
            budget.remaining()
            release.prepare_protected_release(shared, candidate)
            verified = temp / 'verified.tar.gz'
            release.pack_tree(candidate, verified)
            if release.file_hash(verified).hexdigest() != digest:
                raise ValueError('release content does not match its digest')
            if layered and 'records' in config:
                record = publication(config, request, budget.job_fd, digest, pins, assembly)
                release.agent_image.publish(candidate, Path(config['records']) / 'layers', record[2], release.pack_tree)
            if docker:
                store_bundle(Path(config['records']), verified, digest)
            return commit(digest, pins, candidate.stat().st_ino, install, assembly)
        release.publish(str(output), digest, shared, select_current=False, commit=verify_and_commit)


def receipt_installed(shared, receipt):
    digest = receipt.get('harnessRevision', '')
    if not re.fullmatch(r'[a-f0-9]{64}', digest):
        raise ValueError('invalid publication receipt')
    try:
        dest = (Path(shared) / 'harness/versions' / digest).lstat()
    except FileNotFoundError:
        return False
    return stat.S_ISDIR(dest.st_mode) and str(dest.st_ino) == receipt.get('publicationInode')


def try_publication_lock(fd):
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except BlockingIOError:
        return False


def publication(config, request, job_fd, digest, pins, assembly=None):
    if 'records' not in config:
        return None  # Previously queued, Harness-only jobs.
    data = read_regular_at(job_fd, 'publication.json', 2 * 1024**2)
    if hashlib.sha256(data).hexdigest() != request.get('publicationDigest'):
        raise ValueError('frozen publication input digest mismatch')
    meta = unique_json(data)
    if not isinstance(meta, dict) or any(not isinstance(meta.get(key), str)
                                         for key in ('name', 'description', 'agentfile', 'runtime')):
        raise ValueError('invalid publication metadata')
    if not isinstance(request.get('models'), dict):
        raise ValueError('invalid publication models')
    runtime = meta['runtime'].encode()
    manifest = {'format': 1, 'name': meta['name'], 'description': meta['description'], 'harnessRevision': digest,
                'base': request['base'], 'baseDigest': request['baseDigest'], 'agentfile': meta['agentfile'],
                'multiAgent': request['multiAgent'], 'models': request['models'], 'pins': pins}
    if 'draftDigest' in request:
        manifest['draftDigest'] = request['draftDigest']
    if assembly is not None:
        manifest['assembly'] = assembly
    if 'docker' in request:
        if meta['agentfile'] != request.get('draftFiles', {}).get('Agentfile'):
            raise ValueError('publication Agentfile differs from the frozen Docker input')
        manifest['builder'] = 'docker'
    manifest['runtimeDigest'] = hashlib.sha256(runtime).hexdigest()
    encoded = json.dumps(manifest, ensure_ascii=False, separators=(',', ':')).encode('utf-8', 'backslashreplace')
    revision = hashlib.sha256(encoded).hexdigest()
    identifier = str(uuid.UUID(hex=revision[:12] + '8' + revision[13:16] +
                               format(8 | (int(revision[16], 16) & 3), 'x') + revision[17:32]))
    return Path(config['records']) / identifier, revision, encoded, runtime


def seal_record(record):
    if record is None:
        return
    destination, _, manifest, runtime = record
    if not destination.exists():
        with tempfile.TemporaryDirectory(dir=destination.parent, prefix='.seal-') as temporary:
            staged = Path(temporary) / 'record'
            staged.mkdir()
            for name, data in [('release.json', manifest), ('runtime.json', runtime)]:
                path = staged / name
                path.write_bytes(data)
                # The operator provisions the records root with the API's read group.
                os.chown(path, -1, destination.parent.stat().st_gid)
                path.chmod(0o440)
            staged.chmod(0o755)
            try:
                staged.rename(destination)
            except OSError:
                if not destination.is_dir():
                    raise
    if (read_regular(destination / 'release.json', 2 * 1024**2) != manifest or
            read_regular(destination / 'runtime.json', 2 * 1024**2) != runtime):
        raise ValueError('protected Agent Release conflicts with the verified publication')


def store_bundle(records, archive, digest):
    directory = records / '.bundles'
    destination = directory / (digest + '.tar.gz')
    if not destination.exists():
        with tempfile.NamedTemporaryFile(dir=directory, prefix='.bundle-') as staged:
            with archive.open('rb') as source:
                shutil.copyfileobj(source, staged)
            staged.flush()
            if release.file_hash(Path(staged.name)).hexdigest() != digest:
                raise ValueError('protected Agent archive digest mismatch')
            os.fchown(staged.fileno(), -1, records.stat().st_gid)
            os.fchmod(staged.fileno(), 0o440)
            try:
                os.link(staged.name, destination, follow_symlinks=False)
            except FileExistsError:
                pass
            else:
                return
    info = destination.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o222
            or release.file_hash(destination).hexdigest() != digest):
        raise ValueError('protected Agent archive digest mismatch')


def process_job(spool_fd, name, config):
    try:
        uuid.UUID(name)
    except ValueError:
        return
    if str(uuid.UUID(name)) != name:
        return
    records = Path(config['records']) if 'records' in config else None
    job_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=spool_fd)
    try:
        fcntl.flock(job_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            fd = os.open('request.json', os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=job_fd)
        except FileNotFoundError:
            return
        with os.fdopen(fd, 'rb') as source:
            status = {'state': 'running', 'logs': []}
            installed = False

            def log(message):
                fcntl.flock(fd, fcntl.LOCK_EX)
                try:
                    budget.remaining()
                    status['logs'].append(message[:2000])
                    write_atomic(job_fd, 'status.json', status)
                finally:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                heartbeat(spool_fd, config)

            def commit(digest, pins, inode, install, assembly):
                nonlocal installed
                record = publication(config, request, job_fd, digest, pins, assembly)
                fcntl.flock(fd, fcntl.LOCK_EX)
                budget.remaining()
                if 'harnessRevision' in status and (status['harnessRevision'] != digest or status['pins'] != pins):
                    raise ValueError('recovered candidate differs from the verified build')
                # Recover a process death between the directory rename and its acknowledgement.
                receipt = dict(status, state='publishing', harnessRevision=digest, pins=pins, publicationInode=str(inode))
                if assembly is not None:
                    receipt['assembly'] = assembly
                if record:
                    receipt.update(releaseDigest=record[1], requestDigest=request_digest)
                    journal = os.open(records / '.receipts', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                    try:
                        write_atomic(journal, name, receipt)
                    finally:
                        os.close(journal)
                write_atomic(job_fd, 'status.json', receipt)
                budget.remaining()
                try:
                    installed = install()
                    if not installed:
                        fcntl.flock(fd, fcntl.LOCK_UN)
                        return False
                    signal.setitimer(signal.ITIMER_REAL, 0)
                except TimeoutError:
                    # SIGALRM can land after rename(2) returned but before Python stored its result.
                    if not receipt_installed(config['shared'], receipt):
                        raise
                    installed = True
                seal_record(record)
                write_atomic(job_fd, 'status.json', dict(receipt, state='succeeded'))
                return True

            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 48 * 1024**2:
                    raise ValueError('unsafe request')
                previous = {}
                try:
                    previous = unique_json(read_regular_at(job_fd, 'status.json', 1024**2))
                    if not isinstance(previous, dict):
                        raise ValueError('invalid build status')
                    if previous.get('state') in ('succeeded', 'failed'):
                        return
                except FileNotFoundError:
                    pass
                if records:
                    # Recovery is authorized by the publisher's own journal, never by the writable queue.
                    try:
                        previous = unique_json(read_regular(records / '.receipts' / name, 1024**2))
                    except FileNotFoundError:
                        previous = {}
                    if not isinstance(previous, dict):
                        raise ValueError('invalid publication receipt')
                # A lost candidate must be rebuilt from the same bytes and pins.
                if 'harnessRevision' in previous:
                    status.update(harnessRevision=previous['harnessRevision'], pins=previous.get('pins'))
                raw = source.read(48 * 1024**2 + 1)
                request = unique_json(raw)
                if not isinstance(request, dict):
                    raise ValueError('invalid build request')
                request_digest = hashlib.sha256(raw).hexdigest()
                if records and previous and request_digest != previous.get('requestDigest'):
                    raise ValueError('recovered request differs from the verified build')
                budget = BuildDeadline(job_fd, info)
                if previous.get('state') == 'publishing':
                    if not try_publication_lock(fd):
                        return
                    budget.check_request()
                    if receipt_installed(config['shared'], previous):
                        installed = True
                        record = publication(config, request, job_fd, previous['harnessRevision'], previous['pins'], previous.get('assembly'))
                        if record and record[1] != previous['releaseDigest']:
                            raise ValueError('recovered release digest mismatch')
                        seal_record(record)
                        write_atomic(job_fd, 'status.json', dict(previous, state='succeeded'))
                        return
                    fcntl.flock(fd, fcntl.LOCK_UN)
                with budget.enforce():
                    log('Starting isolated build')
                    build(config, request, log, budget, commit)
            except Exception as error:
                if installed:
                    raise  # The receipt is recoverable even if acknowledgement or cleanup hit an I/O error.
                if not try_publication_lock(fd):
                    return  # The API is reconciling this request. Revisit if it exits without a decision.
                # The API owns the terminal record after it atomically moves the input to cancelled.json.
                if (stat_at(job_fd, 'cancelled.json') is None and stat_at(job_fd, 'stopped.json') is None
                        and (stat_at(job_fd, 'request.json') or stat_at(job_fd, 'status.json'))):
                    write_atomic(job_fd, 'status.json', {'state': 'failed', 'logs': status['logs'],
                                                         'error': failure_reason(error)})
    finally:
        os.close(job_fd)


def failure_reason(error):
    if isinstance(error, subprocess.TimeoutExpired):
        return 'isolated installer step timed out'
    if not isinstance(error, (ValueError, OSError)):
        return 'build processing failed (' + type(error).__name__ + ')'
    message = re.sub(r'\bBearer\s+[^\s",;]+', 'Bearer [REDACTED]', str(error), flags=re.I)
    message = re.sub(
        r"""((?:api[_-]?key|access[_-]?token|authorization|password|passwd|secret|token)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'&,;]+)""",
        r'\1[REDACTED]', message, flags=re.I)
    return re.sub(r'(https?://)[^\s/@:]+:[^\s/@]+@', r'\1[REDACTED]@', message, flags=re.I)[:4000]


def process_queue(spool_fd, config):
    heartbeat(spool_fd, config)
    for name in os.listdir(spool_fd):
        try:
            process_job(spool_fd, name, config)
        except (FileNotFoundError, BlockingIOError):
            continue  # The API retired the job, or another worker holds its lock.
        except Exception as error:
            # Status I/O and interrupted publication recovery must stay local to the job.
            print(f'Agent build {name}: {failure_reason(error)}', file=sys.stderr, flush=True)


def main():
    os.umask(0o022)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    parser.add_argument('--once', action='store_true')
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise SystemExit('worker must run as the trusted root publisher')
    config_path = Path(args.config)
    if in_initial_root_namespace():
        trusted_path(config_path, include_file=True)
    info = config_path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise SystemExit('worker config must be root-owned and protected')
    config = unique_json(read_regular(config_path, 1024**2))
    if in_initial_root_namespace():
        trusted_path(Path(config['spool']).parent)
        trusted_path(Path(config['records']))
        for entry in config['bases'].values():
            trusted_path(Path(entry['bundle']), include_file=True)
    require_protected_storage(Path(config['shared']))
    if 'records' in config:
        (Path(config['records']) / '.receipts').mkdir(mode=0o755, exist_ok=True)
    if 'docker' in config:
        docker_build.validate_config(config['docker'])
        if 'records' not in config:
            raise ValueError('Docker build worker requires protected Release records')
        if in_initial_root_namespace():
            for path in config['docker'].get('secrets', {}).values():
                trusted_path(Path(path), include_file=True)
        bundles = Path(config['records']) / '.bundles'
        bundles.mkdir(mode=0o750, exist_ok=True)
        if in_initial_root_namespace():
            trusted_path(bundles)
        os.chown(bundles, -1, bundles.parent.stat().st_gid)
    spool_fd = os.open(config['spool'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        while True:
            # Keep the publisher single-threaded when forking to drop installer privileges.
            process_queue(spool_fd, config)
            if args.once:
                break
            time.sleep(5)
    finally:
        os.close(spool_fd)


if __name__ == '__main__':
    main()
