import type { Hono } from 'hono';
import { z } from 'zod';
import type { AgentModelDiscoveryRequest, AgentModelDiscoveryResponse } from '../../protocol/agent-profile-types.js';
import type { AgentModels } from '../models/agent-models.js';
import type { AgentProfiles } from './agent-profiles.js';
import { SharedFiles } from './service.js';
import { installSharedFilesRoutes } from './routes.js';
import { HttpError } from '../../util/errors.js';
import { agentHarnessInput, claudeConnectionInput, connectionInput, harnessKinds, modelCatalogInput } from './agent-harnesses.js';

const modelDiscoveryConnectionInput = claudeConnectionInput.extend({ agentId: z.string().max(36).optional() });
const modelDiscoveryInput = modelDiscoveryConnectionInput.extend({ kind: z.enum(harnessKinds) });

export function profileFiles(catalog: AgentProfiles, id: string) {
  function rejectSkillPath(path: string) {
    if (path.startsWith('skills/')) throw new HttpError(400, '请在 Skill 库查看或编辑 Skill 文件');
  }
  return {
    list: async () => catalog.files(await catalog.get(id)).list(),
    read: async (path: string) => {
      rejectSkillPath(path);
      return catalog.files(await catalog.get(id)).read(path);
    },
    write: async (path: string, content: string, expected?: string) => {
      rejectSkillPath(path);
      const profile = await catalog.edit(id, async (assets) => {
        await new SharedFiles(assets, true).write(path, content, expected);
      });
      return catalog.files(profile).read(path);
    },
    delete: async (path: string, expected: string) => {
      rejectSkillPath(path);
      await catalog.edit(id, async (assets) => {
        await new SharedFiles(assets, true).delete(path, expected);
      });
      return { ok: true };
    },
  };
}
export function installAgentRoutes(app: Hono, catalog: AgentProfiles, models?: AgentModels) {
  const label = z.string().trim().min(1).max(100),
    revision = z.string().regex(/^[a-f0-9]{64}$/);
  const skillId = z.string().min(1).max(128);
  const bindingChange = z.object({ expectedRevision: revision }).strict();
  app.get('/api/agents', async (c) => c.json((await catalog.list()).map(profile =>
    models?.centralDefaultsEnabled && !profile.release ? { ...profile, centralDefaultsEnabled: true } : profile)));
  const engine = z.object({ id: z.string(), kind: z.enum(harnessKinds) });
  app.patch('/api/agents/:id/connections/:kind', async c => {
    const { id, kind } = engine.parse(c.req.param());
    const schema = kind === 'claude-code' ? claudeConnectionInput : connectionInput;
    const input = schema.extend({ expectedRevision: revision }).parse(await c.req.json());
    return c.json(await catalog.updateConnection(id, kind, input));
  });
  app.get('/api/agents/:id/models/:kind', async c => {
    if (!models) throw new HttpError(503, 'Agent 模型服务尚未初始化');
    const { id, kind } = engine.parse(c.req.param());
    return c.json(await models.modelCatalog(await catalog.projectHarnesses(id), kind));
  });
  app.put('/api/agents/:id/models/:kind', async c => {
    if (!models) throw new HttpError(503, 'Agent 模型服务尚未初始化');
    const { id, kind } = engine.parse(c.req.param());
    const input = modelCatalogInput.extend({ expectedRevision: revision }).strict().parse(await c.req.json());
    const profile = await models.updateModels(catalog, id, kind, input);
    return c.json({ ...profile, centralDefaultsEnabled: models.centralDefaultsEnabled });
  });
  app.get('/api/agents/:id/model-defaults', async c => {
    if (!models?.centralDefaultsEnabled) throw new HttpError(409, '尚未启用集中运行时');
    return c.json(await models.centralDefaults(await catalog.projectHarnesses(c.req.param('id'))));
  });
  app.put('/api/agents/:id/model-defaults/:kind', async c => {
    if (!models?.centralDefaultsEnabled) throw new HttpError(409, '尚未启用集中运行时');
    const { id, kind } = engine.parse(c.req.param());
    const input = z.object({ expectedRevision: revision,
      model: z.string().trim().min(1).max(200).nullable() }).strict().parse(await c.req.json());
    const profile = await models.updateModels(catalog, id, kind, input);
    return c.json({ ...profile, centralDefaultsEnabled: true });
  });
  app.get('/api/agents/:id/release', async c => c.body(await catalog.releaseManifest(c.req.param('id')), 200, { 'Content-Type': 'application/json' }));
  app.post('/api/agents/discover-models', async (c) => {
    const { kind, agentId, ...connection }: AgentModelDiscoveryRequest = modelDiscoveryInput.parse(await c.req.json());
    return c.json<AgentModelDiscoveryResponse>({ models: await catalog.discoverModels(kind, connection, agentId) });
  });
  app.post('/api/agents/discover-claude-models', async (c) => {
    const { agentId, ...connection } = modelDiscoveryConnectionInput.parse(await c.req.json());
    return c.json<AgentModelDiscoveryResponse>({ models: await catalog.discoverModels('claude-code', connection, agentId) });
  });
  app.post('/api/agents', async (c) => {
    const p = z
      .object({ name: label, description: z.string().trim().max(500).default(''), copyFrom: z.string().optional(),
        coCellSkillEnabled: z.boolean().optional(), harnesses: agentHarnessInput })
      .strict()
      .parse(await c.req.json());
    return c.json(await catalog.create(p.name, p.description, p.copyFrom, p.coCellSkillEnabled, p.harnesses), 201);
  });
  app.put('/api/agents/:id/cocell-skill', async (c) => {
    const input = z.object({ coCellSkillEnabled: z.boolean(), expectedRevision: revision }).strict().parse(await c.req.json());
    return c.json(await catalog.setCoCellSkill(c.req.param('id'), input.coCellSkillEnabled, input.expectedRevision));
  });
  app.patch('/api/agents/:id', async (c) => {
    const info = z
      .object({ name: label, description: z.string().trim().max(500),
        harnesses: agentHarnessInput.optional(), expectedRevision: revision.optional() })
      .strict()
      .refine(input => !input.harnesses || input.expectedRevision, '修改运行配置需要当前 Agent revision')
      .parse(await c.req.json());
    return c.json(await catalog.update(c.req.param('id'), info));
  });
  app.post('/api/agents/:id/skill-bindings', async (c) => {
    const input = bindingChange.extend({ skillId, revision: revision.optional() }).parse(await c.req.json());
    return c.json(await catalog.bindSkill(c.req.param('id'), input));
  });
  app.put('/api/agents/:id/skill-bindings/:skillId', async (c) => {
    const { expectedRevision } = bindingChange.parse(await c.req.json());
    return c.json(await catalog.updateSkill(c.req.param('id'), skillId.parse(c.req.param('skillId')), expectedRevision));
  });
  app.delete('/api/agents/:id/skill-bindings/:skillId', async (c) => {
    const { expectedRevision } = bindingChange.parse(await c.req.json());
    return c.json(await catalog.unbindSkill(c.req.param('id'), skillId.parse(c.req.param('skillId')), expectedRevision));
  });
  app.post('/api/agents/:id/remote-skills', () => {
    throw new HttpError(410, '请在 Skill 库导入后绑定到 Agent');
  });
  app.delete('/api/agents/:id/skills/:name', () => {
    throw new HttpError(410, '请通过绑定接口移除 Agent Skill');
  });
  installSharedFilesRoutes(app, (id) => profileFiles(catalog, id), '/api/agents/:id/files');
}
