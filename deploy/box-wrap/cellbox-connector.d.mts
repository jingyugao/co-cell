import type { BoxCredential } from '../../protocol/cellbox-connector.mjs';
export function hasBoxConnector(boxId: string | undefined, sharedDirectory: string): Promise<boolean>;
export function runBoxConnector(options: { boxId?: string; signal: AbortSignal; sharedDirectory?: string;
  takeoverToken?: string; credential?: (signal: AbortSignal) => Promise<BoxCredential | undefined>; codexUrl?: string; claudeUrl?: string;
  log?: (message: string) => void; onHealthy?: () => void }): Promise<void>;
