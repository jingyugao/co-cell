import type { AgentStep } from '../protocol/agent-builder.js';

const basePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const tokenPattern = /^[a-zA-Z0-9._~:/#@%+,-]+$/;
const pluginPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*@[a-z0-9]+(?:-[a-z0-9]+)*$/;

function validSource(source: string) {
  return source.length <= 2048 && tokenPattern.test(source);
}

export function parseAgentfile(text: string): { base: string; steps: AgentStep[] } {
  if (new TextEncoder().encode(text).byteLength > 64 * 1024) throw new Error('Agentfile is too large');
  let base = '';
  const steps: AgentStep[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const words = line.split(/\s+/);
    const fail = () => { throw new Error(`Invalid Agentfile line ${index + 1}`); };
    if (!base) {
      if (words.length !== 2 || words[0] !== 'FROM' || !basePattern.test(words[1])) fail();
      base = words[1];
      continue;
    }
    if (words.length === 5 && words.slice(0, 4).join(' ') === 'RUN claude plugin install' && pluginPattern.test(words[4])) {
      steps.push({ kind: 'plugin', source: words[4] });
    } else if (words.length === 5 && words.slice(0, 4).join(' ') === 'RUN cocell skill install' && validSource(words[4])) {
      steps.push({ kind: 'skill', source: words[4] });
    } else if (words.length === 3 && (words[0] === 'ADD' || words[0] === 'COPY') && validSource(words[1]) && words[2] === 'AGENTS.md') {
      steps.push({ kind: 'instructions', source: words[1], op: words[0] });
    } else fail();
    if (steps.length > 64) throw new Error('Agentfile contains too many steps');
  }
  if (!base) throw new Error('Agentfile requires FROM');
  return { base, steps };
}

export function renderAgentfile(base: string, steps: AgentStep[]): string {
  const lines = [`FROM ${base}`];
  for (const step of steps) {
    if (step.kind === 'plugin') lines.push(`RUN claude plugin install ${step.source}`);
    else if (step.kind === 'skill') lines.push(`RUN cocell skill install ${step.source}`);
    else if (step.kind === 'instructions') lines.push(`${step.op ?? 'COPY'} ${step.source} AGENTS.md`);
    else throw new Error('Invalid Agentfile step');
  }
  const result = lines.join('\n') + '\n';
  parseAgentfile(result);
  return result;
}
