import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillImportUpload, SkillSummary, SkillZipImportRequest } from '../../protocol/skill-types.js';
import { HttpError } from '../../util/errors.js';
import { signedOssRequest } from '../archives/oss-download.js';
import { MemoryCoordinator, type SharedCoordinator } from '../infra/storage/coordination.js';
import { maxBytes } from '../shared-files/github-skill.js';
import type { SkillCatalog } from './catalog.js';
import { readSkillZip } from './zip.js';

type OssConfig = { bucket: string; region: string; endpoint: string; accessKey: string; secretKey: string };
type ImportParams = Omit<SkillZipImportRequest, 'importId'>;
type Receipt = { sha256: string; params?: ImportParams; result?: SkillSummary };
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const importLock = (id: string) => `skill-imports:${id}`;

export function skillImportOssConfig(env = process.env): OssConfig | undefined {
  const { COCELL_AGENT_OSS_BUCKET: bucket, OSS_ENDPOINT: endpoint,
    OSS_ACCESS_KEY: accessKey, OSS_SECRET_KEY: secretKey } = env;
  const region = env.OSS_REGION || 'us-east-1';
  if (bucket && /^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucket) && /^[a-z0-9][a-z0-9-]{0,31}$/.test(region) &&
      endpoint && accessKey && secretKey) {
    return { bucket, region, endpoint, accessKey, secretKey };
  }
}

export class SkillImports {
  private readonly receipts: string;
  private readonly coordinator: SharedCoordinator;
  private readonly oss?: OssConfig;

  constructor(shared: string, private readonly catalog: SkillCatalog, options: { coordinator?: SharedCoordinator; oss?: OssConfig } = {}) {
    this.receipts = join(shared, 'skills/imports');
    this.coordinator = options.coordinator ?? new MemoryCoordinator();
    this.oss = options.oss;
  }

  private receiptPath(id: string) {
    return join(this.receipts, id + '.json');
  }

  private async readReceipt(id: string): Promise<Receipt> {
    try {
      return JSON.parse(await readFile(this.receiptPath(id), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Skill ZIP 上传记录不存在');
      throw error;
    }
  }

  private async writeReceipt(id: string, receipt: Receipt) {
    await mkdir(this.receipts, { recursive: true });
    const path = this.receiptPath(id);
    const staged = path + '.' + randomUUID();
    try {
      await writeFile(staged, JSON.stringify(receipt), { flag: 'wx' });
      await this.coordinator.run(importLock(id), () => rename(staged, path));
    } finally {
      await rm(staged, { force: true });
    }
  }

  private async request(method: 'PUT' | 'GET' | 'DELETE', id: string, signal: AbortSignal, body?: Buffer) {
    if (!this.oss) throw new HttpError(503, '未配置 Skill ZIP 临时 OSS 存储');
    const { bucket, region, endpoint, accessKey, secretKey } = this.oss;
    try {
      return await signedOssRequest(method, bucket, `skill-imports/${id}.zip`, region, endpoint, accessKey, secretKey, body, signal);
    } catch {
      if (signal.aborted) throw new HttpError(504, 'Skill ZIP OSS 请求超时');
      throw new HttpError(502, '无法访问 Skill ZIP 临时 OSS 存储');
    }
  }

  async upload(bytes: Buffer): Promise<SkillImportUpload> {
    if (bytes.length === 0) throw new HttpError(400, 'Skill ZIP 文件为空');
    if (bytes.length > maxBytes) throw new HttpError(413, 'Skill ZIP 最大 16 MiB');
    const importId = randomUUID();
    const digest = sha256(bytes);
    const response = await this.request('PUT', importId, AbortSignal.timeout(30_000), bytes);
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new HttpError(502, `Skill ZIP 上传失败，OSS 返回 HTTP ${response.status}`);
    await this.writeReceipt(importId, { sha256: digest });
    return { importId, sha256: digest };
  }

  private async download(id: string, signal: AbortSignal) {
    const response = await this.request('GET', id, signal);
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404 || response.status === 410) throw new HttpError(404, 'Skill ZIP 已过期或不存在，请重新上传');
      throw new HttpError(502, `Skill ZIP 下载失败，OSS 返回 HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) throw new HttpError(413, 'Skill ZIP 最大 16 MiB');
        chunks.push(value);
      }
    } catch (error) {
      if (signal.aborted || error instanceof HttpError) throw error;
      throw new HttpError(502, '读取 Skill ZIP 时 OSS 连接中断');
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks, size);
  }

  async complete({ importId, name, description, skillId, expectedRevision }: SkillZipImportRequest): Promise<SkillSummary> {
    const params = { name, description, skillId, expectedRevision };
    const signal = AbortSignal.timeout(60_000);
    const key = importLock(importId);
    const { result, cleanup } = await this.coordinator.run(key, async () => {
      const receipt = await this.readReceipt(importId);
      const bound = receipt.params;
      if (bound && (bound.name !== name || bound.description !== description ||
        bound.skillId !== skillId || bound.expectedRevision !== expectedRevision)) {
        throw new HttpError(409, 'Skill ZIP 已绑定不同的导入参数');
      }
      if (receipt.result) return { result: receipt.result, cleanup: false };

      const bytes = await this.download(importId, signal);
      if (sha256(bytes) !== receipt.sha256) throw new HttpError(422, 'Skill ZIP 校验失败，请重新上传');
      const files = await readSkillZip(bytes, signal);
      // Bind the parameters before catalog publication so a retry can finish the same operation.
      if (!bound) await this.writeReceipt(importId, { sha256: receipt.sha256, params });
      signal.throwIfAborted();
      const result = await this.coordinator.run(key, () => skillId !== undefined
        ? this.catalog.replaceLocalPackage(skillId, { name, description, files, expectedRevision })
        : this.catalog.registerPackage({ id: importId, name, description, files, source: { kind: 'local' } }, { deduplicate: false }));
      await this.writeReceipt(importId, { sha256: receipt.sha256, params, result });
      return { result, cleanup: true };
    }).catch(error => {
      if (signal.aborted) throw new HttpError(504, 'Skill ZIP 导入超时');
      throw error;
    });

    if (cleanup) {
      try {
        const response = await this.request('DELETE', importId, signal);
        await response.body?.cancel().catch(() => {});
        if (!response.ok && response.status !== 404) throw new Error(`HTTP ${response.status}`);
      } catch (error) {
        console.warn('Skill ZIP temporary object cleanup failed', { importId, error: (error as Error).message });
      }
    }
    return result;
  }
}
