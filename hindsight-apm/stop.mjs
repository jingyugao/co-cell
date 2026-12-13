// APM installs the hook under .{codex,claude}/hooks/<package>/scripts.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';

const dir = import.meta.dirname;
const host = basename(resolve(dir, '../../..'));
const project = resolve(dir, '../../../..');
const {
  COCELL_HINDSIGHT_PROJECT: approved,
  COCELL_HINDSIGHT_URL: origin,
  COCELL_HINDSIGHT_BANK: bank,
  COCELL_HINDSIGHT_TOKEN: token,
} = process.env;

if (approved !== project || realpathSync('.') !== project ||
    !['.codex', '.claude'].includes(host) || !origin || !bank ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(bank)) process.exit(0);

const url = URL.parse(origin);
if (!url || url.origin !== origin || !(url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))) process.exit(0);

const input = readFileSync(0, 'utf8');
const event = JSON.parse(input);
if (event.hook_event_name !== 'Stop' || event.cwd !== project ||
    typeof event.session_id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(event.session_id) ||
    !process.env.HOME || !isAbsolute(process.env.HOME)) process.exit(0);

// Upstream uses tmpdir() for cursors and unsent transcript data. Never share these
// across destinations, even when a host reuses a session ID.
process.umask(0o077);
const key = createHash('sha256').update(JSON.stringify([project, origin, bank])).digest('hex');
const base = join(process.env.HOME, '.co-cell-hindsight');
const state = join(base, key);
for (const path of [base, state]) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error('Hindsight requires a private user-owned state directory');
  }
}

// Do not inherit Hindsight's global config, dynamic bank selection or credentials.
const result = spawnSync(process.execPath, [join(dir, host.slice(1) + '-stop-hook.js')], {
  input, timeout: 55000, stdio: ['pipe', 'inherit', 'inherit'],
  env: {
    HOME: state,
    TMPDIR: state,
    PATH: process.env.PATH,
    HINDSIGHT_SERVER_MODE: 'self-hosted',
    HINDSIGHT_API_URL: origin,
    HINDSIGHT_BANK_ID: bank,
    HINDSIGHT_DYNAMIC_BANK_ID: 'false',
    HINDSIGHT_API_TOKEN: token,
  },
});
process.exitCode = result.status ?? 1;
