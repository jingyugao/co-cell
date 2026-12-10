import { gzipSync } from 'node:zlib';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { signedOssRequest } from '../archives/oss-download.js';
import type { AssetFile } from './github-skill.js';

export function agentOssPublisher() {
  const bucket = process.env.COCELL_AGENT_OSS_BUCKET;
  if (!bucket) return;
  const endpoint = process.env.OSS_ENDPOINT,
    key = process.env.OSS_ACCESS_KEY,
    secret = process.env.OSS_SECRET_KEY;
  if (!endpoint || !key || !secret || !/^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucket))
    throw Error('Agent OSS 发布配置不完整');
  return async (revision: string, files: AssetFile[]) => {
    const body = gzipSync(
      JSON.stringify({
        version: 1,
        revision,
        files: files.map((f) => ({ path: f.path, executable: f.executable, data: f.bytes.toString('base64') })),
      }),
    );
    const response = await signedOssRequest(
      'PUT',
      bucket,
      'agents/versions/' + revision + '.json.gz',
      process.env.OSS_REGION || 'us-east-1',
      endpoint,
      key,
      secret,
      body,
    );
    await response.body?.cancel();
    if (!response.ok) throw Error('Agent 配置发布到 OSS 失败，HTTP ' + response.status);
  };
}

export type AgentReleasePublisher = (input: {
  revision: string; manifest: string; harnessRevision: string; bundle: string;
}) => Promise<void>;

export function agentReleaseOssPublisher(config?: {
  bucket: string; region: string; endpoint: string; accessKey: string; secretKey: string;
}): AgentReleasePublisher | undefined {
  if (!config) return;
  const put = async (key: string, data: Parameters<typeof signedOssRequest>[7]) => {
    try {
      const response = await signedOssRequest('PUT', config.bucket, key, config.region, config.endpoint,
        config.accessKey, config.secretKey, data, AbortSignal.timeout(180_000));
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* Transport errors can contain credentials or URLs. */ }
    throw new Error('Agent Release 发布到 OSS 失败');
  };
  return async ({ revision, manifest, harnessRevision, bundle }) => {
    const handle = await open(bundle, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await handle.stat();
      if (!info.isFile() || !info.size || (info.mode & 0o022)) throw new Error('Agent Release 归档无效');
      const stream = handle.readableWebStream() as ReadableStream<Uint8Array>;
      await put('agents/releases/harness/' + harnessRevision + '.tar.gz',
        { stream, size: info.size, sha256: harnessRevision });
    } finally { await handle.close(); }
    await put('agents/releases/' + revision + '.json', Buffer.from(manifest));
  };
}
