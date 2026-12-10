import unittest
from unittest.mock import patch
from contextlib import ExitStack, contextmanager
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import signal
import shutil
import subprocess
import tarfile
import tempfile
import time
import uuid

import agent_build_worker as worker


@contextmanager
def build_fixture():
    with tempfile.TemporaryDirectory() as temp, ExitStack() as resources:
        previous_umask = os.umask(0o022)  # Matches the worker CLI before it opens the queue.
        resources.callback(os.umask, previous_umask)
        root = Path(temp)
        shared = root / 'shared'
        versions = shared / 'harness/versions'
        versions.mkdir(parents=True)
        for directory in (shared, shared / 'harness', versions):
            directory.chmod(0o755)
        base = root / 'base'
        (base / 'codex/bin').mkdir(parents=True)
        (base / 'protected').mkdir()
        for path in ('launch', 'protected/setup', 'codex/bin/codex'):
            worker.release.script(base / path, 'exit 0')
        (base / 'agent.yaml').write_text('{}')
        bundle = root / 'base.tar.gz'
        worker.release.pack_tree(base, bundle)
        digest = worker.release.file_hash(bundle).hexdigest()
        spool = root / 'spool'
        job = spool / str(uuid.uuid4())
        job.mkdir(parents=True)
        directory = os.open(spool, os.O_RDONLY | os.O_DIRECTORY)
        resources.callback(os.close, directory)
        request = job / 'request.json'
        pin = {'digest': 'sha256:' + hashlib.sha256(b'rules').hexdigest()}
        steps = [{'kind': 'instructions', 'source': name, 'content': 'cnVsZXM=', 'pin': pin} for name in ('first', 'second')]
        request.write_text(json.dumps({'base': 'base', 'baseDigest': digest, 'multiAgent': False, 'steps': steps}))
        config = {'bases': {'base': {'bundle': str(bundle), 'sha256': digest}}, 'shared': str(shared)}
        # Only host ownership and YAML execution are substituted. Packing, unpacking and queue I/O use real files.
        if os.geteuid() != 0 or worker.in_initial_root_namespace():
            resources.enter_context(patch.object(worker, 'require_protected_storage'))
            resources.enter_context(patch.object(worker.release, 'prepare_protected_release'))
        resources.enter_context(patch.object(worker, 'yaml_to_json', side_effect=lambda *_args, **_kwargs: {}))
        yield job, directory, versions, config


