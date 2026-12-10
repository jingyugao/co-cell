import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { claudeTaskStatus, createClaudeCompletionReader, createClaudeTaskHistoryReader, terminalClaudeTaskStatus } from './native-history.mjs';
import { observeClaudeWriters } from './native-writer.mjs';

const exec = promisify(execFile);
const logBytes = 16 * 1024;
const taskLimit = 40;
const idPattern = /^[a-z0-9][a-z0-9_-]{0,95}$/i;
const nativeIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const active = status => status === 'running' || status === 'waiting';
const terminal = terminalClaudeTaskStatus;
const statusOf = value => {
  const status = claudeTaskStatus(value);
  return status === 'killed' ? 'stopped' : status;
};
const text = value => typeof value === 'string' ? value.trim().slice(0, 512) || undefined : undefined;
const date = value => {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : undefined;
};
const hash = value => createHash('sha256').update(value).digest('base64url');
const slug = cwd => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const within = (root, path) => {
  const route = relative(root, path);
  return !isAbsolute(route) && route !== '..' && !route.startsWith('..' + sep);
};

function cliJob(row, daemonReachable) {
  const status = statusOf(text(row.state)) ?? 'unknown';
  const reachable = Number.isSafeInteger(row.pid) && row.pid > 0 || daemonReachable;
  return { id: row.id, sessionId: typeof row.sessionId === 'string' && nativeIdPattern.test(row.sessionId) ? row.sessionId : undefined,
    name: text(row.name), action: text(row.waitingFor) ?? text(row.detail) ?? (row.status === 'busy' ? '正在处理' : undefined),
    summary: text(row.summary), startedAt: date(row.startedAt), lastActivityAt: date(row.lastActivityAt ?? row.updatedAt),
    status: active(status) && !reachable ? 'unknown' : status };
}

function taskFiles(configDirectory, workspace, task) {
  const { cwd, sessionId, id, outputFile, outputCwd } = task;
  const candidates = [...new Set([cwd, outputCwd, workspace].filter(path => path && within(workspace, path)))];
  const subagents = candidates.map(path => join(configDirectory, 'projects', slug(path), sessionId, 'subagents', 'agent-' + id + '.jsonl'));
  const tempRoots = [tmpdir(), join(configDirectory, 'tmp'), process.env.CLAUDE_CODE_TMPDIR].filter(Boolean);
  const taskDirectories = [...new Set([sessionId, ...candidates.map(path => join(slug(path), sessionId))])];
  const tempOutputs = tempRoots.flatMap(root => taskDirectories.map(prefix =>
    join(root, 'claude-' + process.getuid(), prefix, 'tasks', id + '.output')));
  const output = outputFile && resolve(outputCwd ?? cwd, outputFile);
  return [...new Set([...(tempOutputs.includes(output) ? [output] : []), ...tempOutputs, ...subagents])];
}

// Validate the opened file as well as its path. A transcript may contain arbitrary
// filenames, and Claude's own subagent .output symlinks use the known JSONL fallback.
async function openOutput(paths) {
  for (const path of paths) {
    let file;
    try {
      if (await realpath(path) !== path) continue;
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = await file.stat({ bigint: true });
      if (stat.isFile() && stat.size <= BigInt(Number.MAX_SAFE_INTEGER) &&
          (process.platform !== 'linux' || await realpath('/proc/self/fd/' + file.fd) === path)) return { file, stat, path };
    } catch { /* The native output can be missing or inaccessible. */ }
    await file?.close();
  }
}

async function readBytes(file, size, start) {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, start + offset);
    if (!bytesRead) throw new Error('Claude output changed while reading');
    offset += bytesRead;
  }
  return bytes;
}

async function shellExitStatus({ file, stat, path }) {
  if (!path.endsWith('.output')) return;
  const end = Number(stat.size);
  const start = Math.max(0, end - 256);
  const tail = (await readBytes(file, end - start, start)).toString('utf8');
  // Claude appends a final shell status line, including on an abrupt stop.
  const lines = start ? tail : '\n' + tail;
  if (/\r?\n\[killed\]\s*$/.test(lines)) return 'stopped';
  const code = /\r?\n\[exited with code (-?\d+)\]\s*$/.exec(lines)?.[1];
  if (code !== undefined) return Number(code) === 0 ? 'completed' : 'failed';
}

const isContinuation = byte => (byte & 0xc0) === 0x80;

