import type { DynamicToolInput } from '../../protocol/tool-types.js';

// The catalog is only a routing hint. Check the same definition again inside authorization.
export function managedTool(tool: DynamicToolInput) {
  if (tool.credentialMode === 'http' || tool.credentialMode === 'named' || tool.args.length) return false;
  if (tool.name === 'glab') {
    return /^(?:(?:\/usr\/(?:local\/)?bin\/)?glab|(?:[\w.-]+\/)*glab\.mjs)$/.test(tool.executable)
      && tool.credentialPath === '.config/glab-cli/config.yml'
      && Object.keys(tool.env).length === 1 && tool.env.GLAB_CREDENTIAL_FILE === '${CREDENTIAL}';
  }
  return tool.name === 'hindsight' && tool.executable === 'hindsight'
    && tool.credentialPath === '.hindsight/config' && !!tool.permissionScriptId && !Object.keys(tool.env).length;
}

// Only the shared native layout supported by the isolated runner. In particular,
// never substitute a fixed binary for a scripted or named authorization policy.
export function oauthTool(tool: DynamicToolInput) {
  if (!tool.packageVersion || tool.args.length || tool.permissionScriptId ||
      (tool.credentialMode ?? 'shared') !== 'shared' || tool.timeoutMs > 30_000 ||
      tool.executable !== tool.name + '.mjs') return false;
  if (tool.name === 'lark-cli') return tool.credentialPath === '.lark-cli/config.json' && !Object.keys(tool.env).length;
  return tool.name === 'meegle' && tool.credentialPath === '.meegle/config.json'
    && Object.keys(tool.env).length === 1 && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(tool.env.USER ?? '');
}
