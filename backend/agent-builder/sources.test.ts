import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { parseAgentfile, renderAgentfile } from '../../util/agentfile.js';
import { resolveBuildSteps, type BuildSourceOptions } from './sources.js';

const commit = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const zip = Buffer.from('UEsDBBQAAAAAAF1fiV0S99aUDgAAAA4AAAAIAAAAU0tJTEwubWRmaXh0dXJlIHNraWxsClBLAQIUAxQAAAAAAF1fiV0S99aUDgAAAA4AAAAIAAAAAAAAAAAAAACAAQAAAABTS0lMTC5tZFBLBQYAAAAAAQABADYAAAA0AAAAAAA=', 'base64');

test('Agentfile round trips supported instructions and rejects shell syntax', () => {
  const steps = [
    { kind: 'plugin' as const, source: 'demo@team' },
    { kind: 'skill' as const, source: 'github:owner/repo#main:skills/review' },
    { kind: 'instructions' as const, source: 'docs/rules.md', op: 'COPY' as const },
  ];
  assert.deepEqual(parseAgentfile(renderAgentfile('base', steps)), { base: 'base', steps });
  assert.throws(() => parseAgentfile('FROM base\nRUN claude plugin install demo@team;touch /tmp/x\n'));
  assert.throws(() => parseAgentfile('FROM base\nRUN cocell skill install github:owner/repo#main:review;evil\n'));
  assert.throws(() => parseAgentfile('FROM base\nCOPY ../secret AGENTS.md\nRUN echo unsafe'));
  assert.throws(() => parseAgentfile('RUN echo unsafe\n'));
});

test('resolves Git and OSS fixtures at pinned commits and preserves bytes', async t => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://fixture');
    requests.push(request.url!);
    response.setHeader('Content-Type', 'application/json');
    if (url.pathname === '/repos/owner/repo/commits/main') response.end(JSON.stringify({ sha: commit, commit: { tree: { sha: tree } } }));
    else if (url.pathname === `/repos/owner/repo/git/trees/${tree}` && url.search) response.end(JSON.stringify({ truncated: false, tree: [{ path: 'SKILL.md', type: 'blob', mode: '100644' }] }));
    else if (url.pathname === `/repos/owner/repo/git/trees/${tree}`) response.end(JSON.stringify({ truncated: false, tree: [{ path: 'review', type: 'tree', sha: tree }] }));
    else if (url.pathname === `/owner/repo/${commit}/review/SKILL.md`) response.end('github skill');
    else if (url.pathname === '/api/v4/projects/group%2Frepo/repository/commits/main') response.end(JSON.stringify({ id: commit }));
    else if (url.pathname === '/api/v4/projects/group%2Frepo/repository/tree') {
      response.setHeader('X-Next-Page', '');
      response.end(JSON.stringify([{ type: 'blob', path: 'review/SKILL.md', mode: '100644' }]));
    }
    else if (url.pathname === '/api/v4/projects/group%2Frepo/repository/files/review%2FSKILL.md/raw') response.end('gitlab skill');
    else if (url.pathname === '/bucket/allowed/review.zip') response.end(zip);
    else if (url.pathname === '/bucket/allowed/rules.md') response.end('OSS instructions');
    else if (url.pathname === '/bucket/allowed/redirect.md') { response.statusCode = 302; response.setHeader('Location', '/bucket/allowed/rules.md'); response.end(); }
    else if (url.pathname === '/bucket/allowed/large.md') response.end(Buffer.alloc(1024 * 1024 + 1));
    else { response.statusCode = 404; response.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const fixtureOrigin = `http://127.0.0.1:${address.port}`;
  const options: BuildSourceOptions = {
    catalog: { get: async () => { throw new Error('unexpected catalog'); }, snapshotForBuild: async () => { throw new Error('unexpected catalog'); } },
    githubApiOrigin: fixtureOrigin, githubRawOrigin: fixtureOrigin, gitlabOrigin: fixtureOrigin,
    oss: { bucket: 'bucket', prefix: 'allowed', endpoint: fixtureOrigin, region: 'us-east-1', accessKey: 'test', secretKey: 'test' },
  };
  const result = await resolveBuildSteps([
    { kind: 'skill', source: 'github:owner/repo#main:review' },
    { kind: 'skill', source: 'gitlab:group/repo#main:review' },
    { kind: 'skill', source: 'oss://bucket/allowed/review.zip' },
    { kind: 'instructions', source: 'oss://bucket/allowed/rules.md', op: 'ADD' },
    { kind: 'instructions', source: 'AGENTS.md', op: 'COPY' },
  ], { 'AGENTS.md': 'local instructions' }, options);
  assert.equal(result.length, 5);
  assert.equal(result[0].kind, 'skill');
  assert.equal(result[1].kind, 'skill');
  if (result[0].kind === 'skill' && result[1].kind === 'skill') {
    assert.equal(result[0].pin.version, commit);
    assert.equal(result[1].pin.version, commit);
    assert.equal(Buffer.from(result[0].files[0].content, 'base64').toString(), 'github skill');
    assert.equal(Buffer.from(result[1].files[0].content, 'base64').toString(), 'gitlab skill');
  }
  assert(requests.some(path => path.includes(`ref=${commit}`)));
  assert(requests.some(path => path.includes(`/repo/${commit}/`)));
  await assert.rejects(resolveBuildSteps([{ kind: 'instructions', source: 'oss://bucket/other/secret', op: 'ADD' }], {}, options), /prefix/);
  await assert.rejects(resolveBuildSteps([{ kind: 'instructions', source: 'oss://bucket/allowed/../secret', op: 'ADD' }], {}, options), /path/);
  await assert.rejects(resolveBuildSteps([{ kind: 'instructions', source: 'oss://bucket/allowed/redirect.md', op: 'ADD' }], {}, options));
  await assert.rejects(resolveBuildSteps([{ kind: 'instructions', source: 'oss://bucket/allowed/large.md', op: 'ADD' }], {}, options), /size limit/);
  await assert.rejects(resolveBuildSteps([{ kind: 'instructions', source: '../secret', op: 'COPY' }], {}, options), /path/);
});

