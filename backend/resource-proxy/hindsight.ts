import { z } from 'zod';
import { hindsightRecall } from '../../deploy/box-wrap/hindsight-http.mjs';
import type { ToolAuthorization } from '../../protocol/secret-types.js';
import { HttpError } from '../../util/errors.js';
import type { MountedToolHomes } from '../secrets/mounted-home.js';

const configPath = '.hindsight/config';
const unavailable = () => new HttpError(503, 'Hindsight 原生配置不可用');

// Accept only the two simple TOML strings written by hindsight configure.
// Never pass a raw parsing error (which may contain the file contents) through.
function parseConfig(text: string) {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const match = /^\s*(api_url|api_key)\s*=\s*"([^"\\\x00-\x20\x7f]+)"\s*$/.exec(line);
    if (!match || fields.has(match[1])) throw unavailable();
    fields.set(match[1], match[2]);
  }
  const url = URL.parse(fields.get('api_url') ?? '');
  const key = fields.get('api_key');
  if (!key || !/^[\x21-\x7e]+$/.test(key) || !url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.pathname !== '/' || /[?#]/.test(url.href)) throw unavailable();
  return { url, key };
}

const optional = z.string().nullish();
const recallResponse = z.object({ results: z.array(z.object({
  type: z.string(), text: z.string(), context: optional, document_id: optional, occurred_start: optional, occurred_end: optional,
})) });

export async function hindsightRequest(auth: ToolAuthorization, homes: Pick<MountedToolHomes, 'read'>) {
  const recall = hindsightRecall(auth.args);
  if (auth.tool !== 'hindsight' || !recall) throw new HttpError(400, '不支持此 Hindsight 查询');
  if (auth.path !== configPath || auth.execution.args.length || Object.keys(auth.execution.env).length) throw unavailable();
  const file = await homes.read(configPath, 16 * 1024);
  if (!file) throw unavailable();
  try {
    const { url, key } = parseConfig(file.toString('utf8'));
    url.pathname = '/v1/default/banks/' + encodeURIComponent(recall.bank) + '/memories/recall';
    return { url, headers: { authorization: 'Bearer ' + key }, body: JSON.stringify(recall.body),
      select: (value: unknown) => recallResponse.parse(value) };
  } finally { file.fill(0); }
}
