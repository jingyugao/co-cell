import { build } from 'esbuild';

await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `#!/usr/bin/env node
      if (process.argv[2] === '--internal-questions') await import('./deploy/box-wrap/acp/questions.mjs');
      else await import('./scripts/cocell.ts');`,
  },
  outfile: 'dist/cocell.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.18',
  // Imported Box entrypoints share the CLI's import.meta.url in the bundle.
  define: { 'import.meta.cocellBundle': 'true' },
  // CommonJS dependencies (ws) require Node built-ins at runtime.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
});
