import { build } from 'esbuild';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const sha = process.env.GITHUB_SHA;
const release = sha && /^[a-f0-9]{40}$/.test(sha) ? version + '-git.g' + sha.slice(0, 12) : version + '-dev';

await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `#!/usr/bin/env node
      if (process.argv[2] === '--internal-questions') await import('./deploy/box-wrap/acp/questions.mjs');
      else if (process.argv[2] === '--internal-cellbox-mcp') await import('./deploy/box-wrap/acp/cellbox-mcp.mjs');
      else await import('./scripts/cocell.ts');`,
  },
  outfile: 'dist/cocell.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.18',
  // Imported Box entrypoints share the CLI's import.meta.url in the bundle.
  define: { 'import.meta.cocellBundle': 'true', 'import.meta.cocellVersion': JSON.stringify(release) },
  // CommonJS dependencies (ws) require Node built-ins at runtime.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
