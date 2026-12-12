import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { connectorV1 as v1, nativeConversationDiscovery, nativeConversationImportBatch, registerHostRequest, registerWorkspaceRequest,
  type NativeConversationImportResult } from '../../protocol/runtime-connector.js';
import type { SessionManager } from '../sessions/manager.js';
import { HttpError } from '../../util/errors.js';
import { ConnectorError } from './store.js';
import { type HostGateway, runtimeBearer } from './gateway.js';

export function installHostRuntimeRoutes(app: Hono, gateway: HostGateway, manager: Pick<SessionManager, 'observeRegisteredProject' | 'discoverRegisteredConversations' | 'importRegisteredConversation'>) {
  app.use('/api/connector/v1/*', bodyLimit({ maxSize: 24 * 1024, onError: c => c.json({ error: '请求过大' }, 413) }));
  app.post(v1.pairingCodes, async c => c.json(await gateway.store.issueCode(), 201));
  app.get('/api/runtimes', async c => c.json(await gateway.store.list()));
  app.delete('/api/runtimes/:id/credential', async c => {
    await gateway.revoke(z.uuid().parse(c.req.param('id')));
    return c.body(null, 204);
  });
  app.post(v1.register, async c => {
    const body = registerHostRequest.parse(await c.req.json());
    const identity = await gateway.store.register(body.code, body.name);
    gateway.audit('runtime.registered', { runtimeId: identity.runtimeId });
    return c.json(identity, 201);
  });
  app.post(v1.workspaces, async c => {
    const body = registerWorkspaceRequest.parse(await c.req.json());
    const grant = await gateway.store.registerWorkspace(runtimeBearer(c.req.header('authorization')), body.path, body.name);
    await manager.observeRegisteredProject(grant.projectId);
    gateway.audit('runtime.workspace_registered', { runtimeId: grant.runtimeId, projectId: grant.projectId });
    // Older v1 clients validate the receipt with a strict schema.
    return c.json(body.runtimeType === 'wsl' ? { ...grant, runtimeType: body.runtimeType } : grant);
  });
  app.get('/api/projects/:id/native-conversations', async c => {
    const id = z.uuid().parse(c.req.param('id'));
    const { agentKind, cursor } = nativeConversationDiscovery.parse(c.req.query());
    return c.json(await manager.discoverRegisteredConversations(id, agentKind, cursor, c.req.raw.signal));
  });
  app.post('/api/projects/:id/native-conversations/batch', async c => {
    const id = z.uuid().parse(c.req.param('id'));
    const { conversations } = nativeConversationImportBatch.parse(await c.req.json());
    const results: NativeConversationImportResult[] = [];
    for (const { agentKind, sourceNativeId, requestId, title } of conversations) {
      try { results.push({ requestId, ...await manager.importRegisteredConversation(id, agentKind, sourceNativeId, requestId, title) }); }
      catch (error) {
        results.push({ requestId, error: error instanceof HttpError ? error.message : '暂时无法完成导入，请用同一请求重试',
          ...(error instanceof ConnectorError && { code: error.code }) });
      }
    }
    return c.json({ results }, 201);
  });
}