async function filePage({ file, stat }, key, cursor) {
  try {
    const size = Number(stat.size);
    const cursorAt = async offset => {
      const anchor = await readBytes(file, Math.min(256, offset), Math.max(0, offset - 256));
      const identity = `${key}:${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${offset}:${hash(anchor)}`;
      return `file.${offset}.${hash(identity)}`;
    };
    const offset = Number(/^file\.(\d+)\.[\w-]+$/.exec(cursor ?? '')?.[1]);
    const append = Number.isSafeInteger(offset) && offset <= size && await cursorAt(offset) === cursor;
    const start = append ? offset : Math.max(0, size - logBytes);
    let end = Math.min(size, start + logBytes);
    const paged = end < size;
    const bytes = await readBytes(file, Math.min(size, end + 4) - start, start);
    // Complete a code point at a page boundary, and avoid consuming a partial
    // code point just appended by the writer. The next read can finish it.
    if (end < size) while (end < start + bytes.length && isContinuation(bytes[end - start])) end++;
    if (end === size && bytes.length) {
      let last = bytes.length - 1;
      while (last > 0 && isContinuation(bytes[last])) last--;
      const lead = bytes[last];
      const width = lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc2 ? 2 : 1;
      if (lead <= 0xf4 && bytes.length - last < width) end = Math.max(start, start + last);
    }
    let first = 0;
    if (!append && start > 0) while (first < end - start && isContinuation(bytes[first])) first++;
    return { status: 'available', text: bytes.subarray(first, end - start).toString('utf8'),
      cursor: await cursorAt(end), reset: !append, hasMore: paged && end < size };
  } finally { await file.close(); }
}

