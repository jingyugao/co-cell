import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { z } from 'zod';

const target = z.strictObject({
  boxId: z.string().regex(/^[a-z0-9]([-a-z0-9]{0,53}[a-z0-9])?$/),
  cwd: z.string().min(1).max(4096).refine(path => posix.isAbsolute(path) && posix.resolve(path) === path && !path.includes('\0')),
  execServerPort: z.number().int().min(1).max(65535).refine(value => value !== 40000).default(39001),
  authBearerToken: z.string().regex(/^[!-~]{1,4096}$/).optional(),
});
const config = z.strictObject({
  cellboxUrl: z.string().transform((value, ctx) => {
    const url = URL.parse(value);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
      ctx.addIssue({ code: 'custom', message: 'Invalid Cellbox URL' });
      return z.NEVER;
    }
    return url.href.replace(/\/+$/, '');
  }),
  projects: z.record(z.uuid(), target),
}).refine(({ cellboxUrl, projects }) => {
  const boxes = Object.values(projects);
  const url = new URL(cellboxUrl);
  if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    boxes.some(box => box.authBearerToken)) return false;
  return boxes.length > 0 && new Set(boxes.map(box => box.boxId)).size === boxes.length;
});

export type RemoteBoxes = z.infer<typeof config>;

// Both the WebSocket and REST endpoints use the server's default client namespace.
export function remoteTarget(remote: RemoteBoxes, projectId: string) {
  const box = remote.projects[projectId];
  if (!box) return;
  const { boxId, cwd, execServerPort, authBearerToken } = box;
  const url = new URL(remote.cellboxUrl + '/v1/boxes/' + boxId + '/services/' + execServerPort + '/');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return { boxId, cwd, execServerUrl: url.href, authBearerToken };
}

export async function readRemoteBoxes(home: string): Promise<RemoteBoxes | undefined> {
  const file = await open(join(home, 'remote-boxes.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!file) {
    // The private execution directory persists after the first remote start.
    // A missing config must never turn its grants back into local shell access.
    const remote = await lstat(join(home, 'execution', 'remote')).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (remote) throw new Error('远程 Connector 缺少 remote-boxes.json，禁止切换到本机执行');
    return;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) || info.size > 1024 * 1024)
      throw new Error('remote-boxes.json 必须为当前用户私有文件，权限 0600，最多 1 MiB');
    try { return config.parse(JSON.parse(await file.readFile('utf8'))); }
    catch { throw new Error('remote-boxes.json 配置无效，须使用默认客户端命名空间，各项目绑定不同 Box'); }
  } finally { await file.close(); }
}
