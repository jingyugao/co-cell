import { toolCredentialBootstrap } from '../../protocol/tool-credential-bootstrap.mjs';
import { HttpError } from '../../util/errors.js';
import type { MountedToolHomes } from './mounted-home.js';

export const gitlabHost = 'lab.yuebai.site';

// Recognize only the literal debug HOME helper. Never run shell commands or follow includes.
function gitlabCredential(config: string) {
  const prefix = String.raw`"!f() { if [ \"$1\" = get ]; then printf '%s\\n' `;
  const suffix = '; fi; }; f"';
  let scoped = false;
  let credential: string | undefined;
  for (const raw of config.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) scoped = line === `[credential "https://${gitlabHost}"]`;
    if (!scoped || !/^helper\s*=/.test(line)) continue;
    const helper = line.slice(line.indexOf('=') + 1).trim();
    credential = undefined;
    if (!helper.startsWith(prefix) || !helper.endsWith(suffix)) continue;
    const fields = helper.slice(prefix.length, -suffix.length);
    const match = /^'username=([^'\\"\x00-\x1f]+)' 'password=([^'\\"\x00-\x1f]+)'$/.exec(fields);
    credential = match ? `https://${encodeURIComponent(match[1])}:${encodeURIComponent(match[2])}@${gitlabHost}\n` : undefined;
  }
  return credential;
}

export async function bootstrapGitCredentials(homes: MountedToolHomes) {
  const limit = toolCredentialBootstrap.maxFileBytes;
  const store = await homes.read('.git-credentials', limit);
  const existing = store?.toString() ?? '';
  if (existing.split('\n').some(line => {
    try {
      const url = new URL(line);
      return url.protocol === 'https:' && url.host === gitlabHost && url.pathname === '/' && url.password;
    } catch { return false; }
  })) return store;
  const config = await homes.read('.gitconfig', limit);
  const entry = config && gitlabCredential(config.toString());
  if (!entry) return store;
  const separator = existing && !existing.endsWith('\n') ? '\n' : '';
  const merged = store ? Buffer.concat([store, Buffer.from(separator + entry)]) : Buffer.from(entry);
  if (merged.length > limit) throw new HttpError(503, '原生凭据文件不可用');
  return merged;
}
