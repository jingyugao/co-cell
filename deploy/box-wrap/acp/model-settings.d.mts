export interface ClaudeModelSettings {
  model?: string;
  env: Partial<Record<'ANTHROPIC_DEFAULT_HAIKU_MODEL' | 'ANTHROPIC_DEFAULT_SONNET_MODEL' | 'ANTHROPIC_DEFAULT_OPUS_MODEL', string>>;
}
export function readClaudeModelSettings(configDirectory: string): Promise<ClaudeModelSettings>;