test('rejects incomplete or unsafe Git trees and follows GitLab pagination headers', async t => {
  let scenario = 'truncated';
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://fixture');
    if (url.pathname.includes('/commits/')) response.end(JSON.stringify({ sha: commit, id: commit, commit: { tree: { sha: tree } } }));
    else if (url.pathname.includes('/git/trees/')) {
      const listing = scenario === 'truncated' ? { truncated: true, tree: [] }
        : scenario === 'missing-truncated' ? { tree: [] }
          : scenario === 'duplicate' ? { truncated: false, tree: [{ path: 'SKILL.md', type: 'blob', mode: '100644' }, { path: 'SKILL.md', type: 'blob', mode: '100644' }] }
          : { truncated: false, tree: [{ path: 'SKILL.md', type: 'blob', mode: '120000' }] };
      response.end(JSON.stringify(listing));
    } else if (url.pathname.endsWith('/repository/tree')) {
      if (scenario === 'missing-pagination') response.end(JSON.stringify([{ path: 'SKILL.md', type: 'blob', mode: '100644' }]));
      else if (url.searchParams.get('page') === '1') {
        response.setHeader('X-Next-Page', '2');
        response.end(JSON.stringify([{ path: 'SKILL.md', type: 'blob', mode: '100644' }]));
      } else {
        response.setHeader('X-Next-Page', '');
        response.end(JSON.stringify([{ path: 'extra.txt', type: 'blob', mode: '100644' }]));
      }
    } else if (url.pathname.endsWith('/raw')) response.end('fixture');
    else { response.statusCode = 404; response.end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const options: BuildSourceOptions = {
    catalog: { get: async () => { throw new Error('unexpected'); }, snapshotForBuild: async () => { throw new Error('unexpected'); } },
    githubApiOrigin: base, githubRawOrigin: base, gitlabOrigin: base,
  };
  const github = [{ kind: 'skill' as const, source: 'github:owner/repo#main:' }];
  await assert.rejects(resolveBuildSteps(github, {}, options), /tree/);
  scenario = 'missing-truncated';
  await assert.rejects(resolveBuildSteps(github, {}, options), /tree/);
  scenario = 'symlink';
  await assert.rejects(resolveBuildSteps(github, {}, options), /Unsupported/);
  scenario = 'duplicate';
  await assert.rejects(resolveBuildSteps(github, {}, options), /duplicate/);
  await assert.rejects(resolveBuildSteps([{ kind: 'skill', source: 'github:owner/repo#..:' }], {}, options), /source/);
  const gitlab = [{ kind: 'skill' as const, source: 'gitlab:group/repo#main:' }];
  scenario = 'missing-pagination';
  await assert.rejects(resolveBuildSteps(gitlab, {}, options), /pagination/);
  scenario = 'paged';
  const [skill] = await resolveBuildSteps(gitlab, {}, options);
  assert.equal(skill.kind, 'skill');
  if (skill.kind === 'skill') assert.deepEqual(skill.files.map(file => file.path), ['SKILL.md', 'extra.txt']);
});
