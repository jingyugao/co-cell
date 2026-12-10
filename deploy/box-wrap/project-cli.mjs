import { randomUUID } from 'node:crypto';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { readProxyOrigin } from './api-resource-client.mjs';

function compact(text) {
  const line = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim();
  return line.length > 120 ? line.slice(0, 119) + '…' : line;
}

function knownActivityAt({ lastActivityAt, lastKnownActivityAt = lastActivityAt }) {
  return lastKnownActivityAt ?? null;
}

function printOverview(projects) {
  if (!projects.length) console.log('没有可显示的项目');
  for (const project of projects) {
    const { id, name, status, activity, runtimeType, runtime, sessionCount, sessionCounts, delivery, latestProgress } = project;
    console.log(`${compact(name)} (${id})  ${status} · ${compact(activity)}  环境 ${runtimeType}/${runtime.status}`);
    console.log(`  会话 ${sessionCount} · 运行 ${sessionCounts.running} / 空闲 ${sessionCounts.idle} / 未知 ${sessionCounts.unknown}`);
    console.log(`  已知活动 ${knownActivityAt(project) ?? '—'} · 来源 ${project.activitySource ?? 'not_observed'}  历史覆盖 ${project.historyCoverage ?? 'not_observed'}${project.observedAt ? ` · 观测于 ${project.observedAt}` : ''}`);
    console.log(`  协调者 ${project.coordinatorSessionId ? `${project.coordinatorSessionId} (generation ${project.generation})` : '未分配'}  投递 排队 ${delivery.queued} / 提交中 ${delivery.submitting} / 已接收 ${delivery.accepted} / 未知 ${delivery.unknown}`);
    if (latestProgress) {
      const request = latestProgress.requestId ? ` · ${latestProgress.requestId}` : '';
      console.log(`  汇报 ${compact(latestProgress.summary)} · ${latestProgress.reportedAt}${request}`);
      if (latestProgress.blockers.length) console.log(`  阻塞 ${compact(latestProgress.blockers.join(' / '))}`);
    } else console.log('  暂无协调者汇报');
    if (project.needsAttention) console.log(`  需关注 ${project.attentionReasons.join(', ')}`);
    if (project.handoff) console.log(`  交接 ${project.handoff.handoffId} → ${project.handoff.targetSessionId}`);
    if (project.workers && (project.coordinatorSessionId || project.workers.length)) {
      console.log(`  活跃 worker ${project.activeWorkerCount} / ${project.workers.length}`);
      for (const { sessionId, status, threadId, turnId, activityAt } of project.workers) {
        console.log('    ' + [`Session ${sessionId}`, status, threadId && `Thread ${threadId}`, turnId && `Turn ${turnId}`, activityAt].filter(Boolean).join(' · '));
      }
    }
    for (const { requestId, status, sourceSessionId } of project.pendingRequests ?? []) {
      console.log(`  待回复 ${requestId} · ${status}${sourceSessionId ? ` · 来自 Session ${sourceSessionId}` : ''}`);
    }
    for (const session of project.sessions ?? []) console.log(`  - ${session.id}  ${compact(session.title)}  ${session.status}`);
  }
}

function printResult({ requestId, messages, reports }) {
  console.log(`请求 ${requestId}`);
  const labels = { queued: '排队', submitting: '提交中', accepted: '已接收', unknown: '未知' };
  for (const { status, kind, generation, sessionId, turnId, error } of messages) {
    const details = [kind, generation && `generation ${generation}`, sessionId && `Session ${sessionId}`, turnId && `Turn ${turnId}`, error && compact(error)];
    console.log(`  投递 ${labels[status] ?? status} · ${details.filter(Boolean).join(' · ')}`);
  }
  if (!messages.length) console.log('  暂无投递记录');
  for (const { activity, summary, blockers, generation, reportedAt } of reports) {
    console.log('  汇报 ' + [compact(activity), compact(summary), `generation ${generation}`, reportedAt].filter(Boolean).join(' · '));
    if (blockers.length) console.log(`    阻塞 ${compact(blockers.join(' / '))}`);
  }
  if (!reports.length) console.log('  暂无汇报');
}

