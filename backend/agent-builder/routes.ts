import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { AgentBuilder, draftInput } from './service.js';
import { builtinPaths, draftFilesInput, readBuiltin } from './drafts.js';

export function installAgentBuilderRoutes(app: Hono, builder: AgentBuilder) {
  const root = '/api/agent-builder';
  const version = z.object({ expectedVersion: z.uuid() }).strict();
  const files = z.object({ files: draftFilesInput }).strict();
  const limit = bodyLimit({ maxSize: 11 * 1024 * 1024, onError: c => c.json({ error: '草稿请求过大' }, 413) });
  app.get(root + '/builtin', c => c.json({ paths: builtinPaths }));
  app.get(root + '/builtin/content', async c => c.json(await readBuiltin(c.req.query('path') ?? '')));
  app.get(root + '/options', async c => c.json(await builder.options()));
  app.get(root + '/drafts', async c => c.json(await builder.drafts()));
  app.get(root + '/drafts/:id', async c => c.json(await builder.draft(z.uuid().parse(c.req.param('id')))));
  app.post(root + '/drafts', limit, async c => {
    const input = z.union([files, draftInput]).parse(await c.req.json());
    const draft = 'agentfile' in input ? await builder.save(input) : await builder.saveFiles(input.files);
    return c.json(draft, 201);
  });
  app.post(root + '/drafts/import-profile/:id', async c => c.json(await builder.importProfile(c.req.param('id') ?? ''), 201));
  app.put(root + '/drafts/:id', limit, async c => {
    const input = z.union([files.extend(version.shape), draftInput.extend(version.shape)]).parse(await c.req.json());
    const { expectedVersion, ...fields } = input;
    const id = z.uuid().parse(c.req.param('id'));
    return c.json('agentfile' in fields ? await builder.save(fields, id, expectedVersion) : await builder.saveFiles(fields.files, id, expectedVersion));
  });
  app.post(root + '/drafts/:id/builds', async c => {
    const { expectedVersion } = version.parse(await c.req.json());
    return c.json(await builder.build(z.uuid().parse(c.req.param('id')), expectedVersion, c.req.header('Idempotency-Key')), 202);
  });
  app.get(root + '/drafts/:id/builds', async c => c.json(await builder.builds(z.uuid().parse(c.req.param('id')))));
  app.get(root + '/builds/:id', async c => c.json(await builder.getBuild(z.uuid().parse(c.req.param('id')))));
  app.post(root + '/builds/:id/cancel', async c => c.json(await builder.cancelBuild(z.uuid().parse(c.req.param('id')))));
}
