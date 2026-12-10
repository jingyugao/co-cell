"""Verify frozen OCI inputs and assemble native files in a private Harness tree."""
import base64
from datetime import date, time
import hashlib
import io
import json
from pathlib import PurePosixPath
import re
import shutil
import tarfile
import tomllib


MODULE_TYPE = 'application/vnd.cocell.agent.module.v1'
MANIFEST_TYPE = 'application/vnd.oci.image.manifest.v1+json'
MAX_LAYER = 4 * 1024**2
SLUG = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*')
COMMAND = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_-]*')
REFERENCE = re.compile(r'[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]{1,5})?(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[a-f0-9]{64}')
platform_exports = {
    'harness': 'co-cell',
    'cli': {'co-cell': 'bin/co-cell'},
    'skills': {'co-cell': 'product/cocell/skills/co-cell'},
    'hooks': {'cocell-exec-link': 'hooks/codex-exec-link.mjs'},
}
platform_files = ('agent.yaml', 'bin/co-cell', 'hooks/codex-exec-link.mjs', 'product/cocell/skills/co-cell/SKILL.md')
legacy_harness = 'harness-entry.mjs'
native_paths = {'codex': 'codex/config.toml', 'codex-sol': 'codex/sol.config.toml',
                'codex-terra': 'codex/terra.config.toml', 'claude-code': 'claude/settings.json'}