export function createClaudeBackgroundTasks({ workspace, configDirectory, command, env }) {
  const readHistory = createClaudeTaskHistoryReader(configDirectory);
  const readCompletion = createClaudeCompletionReader(configDirectory);
  const recent = new Map();
  const tails = new Map();
  let cached, pending;

  async function run(args, signal, timeout = 4000) {
    if (!workspace) throw new Error('Claude workspace unavailable');
    return (await exec(command ?? 'claude', args, {
      cwd: workspace, env: { ...env(), DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1' },
      signal, timeout, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    })).stdout;
  }

  async function jobs() {
    if (pending) return pending;
    if (cached && Date.now() - cached.at < 1500) return cached;
    pending = (async () => {
      let rows;
      const observedAt = Date.now();
      try {
        const data = JSON.parse(await run(['agents', '--json', '--all']));
        if (!Array.isArray(data)) throw new Error('Invalid Claude agents response');
        const root = await realpath(workspace);
        const inScope = [];
        for (const row of data) {
          if (row?.kind !== 'background' || typeof row.id !== 'string' || !idPattern.test(row.id) ||
              typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || !within(root, resolve(row.cwd))) continue;
          const cwd = await realpath(row.cwd).catch(error => error.code === 'ENOENT' ? resolve(row.cwd) : undefined);
          if (!cwd || !within(root, cwd)) continue;
          inScope.push({ ...row, cwd });
        }
        // PTY-backed shell jobs can be working without a CLI-reported PID.
        const daemonReachable = inScope.some(row => active(statusOf(text(row.state))) && !row.pid)
          && await run(['daemon', 'status'], undefined, 1500).then(() => true, () => false);
        const latest = inScope.map(row => ({ row, job: cliJob(row, daemonReachable) }));
        for (const { job } of latest) {
          const previous = recent.get(job.id)?.task;
          job.lastActivityAt ??= previous && (job.status !== previous.status || job.action !== previous.action) ?
            date(observedAt) : previous?.lastActivityAt ?? job.startedAt;
        }
        // Retain recent observations briefly when a job disappears without a terminal state.
        rows = new Map(latest.map(({ row, job }) => [job.id, { task: job, row, cli: true }]));
        const newest = latest.map(({ job }) => job).sort(order).slice(0, taskLimit);
        for (const task of newest.reverse()) { recent.delete(task.id); recent.set(task.id, { seen: observedAt, task }); }
      } catch { rows = undefined; }
      for (const [id, value] of recent) if (observedAt - value.seen > 5 * 60_000) recent.delete(id);
      while (recent.size > taskLimit) recent.delete(recent.keys().next().value);
      const entries = new Map(rows);
      for (const [id, { task }] of recent) {
        if (!entries.has(id)) entries.set(id, { task: { ...task, status: terminal(task.status) ? task.status : 'unknown' }, cli: true });
      }
      return { at: Date.now(), status: rows ? 'available' : 'unavailable', entries };
    })().then(result => cached = result).finally(() => { pending = undefined; });
    return pending;
  }

  function order(a, b) {
    return Number(active(b.status)) - Number(active(a.status)) ||
      (b.lastActivityAt ?? b.startedAt ?? '').localeCompare(a.lastActivityAt ?? a.startedAt ?? '');
  }

  async function shellStatus(task) {
    const output = await openOutput(taskFiles(configDirectory, workspace, task));
    if (!output) return;
    try {
      const modified = output.stat.mtime.toISOString();
      const status = Date.parse(modified) >= Date.parse(task.startedAt ?? modified)
        ? await shellExitStatus(output).catch(() => undefined) : undefined;
      return { status, modified };
    } finally { await output.file.close(); }
  }

  async function inspect(state) {
    if (!nativeIdPattern.test(state?.threadId ?? '') || !state.cwd) return { status: 'available', entries: new Map() };
    const history = readHistory(state.cwd, state.threadId).catch(error =>
      error.code === 'ENOENT' && !state.importSource ? [] : null);
    const [observed, native] = await Promise.all([jobs(), history]);
    const entries = new Map();
    const bySession = new Map();
    for (const entry of observed.entries.values()) {
      const id = entry.task.sessionId;
      if (id === state.threadId) entries.set(entry.task.id, entry);
      if (id) bySession.set(id, bySession.has(id) ? null : entry);
    }
    let writer;
    for (const item of native ?? []) {
      // The bound transcript can link a CLI job by native conversation ID.
      // A shared workspace or a matching display name establishes no ownership.
      const linked = bySession.get(item.childSessionId ?? item.id);
      const entry = linked ? entries.get(linked.task.id) ?? linked : entries.get(item.id);
      const previous = entry?.task;
      const reported = statusOf(item.status);
      const activity = date(item.lastActivityAt);
      let status = previous?.status ?? 'unknown';
      if (terminal(reported)) status = reported;
      if (!entry && !terminal(reported) && item.startedAt) {
        writer ??= await observeClaudeWriters(configDirectory, item.sessionId).catch(() => false);
        if (writer) status = reported === 'waiting' ? 'waiting' : 'running';
      }
      const task = { id: previous?.id ?? item.id, sessionId: previous?.sessionId ?? item.childSessionId ?? item.sessionId,
        status, name: previous?.name ?? item.description, action: active(status) ? previous?.action ?? item.description : undefined,
        startedAt: previous?.startedAt ?? date(item.startedAt),
        lastActivityAt: [previous?.lastActivityAt, activity].filter(Boolean).sort().at(-1),
        summary: item.summary ?? previous?.summary };
      entries.set(task.id, { ...entry, task, native: item });
    }
    return { status: observed.status, historyUnavailable: native === null || undefined, entries };
  }

  return {
    async hasUnfinishedNativeTasks(state, workerStartedAt) {
      if (!nativeIdPattern.test(state.threadId ?? '') || !state.cwd) return false;
      const tasks = await readHistory(state.cwd, state.threadId).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const task of tasks) {
        // Resuming a conversation does not make its older tasks children of this worker.
        if (!(Date.parse(task.startedAt) >= workerStartedAt) || terminal(task.status)) continue;
        if (!(await shellStatus(task))?.status) return true;
      }
      return false;
    },
    async list(state) {
      const { entries, ...result } = await inspect(state);
      const newest = [...entries.values()].sort((a, b) => order(a.task, b.task)).slice(0, taskLimit);
      const tasks = await Promise.all(newest.map(async ({ task, native, row }) => {
        if (terminal(task.status)) return task;
        // The CLI can keep a PTY alive for follow-up input after the native turn ends.
        if (row && task.sessionId && task.startedAt && !row.waitingFor
          && (task.status === 'waiting' || (task.status === 'running' && row.status === 'idle'))) {
          const endedAt = date(await readCompletion(row.cwd, task.sessionId).catch(() => undefined));
          if (endedAt && endedAt >= task.startedAt) return { ...task, status: 'completed', action: undefined,
            lastActivityAt: [task.lastActivityAt, endedAt].filter(Boolean).sort().at(-1) };
        }
        if (!native) return task;
        const output = await shellStatus(native);
        if (!output) return task;
        return { ...task, ...(output.status ? { status: output.status, action: undefined } : {}),
          lastActivityAt: [task.lastActivityAt, output.modified].filter(Boolean).sort().at(-1) };
      }));
      tasks.sort(order);
      return { ...result, tasks };
    },
    async logs(state, webId, id, cursor, signal) {
      const { entries, status, historyUnavailable } = await inspect(state);
      signal.throwIfAborted();
      const entry = entries.get(id);
      if (!entry) return status === 'unavailable' || historyUnavailable ? { status: 'unavailable' } : undefined;
      const key = webId + ':' + id;
      if (entry.native) {
        const output = await openOutput(taskFiles(configDirectory, workspace, entry.native));
        if (output) return filePage(output, key, cursor).catch(() => ({ status: 'unavailable' }));
      }
      if (!entry.row) return { status: entry.cli ? 'unavailable' : 'missing' };
      try {
        // Claude's CLI exposes a recent terminal window. Cache only bounded
        // windows behind opaque cursors so append-only responses omit old bytes.
        const tail = (await run(['logs', id], signal)).slice(-logBytes).replace(/^[\uDC00-\uDFFF]/, '');
        const saved = tails.get(cursor);
        const before = saved?.key === key ? saved.tail : undefined;
        let offset = before !== undefined && tail.startsWith(before) ? before.length : -1;
        if (offset < 0 && before) {
          const anchor = before.slice(-256);
          const index = tail.lastIndexOf(anchor);
          const overlap = index + anchor.length;
          if (index >= 0 && before.endsWith(tail.slice(0, overlap))) offset = overlap;
        }
        const next = tail === before ? cursor : 'cli.' + randomUUID();
        tails.delete(next);
        tails.set(next, { key, tail });
        if (tails.size > 128) tails.delete(tails.keys().next().value);
        return { status: 'available', text: tail.slice(Math.max(offset, 0)), reset: offset < 0, cursor: next };
      } catch (error) { return { status: error.killed || error.code === 'ENOENT' ? 'unavailable' : 'missing' }; }
    },
  };
}
