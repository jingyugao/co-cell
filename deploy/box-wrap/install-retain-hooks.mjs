// Install system hooks before the mounted agents read their configuration.
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const release = fileURLToPath(new URL('../..', import.meta.url));
const config = '/home/agent/.cocell-hindsight.json';
const marker = 'COCELL_HINDSIGHT_HOOK=1';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
for (const [settings, entry] of [
  ['/etc/codex/hooks.json', 'codex-stop-hook.js'],
  ['/etc/claude-code/managed-settings.json', 'claude-stop-hook.js'],
]) {
  const script = join(release, 'hindsight/dist', entry);
  await access(script);
  const parent = dirname(settings);
  await mkdir(parent, { mode: 0o755 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  for (const directory of ['/etc', parent]) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)) throw new Error('Untrusted hook directory: ' + directory);
  }
  const info = await lstat(settings).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (info && (!info.isFile() || info.uid !== 0 || (info.mode & 0o022))) throw new Error('Untrusted hook file: ' + settings);
  const raw = info ? await readFile(settings, 'utf8') : '{}';
  const value = JSON.parse(raw);
  const hooks = (value.hooks ??= {});
  const stops = (hooks.Stop ??= []);
  const command = `if test -r ${quote(config)}; then ${marker} HINDSIGHT_DISABLED=true HINDSIGHT_CONFIG=${quote(config)} exec ${quote(join(release, 'bin/node'))} ${quote(script)}; fi`;
  // Upgrade the managed command in place and preserve hooks supplied by the image.
  const existing = stops.flatMap(group => group.hooks ?? []).filter(hook => hook.command?.includes(marker));
  if (existing.length === 1 && existing[0].command === command) continue;
  hooks.Stop = stops.map(group => ({ ...group, hooks: group.hooks?.filter(hook => !hook.command?.includes(marker)) }))
    .filter(group => group.hooks?.length);
  hooks.Stop.push({ hooks: [{ type: 'command', command, timeout: 60 }] });
  const temporary = settings + '.' + randomUUID();
  try {
    await writeFile(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: info ? info.mode & 0o777 : 0o644 });
    await rename(temporary, settings);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}
