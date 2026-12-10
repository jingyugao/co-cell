import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

export async function projectCommand(args, context) {
  const { values, positionals: [action, ...selectors] } = parseArgs({ args, allowPositionals: true,
    options: { server: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      session: { type: 'string' }, message: { type: 'string' }, 'request-id': { type: 'string' }, 'message-id': { type: 'string' },
      generation: { type: 'string' }, summary: { type: 'string' }, activity: { type: 'string' }, blocker: { type: 'string', multiple: true },
      target: { type: 'string' }, document: { type: 'string' }, 'handoff-id': { type: 'string' } } });
  const usage = 'cocell project list|overview|current|status [PROJECT] [--json]\ncocell project assign|join PROJECT --session SESSION\ncocell project send PROJECT --message TEXT [--request-id UUID] [--message-id UUID]\ncocell project result PROJECT --request-id UUID\ncocell project report PROJECT --session SESSION --generation N --summary TEXT --activity TEXT [--blocker TEXT] [--request-id UUID]\ncocell project handoff PROJECT --target SESSION --document PATH\ncocell project complete PROJECT --session SESSION --generation N --handoff-id UUID\ncocell project resume PROJECT\nUse --server URL or COCELL_SERVER_URL; authenticated servers require COCELL_ACCESS_TOKEN.';
  if (values.help || !action) { console.log(usage); return; }
  const single = ['current', 'status', 'assign', 'join', 'send', 'result', 'report', 'resume', 'handoff', 'complete'];
  if (!['list', 'overview', ...single].includes(action) || action === 'list' && selectors.length ||
    single.includes(action) && selectors.length > 1) throw new Error(usage);
  const { request, resolveDefaultProject, env = process.env } = await context(values);
  const projects = await request('/api/projects');
  const select = (input) => {
    const byId = projects.find(project => project.id === input);
    if (byId) return byId.id;
    const matches = projects.filter(project => project.name === input);
    if (matches.length !== 1) throw new Error(matches.length ? `项目名称不唯一: ${input}` : `项目不存在: ${input}`);
    return matches[0].id;
  };
  if (single.includes(action) && !selectors.length) {
    selectors.push(await resolveDefaultProject(projects));
  }
  let output;
  if (action === 'list') output = projects.map(({ id, name, status, runtimeType, workingDirectory }) => ({ id, name, status, runtimeType, workingDirectory }));
  else if (single.includes(action) && action !== 'current' && action !== 'status') {
    const id = select(selectors[0]);
    const base = `/api/projects/${encodeURIComponent(id)}`;
    const required = (value, flag) => { if (!value?.trim()) throw new Error(`需要 ${flag}`); return value; };
    const caller = () => {
      if (values.session) return values.session;
      if (!env.COCELL_PROJECT_ID || !env.COCELL_SESSION_ID) throw new Error('无法识别调用 Session；请设置 COCELL_PROJECT_ID 和 COCELL_SESSION_ID，或显式指定 --session');
      if (env.COCELL_PROJECT_ID !== id) throw new Error('调用 Session 不属于目标项目');
      return env.COCELL_SESSION_ID;
    };
    const version = () => { const number = Number(required(values.generation, '--generation')); if (!Number.isSafeInteger(number) || number < 1) throw new Error('generation 无效'); return number; };
    if (action === 'assign') output = await request(base + '/coordinator', { sessionId: caller() });
    else if (action === 'join') output = await request(base + '/join', { sessionId: caller() });
    else if (action === 'send') {
      const requestId = values['request-id'] ?? randomUUID();
      output = await request(base + '/messages', { message: required(values.message, '--message'), requestId, messageId: values['message-id'] ?? requestId });
    } else if (action === 'result') output = await request(base + '/messages/' + encodeURIComponent(required(values['request-id'], '--request-id')));
    else if (action === 'report') output = await request(base + '/report', { sessionId: caller(), generation: version(), summary: required(values.summary, '--summary'), activity: required(values.activity, '--activity'), blockers: values.blocker ?? [], ...(values['request-id'] ? { requestId: values['request-id'] } : {}) });
    else if (action === 'handoff') output = await request(base + '/handoff', { targetSessionId: required(values.target, '--target'), documentRef: required(values.document, '--document') });
    else if (action === 'complete') output = await request(base + '/handoff/complete', { sessionId: caller(), generation: version(), handoffId: required(values['handoff-id'], '--handoff-id') });
    else output = await request(base + '/coordinator/resume', {});
  } else {
    const ids = [...new Set(selectors.map(select))];
    const query = new URLSearchParams();
    ids.forEach(id => query.append('id', id));
    const result = await request('/api/projects/overview' + (ids.length ? `?${query}` : ''));
    output = action === 'current' || action === 'status' ? result[0] : result;
  }
  console.log(JSON.stringify(output, null, values.json ? 0 : 2));
}
