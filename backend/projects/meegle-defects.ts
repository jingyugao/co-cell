import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ProjectDefect } from '../../protocol/defect-types.js';
import { HttpError } from '../../util/errors.js';
import type { SystemTools } from '../execution/system-tools.js';
import { readMeegle, resolveRequirement, withMeegle, type MeegleCommand } from './requirements.js';

const itemId = z.union([z.string().regex(/^\d{1,40}$/), z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String)]);
const linkPart = z.string().regex(/^[\w-]+$/u);
const relatedItem = z.union([
  itemId.transform(id => ({ id, projectKey: undefined as string | undefined })),
  z.object({ work_item_id: itemId, project_key: z.string().optional() })
    .transform(item => ({ id: item.work_item_id, projectKey: item.project_key })),
]);
const items = z.array(relatedItem);
const relations = z.union([
  z.object({ work_items: items.nullable(), pagination: z.object({ has_more: z.boolean() }) }),
  z.object({ work_item_ids: items.nullable(), pagination: z.object({ has_more: z.boolean() }) })
    .transform(result => ({ work_items: result.work_item_ids, pagination: result.pagination })),
]);
const status = z.union([z.string(), z.object({ name: z.string().optional(), value: z.string().optional(), is_end: z.boolean().optional() })]);
const item = z.object({
  work_item_attribute: z.object({
    work_item_id: itemId, work_item_name: z.string().trim().min(1), work_item_type: z.union([linkPart, z.object({ key: linkPart })]),
    owned_project: z.object({ key: z.string(), simple_name: linkPart.optional() }),
    status: status.nullish(), is_completed: z.boolean().optional(),
  }),
  workitem_fields: z.array(z.object({ key: z.string().optional(), field_key: z.string().optional(), value: z.unknown() })).nullish(),
});
const label = z.union([z.string(), z.object({ label: z.string().optional(), name: z.string().optional() })]);
const closedStatus = /^(closed|关闭|已关闭)$/iu;

function fieldLabel(value: unknown): string | null {
  if (Array.isArray(value)) {
    const labels = value.map(entry => fieldLabel(entry)).filter(Boolean);
    return labels.join('、') || null;
  }
  const display = label.safeParse(value);
  if (!display.success) return null;
  return typeof display.data === 'string' ? display.data : display.data.label || display.data.name || null;
}

type Requirement = Awaited<ReturnType<typeof resolveRequirement>>;
export type MeegleDefect = Omit<ProjectDefect, 'repair'> & { description?: string };

function defectKey(requirement: Requirement, projectKey: string, type: string, id: string) {
  return createHash('sha256').update(JSON.stringify([requirement.host, projectKey, type, id])).digest('hex');
}

async function readItem(run: MeegleCommand, requirement: Requirement, candidate: { id: string; projectKey?: string },
  fields: string[], defectType: string): Promise<MeegleDefect | null> {
  const projectKey = candidate.projectKey ?? requirement.projectKey;
  const detail = await readMeegle(run, ['workitem', 'get', '--project-key', projectKey, '--work-item-id', candidate.id,
    '--fields', JSON.stringify(fields)], item, '读取关联工作项失败，请检查飞书项目权限和工具版本');
  const attr = detail.work_item_attribute;
  if (attr.work_item_id !== candidate.id || attr.owned_project.key !== projectKey) throw new HttpError(502, '飞书返回的工作项与关联关系不匹配');
  const type = typeof attr.work_item_type === 'string' ? attr.work_item_type : attr.work_item_type.key;
  if (type !== defectType) return null;
  const simpleName = attr.owned_project.simple_name ?? (projectKey === requirement.projectKey ? requirement.simpleName : undefined);
  if (!simpleName || !linkPart.safeParse(simpleName).success) throw new HttpError(502, '飞书未返回关联工作项的空间路径');
  const field = (key: string) => detail.workitem_fields?.find(value => (value.key ?? value.field_key) === key)?.value;
  const statusName = typeof attr.status === 'string' ? attr.status : attr.status?.name || attr.status?.value || null;
  const description = field('description');
  return {
    id: candidate.id, title: attr.work_item_name, priority: fieldLabel(field('priority')),
    owner: fieldLabel(field('current_status_operator')), status: statusName,
    closed: Boolean(attr.is_completed || (typeof attr.status === 'object' && attr.status?.is_end) || closedStatus.test(statusName ?? '')),
    url: `https://${requirement.host}/${simpleName}/${type}/detail/${candidate.id}`,
    key: defectKey(requirement, projectKey, type, candidate.id),
    ...(description == null ? {} : { description: (typeof description === 'string' ? description : JSON.stringify(description)).slice(0, 16_000) }),
  };
}

export function readMeegleDefects(url: string, tools: Pick<SystemTools, 'withTools'>, relationId?: string, defectType = 'issue', target?: string): Promise<MeegleDefect[]> {
  return withMeegle(tools, async run => {
    const requirement = await resolveRequirement(url, run);
    itemId.parse(requirement.id);
    const found = new Map<string, z.infer<typeof relatedItem>>();
    for (let page = 1; page <= 10; page++) {
      const result = await readMeegle(run, ['relation', 'list', '--project-key', requirement.projectKey, '--work-item-id', requirement.id,
        ...(relationId ? ['--relation-id', relationId] : []), '--params', JSON.stringify({ page_num: page, page_size: 50 })],
      relations, '读取需求关联工作项失败，请检查飞书项目关联配置和权限');
      for (const candidate of result.work_items ?? []) found.set(JSON.stringify([candidate.projectKey ?? requirement.projectKey, candidate.id]), candidate);
      if (!result.pagination.has_more) break;
      if (page === 10) throw new HttpError(502, '需求关联的工作项超过当前查询上限');
    }
    const candidates = [...found.values()];
    if (target) {
      const candidate = candidates.find(value => defectKey(requirement, value.projectKey ?? requirement.projectKey, defectType, value.id) === target);
      const defect = candidate && await readItem(run, requirement, candidate, ['description'], defectType);
      return defect ? [defect] : [];
    }
    const result: MeegleDefect[] = [];
    for (let offset = 0; offset < candidates.length; offset += 4) {
      const rows = await Promise.all(candidates.slice(offset, offset + 4).map(candidate => readItem(run, requirement, candidate,
        ['priority', 'current_status_operator'], defectType)));
      for (const row of rows) if (row) result.push(row);
    }
    return result;
  });
}
