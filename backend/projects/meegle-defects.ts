import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ProjectDefect } from '../../protocol/defect-types.js';
import { HttpError } from '../../util/errors.js';
import type { SystemTools } from '../execution/system-tools.js';
import { readMeegle, resolveRequirement, withMeegle, type MeegleCommand } from './requirements.js';

const itemId = z.union([z.string().regex(/^\d{1,40}$/), z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String)]);
const linkPart = z.string().regex(/^[\w-]+$/u);
const relationDefinitions = z.object({ list: z.array(z.object({
  id: z.string().min(1), disabled: z.boolean(), work_item_type_key: z.string(),
  relation_details: z.array(z.object({ project_key: z.string(), work_item_type_key: z.string() })).nullable(),
})).nullable() });
const relationPage = z.object({
  list: z.array(z.object({ id: itemId, project_key: z.string().min(1), work_item_type_key: z.string() })).nullable(),
  pagination: z.object({ page_num: z.number().int().positive(), page_size: z.number().int().positive(), total: z.number().int().nonnegative() }),
});
const item = z.object({
  work_item_attribute: z.object({
    work_item_id: itemId, work_item_name: z.string().trim().min(1),
    work_item_type: z.object({ key: linkPart }),
    owned_project: z.object({ key: z.string(), simple_name: linkPart }),
    work_item_status: z.object({ name: z.string().optional(), is_end: z.boolean().optional() }).nullish(),
    is_completed: z.boolean().optional(),
  }),
  work_item_fields: z.array(z.object({ key: z.string(), value: z.unknown() })).nullish(),
});
const batch = z.object({
  results: z.array(z.object({ work_item_id: itemId, data: item })),
  errors: z.array(z.unknown()),
});
const label = z.union([z.string(), z.object({ label: z.string().optional(), name: z.string().optional() })]);
const closedStatus = /^(closed|关闭|已关闭)$/iu;

function fieldLabel(value: unknown): string | null {
  if (Array.isArray(value)) return value.map(fieldLabel).filter(Boolean).join('、') || null;
  const display = label.safeParse(value);
  if (!display.success) return null;
  return typeof display.data === 'string' ? display.data : display.data.label || display.data.name || null;
}

type Requirement = Awaited<ReturnType<typeof resolveRequirement>>;
type RelatedItem = NonNullable<z.infer<typeof relationPage>['list']>[number];
export type MeegleDefect = Omit<ProjectDefect, 'repair'> & { description?: string };

function defectKey(requirement: Requirement, projectKey: string, type: string, id: string) {
  return createHash('sha256').update(JSON.stringify([requirement.host, projectKey, type, id])).digest('hex');
}

function defectFromDetail(requirement: Requirement, candidate: RelatedItem, detail: z.infer<typeof item>): MeegleDefect {
  const attr = detail.work_item_attribute;
  const type = attr.work_item_type.key;
  if (attr.work_item_id !== candidate.id || attr.owned_project.key !== candidate.project_key || type !== candidate.work_item_type_key) {
    throw new HttpError(502, '飞书返回的缺陷与关联关系不匹配');
  }
  const field = (key: string) => detail.work_item_fields?.find(value => value.key === key)?.value;
  const statusName = attr.work_item_status?.name ?? null;
  const description = field('description');
  return {
    id: candidate.id, title: attr.work_item_name, priority: fieldLabel(field('priority')),
    owner: fieldLabel(field('current_status_operator')), status: statusName,
    closed: Boolean(attr.is_completed || attr.work_item_status?.is_end || closedStatus.test(statusName ?? '')),
    url: `https://${requirement.host}/${attr.owned_project.simple_name}/${type}/detail/${candidate.id}`,
    key: defectKey(requirement, candidate.project_key, type, candidate.id),
    ...(description == null ? {} : { description: (typeof description === 'string' ? description : JSON.stringify(description)).slice(0, 16_000) }),
  };
}

async function defectRelations(run: MeegleCommand, requirement: Requirement, defectType: string) {
  if (!requirement.itemType) throw new HttpError(502, '无法识别飞书需求的工作项类型');
  const definitions = await readMeegle(run, ['relation', 'meta-definitions', '--project-key', requirement.projectKey],
    relationDefinitions, '无法读取飞书项目工作项关联配置');
  return [...new Set((definitions.list ?? []).filter(relation => !relation.disabled && relation.relation_details?.some(target =>
    (relation.work_item_type_key === requirement.itemType && target.work_item_type_key === defectType)
    || (relation.work_item_type_key === defectType && target.work_item_type_key === requirement.itemType && target.project_key === requirement.projectKey),
  )).map(relation => relation.id))];
}

export function readMeegleDefects(url: string, tools: Pick<SystemTools, 'withTools'>, relationId?: string, defectType = 'issue', target?: string): Promise<MeegleDefect[]> {
  return withMeegle(tools, async run => {
    const requirement = await resolveRequirement(url, run);
    itemId.parse(requirement.id);
    const relations = relationId ? [relationId] : await defectRelations(run, requirement, defectType);
    const found = new Map<string, RelatedItem>();
    for (const relation of relations) {
      for (let page = 1; page <= 10; page++) {
        const result = await readMeegle(run, ['relation', 'list', '--project-key', requirement.projectKey,
          '--work-item-id', requirement.id, '--relation-id', relation, '--params', JSON.stringify({ page_num: page, page_size: 50 })],
        relationPage, '读取需求关联工作项失败，请检查飞书项目关联配置和权限');
        if (result.pagination.page_num !== page) throw new HttpError(502, '飞书返回了不一致的关联列表页码');
        for (const candidate of result.list ?? []) {
          if (candidate.work_item_type_key === defectType)
            found.set(defectKey(requirement, candidate.project_key, defectType, candidate.id), candidate);
        }
        const { page_num, page_size, total } = result.pagination;
        if (page_num * page_size >= total) break;
        if (page === 10) throw new HttpError(502, '需求关联的工作项超过当前查询上限');
      }
    }
    if (target) {
      const candidate = found.get(target);
      if (!candidate) return [];
      const detail = await readMeegle(run, ['workitem', 'get', '--project-key', candidate.project_key, '--work-item-id', candidate.id,
        '--fields', '["description","priority","current_status_operator"]'], item, '读取缺陷详情失败，请检查飞书项目权限');
      return [defectFromDetail(requirement, candidate, detail)];
    }

    const groups = new Map<string, RelatedItem[]>();
    for (const candidate of found.values()) {
      const group = groups.get(candidate.project_key) ?? [];
      group.push(candidate);
      groups.set(candidate.project_key, group);
    }
    const defects: MeegleDefect[] = [];
    for (const [projectKey, candidates] of groups) {
      for (let offset = 0; offset < candidates.length; offset += 20) {
        const chunk = candidates.slice(offset, offset + 20);
        const result = await readMeegle(run, ['workitem', '+batch-get', '--project-key', projectKey,
          '--work-item-ids', chunk.map(candidate => candidate.id).join(','), '--fields', '["priority","current_status_operator"]'],
        batch, '批量读取关联缺陷失败，请检查飞书项目权限');
        const rows = new Map(result.results.map(row => [row.work_item_id, row.data]));
        if (result.errors.length || rows.size !== chunk.length) throw new HttpError(502, '飞书未返回全部关联缺陷，请刷新后重试');
        for (const candidate of chunk) {
          const detail = rows.get(candidate.id);
          if (!detail) throw new HttpError(502, '飞书返回了不一致的关联缺陷列表');
          defects.push(defectFromDetail(requirement, candidate, detail));
        }
      }
    }
    return defects;
  });
}
