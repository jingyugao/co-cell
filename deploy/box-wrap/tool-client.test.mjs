import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('serve delegates credential setup only when explicitly requested', () => {
  // Exercise the real command parser without launching a Guest or reading HOME.
  const script = `
    import { registerHooks } from 'node:module';
    const mocks = new Map([
      ['./tool-credential-bootstrap.mjs', 'export const nativeExecutable = null, bootstrapToolCredentials = () => console.log("bootstrap");'],
      ['./cellbox-connector.mjs', 'export const readBoxCredential = null, hasBoxConnector = null, runBoxConnector = null;'],
      ['./harness-entry.mjs', 'export async function runHarness(options) { await options.bootstrapToolCredentials(); console.log("serve"); return 0; }'],
      ['../../util/tool-working-directory.mjs', 'export const encodeWorkingDirectory = null;'],
    ]);
    registerHooks({ resolve(specifier, context, next) {
      if (!mocks.has(specifier)) return next(specifier, context);
      return { url: 'data:text/javascript,' + encodeURIComponent(mocks.get(specifier)), shortCircuit: true };
    } });
    await import(process.argv[1]);
  `;
  const command = new URL('./tool-client.mjs', import.meta.url).href;
  const skip = '--skip-tool-credential-bootstrap';
  for (const [args, status, output] of [
    [[], 0, 'bootstrap\nserve\n'],
    [[skip], 0, 'serve\n'],
    [[skip, 'extra'], 2, ''],
    [['--unknown'], 2, ''],
  ]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, command, 'serve', ...args],
      { encoding: 'utf8', timeout: 5000, env: {} });
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, output);
  }
});

test('managed glab claims only compatible, fixed GET routes, leaving other commands native', async () => {
  const { managedGlabPath } = await import('./glab-http.mjs');
  for (const endpoint of ['user', 'projects/team%2Fsub%2Frepo', 'projects/22/pipelines?ref=main&per_page=10',
    'projects/22/pipelines/12/jobs?scope[]=failed', 'projects/22/jobs/17/trace', 'projects/22/merge_requests/4',
    'projects/22/repository/tree?path=src&recursive=true', 'projects/22/repository/branches/feat%2Fx',
    'projects/team%2Frepo/repository/files/src%2Fapp.ts/raw?ref=feature%2Fx']) {
    assert.equal(managedGlabPath(['api', endpoint]), '/' + endpoint);
    assert.equal(managedGlabPath(['api', '-X', 'GET', '/' + endpoint]), '/' + endpoint);
  }
  for (const args of [['mr', 'list'], ['auth', 'status'], ['api', 'user', '--hostname', 'other.invalid'],
    ['api', 'user', '--jq', '.id'], ['api', 'user', '-X', 'POST'], ['api', 'projects/22/jobs', '--paginate'],
    ['api', 'projects/22/jobs?private_token=fixture'], ['api', 'projects/22/jobs/17/retry'],
    ['api', 'projects/22/repository/files/..%2Fsecret/raw'], ['api', 'projects/a%252Fb/repository/tree'],
    ['api', 'projects/22/repository/files/a%252fsecret/raw'], ['api', 'https://other.invalid/api/v4/user']]) {
    assert.equal(managedGlabPath(args), undefined);
  }
});
