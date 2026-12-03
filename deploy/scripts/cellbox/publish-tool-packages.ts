import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { MAX_TOOL_PACKAGE_BYTES, ToolPackages, toolPackagePath } from '../../../backend/tools/packages.js';
import type { ToolPackageInput } from '../../../protocol/tool-types.js';
import { TOOL_NAME_PATTERN } from '../../../util/tool-secrets.js';

const [sharedRoot, ...directories] = process.argv.slice(2);
if (!sharedRoot || !directories.length) {
  console.error('Usage: pnpm exec tsx deploy/scripts/cellbox/publish-tool-packages.ts SHARED_ROOT PACKAGE_DIR...');
  console.error('Each directory is named for its tool and contains an executable bin/<tool> and any companion files.');
  process.exit(2);
}

async function publish(directory: string, packages: ToolPackages) {
  const root = resolve(directory);
  const name = basename(root);
  if (!TOOL_NAME_PATTERN.test(name) || !(await lstat(root)).isDirectory())
    throw new Error('Expected a tool package directory: ' + directory);

  const files: ToolPackageInput['files'] = [];
  let size = 0;
  async function collect(relative: string) {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      const path = toolPackagePath(join(relative, entry.name));
      if (entry.isDirectory()) {
        await collect(path);
        continue;
      }
      if (!entry.isFile()) throw new Error('Expected an ordinary package file: ' + path);
      const source = join(root, path);
      const info = await lstat(source);
      size += info.size;
      if (size > MAX_TOOL_PACKAGE_BYTES || files.length >= 128)
        throw new Error('Tool packages support at most 128 files and 64 MiB: ' + name);
      files.push({ path, content: (await readFile(source)).toString('base64'), encoding: 'base64',
        executable: Boolean(info.mode & 0o111) });
    }
  }
  await collect('');
  const executable = 'bin/' + name;
  if (!files.some(file => file.path === executable && file.executable && file.content))
    throw new Error('Expected a nonempty executable ' + executable + ' in ' + directory);
  const { version } = await packages.upload({ files });
  console.log(JSON.stringify({ name, executable, packageVersion: version }));
}

const packages = new ToolPackages(resolve(sharedRoot));
for (const directory of directories) await publish(directory, packages);
