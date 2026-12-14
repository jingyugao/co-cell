export function runCellbox(commands: { codex?: string; claude?: string; acp?: string },
  connector: typeof import('./cellbox-connector.mjs')): Promise<number>;
