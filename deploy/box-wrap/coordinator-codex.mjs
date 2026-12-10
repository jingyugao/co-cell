import { spawn } from 'node:child_process';
import { access, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const routes = { simple: 'terra', complex: 'sol', uncertain: 'sol' };
const usage = 'Usage: co-cell codex-worker --task simple|complex|uncertain [--model MODEL] -- PROMPT';

export async function runCoordinatorCodex(args) {
  if (args.length === 1 && args[0] === '--help') { console.log(usage); return; }
  let task, model;
  while (args.length && args[0] !== '--') {
    const option = args.shift();
    if (option === '--task' && task === undefined) task = args.shift();
    else if (option === '--model' && model === undefined) model = args.shift();
    else throw new Error(usage);
  }
  if (args.shift() !== '--' || args.length !== 1 || !args[0] || args[0].startsWith('--') || !Object.hasOwn(routes, task ?? '') ||
      (model !== undefined && (!model.trim() || model.startsWith('-')))) throw new Error(usage);
  // The profile supplies both the model and its reasoning settings. An explicit
  // user model bypasses automatic routing.
  if (model === undefined) {
    const file = join(process.env.CODEX_HOME || join(homedir(), '.codex'), routes[task] + '.config.toml');
    try {
      if (!(await stat(file)).isFile()) throw new Error('not a file');
      await access(file);
    } catch { throw new Error(`${routes[task]} Codex profile is unavailable`); }
  }
  const selection = model === undefined ? ['--profile', routes[task]] : ['--model', model];
  const child = spawn('codex', ['exec', ...selection, '--', args[0]], { stdio: 'inherit' });
  const relay = signal => child.kill(signal);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, relay);
  try {
    const [code, signal] = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (...result) => resolve(result));
    });
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, relay);
  }
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  try { await runCoordinatorCodex(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
