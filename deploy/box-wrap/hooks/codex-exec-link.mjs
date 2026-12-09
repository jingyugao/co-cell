import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { isAbsolute, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = value => typeof value === 'string' && uuid.test(value);
const absolutePath = value => typeof value === 'string' && isAbsolute(value) && Buffer.byteLength(value) <= 4096
  && !/[\x00-\x1f\x7f]/.test(value) && normalize(value) === value;
const isTranscript = value => absolutePath(value) && value.endsWith('.jsonl');
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const isTimestamp = value => typeof value === 'string' && timestamp.test(value) && Number.isFinite(Date.parse(value));
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

async function readEvent() {
  const chunks = [];
  let bytes = 0;
  const timer = setTimeout(() => process.stdin.destroy(), 1500);
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 1024 * 1024) return;
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } finally { clearTimeout(timer); }
}

async function readRecord(path) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > 16 * 1024) throw new Error('Invalid association record');
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== info.size) throw new Error('Incomplete association record');
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally { await file?.close(); }
}

// Binding a Linux abstract Unix socket serializes read/modify/rename for this session.
// The kernel releases the name even if a previous hook was killed mid-write.
async function lockSession(directory, sessionId) {
  const { dev, ino } = await directory.stat({ bigint: true });
  const name = `\0cocell-exec-link-${dev}-${ino}-${sessionId}`;
  for (let attempt = 0; attempt < 25; attempt++) {
    const lock = createServer(socket => socket.destroy());
    lock.listen(name);
    try {
      await once(lock, 'listening');
      return lock;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      await delay(10);
    }
  }
}

async function updateRecord(directory, event, parent) {
  const { hook_event_name: name, session_id: id, transcript_path: transcript, turn_id: turn } = event;
  const path = `${directory}/${id}.json`;
  const current = await readRecord(path);
  if (current === undefined) {
    if (name !== 'SessionStart') return;
  } else {
    if (current?.version !== 1 || current.claudeSessionId !== parent || current.codexSessionId !== id
      || !isTranscript(current.transcriptPath) || !isTimestamp(current.startedAt)
      || (current.lastTurnId !== undefined && !isId(current.lastTurnId))
      || (current.endedAt !== undefined && !isTimestamp(current.endedAt))) return;
    if (name === 'SessionStart' && current.transcriptPath === transcript) return;
    if (name === 'Stop' && current.lastTurnId === turn) return;
  }
  const now = new Date().toISOString();
  const record = {
    version: 1, claudeSessionId: parent, codexSessionId: id,
    transcriptPath: name === 'SessionStart' ? transcript : current.transcriptPath,
    startedAt: current?.startedAt ?? now,
    lastTurnId: name === 'Stop' ? turn : current?.lastTurnId,
    endedAt: name === 'SessionEnd' ? now : current?.endedAt,
  };
  const temp = `${directory}/.${randomUUID()}.tmp`;
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify(record) + '\n');
    await rename(temp, path);
  } finally {
    await file.close();
    await rm(temp, { force: true });
  }
}

async function associate(event, parent) {
  const { hook_event_name: name, cwd, session_id: id } = event;
  if (!isId(parent) || !isId(id) || !absolutePath(cwd)) return;
  if (!['SessionStart', 'Stop', 'SessionEnd'].includes(name)) return;
  if (name === 'SessionStart' && !isTranscript(event.transcript_path)) return;
  if (name === 'Stop' && !isId(event.turn_id)) return;

  const directories = [await open(cwd, directoryFlags)];
  let lock;
  try {
    // Anchor each lookup to its open parent; a workspace symlink must never redirect a write.
    for (const part of ['.cocell', 'codex-exec-links']) {
      const child = `/proc/self/fd/${directories.at(-1).fd}/${part}`;
      if (name === 'SessionStart') await mkdir(child, { recursive: true, mode: 0o700 });
      directories.push(await open(child, directoryFlags));
    }
    const directory = directories.at(-1);
    lock = await lockSession(directory, id);
    if (lock) await updateRecord(`/proc/self/fd/${directory.fd}`, event, parent);
  } finally {
    lock?.close();
    await Promise.all(directories.map(directory => directory.close()));
  }
}

const event = await readEvent().catch(() => undefined);
// A Stop always receives a valid empty response, including when stdin or the registry fails.
if (!event || event.hook_event_name === 'Stop') process.stdout.write('{}\n');
if (event) await associate(event, process.env.CLAUDE_CODE_SESSION_ID).catch(() => {});
