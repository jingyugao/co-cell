import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DefectOperator, ProjectDefect } from '../../protocol/defect-types.js';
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
  list: z.array(z.object({
    id: itemId, name: z.string().trim().min(1), project_key: z.string().min(1), work_item_type_key: linkPart,
  })).nullable(),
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
const spaces = z.object({
  projects: z.array(z.object({ project_key: z.string(), simple_name: linkPart })),
  pagination: z.object({ has_more: z.boolean() }).optional(),
});
const operatorQuery = z.object({
  data: z.record(z.string(), z.array(z.object({ moql_field_list: z.array(z.object({
    key: z.string(), value: z.object({
      long_value: itemId.optional(),
      user_value_list: z.array(z.object({
        user_key: z.string().min(1), name_cn: z.string().nullish(), name_en: z.string().nullish(),
      })).nullish(),
    }).nullish(),
  })) }))),
});
const closedStatus = /^(closed|关闭|已关闭)$/iu;

type Requirement = Awaited<ReturnType<typeof resolveRequirement>>;
type RelatedItem = NonNullable<z.infer<typeof relationPage>['list']>[number];
type ListedDefect = Omit<ProjectDefect, 'repair'>;
export type MeegleDefect = ListedDefect & { closed?: boolean; description?: string };

function defectKey(requirement: Requirement, projectKey: string, type: string, id: string) {
  return createHash('sha256').update(JSON.stringify([requirement.host, projectKey, type, id])).digest('hex');
}

function defectReference(requirement: Requirement, candidate: RelatedItem, space: string): ListedDefect {
  const { id, name, project_key: projectKey, work_item_type_key: type } = candidate;
  return {
    id, title: name,
    url: `https://${requirement.host}/${space}/${type}/detail/${id}`,
    key: defectKey(requirement, projectKey, type, id),
  };
}

function defectFromDetail(requirement: Requirement, candidate: RelatedItem, detail: z.infer<typeof item>): MeegleDefect {
  const attr = detail.work_item_attribute;
  const type = attr.work_item_type.key;
  if (attr.work_item_id !== candidate.id || attr.owned_project.key !== candidate.project_key || type !== candidate.work_item_type_key) {
    throw new HttpError(502, '飞书返回的缺陷与关联关系不匹配');
  }
  const description = detail.work_item_fields?.find(value => value.key === 'description')?.value;
  return {
    ...defectReference(requirement, candidate, attr.owned_project.simple_name),
    title: attr.work_item_name,
    closed: Boolean(attr.is_completed || attr.work_item_status?.is_end || closedStatus.test(attr.work_item_status?.name ?? '')),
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

async function readDefectOperators(run: MeegleCommand, candidates: Iterable<RelatedItem>, defectType: string) {
  const groups = new Map<string, string[]>();
  for (const candidate of candidates) {
    const ids = groups.get(candidate.project_key) ?? [];
    ids.push(candidate.id);
    groups.set(candidate.project_key, ids);
  }

  const operators = new Map<string, Map<string, DefectOperator[]>>();
  for (const [projectKey, ids] of groups) {
    if (!linkPart.safeParse(projectKey).success || !linkPart.safeParse(defectType).success) {
      throw new HttpError(502, '飞书返回的空间或缺陷类型无法用于筛选');
    }
    const byId = new Map<string, DefectOperator[]>();
    operators.set(projectKey, byId);
    // MQL returns at most 50 rows per page. Each chunk queries exact IDs.
    for (let offset = 0; offset < ids.length; offset += 50) {
      const chunk = ids.slice(offset, offset + 50);
      const mql = `SELECT work_item_id, current_status_operator FROM \`${projectKey}\`.\`${defectType}\` WHERE work_item_id IN (${chunk.join(',')}) LIMIT ${chunk.length}`;
      const result = await readMeegle(run, ['workitem', 'query', '--project-key', projectKey, '--mql', mql],
        operatorQuery, '读取飞书缺陷处理人失败，请检查飞书项目权限');
      for (const row of Object.values(result.data).flat()) {
        const id = row.moql_field_list.find(field => field.key === 'work_item_id')?.value?.long_value;
        if (!id || !chunk.includes(id)) throw new HttpError(502, '飞书返回了不一致的缺陷处理人列表');
        const users = row.moql_field_list.find(field => field.key === 'current_status_operator')?.value?.user_value_list ?? [];
        byId.set(id, users.map(user => ({ key: user.user_key, name: user.name_cn?.trim() || user.name_en?.trim() || user.user_key })));
      }
      if (chunk.some(id => !byId.has(id))) throw new HttpError(502, '飞书未返回全部关联缺陷的处理人，请刷新后重试');
    }
  }
  return operators;
}

export type DefectReadOptions = { target?: string; includeOperators?: boolean };

export function readMeegleDefects(url: string, tools: Pick<SystemTools, 'withTools'>, relationId?: string, defectType = 'issue', { target, includeOperators }: DefectReadOptions = {}): Promise<MeegleDefect[]> {
  return withMeegle(tools, async run => {
    const requirement = await resolveRequirement(url, run, { checkLogin: false });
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
        '--fields', '["description"]'], item, '读取缺陷详情失败，请检查飞书项目权限');
      return [defectFromDetail(requirement, candidate, detail)];
    }

    const operators = includeOperators ? await readDefectOperators(run, found.values(), defectType) : undefined;
    const spaceNames = new Map([[requirement.projectKey, linkPart.parse(requirement.simpleName)]]);
    const defects: ListedDefect[] = [];
    for (const candidate of found.values()) {
      const projectKey = candidate.project_key;
      let spaceName = spaceNames.get(projectKey);
      if (!spaceName) {
        const result = await readMeegle(run, ['project', 'search', '--project-key', projectKey],
          spaces, '读取关联缺陷所属空间失败，请检查飞书项目权限');
        const matches = result.projects.filter(space => space.project_key === projectKey);
        if (matches.length !== 1 || result.pagination?.has_more) throw new HttpError(502, '无法确定关联缺陷的飞书空间');
        spaceName = matches[0].simple_name;
        spaceNames.set(projectKey, spaceName);
      }
      const defect = defectReference(requirement, candidate, spaceName);
      const assigned = operators?.get(projectKey)?.get(candidate.id);
      defects.push(assigned ? { ...defect, operators: assigned } : defect);
    }
    return defects;
  });
}
