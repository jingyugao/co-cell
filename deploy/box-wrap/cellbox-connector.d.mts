import type { BoxCredential } from '../../protocol/cellbox-connector.mjs';
export function runBoxConnector(options: { boxId?: string; signal: AbortSignal; sharedDirectory?: string;
  credential?: (signal: AbortSignal) => Promise<BoxCredential | undefined>; codexUrl?: string; claudeUrl?: string;
  log?: (message: string) => void }): Promise<void>;