def sha(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def json_object(data):
    def pairs(items):
        result = dict(items)
        if len(result) != len(items):
            raise ValueError('duplicate module JSON key')
        return result

    def invalid_number(_value):
        raise ValueError('invalid module JSON number')

    result = json.loads(data, object_pairs_hook=pairs, parse_constant=invalid_number)
    if not isinstance(result, dict):
        raise ValueError('expected a module JSON object')
    return result


def module_path(path):
    if (not isinstance(path, str) or len(path) > 240
            or any(not re.fullmatch(r'[a-zA-Z0-9_.+-]+', part) or part.lower() in ('.', '..', '.git')
                   for part in path.split('/'))):
        raise ValueError('invalid module file path')
    return PurePosixPath(path)


def unpack_layer(layer, target):
    target.mkdir()
    spellings, entries = {}, set()
    with tarfile.open(fileobj=io.BytesIO(layer), mode='r:') as archive:
        for entry in archive:
            path = module_path(entry.name)
            if (len(entries) >= 512 or path in entries or entry.issparse()
                    or not (entry.isfile() or entry.isdir()) or entry.mode & 0o7000):
                raise ValueError('invalid or duplicate module archive entry')
            entries.add(path)
            for part in (path, *path.parents):
                key = part.as_posix().lower()
                if spellings.setdefault(key, part) != part:
                    raise ValueError('case conflict in module file path')
            dest = target / path
            if entry.isdir():
                dest.mkdir(parents=True, exist_ok=True)
                continue
            dest.parent.mkdir(parents=True, exist_ok=True)
            with archive.extractfile(entry) as source, dest.open('xb') as output:
                shutil.copyfileobj(source, output)
            dest.chmod(0o755 if entry.mode & 0o111 else 0o644)


def verify_inputs(imports, frozen, root):
    if not isinstance(imports, list) or not 1 <= len(imports) <= 8 or not isinstance(frozen, list) or len(imports) != len(frozen):
        raise ValueError('invalid frozen module imports')
    aliases = set()
    total = 0
    for index, (entry, item) in enumerate(zip(imports, frozen)):
        if (not isinstance(entry, dict) or entry.keys() != {'alias', 'source'} or not isinstance(item, dict)
                or item.keys() != {'alias', 'source', 'manifest', 'layer'}):
            raise ValueError('invalid module import')
        alias, source = entry['alias'], entry['source']
        if (not isinstance(alias, str) or len(alias) > 48 or not SLUG.fullmatch(alias)
                or alias == 'draft' or alias in aliases or (alias == 'cocell') != (index == 0)
                or not isinstance(source, str) or len(source) > 512 or not REFERENCE.fullmatch(source)
                or item['alias'] != alias or item['source'] != source):
            raise ValueError('invalid frozen module alias or source')
        aliases.add(alias)
        manifest = base64.b64decode(item['manifest'], validate=True)
        if len(manifest) > 65536 or sha(manifest) != source.split('@')[1]:
            raise ValueError('module manifest digest mismatch: ' + alias)
        manifest = json_object(manifest)
        layers = manifest.get('layers')
        if (manifest.get('schemaVersion') != 2 or manifest.get('mediaType') != MANIFEST_TYPE
                or manifest.get('artifactType') != MODULE_TYPE or not isinstance(layers, list)
                or len(layers) != 1 or not isinstance(layers[0], dict)
                or layers[0].get('mediaType') != MODULE_TYPE + '.tar'):
            raise ValueError('unsupported OCI module artifact: ' + alias)
        layer = base64.b64decode(item['layer'], validate=True)
        total += len(layer)
        if (not 0 < len(layer) <= MAX_LAYER or total > 12 * 1024**2
                or layers[0].get('size') != len(layer) or layers[0].get('digest') != sha(layer)):
            raise ValueError('module layer digest or size mismatch: ' + alias)
        unpack_layer(layer, root / alias)
        manifest_path = root / alias / 'module.yaml'
        if not manifest_path.is_file() or manifest_path.stat().st_size > 65536:
            raise ValueError('module.yaml is missing or too large: ' + alias)


def exported_path(directory, path, folder=False):
    target = directory / module_path(path)
    if not (target.is_dir() if folder else target.is_file()):
        raise ValueError('missing module export: ' + path)
    return target


def module_metadata(value, alias, digest):
    if (not isinstance(value, dict) or value.keys() != {'apiVersion', 'name', 'version', 'requires', 'exports'}
            or value['apiVersion'] != 'cocell.io/agent-module/v1'
            or not isinstance(value['name'], str) or len(value['name']) > 64 or not SLUG.fullmatch(value['name'])
            or not isinstance(value['version'], str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}', value['version'])
            or (value['name'] == 'cocell') != (alias == 'cocell')):
        raise ValueError('invalid module.yaml identity: ' + alias)
    requires = {'platform': 'linux/amd64', 'host': 'cellbox-v1'}
    if alias == 'cocell':
        requires['baseDigest'] = 'sha256:' + digest
    if value['requires'] != requires:
        raise ValueError('incompatible module platform, host or base digest: ' + alias)
    exports = value['exports']
    if alias == 'cocell':
        if exports not in (platform_exports, {**platform_exports, 'harness': legacy_harness}):
            raise ValueError('invalid CoCell platform exports')
    elif (not isinstance(exports, dict) or exports.keys() - {'cli', 'skills', 'hooks', 'plugins', 'config'}
          or any(not isinstance(entries, dict) for entries in exports.values())):
        raise ValueError('invalid business module exports: ' + alias)
    return exports


def verify_platform(module, root, exports):
    entry = platform_exports['harness']
    expected = entry if (root / entry).is_file() else legacy_harness
    if exports['harness'] != expected:
        raise ValueError('CoCell platform entry differs from the registered Harness')
    for path in (*platform_files, expected):
        exported_path(module, path)
    for path in module.rglob('*'):
        if path.is_file() and path != module / 'module.yaml':
            original = root / path.relative_to(module)
            if (not original.is_file() or original.stat().st_size != path.stat().st_size
                    or original.read_bytes() != path.read_bytes()):
                raise ValueError('CoCell platform file differs from the registered Harness: ' + path.name)


def claim(identifier, names, kind, pattern=SLUG):
    if not isinstance(identifier, str) or len(identifier) > 64 or not pattern.fullmatch(identifier):
        raise ValueError('invalid ' + kind + ' identifier')
    if identifier.lower() in names:
        raise ValueError(kind + ' conflict: ' + identifier)
    names.add(identifier.lower())


def merge_config(current, added):
    for key, value in added.items():
        if isinstance(value, dict) and isinstance(current.get(key), dict):
            merge_config(current[key], value)
        else:
            current[key] = value


def toml_value(value):
    # TOML inline tables and arrays represent the same parsed values as tables
    # and arrays of tables, including quoted keys and native date/time values.
    if isinstance(value, dict):
        return '{ ' + ', '.join(toml_value(key) + ' = ' + toml_value(item)
                                for key, item in value.items()) + ' }'
    if isinstance(value, list):
        return '[' + ', '.join(toml_value(item) for item in value) + ']'
    if isinstance(value, (date, time)):
        return value.isoformat()
    if isinstance(value, float):
        return repr(value)
    return json.dumps(value, ensure_ascii=False).replace('\x7f', '\\u007f')


def merge_hooks(result, added):
    if not isinstance(added, dict):
        raise ValueError('native hooks must contain an event object')
    for event, groups in added.items():
        if not isinstance(groups, list) or any(not isinstance(group, dict) or not isinstance(group.get('hooks'), list)
                                                for group in groups):
            raise ValueError('native hook event must contain hook groups')
        result.setdefault(event, []).extend(groups)


class NativeFiles:
    def __init__(self):
        self.config = {engine: {} for engine in native_paths}
        self.hooks = {engine: {} for engine in native_paths}
        self.inputs = {engine: [] for engine in native_paths}
        self.hook_inputs = {engine: [] for engine in native_paths}

    def add_config(self, engine, path, source):
        if engine not in native_paths:
            raise ValueError('unknown native module config engine')
        if engine.startswith('codex'):
            value = tomllib.loads(path.read_text(encoding='utf-8'))
            reserved = {'model_provider', 'model_providers'}
            if engine == 'codex':
                reserved.add('model')
        else:
            value = json_object(path.read_bytes())
            reserved = {'model', 'modelOverrides', 'availableModels'}
            env = value.get('env', {})
            if not isinstance(env, dict) or any(key.startswith(('ANTHROPIC_', 'CLAUDE_CODE_', 'COCELL_', 'CELLBOX_'))
                                                for key in env):
                raise ValueError('native config conflicts with the managed Claude environment')
            if 'hooks' in value:
                merge_hooks(self.hooks[engine], value.pop('hooks'))
        if value.keys() & reserved:
            raise ValueError('native config conflicts with the managed model settings')
        merge_config(self.config[engine], value)
        self.inputs[engine].append(source)

    def add_hook(self, engine, path, source):
        if engine not in {'codex', 'claude-code'}:
            raise ValueError('unknown native module hook engine')
        value = json_object(path.read_bytes())
        if value.keys() != {'hooks'}:
            raise ValueError('native hook export requires a hooks object')
        merge_hooks(self.hooks[engine], value['hooks'])
        self.hook_inputs[engine].append(source)

    def add_codex_marketplace(self, assets, market, plugins):
        market_root = assets / 'codex-marketplaces' / market
        entries = []
        config = self.config['codex']
        marketplaces, enabled = config.setdefault('marketplaces', {}), config.setdefault('plugins', {})
        if not isinstance(marketplaces, dict) or not isinstance(enabled, dict) or market in marketplaces:
            raise ValueError('Codex configuration conflicts with module marketplace: ' + market)
        marketplaces[market] = {'source_type': 'local', 'source': '/home/agent/.cocell-harness/' +
                                market_root.relative_to(assets.parent).as_posix()}
        for identifier, module, version, source in plugins:
            key = identifier + '@' + market
            if key in enabled:
                raise ValueError('Codex configuration conflicts with module plugin: ' + key)
            enabled[key] = {'enabled': True}
            self.inputs['codex'].append(source)
            path = 'plugins/' + identifier
            shutil.copytree(module, market_root / path)
            shutil.copytree(module, assets / 'native/codex/plugins/cache' / market / identifier / version)
            entries.append({'name': identifier, 'source': {'source': 'local', 'path': './' + path},
                            'policy': {'installation': 'AVAILABLE', 'authentication': 'ON_INSTALL'}})
        directory = market_root / '.agents/plugins'
        directory.mkdir(parents=True)
        (directory / 'marketplace.json').write_text(json.dumps({'name': market, 'plugins': entries}) + '\n')

    def write(self, assets, source_order):
        result = []

        def emit(path, data, sources):
            file = assets / 'native' / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
            result.append({'path': path, 'digest': sha(data), 'sources': sorted(set(sources), key=source_order.index)})

        if self.inputs['codex']:
            data = ''.join(toml_value(key) + ' = ' + toml_value(value) + '\n' for key, value in self.config['codex'].items())
            tomllib.loads(data)
            emit(native_paths['codex'], data.encode(), self.inputs['codex'])
        for engine in ('codex-sol', 'codex-terra'):
            if self.inputs[engine]:
                data = ''.join(toml_value(key) + ' = ' + toml_value(value) + '\n' for key, value in self.config[engine].items())
                tomllib.loads(data)
                emit(native_paths[engine], data.encode(), self.inputs[engine])
        if self.hooks['codex']:
            emit('codex/hooks.json', json.dumps({'hooks': self.hooks['codex']}, ensure_ascii=False).encode() + b'\n',
                 self.hook_inputs['codex'])
        if self.inputs['claude-code'] or self.hooks['claude-code']:
            config = self.config['claude-code']
            if self.hooks['claude-code']:
                config['hooks'] = self.hooks['claude-code']
            emit(native_paths['claude-code'], json.dumps(config, ensure_ascii=False).encode() + b'\n',
                 self.inputs['claude-code'] + self.hook_inputs['claude-code'])
        return result


def assemble_modules(root, imports, manifests, builtin_skills, builtin_hooks, validate_skills, install_plugin):
    assets = root / 'assets'
    modules = assets / 'modules'
    draft = assets / 'draft'
    cli_names = {'codex', 'claude', 'claude-agent-acp', 'node', 'rg', 'co-cell', 'cocell',
                 'sh', 'bash', 'env', 'python', 'python3'}
    for folder in ('bin', 'agent-cli', 'protected', 'codex/bin', 'codex/codex-path', 'claude', 'assets/draft/cli'):
        cli_names.update(path.stem.lower() for path in (root / folder).glob('*'))
    hook_names = builtin_hooks | {'cocell-exec-link', 'cocell-retain'}
    for folder in ('hooks', 'assets/draft/hooks'):
        hook_names.update(path.stem.lower() for path in (root / folder).glob('*'))
    skill_names = builtin_skills | {path.name.lower() for path in (assets / 'skills').glob('*')}
    native = NativeFiles()
    lock = []
    skills = {}
    codex_plugins = {}
    plugin_names = set()
    for entry, metadata in zip(imports, manifests, strict=True):
        alias, source = entry['alias'], entry['source']
        module = modules / alias
        exports = metadata['exports']
        lock.append({'alias': alias, 'name': metadata['name'], 'version': metadata['version'],
                     'source': source, 'digest': source.split('@')[1]})
        if alias == 'cocell':
            continue
        for identifier, path in exports.get('cli', {}).items():
            claim(identifier, cli_names, 'CLI', pattern=COMMAND)
            program = exported_path(module, path)
            if not program.read_bytes().startswith(b'#!'):
                raise ValueError('module CLI entrypoint requires a shebang: ' + identifier)
            program.chmod(0o755)
            entrypoint = program.relative_to(root).as_posix()
            wrapper = root / 'agent-cli' / identifier
            wrapper.parent.mkdir(exist_ok=True)
            with wrapper.open('x') as output:
                output.write('#!/bin/sh\nexec "${0%/*}/../' + entrypoint + '" "$@"\n')
            wrapper.chmod(0o755)
        for identifier, path in exports.get('skills', {}).items():
            claim(identifier, skill_names, 'Skill')
            skill = exported_path(module, path, folder=True)
            if not (skill / 'SKILL.md').is_file():
                raise ValueError('module Skill requires SKILL.md: ' + identifier)
            skills[identifier] = skill
        for identifier, paths in exports.get('hooks', {}).items():
            claim(identifier, hook_names, 'Hook')
            if not isinstance(paths, dict) or not paths:
                raise ValueError('Hook export requires native engine paths: ' + identifier)
            for engine, path in paths.items():
                native.add_hook(engine, exported_path(module, path), alias)
        for identifier, path in exports.get('plugins', {}).items():
            claim(identifier, plugin_names, 'Plugin')
            plugin = exported_path(module, path, folder=True)
            market = 'cocell-module-' + alias
            version = install_plugin(identifier, market, plugin)
            if version is not None:
                codex_plugins.setdefault(market, []).append((identifier, plugin, version, alias))
        for engine, path in exports.get('config', {}).items():
            native.add_config(engine, exported_path(module, path), alias)
    validate_skills(skills)
    for identifier, skill in skills.items():
        shutil.copytree(skill, assets / 'skills' / identifier)
    for engine, path in native_paths.items():
        if (draft / path).is_file():
            native.add_config(engine, draft / path, 'draft')
    for market, plugins in codex_plugins.items():
        native.add_codex_marketplace(assets, market, plugins)
    result = {'modules': lock, 'configs': native.write(assets, [item['alias'] for item in imports] + ['draft'])}
    (assets / 'module-lock.json').write_text(json.dumps(result, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf-8')
    return result