export async function projectCommand(args, context, { sandbox = false } = {}) {
  const { values, positionals: [action, ...selectors] } = parseArgs({ args, allowPositionals: true,
    options: { server: { type: 'string' }, json: { type: 'boolean' }, 'include-sessions': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      today: { type: 'boolean' }, 'time-zone': { type: 'string' }, 'refresh-history': { type: 'boolean' },
      session: { type: 'string' }, message: { type: 'string' }, 'request-id': { type: 'string' }, 'message-id': { type: 'string' },
      generation: { type: 'string' }, summary: { type: 'string' }, activity: { type: 'string' }, blocker: { type: 'string', multiple: true },
      target: { type: 'string' }, document: { type: 'string' }, 'handoff-id': { type: 'string' } } });
  const usage = sandbox
    ? 'co-cell project list|overview|current|status|send|result|report|join|handoff|complete|resume [PROJECT] --session SESSION [--json]\nPROJECT defaults to the Box project. Copy your CoCell Session ID from the coordination or Join prompt. Pass --session SESSION or set COCELL_SESSION_ID together with COCELL_PROJECT_ID.\nsend: --message TEXT [--request-id UUID] [--message-id UUID]\nresult: --request-id UUID\nreport: --generation N --summary TEXT --activity TEXT [--blocker TEXT] [--request-id UUID]\nhandoff: --generation N --target SESSION --document PATH\ncomplete: --generation N --handoff-id UUID\nresume: --generation N'
    : 'cocell project list|overview|current|status [PROJECT] [--json]\ncocell project ensure PROJECT [--session SESSION]\ncocell project assign|join PROJECT --session SESSION\ncocell project send PROJECT --message TEXT [--request-id UUID] [--message-id UUID]\ncocell project result PROJECT --request-id UUID\ncocell project report PROJECT --session SESSION --generation N --summary TEXT --activity TEXT [--blocker TEXT] [--request-id UUID]\ncocell project handoff PROJECT --target SESSION --document PATH\ncocell project complete PROJECT --session SESSION --generation N --handoff-id UUID\ncocell project resume PROJECT\nUse --server URL or COCELL_SERVER_URL; authenticated servers require COCELL_ACCESS_TOKEN.';
  if (values.help || !action) { console.log(usage + '\noverview/current/status: --include-sessions\noverview/current/status (single project): --refresh-history\nlist/overview: --today [--time-zone Asia/Shanghai]'); return; }
  const single = ['current', 'status', 'ensure', 'assign', 'join', 'send', 'result', 'report', 'resume', 'handoff', 'complete'];
  if (!['list', 'overview', ...single].includes(action) || action === 'list' && selectors.length ||
    single.includes(action) && selectors.length > 1) throw new Error(usage);
  if (sandbox && (values.server !== undefined || action === 'assign' || action === 'ensure')) throw new Error(usage);
  if ((values.today && !['list', 'overview'].includes(action)) || (values['time-zone'] !== undefined && !values.today))
    throw new Error('仅 list 和 overview 支持 --today [--time-zone TIME_ZONE]');
  if (values['refresh-history'] && (!['overview', 'current', 'status'].includes(action)
    || action === 'overview' && (selectors.length > 1 || !sandbox && selectors.length !== 1)))
    throw new Error('--refresh-history 需要指定一个项目');
  const calendar = values.today ? new Intl.DateTimeFormat('en-CA', {
    timeZone: values['time-zone'] ?? 'Asia/Shanghai', dateStyle: 'short',
  }) : undefined;
  const today = calendar?.format(Date.now());
  const { request: transport, resolveDefaultProject, env = process.env } = await context(values);
  const caller = (projectId) => {
    if (sandbox ? values.session?.trim() : values.session) return values.session;
    if (!env.COCELL_PROJECT_ID || !env.COCELL_SESSION_ID || (sandbox && values.session !== undefined))
      throw new Error(sandbox
        ? '无法识别调用 Session。请从协调消息或 Join prompt 复制你自己的 CoCell Session ID，通过 --session SESSION 传入，或在当前 shell 同时设置 COCELL_PROJECT_ID 和 COCELL_SESSION_ID。'
        : '无法识别调用 Session；请设置 COCELL_PROJECT_ID 和 COCELL_SESSION_ID，或显式指定 --session');
    if (projectId && env.COCELL_PROJECT_ID !== projectId) throw new Error('调用 Session 不属于目标项目');
    return env.COCELL_SESSION_ID;
  };
  const sandboxSession = sandbox ? caller() : undefined;
  const request = (path, body) => transport(path, body, sandboxSession);
  const listProjects = () => request('/api/projects');
  const readsOverview = Boolean(calendar) || ['overview', 'current', 'status'].includes(action);
  let projects;
  if (sandbox || !readsOverview || !selectors.length && ['current', 'status'].includes(action)) projects = await listProjects();
  else projects = selectors.length ? await listProjects().catch(() => undefined) : [];
  if (sandbox) caller(projects[0]?.id);
  const select = (input) => {
    if (!projects) return input; // Explicit IDs can still be queried when the project directory is unavailable.
    const byId = projects.find(project => project.id === input);
    if (byId) return byId.id;
    const matches = projects.filter(project => project.name === input);
    // The overview store can already see a project omitted by the directory.
    if (!matches.length && !sandbox && readsOverview && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input)) return input;
    if (matches.length !== 1) throw new Error(matches.length ? `项目名称不唯一: ${input}` : `项目不存在: ${input}`);
    return matches[0].id;
  };
  if (single.includes(action) && !selectors.length) {
    selectors.push(await resolveDefaultProject(projects));
  }
  let output;
  if (action === 'list' && !calendar) output = projects.map(({ id, name, status, runtimeType, workingDirectory }) => ({ id, name, status, runtimeType, workingDirectory }));
  else if (single.includes(action) && action !== 'current' && action !== 'status') {
    const id = select(selectors[0]);
    const base = `/api/projects/${encodeURIComponent(id)}`;
    const required = (value, flag) => { if (!value?.trim()) throw new Error(`需要 ${flag}`); return value; };
    const version = () => { const number = Number(required(values.generation, '--generation')); if (!Number.isSafeInteger(number) || number < 1) throw new Error('generation 无效'); return number; };
    if (action === 'assign') output = await request(base + '/coordinator', { sessionId: caller(id) });
    else if (action === 'ensure') output = await request(base + '/coordinator/ensure',
      values.session === undefined ? {} : { sessionId: required(values.session, '--session') });
    else if (action === 'join') output = await request(base + '/join', { sessionId: caller(id) });
    else if (action === 'send') {
      const requestId = values['request-id'] ?? randomUUID();
      output = await request(base + '/messages', { message: required(values.message, '--message'), requestId, messageId: values['message-id'] ?? requestId });
    } else if (action === 'result') {
      output = await request(base + '/messages/' + encodeURIComponent(required(values['request-id'], '--request-id')));
      output.found ??= Boolean(output.messages.length || output.reports.length);
      if (!output.found) {
        console.error(`not_found · 未找到请求 ${output.requestId}`);
        process.exitCode = 1;
        if (!values.json) return;
      } else if (!values.json) {
        printResult(output);
        return;
      }
    }
    else if (action === 'report') output = await request(base + '/report', { sessionId: caller(id), generation: version(), summary: required(values.summary, '--summary'), activity: required(values.activity, '--activity'), blockers: values.blocker ?? [], ...(values['request-id'] ? { requestId: values['request-id'] } : {}) });
    else if (action === 'handoff') output = await request(base + '/handoff', { targetSessionId: required(values.target, '--target'), documentRef: required(values.document, '--document'), ...(sandbox ? { generation: version() } : {}) });
    else if (action === 'complete') output = await request(base + '/handoff/complete', { sessionId: caller(id), generation: version(), handoffId: required(values['handoff-id'], '--handoff-id') });
    else output = await request(base + '/coordinator/resume', sandbox ? { generation: version() } : {});
  } else {
    const read = (ids) => {
      const query = new URLSearchParams();
      ids.forEach(id => query.append('id', id));
      if (values['include-sessions']) query.set('includeSessions', 'true');
      if (values['refresh-history']) query.set('refreshHistory', 'true');
      return request('/api/projects/overview' + (query.size ? `?${query}` : ''));
    };
    const failed = (selector, error) => {
      console.error(`${selector}: ${error.message}`);
      process.exitCode = 1;
    };
    const ids = new Set();
    for (const selector of selectors) {
      try { ids.add(select(selector)); }
      catch (error) {
        if (selectors.length === 1) throw error;
        failed(selector, error);
      }
    }
    let rows = [];
    if (ids.size || !selectors.length) {
      try { rows = await read([...ids]); }
      catch (error) {
        if (sandbox || action !== 'overview' || ids.size === 1) throw error;
        // Recover good rows after a bulk failure while limiting concurrent requests.
        const fallback = ids.size ? [...ids] : (await listProjects()).map(project => project.id);
        if (!fallback.length) throw error;
        for (let i = 0; i < fallback.length; i += 8) {
          const results = await Promise.all(fallback.slice(i, i + 8).map(async (id) => {
            try { return await read([id]); }
            catch (error) { failed(id, error); return []; }
          }));
          rows.push(...results.flat());
        }
      }
    }
    if (calendar) {
      const gaps = new Map();
      rows = rows.filter(project => {
        const at = Date.parse(knownActivityAt(project));
        if (Number.isFinite(at) && calendar.format(at) === today) return true;
        const { historyCoverage = 'not_observed', status } = project;
        if (historyCoverage !== 'complete' && status !== 'archived' && status !== 'deleting')
          gaps.set(historyCoverage, (gaps.get(historyCoverage) ?? 0) + 1);
        return false;
      });
      if (gaps.size) console.error('其余项目中存在历史覆盖缺口：' + [...gaps].map(([coverage, count]) => `${coverage} ${count}`).join(' · '));
    }
    if (action === 'list') output = rows.map(({ id, name, status, runtimeType, workingDirectory, lastActivityAt,
      lastKnownActivityAt = lastActivityAt, runtime = { status: 'unknown' }, activitySource = 'not_observed',
      observedAt = null, historyCoverage = 'not_observed' }) => ({
      id, name, status, runtimeType, workingDirectory, lastActivityAt, lastKnownActivityAt, runtime, activitySource, observedAt, historyCoverage,
    }));
    else {
      if (!values.json) { printOverview(rows); return; }
      output = action === 'overview' ? rows : rows[0];
    }
  }
  console.log(JSON.stringify(output, null, values.json ? 0 : 2));
}

export async function runSandboxProjectCommand(args) {
  let origin;
  await projectCommand(args, async () => ({
    async request(path, body, sessionId) {
      origin ??= await readProxyOrigin();
      const response = await fetch(origin.origin + '/proxy/_cocell/project' + path, {
        redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { accept: 'application/json', 'x-cocell-session-id': sessionId,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(`CoCell 请求失败 HTTP ${response.status}${result?.error ? `: ${result.error}` : ''}`);
      return result;
    },
    async resolveDefaultProject(projects) {
      if (projects.length !== 1) throw new Error('Sandbox 项目绑定不可用');
      return projects[0].id;
    },
  }), { sandbox: true });
}
