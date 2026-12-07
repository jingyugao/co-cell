import type { Hono } from 'hono';
import { z } from 'zod';
import type { SkillZipImportRequest } from '../../protocol/skill-types.js';
import { HttpError } from '../../util/errors.js';
import { maxBytes, skillName } from '../shared-files/github-skill.js';
import { skillPathLimit, skillRevision, skillTextEditLimit, type SkillCatalog } from './catalog.js';
import type { SkillImports } from './imports.js';

const name = z.string().regex(skillName);
const revision = z.string().regex(skillRevision);
const path = z.string().min(1).max(skillPathLimit);
const content = z.string().max(skillTextEditLimit);
const local = z.object({ name, description: z.string().max(500), content }).strict();
const textFile = z.object({ path, expectedRevision: revision }).strict();
const ref = z.string().max(255);
const github = z.object({ name, repository: z.string().max(300), directory: z.string().max(1024), ref }).strict();
const zipImport = z.object({
  importId: z.uuid().toLowerCase(), name: z.string().trim().pipe(name), description: z.string().max(500).trim(),
}).strict();
const zipRequest = z.union([zipImport, zipImport.extend({
  skillId: z.string().min(1).max(128), expectedRevision: revision,
})]);

export type SkillUsageGuard = (id: string) => boolean | Promise<boolean>;
export const skillZipUploadPath = '/api/skill-imports';
export const skillZipUploadBodyLimit = maxBytes + 64 * 1024;

export function installSkillRoutes(app: Hono, catalog: SkillCatalog, usedBy: SkillUsageGuard, imports?: SkillImports) {
  const base = '/api/skills';
  app.get(base, async c => c.json(await catalog.list()));
  if (imports) {
    app.post(skillZipUploadPath, async c => {
      if (c.req.header('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'multipart/form-data') {
        throw new HttpError(400, '请使用 multipart/form-data 上传 Skill ZIP');
      }
      const form = await c.req.formData().catch(() => {
        throw new HttpError(400, 'Skill ZIP 上传表单无效');
      });
      const file = form.get('file');
      if (!(file instanceof File) || [...form.keys()].length !== 1) throw new HttpError(400, '请上传一个 Skill ZIP 文件');
      if (file.size > maxBytes) throw new HttpError(413, 'Skill ZIP 最大 16 MiB');
      return c.json(await imports.upload(Buffer.from(await file.arrayBuffer())), 201);
    });
    app.post(`${base}/import-zip`, async c => {
      const input: SkillZipImportRequest = zipRequest.parse(await c.req.json());
      return c.json(await imports.complete(input), input.skillId === undefined ? 201 : 200);
    });
  }
  app.post(base, async c => c.json(await catalog.create(local.extend({ id: z.string().optional() }).parse(await c.req.json())), 201));
  app.post(`${base}/github`, async c => c.json(await catalog.importGithub(github.parse(await c.req.json())), 201));
  app.get(`${base}/:id`, async c => c.json(await catalog.get(c.req.param('id'), revision.optional().parse(c.req.query('revision')))));
  app.patch(`${base}/:id`, async c => {
    const input = local.extend({ expectedRevision: revision }).parse(await c.req.json());
    return c.json(await catalog.update(c.req.param('id'), input));
  });
  app.get(`${base}/:id/files/content`, async c => {
    return c.json(await catalog.read(c.req.param('id'), path.parse(c.req.query('path')), revision.optional().parse(c.req.query('revision'))));
  });
  app.put(`${base}/:id/files`, async c => {
    const input = textFile.extend({ content }).parse(await c.req.json());
    return c.json(await catalog.writeFile(c.req.param('id'), input));
  });
  app.delete(`${base}/:id/files`, async c => {
    return c.json(await catalog.deleteFile(c.req.param('id'), textFile.parse(await c.req.json())));
  });
  app.put(`${base}/:id/github`, async c => {
    const input = z.object({ ref, expectedRevision: revision }).strict().parse(await c.req.json());
    return c.json(await catalog.updateGithub(c.req.param('id'), input));
  });
  app.delete(`${base}/:id`, async c => {
    const id = c.req.param('id');
    const { expectedRevision } = z.object({ expectedRevision: revision }).strict().parse(await c.req.json());
    await catalog.lock(id, async () => {
      if (await usedBy(id)) throw new HttpError(409, 'Skill 正被 Agent 使用');
      await catalog.delete(id, expectedRevision);
    });
    return c.json({ ok: true });
  });
}
