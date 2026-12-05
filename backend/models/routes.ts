import type { Hono } from 'hono';
import { HttpError } from '../../util/errors.js';
import type { ModelService } from './service.js';

export function installModelRoutes(app: Hono, service?: ModelService) {
  const requireService = () => { if (!service) throw new HttpError(503, '模型管理尚未初始化'); return service; };
  app.get('/api/models', async c => c.json(await requireService().catalog()));
  app.put('/api/models', c => c.json({ error: '模型配置已迁入 Agent 管理' }, 410));
}
