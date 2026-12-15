import type { RoleCatalog } from '../../../protocol/secret-types';

const commands = {
  glab: 'glab api 的 GET 查询，含用户、项目、仓库、合并请求、议题、流水线和作业',
  hindsight: 'memory recall，限原权限脚本允许的知识库和参数',
  'lark-cli': 'docs +fetch、sheets +read 沿用飞书登录身份',
  meegle: 'workitem get、workitem query 沿用原生 MCP 会话',
};

export function existingToolRoute(catalog: RoleCatalog, name: string) {
  const managed = catalog.managedTools?.find(tool => tool.name === name);
  const tool = managed ?? catalog.nativeTools?.find(tool => tool.name === name);
  if (!tool) return;
  return !tool.enabled ? '已停用' : managed ? '部分只读命令经 HTTP' : '原生执行';
}

export default function ExistingToolAccess({ catalog }: { catalog: RoleCatalog }) {
  const rows = Object.entries(commands).flatMap(([name, description]) => {
    const route = existingToolRoute(catalog, name);
    if (!route) return [];
    const grants = catalog.roles.filter(role => role.permissions.some(item => item.tool === name && item.enabled));
    const nativeOnly = (name === 'glab' || name === 'hindsight') && route === '原生执行';
    return [<li key={name}>
      <strong>{name}</strong><span>{route}</span>
      <span>{route === '已停用' ? '当前不可调用' : nativeOnly ? '沿用原有工具配置' : description}</span>
      <span>{grants.length ? grants.length + ' 个角色已授权' : '尚未授权'}</span>
    </li>];
  });
  if (!rows.length) return null;
  return <section className="existing-tool-access" aria-label="已有工具与授权">
    <h3>已有工具与授权</h3>
    <p>历史项目沿用原角色、权限脚本和凭据，无需新增 API 授权。支持中转的命令需要新版执行器，其余命令仍由原生工具执行。</p>
    <ul>{rows}</ul>
    <p>在「项目授权」查看当前角色。这里显示工具配置，登录有效性和执行器版本需在项目中验证。</p>
  </section>;
}
