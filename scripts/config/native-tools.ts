import type { ToolScript, ToolScriptInput } from '../../protocol/tool-script-types.js';
import type { DynamicTool, DynamicToolCreateInput } from '../../protocol/tool-types.js';

// Optional admin templates. Only use with dedicated, least-privilege identities:
// the CLI can read the entire file and these hooks do not restrict operations.
function hook(name: string, source: string): ToolScriptInput {
  return { name, source: source.trim(), language: 'typescript' };
}

// Require the selector first so a preceding option cannot consume it as a value.
// Check for competing identity sources even after "--" (it can itself be a value).
function select(flag: string, overrides: RegExp) {
  return String.raw`
const [first, second] = input.args;
const split = first === '${flag}';
const credential = split ? second : first?.startsWith('${flag}=') ? first.slice(${flag.length + 1}) : '';
if (!credential || credential.startsWith('-') || credential.trim() !== credential) return false;
for (const arg of input.args.slice(split ? 2 : 1)) {
  if (arg === '${flag}' || arg.startsWith('${flag}=')) return false;
  if (${overrides}.test(arg.split('=', 1)[0].replaceAll('_', '-'))) return false;
}
return { allow: true, credential };`;
}

const ossPath = '.pilotoss-config';
export const nativeTools = [
  {
    definition: {
      name: 'fleetctl', executable: 'kubectl', credentialMode: 'named', credentialPath: '.fleet-kubeconfig',
      args: [], env: { KUBECONFIG: '${CREDENTIAL}' },
      instructions: 'Specify --context NAME first. Use only dedicated low-privilege contexts.',
    },
    load: hook('fleetctl contexts', `
const config = codec.yaml.parse(codec.utf8.decode(input.content));
const names = config.contexts.map(context => context.name);
return { encoding: 'parsed', content: '[redacted]', names };`),
    permission: hook('fleetctl context', select('--context',
      /^(?:-[^-no]*s|--(?:kubeconfig|kuberc|cluster|server|user|token|username|password|as|as-group|as-uid|as-user-extra|client-certificate|client-key|certificate-authority|tls-server-name|insecure-skip-tls-verify)$)/)),
  },
  {
    definition: {
      name: 'pilotoss', executable: 'ossutil', credentialMode: 'named', credentialPath: ossPath,
      args: ['--config-file=~/' + ossPath], env: {},
      instructions: 'Specify --profile NAME first. Use only dedicated low-privilege profiles.',
    },
    load: hook('pilotoss profiles', String.raw`
const names = [];
for (const line of codec.utf8.decode(input.content).split(/\r?\n/)) {
  if (!line.trim().startsWith('[')) continue;
  const section = /^\[(default|profile [^\]]+)\]$/.exec(line.trim());
  if (!section) throw Error('Unsupported profile section');
  names.push(section[1].replace(/^profile /, ''));
}
return { encoding: 'parsed', content: '[redacted]', names };`),
    permission: hook('pilotoss profile', select('--profile',
      /^(?:-[^-]*[ceikt]|--(?:config-file|endpoint|addressing-style|access-key-id|access-key-secret|sts-token|mode|account-id|cloudbox-id|role-arn|role-session-name|region|proxy|skip-verify-cert)$)/)),
  },
] satisfies { definition: DynamicToolCreateInput; load: ToolScriptInput; permission: ToolScriptInput }[];

type Json = <T>(path: string, options?: RequestInit) => Promise<T>;

// Explicit opt-in: registerNativeTool(api, nativeTools[0]) with fe/lib/api.ts.
// Never write credentials or grants.
// Reuse identical scripts if a previous registration stopped partway through.
export async function registerNativeTool(json: Json, tool: typeof nativeTools[number]) {
  const definitions = await json<DynamicTool[]>('/api/tool-definitions');
  if (definitions.some(item => item.name === tool.definition.name))
    throw new Error('Tool already registered: ' + tool.definition.name);
  const scripts = await json<ToolScript[]>('/api/tool-scripts');
  const find = (input: ToolScriptInput) => {
    const saved = scripts.find(item => item.name === input.name);
    if (saved && (saved.language !== input.language || saved.source !== input.source))
      throw new Error('Conflicting script: ' + input.name);
    return saved;
  };
  const load = find(tool.load), permission = find(tool.permission);
  const create = (body: ToolScriptInput) => json<ToolScript>('/api/tool-scripts', { method: 'POST', body: JSON.stringify(body) });
  return json<DynamicTool>('/api/tool-definitions', { method: 'POST', body: JSON.stringify({
    ...tool.definition,
    credentialParseScriptId: (load ?? await create(tool.load)).id,
    permissionScriptId: (permission ?? await create(tool.permission)).id,
  }) });
}
