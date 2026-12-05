import type { Hono } from 'hono';
import { z } from 'zod';
import type { ImageCatalog } from './service.js';
import { HttpError, redactCredentials } from '../../util/errors.js';
import { CellboxError } from '../../packages/sandbox/src/providers/cellbox/client.js';

const auth = z.object({ username: z.string().min(1).max(1024), password: z.string().min(1).max(8192) }).strict();
const text = (max: number) => z.string().trim().min(1).max(max);
const repositorySchema = z.object({ name: text(100), category: text(100), repository: text(2048),
  registryAuthRequired: z.boolean().optional() }).strict();
const tag = text(128).regex(/^[\w][\w.-]{0,127}$/, '无效的上游 Tag');
const harnessImage = text(2048).regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/, '请输入含 SHA-256 digest 的 Harness 镜像引用');

async function requestHarness<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof CellboxError) {
      const status = error.status && [400, 403, 404, 409, 422].includes(error.status) ? error.status : 502;
      throw new HttpError(status, redactCredentials(error.message));
    }
    throw error;
  }
}

export function installImageRoutes(app: Hono, images?: ImageCatalog) {
  const requireImages = () => { if (!images) throw new HttpError(503, '镜像管理尚未初始化'); return images; };
  app.get('/api/harness-releases', async c => {
    c.header('Cache-Control', 'no-store');
    return c.json(await requestHarness(() => requireImages().listHarnessReleases()));
  });
  app.post('/api/harness-releases', async c => {
    const { image } = z.object({ image: harnessImage }).strict().parse(await c.req.json());
    return c.json(await requestHarness(() => requireImages().importHarnessRelease(image)), 202);
  });
  app.get('/api/harness-releases/imports/:id', async c => {
    c.header('Cache-Control', 'no-store');
    return c.json(await requestHarness(() => requireImages().harnessImport(c.req.param('id'))));
  });
  app.get('/api/images', async c => {
    try { return c.json(await requireImages().list()); }
    catch (error) { if (error instanceof CellboxError) throw new HttpError(502, '无法读取 Cellbox 镜像，请稍后重试'); throw error; }
  });
  app.delete('/api/images/:id', async c => {
    await requireImages().removeRepository(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/images/repositories', async c => c.json(await requireImages().addRepository(repositorySchema.parse(await c.req.json())), 201));
  app.post('/api/images/:id/tags', async c => {
    const input = z.object({ registryAuth: auth.optional(), last: tag.optional() }).strict().parse(await c.req.json());
    return c.json(await requireImages().tags(c.req.param('id'), input.registryAuth, input.last));
  });
  app.post('/api/images/:id/versions/sync', async c => {
    const input = z.object({ tag, registryAuth: auth.optional() }).strict().parse(await c.req.json());
    return c.json(await requireImages().sync(c.req.param('id'), input), 202);
  });
  app.post('/api/images/:id/versions/:versionId/retry', async c => {
    const input = z.object({ registryAuth: auth.optional() }).strict().parse(await c.req.json());
    return c.json(await requireImages().retry(c.req.param('id'), c.req.param('versionId'), input.registryAuth), 202);
  });
  app.post('/api/images/:id/versions/:versionId/default', async c => c.json(await requireImages().setDefault(c.req.param('id'), c.req.param('versionId'))));
  app.patch('/api/images/:id/versions/:versionId', async c => {
    const input = z.object({ deprecated: z.boolean() }).strict().parse(await c.req.json());
    return c.json(await requireImages().setDeprecated(c.req.param('id'), c.req.param('versionId'), input.deprecated));
  });
  app.get('/api/images/:id/versions/:versionId/usage', async c => c.json(await requireImages().usage(c.req.param('id'), c.req.param('versionId'))));
  app.delete('/api/images/:id/versions/:versionId', async c => c.json(await requireImages().removeVersion(c.req.param('id'), c.req.param('versionId')), 202));
}
