import type { Settings } from '../../../protocol/types';
import type { PermissionMode } from '../../../protocol/permission-modes';

export const permissionModeLabels: Record<PermissionMode, string> = {
  default: '沿用默认',
  'read-only': '只读',
  'workspace-write': '工作区可写',
  'danger-full-access': '沙箱内完全访问',
  manual: '手动审批',
  acceptEdits: '自动接受文件编辑',
  plan: '计划模式',
  bypassPermissions: '跳过权限审批',
};

export function effectiveSettings(settings: Settings): Settings {
  return settings.executionMode === 'sandbox' ? { ...settings, sandboxMode: 'danger-full-access', networkAccessEnabled: true } : settings;
}
