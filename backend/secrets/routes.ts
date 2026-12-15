import { getConnInfo } from '@hono/node-server/conninfo';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { SecretService } from './service.js';
import { toolCredentialBootstrap } from '../../protocol/tool-credential-bootstrap.mjs';
import { TOOL_NAME_PATTERN } from '../../util/tool-secrets.js';
import { HttpError } from '../../util/errors.js';
import { RESOURCE_NAME } from '../../protocol/api-resource-types.js';
import { managedTool } from '../tools/managed.js';
import type { RoleCatalog } from '../../protocol/secret-types.js';
const id = z.string().uuid();
const tool = z.string().trim().regex(TOOL_NAME_PATTERN);
export function installSecretRoutes(app: Hono, secrets: SecretService, projectExists: (id: string) => boolean,
  resourceNames?: () => Promise<string[]>) {
  const project = (value: string) => { id.parse(value); if (!projectExists(value)) throw new HttpError(404, '项目不存在'); return value; };
  const permission = z.object({ tool, enabled: z.boolean(), credentials: z.array(z.string().min(1).max(256)).max(256).optional() }).strict();
  const roleInput = z.object({ name: z.string().trim().min(1).max(100), permissions: z.array(permission).max(256),
    apiResources: z.array(z.string().regex(RESOURCE_NAME)).max(2048).optional() }).strict();
  const roleUpdate = roleInput.extend({ expectedUpdatedAt: z.string().max(30).optional() });
  const withResources = async (roles: RoleCatalog) => {
    if (!resourceNames) return roles;
    const [availableApiResources, tools] = await Promise.all([resourceNames(), secrets.tools.list()]);
    const httpTools = tools.filter(tool => tool.credentialMode === 'http').map(({ name, enabled }) => ({ name, enabled }));
    const managedTools = tools.filter(managedTool).map(({ name, enabled }) => ({ name, enabled }));
    const nativeTools = tools.filter(tool => tool.credentialMode !== 'http' && !managedTool(tool))
      .map(({ name, enabled }) => ({ name, enabled }));
    return { ...roles, availableApiResources, httpTools, managedTools, nativeTools };
  };
  const assignment = z.object({ roleId: id.nullable() }).strict();
  app.get('/api/tool-roles', async c => c.json(await withResources(await secrets.roles.catalog())));
  app.get('/api/tools', async c => c.json(await secrets.toolCatalog()));
  app.post('/api/tool-roles', async c => c.json(await secrets.roles.save(roleInput.parse(await c.req.json())), 201));
  app.put('/api/tool-roles/default', async c => c.json(await withResources(await secrets.roles.setDefault(z.object({ roleId: id }).strict().parse(await c.req.json()).roleId))));
  app.put('/api/tool-roles/:id', async c => c.json(await secrets.roles.save(roleUpdate.parse(await c.req.json()), id.parse(c.req.param('id')))));
  app.delete('/api/tool-roles/:id', async c => c.json(await secrets.roles.delete(id.parse(c.req.param('id')))));
  app.get('/api/projects/:id/tool-role', async c => c.json(await secrets.roles.state(project(c.req.param('id')))));
  app.put('/api/projects/:id/tool-role', async c => c.json(await secrets.roles.assign(project(c.req.param('id')), assignment.parse(await c.req.json()).roleId)));
  const boxId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,54}$/);
  app.post('/api/tool-runtime/catalog', async c => {
    const input = z.object({ boxId }).strict().parse(await c.req.json());
    const token = c.req.header('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
    return c.json(await secrets.runtimeToolCatalog(input.boxId, token));
  });
  app.post(toolCredentialBootstrap.path, async c => {
    c.header('Cache-Control', 'no-store');
    const input = z.object({
      boxId, files: z.array(z.enum(toolCredentialBootstrap.files)).min(1).max(toolCredentialBootstrap.files.length).optional(),
    }).strict().parse(await c.req.json());
    const token = c.req.header('authorization')?.match(/^Bearer ([a-f0-9]{64})$/)?.[1] ?? '';
    return c.json(await secrets.bootstrapCredentials(input.boxId, token, input.files));
  });
  app.post('/api/tool-runtime/authorize', async c => {
    const input = z.object({ boxId, tool, args: z.array(z.string().max(8192)).max(32) }).strict().parse(await c.req.json());
    return c.json(await secrets.authorize(input.boxId, input.tool, input.args, c.env ? getConnInfo(c).remote.address : undefined));
  });
}
