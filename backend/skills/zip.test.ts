import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { HttpError } from '../../util/errors.js';
import { maxBytes, maxFiles } from '../shared-files/github-skill.js';
import { readSkillZip } from './zip.js';

type Entry = { path: string; bytes?: Buffer; mode?: number };
function zip(entries: Entry[]) {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { path, bytes = Buffer.alloc(0), mode = 0o100644 } of entries) {
    const name = Buffer.from(path);
    const data = deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(bytes), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x0314, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

const markdown = { path: 'SKILL.md', bytes: Buffer.from('# ZIP Skill\n') };
const binary = { path: 'scripts/run', bytes: Buffer.from([0, 255, 128]), mode: 0o100755 };
const status = (code: number) => (error: unknown) => error instanceof HttpError && error.status === code;

test('reads root and wrapped ZIP packages and preserves binary data and the executable bit', async () => {
  const entries = [markdown, binary];
  const expected = [
    { path: markdown.path, bytes: markdown.bytes, executable: false },
    { path: binary.path, bytes: binary.bytes, executable: true },
  ];
  assert.deepEqual(await readSkillZip(zip(entries)), expected);
  const wrapped = entries.map(entry => ({ ...entry, path: 'package/' + entry.path }));
  assert.deepEqual(await readSkillZip(zip([{ path: 'package/', mode: 0o040755 }, ...wrapped])), expected);
});

test('rejects invalid or truncated ZIPs and packages without a single Skill root', async () => {
  const valid = zip([markdown]);
  for (const archive of [
    Buffer.from('plain text'),
    valid.subarray(0, valid.length - 1),
    zip([binary]),
    zip([{ ...markdown, path: 'first/SKILL.md' }, { ...markdown, path: 'second/SKILL.md' }]),
    zip([markdown, { ...markdown, path: 'package/SKILL.md' }]),
    zip([{ ...markdown, path: 'package/SKILL.md' }, binary]),
  ]) {
    await assert.rejects(readSkillZip(archive), status(422));
  }
});

test('rejects excessive file count and total expanded bytes', async () => {
  const tooMany = Array.from({ length: maxFiles }, (_, index) => ({ path: `assets/${index}` }));
  await assert.rejects(readSkillZip(zip([markdown, ...tooMany])), status(413));
  const half = Buffer.alloc(maxBytes / 2);
  await assert.rejects(readSkillZip(zip([markdown, { path: 'first', bytes: half }, { path: 'second', bytes: half }])), status(413));
});