class AgentBuildWorkerTest(unittest.TestCase):
    def test_legacy_platform_module_keeps_the_pinned_harness_entry(self):
        from agent_module_pack import pack_platform
        from agent_modules import legacy_harness, module_metadata, platform_files, verify_platform

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            base, module = root / 'base', root / 'module'
            for path in (*platform_files, legacy_harness):
                target = base / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('legacy fixture\n')
            bundle, layer = root / 'base.tar.gz', root / 'module.tar'
            worker.release.pack_tree(base, bundle)
            pack_platform(bundle, layer, 'legacy')
            with tarfile.open(layer) as archive:
                archive.extractall(module, filter='data')
            exports = module_metadata(json.loads((module / 'module.yaml').read_text()),
                                      'cocell', worker.release.file_hash(bundle).hexdigest())
            self.assertEqual(exports['harness'], 'harness-entry.mjs')
            verify_platform(module, base, exports)
            (base / 'co-cell').write_text('new entry\n')
            with self.assertRaisesRegex(ValueError, 'entry differs'):
                verify_platform(module, base, exports)

    def test_module_imports_seal_native_files_and_reject_bad_inputs(self):
        with build_fixture() as (job, directory, versions, config):
            from agent_module_pack import pack_module, pack_platform

            base = job.parent.parent / 'base'
            for path in ('co-cell', 'harness-entry.mjs', 'bin/co-cell', 'hooks/codex-exec-link.mjs',
                         'product/cocell/skills/co-cell/SKILL.md', 'claude/claude'):
                target = base / path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text('platform fixture\n')
            bundle = Path(config['bases']['base']['bundle'])
            worker.release.pack_tree(base, bundle)
            base_hash = worker.release.file_hash(bundle).hexdigest()
            config['bases']['base']['sha256'] = base_hash
            example = worker.SCRIPT_DIR.parents[2] / 'scripts/integration/fixtures/agent-module'
            business = job.parent.parent / 'business'
            shutil.copytree(example, business)
            def sha(data):
                return 'sha256:' + hashlib.sha256(data).hexdigest()

            def artifact(alias, source):
                output = job.parent.parent / (alias + '.tar')
                if source == bundle:
                    pack_platform(bundle, output, '1')
                else:
                    pack_module(source, output)
                layer = output.read_bytes()
                manifest = json.dumps({'schemaVersion': 2, 'mediaType': 'application/vnd.oci.image.manifest.v1+json',
                    'artifactType': 'application/vnd.cocell.agent.module.v1', 'layers': [{
                        'mediaType': 'application/vnd.cocell.agent.module.v1.tar',
                        'size': len(layer), 'digest': sha(layer)}]}).encode()
                return {'alias': alias, 'source': 'registry.example/modules/' + alias + '@' + sha(manifest),
                        'manifest': base64.b64encode(manifest).decode(), 'layer': base64.b64encode(layer).decode()}

            def run(modules, draft_files=None, steps=()):
                draft = {**(draft_files or {}), 'imports.yaml': json.dumps([
                    {key: entry[key] for key in ('alias', 'source')} for entry in modules])}
                digest = hashlib.sha256(json.dumps(draft, separators=(',', ':')).encode()).hexdigest()
                request = {'base': 'base', 'baseDigest': base_hash, 'steps': list(steps), 'multiAgent': False,
                           'draftFiles': draft, 'draftDigest': digest, 'modules': modules,
                           'models': {'codex': 'codex', 'claude-code': 'claude'}}
                pending = job.parent / str(uuid.uuid4())
                pending.mkdir()
                (pending / 'request.json').write_text(json.dumps(request))
                worker.process_job(directory, pending.name, config)
                return json.loads((pending / 'status.json').read_text())

            # Run the production YAML reader against the staged files on hosts
            # without user namespaces. No module executable is invoked here.
            def sandbox(root, _home, _mounts, command, **_kwargs):
                if command == ['/release/claude/claude', '--version']:
                    return '2.1.328 (Claude Code)'
                self.assertEqual(command[:3], ['/usr/bin/python3', '-I', '-c'])
                args = [str(root / path.removeprefix('/release/')) for path in command[4:]]
                return subprocess.check_output(command[:4] + args, text=True)

            platform = artifact('cocell', bundle)
            with tarfile.open(fileobj=io.BytesIO(base64.b64decode(platform['layer']))) as module:
                self.assertEqual(json.load(module.extractfile('module.yaml'))['exports']['harness'], 'co-cell')
                self.assertNotIn('harness-entry.mjs', module.getnames())
                module.extractall(base, filter='data')
            team = artifact('team', business)
            with patch.object(worker, 'sandbox', side_effect=sandbox):
                result = run([platform, team], {'codex/config.toml': 'model_reasoning_effort = "medium"\n',
                    'codex/sol.config.toml': (worker.release.PRODUCT / 'codex/sol.config.toml').read_text(),
                    'codex/terra.config.toml': (worker.release.PRODUCT / 'codex/terra.config.toml').read_text()})
                self.assertEqual(result['state'], 'succeeded', result)
                output = versions / result['harnessRevision']
                self.assertEqual((output / 'co-cell').read_text(), 'platform fixture\n')
                self.assertEqual(subprocess.check_output([output / 'agent-cli/example-greet'], text=True).strip(),
                                 'Hello from the business module')
                self.assertTrue((output / 'assets/skills/example-greeting/SKILL.md').is_file())
                self.assertTrue((output / 'assets/native/codex/hooks.json').is_file())
                codex = worker.tomllib.loads((output / 'assets/native/codex/config.toml').read_text())
                self.assertFalse(codex['mcp_servers']['example-fixture']['enabled'])
                self.assertEqual(codex['model_reasoning_effort'], 'medium')
                for profile, model, effort in [('sol', 'gpt-6.2-sol', 'xhigh'), ('terra', 'gpt-6.1-terra', 'high')]:
                    path = output / f'assets/native/codex/{profile}.config.toml'
                    self.assertEqual(worker.tomllib.loads(path.read_text()), {'model': model, 'model_reasoning_effort': effort})
                    self.assertTrue(any(item['path'] == f'codex/{profile}.config.toml' for item in result['assembly']['configs']))
                self.assertEqual(result['assembly']['modules'][1]['alias'], 'team')
                self.assertEqual(result['assembly']['modules'][1]['digest'], team['source'].split('@')[1])
                self.assertTrue((output / 'plugins/cocell-module-team/example-business/.claude-plugin/plugin.json').is_file())
                self.assertTrue(codex['plugins']['example-business@cocell-module-team']['enabled'])
                self.assertTrue((output / 'assets/native/codex/plugins/cache/cocell-module-team/example-business/1.0.0'
                                 '/.codex-plugin/plugin.json').is_file())
                for other, message in [
                    ([platform, dict(team, layer=platform['layer'])], 'layer digest'),
                    ([platform, team, dict(team, alias='also-team')], 'CLI conflict'),
                ]:
                    rejected = run(other)
                    self.assertEqual(rejected['state'], 'failed', rejected)
                    self.assertIn(message, rejected['error'])
                rejected = run([platform, team], {'skills/example-greeting/SKILL.md': 'Duplicate'})
                self.assertIn('Skill conflict', rejected['error'])
                rejected = run([platform, team], {'hooks/example-start.sh': '#!/bin/sh\n'})
                self.assertIn('Hook conflict', rejected['error'])
                rejected = run([platform, team], {'codex/config.toml': 'model = "other"\n'})
                self.assertIn('managed model settings', rejected['error'])
                module = business / 'module.yaml'
                original = module.read_text()
                module.write_text(original.replace('cli/greet.sh', '../bin/co-cell'))
                rejected = run([platform, artifact('team', business)])
                self.assertIn('invalid module file path', rejected['error'])
                module.write_text(original.replace('example-greet: cli/greet.sh', 'co-cell: cli/greet.sh'))
                rejected = run([platform, artifact('team', business)])
                self.assertIn('CLI conflict: co-cell', rejected['error'])
                module.write_text(original.replace('cellbox-v1', 'other-host'))
                rejected = run([platform, artifact('team', business)])
                self.assertIn('incompatible', rejected['error'])
                entrypoint = base / 'co-cell'
                entrypoint.write_bytes(b'changed platform')
                rejected = run([artifact('cocell', base), team])
                self.assertIn('differs from the registered Harness', rejected['error'])
                self.assertEqual(len(list(versions.iterdir())), 1)
                module.write_text(original.replace('"1.0.0"', '"1.0.1"'))
                changed = run([platform, artifact('team', business)])
                self.assertEqual(changed['state'], 'succeeded', changed)
                self.assertNotEqual(result['harnessRevision'], changed['harnessRevision'])
                self.assertIn('1.0.0', (output / 'assets/modules/team/module.yaml').read_text())

    def test_bad_job_is_failed_and_next_job_still_publishes(self):
        with build_fixture() as (good, directory, versions, config):
            root = good.parent.parent
            records = root / 'records'
            (records / '.receipts').mkdir(parents=True)
            market = root / 'fixture-market'
            (market / '.claude-plugin').mkdir(parents=True)
            (market / '.claude-plugin/marketplace.json').write_text('{"name":"fixture"}')
            config.update(records=str(records), marketplaces={'fixture': str(market)})
            bad = good.with_name(str(uuid.uuid4()))
            bad.mkdir()
            prepared = json.loads((good / 'request.json').read_text())
            for job, steps in ((bad, [{'kind': 'plugin', 'source': 'demo@fixture'}]), (good, prepared['steps'])):
                meta = json.dumps({'name': 'Fixture', 'description': '', 'agentfile': 'FROM base',
                                   'runtime': '{"harnesses":{}}'}).encode()
                (job / 'publication.json').write_bytes(meta)
                (job / 'request.json').write_text(json.dumps({**prepared, 'steps': steps, 'models': {},
                    'publicationDigest': hashlib.sha256(meta).hexdigest()}))

            def installer(root, home, mounts, command, **kwargs):
                if command[2:3] == ['install']:
                    directory = home / '.claude/plugins'
                    directory.mkdir(parents=True)
                    (directory / 'installed_plugins.json').write_text(
                        '{"plugins":{"demo@fixture":{"Bearer private-queue-value": null}}}')
                return ''

            with patch.object(worker.os, 'listdir', return_value=[bad.name, good.name]), \
                    patch.object(worker, 'in_initial_root_namespace', return_value=False), \
                    patch.object(worker, 'sandbox', side_effect=installer):
                worker.process_queue(directory, config)
            failed = json.loads((bad / 'status.json').read_text())
            self.assertEqual(failed['state'], 'failed')
            self.assertEqual(failed['error'], 'unexpected installed plugin records')
            self.assertNotIn('private-queue-value', json.dumps(failed))
            result = json.loads((good / 'status.json').read_text())
            self.assertEqual(result['state'], 'succeeded')
            self.assertEqual([path.name for path in versions.iterdir()], [result['harnessRevision']])
            manifests = list(records.glob('*/release.json'))
            self.assertEqual(len(manifests), 1)
            self.assertEqual(hashlib.sha256(manifests[0].read_bytes()).hexdigest(), result['releaseDigest'])
            self.assertFalse(list(versions.parent.glob('.publish-*')))
            self.assertFalse(list(records.glob('.seal-*')))

    def test_non_object_job_status_is_recorded_as_failed(self):
        with build_fixture() as (job, directory, versions, config):
            (job / 'status.json').write_text('[]')
            worker.process_job(directory, job.name, config)
            failed = json.loads((job / 'status.json').read_text())
            self.assertEqual((failed['state'], failed['error']), ('failed', 'invalid build status'))
            self.assertFalse(list(versions.iterdir()))

    def test_source_identifiers_and_paths(self):
        self.assertEqual(worker.plugin_id('demo@fixture'), ('demo', 'fixture'))
        for value in ('../demo@fixture', 'demo@../../etc', 'demo@fixture;id',
                      'constructor@fixture', 'demo@builtin', 'demo@claudeai-market',
                      'demo@team-claude-official', 'demo@team-official-anthropic'):
            with self.assertRaises(ValueError):
                worker.plugin_id(value)
        for value in ('../escape', '/absolute', 'a/../../b'):
            with self.assertRaises(ValueError):
                worker.relative_path(value)

    def test_frozen_draft_cannot_replace_product_files_and_must_match_its_digest(self):
        for path, message in [('skills/co-cell/SKILL.md', 'reserved draft path'),
                              ('hooks/../../agent.yaml', 'invalid relative path'),
                              ('deploy/box-wrap/agent.yaml', 'reserved draft path'),
                              ('AGENTS.md', 'digest mismatch')]:
            with self.subTest(path=path), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                (root / 'assets').mkdir()
                (root / 'agent.yaml').write_text('product configuration')
                files = {path: 'replacement'}
                digest = hashlib.sha256(json.dumps(files, separators=(',', ':')).encode()).hexdigest()
                if path == 'AGENTS.md':
                    digest = '0' * 64
                with self.assertRaisesRegex(ValueError, message):
                    worker.frozen_draft(root, {'draftFiles': files, 'draftDigest': digest}, {'co-cell'})
                self.assertEqual((root / 'agent.yaml').read_text(), 'product configuration')

    def test_existing_plugin_catalog_and_conflicts(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            plugin = root / 'plugins/fixture/group/old'
            (plugin / '.claude-plugin').mkdir(parents=True)
            (plugin / '.claude-plugin/plugin.json').write_text('{"name":"old"}')
            with worker.open_directory(plugin) as fd:
                digest = worker.plugin_tree(fd)
            existing = {'id': 'old', 'marketplace': 'fixture', 'path': 'plugins/fixture/group/old',
                        'digest': digest, 'enabled': True}
            catalog, names, paths = worker.existing_plugins(root, [existing])
            self.assertEqual(catalog, {'fixture': [{'name': 'old', 'source': './group/old'}]})
            self.assertEqual(names, {'old'})
            self.assertEqual(paths, {'plugins/fixture/group/old'})
            with self.assertRaisesRegex(ValueError, 'duplicate'):
                worker.existing_plugins(root, [existing, existing])
            with self.assertRaisesRegex(ValueError, 'overlapping'):
                worker.existing_plugins(root, [existing, {**existing, 'id': 'nested',
                    'path': 'plugins/fixture/group/old/nested'}])
            bad = {**existing, 'digest': 'sha256:' + '0' * 64}
            with self.assertRaisesRegex(ValueError, 'digest'):
                worker.existing_plugins(root, [bad])

    def test_plugin_offline_compatibility(self):
        worker.validate_plugin({'name': 'demo'}, 'demo')
        for manifest in ({'name': 'other'}, {'name': 'demo', 'dependencies': ['x@y']},
                         {'name': 'demo', 'engines': {'claude-code': '>=2.0'}},
                         {'name': 'demo', 'skills': '../outside'}, {'name': 'demo', 'skills': {}}):
            with self.assertRaises(ValueError):
                worker.validate_plugin(manifest, 'demo')

    def test_input_digests_are_verified(self):
        content = b'fixture'
        digest = 'sha256:' + hashlib.sha256(content).hexdigest()
        step = {'kind': 'instructions', 'source': 'AGENTS.md', 'content': base64.b64encode(content).decode(),
                'pin': {'digest': digest}}
        worker.verify_input_digest(step)
        step['content'] = base64.b64encode(b'changed').decode()
        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            worker.verify_input_digest(step)

    def test_queue_waits_for_request_and_recovers_running(self):
        with tempfile.TemporaryDirectory() as temp:
            spool = Path(temp)
            job = spool / str(uuid.uuid4())
            job.mkdir()
            directory = os.open(spool, os.O_RDONLY | os.O_DIRECTORY)
            try:
                worker.process_job(directory, job.name, {})
                self.assertFalse((job / 'status.json').exists())
                (job / 'status.json').write_text(json.dumps({'state': 'running', 'logs': []}))
                (job / 'request.json').write_text('{}')
                worker.process_job(directory, job.name, {'bases': {}})
                self.assertEqual(json.loads((job / 'status.json').read_text())['state'], 'failed')
            finally:
                os.close(directory)

    def test_no_follow_on_sandbox_output(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / 'link').symlink_to('/etc/passwd')
            directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                with self.assertRaises(OSError):
                    worker.read_regular_at(directory, 'link', 1024**2)
            finally:
                os.close(directory)

    def test_remaining_deadline_limits_each_subprocess_and_survives_a_restart(self):
        with tempfile.TemporaryDirectory() as temp, ExitStack() as resources:
            root = Path(temp)
            directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            resources.callback(os.close, directory)
            request = resources.enter_context((root / 'request.json').open('w+'))
            now = time.time()
            os.utime(request.fileno(), (now - 2680, now - 2680))
            mono = resources.enter_context(patch.object(worker.time, 'monotonic', return_value=100.0))
            wall = resources.enter_context(patch.object(worker.time, 'time', return_value=now))
            budget = worker.BuildDeadline(directory, os.fstat(request.fileno()))
            with patch.object(worker.subprocess, 'run') as run:
                run.return_value.returncode = 0
                mono.return_value = 115
                wall.return_value = now - 3600
                worker.sandbox(root, root, [], ['/test'], budget=budget)
                self.assertAlmostEqual(run.call_args.kwargs['timeout'], 5, places=3)
                mono.return_value = 121
                with self.assertRaisesRegex(TimeoutError, 'deadline'):
                    worker.sandbox(root, root, [], ['/test'], budget=budget)
                self.assertEqual(run.call_count, 1)
                wall.return_value = now + 21
                restarted = worker.BuildDeadline(directory, os.fstat(request.fileno()))
                with self.assertRaisesRegex(TimeoutError, 'deadline'):
                    restarted.remaining()
                wall.return_value = now - 2680
                fresh = worker.BuildDeadline(directory, os.fstat(request.fileno()))
                worker.sandbox(root, root, [], ['/test'], budget=fresh)
                self.assertEqual(run.call_args.kwargs['timeout'], 180)

    def test_overall_timer_interrupts_in_process_work(self):
        with build_fixture() as (job, directory, versions, config):
            def slow_pack(*args):
                time.sleep(1)
                self.fail('in-process packing outlived the total deadline')
            with patch.object(worker, 'BUILD_SECONDS', 0.5), patch.object(worker.release, 'pack_tree', side_effect=slow_pack) as pack:
                worker.process_job(directory, job.name, config)
            pack.assert_called_once()
            result = json.loads((job / 'status.json').read_text())
            self.assertEqual(result['state'], 'failed')
            self.assertIn('deadline', result['error'])
            self.assertFalse(list(versions.iterdir()))

    def test_restart_after_install_recovers_the_verified_tree_without_rebuilding(self):
        with build_fixture() as (job, directory, versions, config):
            write = worker.write_atomic
            def lose_acknowledgement(fd, name, value):
                if name == 'status.json' and value['state'] == 'succeeded':
                    raise OSError('interrupted after rename')
                write(fd, name, value)
            with patch.object(worker, 'write_atomic', side_effect=lose_acknowledgement):
                with self.assertRaisesRegex(OSError, 'interrupted after rename'):
                    worker.process_job(directory, job.name, config)
            receipt = json.loads((job / 'status.json').read_text())
            self.assertEqual(receipt['state'], 'publishing')
            self.assertEqual(receipt['publicationInode'], str((versions / receipt['harnessRevision']).stat().st_ino))
            old = time.time() - 3600
            os.utime(job / 'request.json', (old, old))
            with patch.object(worker, 'build') as rebuild:
                worker.process_job(directory, job.name, config)
                worker.process_job(directory, job.name, config)
                rebuild.assert_not_called()
            self.assertEqual(json.loads((job / 'status.json').read_text()), dict(receipt, state='succeeded'))

    def test_restart_before_rename_cannot_silently_publish_different_verified_inputs(self):
        with build_fixture() as (job, directory, versions, config):
            # The private candidate was lost. Rebuilding it now yields different contents.
            (job / 'status.json').write_text(json.dumps({'state': 'publishing', 'logs': [], 'harnessRevision': 'f' * 64,
                                                       'publicationInode': '123', 'pins': []}))
            worker.process_job(directory, job.name, config)
            result = json.loads((job / 'status.json').read_text())
            self.assertEqual(result['state'], 'failed', result)
            self.assertIn('verified', result['error'])
            self.assertFalse(list(versions.iterdir()))

    def test_restart_before_rename_can_rebuild_the_same_candidate(self):
        with build_fixture() as (job, directory, versions, config):
            write = worker.write_atomic
            def interrupt_before_install(fd, name, value):
                write(fd, name, value)
                if name == 'status.json' and value['state'] == 'publishing':
                    raise KeyboardInterrupt()
            with patch.object(worker, 'write_atomic', side_effect=interrupt_before_install), self.assertRaises(KeyboardInterrupt):
                worker.process_job(directory, job.name, config)
            self.assertFalse(list(versions.iterdir()))
            receipt = json.loads((job / 'status.json').read_text())
            worker.process_job(directory, job.name, config)
            result = json.loads((job / 'status.json').read_text())
            self.assertEqual(result['state'], 'succeeded', result)
            self.assertEqual(result['harnessRevision'], receipt['harnessRevision'])
            self.assertEqual(result['pins'], receipt['pins'])

    def test_expired_worker_yields_when_api_holds_the_cancellation_lock(self):
        with build_fixture() as (job, directory, versions, config), (job / 'request.json').open('r+') as api:
            old = time.time() - 3600
            os.utime(api.fileno(), (old, old))
            worker.fcntl.flock(api.fileno(), worker.fcntl.LOCK_EX)
            def blocked(signum, frame):
                self.fail('expired worker blocked the queue on the API lock')
            previous = signal.signal(signal.SIGALRM, blocked)
            try:
                signal.setitimer(signal.ITIMER_REAL, 1)
                worker.process_job(directory, job.name, config)
            finally:
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, previous)
                worker.fcntl.flock(api.fileno(), worker.fcntl.LOCK_UN)
            self.assertFalse((job / 'status.json').exists())
            worker.process_job(directory, job.name, config)
            self.assertEqual(json.loads((job / 'status.json').read_text())['state'], 'failed')
            self.assertFalse(list(versions.iterdir()))

    def test_concurrent_publication_verifies_the_actual_winning_directory(self):
        with build_fixture() as (job, directory, versions, config):
            write = worker.write_atomic
            def another_directory_wins(fd, name, value):
                write(fd, name, value)
                if name == 'status.json' and value['state'] == 'publishing':
                    winner = versions / value['harnessRevision']
                    winner.mkdir()
                    (winner / 'existing').write_text('fixture with different contents')
            with patch.object(worker, 'write_atomic', side_effect=another_directory_wins):
                worker.process_job(directory, job.name, config)
            result = json.loads((job / 'status.json').read_text())
            self.assertEqual(result['state'], 'failed')
            self.assertIn('does not match its digest', result['error'])
            self.assertEqual(len(list(versions.glob('*/existing'))), 1)

    def test_cancellation_and_deadline_leave_no_published_or_partial_harness(self):
        for stop_at in ('step cancellation', 'step timeout', 'verification timeout', 'verification cancellation'):
            with self.subTest(stop_at=stop_at), build_fixture() as (job, directory, versions, config), ExitStack() as resources:
                request = job / 'request.json'
                clock = resources.enter_context(patch.object(worker.time, 'monotonic', return_value=100.0))
                pack = worker.release.pack_tree
                write = worker.write_atomic
                def on_pack(source, target):
                    pack(source, target)
                    if target.name == 'verified.tar.gz':
                        if stop_at == 'verification timeout':
                            clock.return_value += 2701
                        elif stop_at == 'verification cancellation':
                            request.unlink()
                def on_status(fd, name, value):
                    write(fd, name, value)
                    if name == 'status.json' and value['state'] == 'running' and value['logs'][-1:] == ['Added instructions first']:
                        if stop_at == 'step cancellation':
                            request.unlink()
                        elif stop_at == 'step timeout':
                            clock.return_value += 2701
                resources.enter_context(patch.object(worker.release, 'pack_tree', side_effect=on_pack))
                resources.enter_context(patch.object(worker, 'write_atomic', side_effect=on_status))
                worker.process_job(directory, job.name, config)
                result = json.loads((job / 'status.json').read_text())
                self.assertEqual(result['state'], 'failed', result)
                self.assertRegex(result['error'], 'deadline' if stop_at.endswith('timeout') else 'cancel')
                if stop_at.startswith('step'):
                    self.assertNotIn('Added instructions second', result['logs'])
                self.assertFalse(list(versions.iterdir()))
                self.assertFalse(list(versions.parent.glob('.publish-*')))

    def test_skill_output_must_match_the_input_snapshot(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / 'SKILL.md'
            path.write_bytes(b'fixture')
            files = [{'path': 'SKILL.md', 'content': base64.b64encode(b'fixture').decode(), 'executable': False}]
            worker.verify_skill_output(root, files)
            path.write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'differs'):
                worker.verify_skill_output(root, files)
            path.write_bytes(b'fixture')
            (root / 'extra').write_bytes(b'extra')
            with self.assertRaisesRegex(ValueError, 'unexpected'):
                worker.verify_skill_output(root, files)
            (root / 'extra').unlink()
            path.chmod(0o755)
            with self.assertRaisesRegex(ValueError, 'differs'):
                worker.verify_skill_output(root, files)


if __name__ == '__main__':
    unittest.main()
