// Keep this reader self-contained so CoCell can also run it inside an older Box.
export async function readClaudeModelSettings(configDirectory) {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const modelValue = value => typeof value === 'string' && value.trim() && value.length <= 200 && !value.includes('\0')
    ? value.trim() : undefined;
  const settings = await readFile(join(configDirectory, 'settings.json'), 'utf8').then(JSON.parse).catch(() => undefined);
  const env = {};
  for (const key of ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) {
    const value = modelValue(settings?.env?.[key]);
    if (value) env[key] = value;
  }
  // Claude resolves aliases, provider mappings and context suffixes.
  const model = modelValue(settings?.env?.ANTHROPIC_MODEL) ?? modelValue(settings?.model)
    ?? modelValue(settings?.env?.ANTHROPIC_DEFAULT_MODEL);
  return { model, env };
}
