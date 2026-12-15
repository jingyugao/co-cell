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
