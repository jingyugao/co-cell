import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function prepareCiSharedRoot(sharedRoot) {
  // The publisher protects the Harness through the root. CoCell still owns its runtime data.
  execFileSync('sudo', ['install', '-d', '-m', '755', '-o', '0', '-g', '0', sharedRoot]);
  execFileSync('sudo', ['install', '-d', '-m', '755', '-o', '1000', '-g', '1000',
    ...['agents', 'docs', 'skills', 'tools', 'runtime'].map(name => join(sharedRoot, name))]);
  execFileSync('sudo', ['install', '-d', '-m', '700', '-o', '1000', '-g', '1000', join(sharedRoot, 'runtime/debug-homes')]);
  const instructions = join(sharedRoot, 'AGENTS.md');
  if (!existsSync(instructions)) {
    execFileSync('sudo', ['install', '-m', '644', '-o', '1000', '-g', '1000', '/dev/null', instructions]);
  }
}
