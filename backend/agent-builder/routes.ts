import type { Hono } from 'hono';
import { z } from 'zod';
import { AgentBuilder, draftInput } from './service.js';

export function installAgentBuilderRoutes(app: Hono, builder: AgentBuilder) {
  const root = '/api/agent-builder';
  const version = z.object({ expectedVersion: z.uuid() }).strict();
  app.get(root + '/options', async c => c.json(await builder.options()));
  app.get(root + '/drafts', async c => c.json(await builder.drafts()));
  app.post(root + '/drafts', async c => c.json(await builder.save(draftInput.parse(await c.req.json())), 201));
  app.put(root + '/drafts/:id', async c => {
    const { expectedVersion, ...input } = draftInput.extend(version.shape).parse(await c.req.json());
    return c.json(await builder.save(input, z.uuid().parse(c.req.param('id')), expectedVersion));
  });
  app.post(root + '/drafts/:id/builds', async c => {
    const { expectedVersion } = version.parse(await c.req.json());
    return c.json(await builder.build(z.uuid().parse(c.req.param('id')), expectedVersion, c.req.header('Idempotency-Key')), 202);
  });
  app.get(root + '/drafts/:id/builds', async c => c.json(await builder.builds(z.uuid().parse(c.req.param('id')))));
  app.get(root + '/builds/:id', async c => c.json(await builder.getBuild(z.uuid().parse(c.req.param('id')))));
}
