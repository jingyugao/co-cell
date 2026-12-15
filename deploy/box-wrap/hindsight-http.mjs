import { parseArgs } from 'node:util';

// This parser only identifies the CLI subset we can translate. It is not the
// authorization policy. The server checks the original argv with the tool's
// permission script, including its bank restriction, before building a request.
export function hindsightRecall(args) {
  const [command, action, bank, query, ...flags] = args;
  if (command !== 'memory' || action !== 'recall' || !bank || !/^[\w-][\w.:-]{0,127}$/.test(bank) ||
      !query || query.startsWith('-')) return;
  let parsed;
  try {
    parsed = parseArgs({ args: flags, tokens: true, options: {
      budget: { type: 'string' }, 'max-tokens': { type: 'string' },
      'fact-type': { type: 'string' }, 'prefer-observations': { type: 'boolean' },
    } });
  } catch { return; }
  const { values, tokens } = parsed;
  if (tokens.length !== Object.keys(values).length || values.budget !== 'low' ||
      !/^[1-9]\d*$/.test(values['max-tokens'] ?? '') || !Number.isSafeInteger(Number(values['max-tokens']))) return;
  const types = (values['fact-type'] ?? 'world,experience,observation').split(',');
  if (types.some(type => !['world', 'experience', 'observation'].includes(type))) return;
  return { bank, body: { query, budget: values.budget, max_tokens: Number(values['max-tokens']), types,
    tags_match: 'any', trace: false, ...(values['prefer-observations'] && { prefer_observations: true }) } };
}

export function hindsightManagedArgs(args) {
  return hindsightRecall(args) ? args : undefined;
}

// Match the native CLI's non-TTY display. Only these fields cross into the Box.
export function formatHindsight(value) {
  const { results } = value;
  const lines = ['', `━━━ Search Results (${results.length}) ━━━`, ''];
  if (!results.length) lines.push('  No results found.');
  results.forEach((item, index) => {
    lines.push(`  Result #${index + 1}`, '[' + item.type.toUpperCase() + ']', '  ' + item.text);
    if (item.context != null) lines.push('  context: ' + item.context);
    if (item.occurred_start != null)
      lines.push('  date: ' + item.occurred_start + (item.occurred_end != null ? ' - ' + item.occurred_end : ''));
    if (item.document_id != null) lines.push('  document: ' + item.document_id);
    lines.push('');
  });
  return lines.join('\n') + '\n';
}
