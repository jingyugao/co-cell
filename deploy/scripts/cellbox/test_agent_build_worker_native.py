"""Offline full worker check. Run inside an unprivileged root user namespace."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import uuid

import agent_build_worker as worker
import harness_release as release


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def main():
    if os.geteuid() != 0 or worker.in_initial_root_namespace():
        raise RuntimeError('run inside an unprivileged root user namespace')
    repo = release.PRODUCT.parents[1]
    base = release.PRODUCT / 'artifacts/cocell-harness.tar.gz'
    with tempfile.TemporaryDirectory(prefix='agent-worker-native-') as directory:
        root = Path(directory)
        shared = root / 'shared'
        versions = shared / 'harness/versions'
        versions.mkdir(parents=True)
        for path in (shared, shared / 'harness', versions):
            path.chmod(0o755)
        current = shared / 'harness/current'
        current.write_text('unchanged\n')
        spool = root / 'spool'
        spool.mkdir()
        marketplace = root / 'market'
        (marketplace / '.claude-plugin').mkdir(parents=True)
        (marketplace / 'demo/.claude-plugin').mkdir(parents=True)
        (marketplace / 'extra/.claude-plugin').mkdir(parents=True)
        (marketplace / '.claude-plugin/marketplace.json').write_text(json.dumps({
            'name': 'fixture', 'owner': {'name': 'Fixture'}, 'plugins': [{'name': 'demo', 'source': './demo'},
                                                                          {'name': 'extra', 'source': './extra'}]}))
        (marketplace / 'demo/.claude-plugin/plugin.json').write_text(json.dumps({'name': 'demo', 'version': '1.0.0'}))
        (marketplace / 'extra/.claude-plugin/plugin.json').write_text(json.dumps({'name': 'extra', 'version': '1.0.0'}))
        second_market = root / 'second-market'
        (second_market / '.claude-plugin').mkdir(parents=True)
        (second_market / 'other/.claude-plugin').mkdir(parents=True)
        (second_market / '.claude-plugin/marketplace.json').write_text(json.dumps({
            'name': 'second', 'owner': {'name': 'Fixture'}, 'plugins': [{'name': 'other', 'source': './other'}]}))
        (second_market / 'other/.claude-plugin/plugin.json').write_text(json.dumps({'name': 'other', 'version': '2.0.0'}))
        base_tree = root / 'base-tree'
        base_tree.mkdir()
        with tarfile.open(base, 'r|gz') as archive:
            release.copy_members(archive, base_tree)
        base_home = root / 'base-home'
        base_home.mkdir()
        manifest = worker.yaml_to_json(base_tree, base_home)
        previous = base_tree / 'plugins/fixture/group/old'
        (previous / '.claude-plugin').mkdir(parents=True)
        (previous / '.claude-plugin/plugin.json').write_text(json.dumps({'name': 'old', 'version': '1.0.0'}))
        with worker.open_directory(previous) as fd:
            old_digest = worker.plugin_tree(fd)
        manifest['spec']['agents'].setdefault('claudeCode', {})['plugins'] = [{
            'id': 'old', 'marketplace': 'fixture', 'path': 'plugins/fixture/group/old',
            'digest': old_digest, 'enabled': True}]
        (base_tree / 'agent.yaml').write_text(json.dumps(manifest))
        version = worker.sandbox(base_tree, base_home, [], ['/release/claude/claude', '--version']).split()[0]
        (base_tree / 'claude/VERSION').write_text(version + '\n')
        catalog = base_tree / 'plugins/fixture/.claude-plugin'
        catalog.mkdir()
        (catalog / 'marketplace.json').write_text(json.dumps({'name': 'fixture', 'owner': {'name': 'Release'},
                                                               'plugins': [{'name': 'old', 'source': './group/old'}]}))
        derived_base = root / 'base.tar.gz'
        release.pack_tree(base_tree, derived_base)
        base_digest = release.file_hash(derived_base).hexdigest()
        config = {'spool': str(spool), 'shared': str(shared), 'bases': {'test': {'bundle': str(derived_base), 'sha256': base_digest}},
                  'marketplaces': {'fixture': str(marketplace), 'second': str(second_market)}}
        config_path = root / 'config.json'
        config_path.write_text(json.dumps(config))
        config_path.chmod(0o600)
        job = spool / str(uuid.uuid4())
        job.mkdir()
        skill = b'---\nname: fixture\ndescription: offline\n---\n'
        files = [{'path': 'SKILL.md', 'content': base64.b64encode(skill).decode(), 'executable': False}]
        records = [{'path': 'SKILL.md', 'executable': False, 'sha256': digest(skill)}]
        skill_pin = digest(json.dumps(records, separators=(',', ':')).encode())
        instructions = b'offline instructions\n'
        request = {'base': 'test', 'baseDigest': base_digest, 'multiAgent': True, 'models': {}, 'steps': [
            {'kind': 'plugin', 'source': 'demo@fixture'},
            {'kind': 'plugin', 'source': 'other@second'},
            {'kind': 'plugin', 'source': 'extra@fixture'},
            {'kind': 'skill', 'source': 'fixture', 'name': 'fixture', 'pin': {'digest': skill_pin}, 'files': files},
            {'kind': 'instructions', 'source': 'AGENTS.md', 'pin': {'digest': digest(instructions)},
             'content': base64.b64encode(instructions).decode()}]}
        (job / 'request.json').write_text(json.dumps(request))
        subprocess.run(['/usr/bin/python3', str(Path(worker.__file__)), '--config', str(config_path), '--once'],
                       check=True, timeout=300)
        result = json.loads((job / 'status.json').read_text())
        assert result['state'] == 'succeeded', result
        assert result['logs'].count('Adding marketplace fixture') == 1
        assert result['logs'].count('Adding marketplace second') == 1
        selected = versions / result['harnessRevision']
        assert (selected / 'plugins/fixture/demo/.claude-plugin/plugin.json').is_file()
        assert (selected / 'plugins/fixture/extra/.claude-plugin/plugin.json').is_file()
        assert (selected / 'plugins/second/other/.claude-plugin/plugin.json').is_file()
        assert (selected / 'plugins/fixture/group/old/.claude-plugin/plugin.json').is_file()
        merged = json.loads((selected / 'plugins/fixture/.claude-plugin/marketplace.json').read_text())
        assert [item['name'] for item in merged['plugins']] == ['demo', 'extra', 'old']
        second = json.loads((selected / 'plugins/second/.claude-plugin/marketplace.json').read_text())
        assert [item['name'] for item in second['plugins']] == ['other']
        assert (selected / 'assets/skills/fixture/SKILL.md').read_bytes() == skill
        assert (selected / 'assets/AGENTS.md').read_bytes() == instructions
        assert current.read_text() == 'unchanged\n'
        assert json.loads((spool / 'worker.json').read_text())['bases'][0]['digest'] == base_digest
        # The real CLI must apply the release override after a conflicting caller override.
        home = root / 'cli-home'
        home.mkdir()
        result_cli = worker.sandbox(selected, home, [], ['/release/codex/bin/codex', 'features', 'list',
                                                          '-c', 'features.multi_agent_v2=false'], output_limit=1024**2)
        flags = {line.split()[0]: line.split()[-1] for line in result_cli.splitlines() if line.split()}
        assert flags['multi_agent'] == 'true' and flags['multi_agent_v2'] == 'true', flags
        guest = root / 'guest.test'
        subprocess.run(['go', 'test', '-c', '-o', str(guest), './internal/guest'], cwd=repo.parent / 'cell-box',
                       env={**os.environ, 'GOPROXY': 'off', 'GOTOOLCHAIN': 'local'}, check=True, timeout=120)
        bwrap = ['bwrap', '--die-with-parent', '--unshare-all', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
                 '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                 '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--ro-bind', str(versions.parent), '/releases',
                 '--ro-bind', str(guest), '/guest.test', '--clearenv', '--setenv', 'PATH', '/usr/bin:/bin',
                 '--setenv', 'CELLBOX_TEST_CLAUDE_PLUGIN_RELEASE', '/releases/versions/' + result['harnessRevision'],
                 '--', '/guest.test', '-test.run=^TestPackagedClaudePluginRelease$', '-test.v']
        subprocess.run(bwrap, check=True, timeout=30)
        print('PASS real worker, Claude installation, Cellbox release validation, Codex feature override and unchanged current')


if __name__ == '__main__':
    main()
