import type { RoleCatalog } from '../../../protocol/secret-types';

const commands = {
  glab: 'glab api 的 GET 查询，含用户、项目、仓库、合并请求、议题、流水线和作业',
  hindsight: 'memory recall，限原权限脚本允许的知识库和参数',
  'lark-cli': 'docs +fetch、sheets +read 需显式指定 --as user，支持 JSON 输出',
  meegle: 'workitem get 支持 JSON 输出，workitem query 仍由原生工具执行',
};

export function existingToolRoute(catalog: RoleCatalog, name: string) {
  const managed = catalog.managedTools?.find(tool => tool.name === name);
  const tool = managed ?? catalog.nativeTools?.find(tool => tool.name === name);
  if (!tool) return;
  if (!tool.enabled) return '已停用';
  if (!managed) return '原生执行';
  return name === 'lark-cli' || name === 'meegle' ? '集中授权、原生登录' : '部分只读命令经 HTTP';
}

export default function ExistingToolAccess({ catalog }: { catalog: RoleCatalog }) {
  const rows = Object.entries(commands).flatMap(([name, description]) => {
    const route = existingToolRoute(catalog, name);
    if (!route) return [];
    const grants = catalog.roles.filter(role => role.permissions.some(item => item.tool === name && item.enabled));
    return [<li key={name}>
      <strong>{name}</strong><span>{route}</span>
      <span>{route === '已停用' ? '当前不可调用' : route === '原生执行' ? '沿用原有工具配置' : description}</span>
      <span>{grants.length ? grants.length + ' 个角色已授权' : '尚未授权'}</span>
    </li>];
  });
  if (!rows.length) return null;
  return <section className="existing-tool-access" aria-label="已有工具与授权">
    <h3>已有工具与授权</h3>
    <p>历史项目沿用原角色、权限脚本和凭据，无需新增 API 授权。已启用灰度的项目可通过新版执行器中转部分飞书和 Meegle 只读命令。其他命令仍走受保护的原生工具。</p>
    <ul>{rows}</ul>
    <p>在「项目授权」查看当前角色。这里显示工具配置，登录有效性和执行器版本需在项目中验证。</p>
  </section>;
}
