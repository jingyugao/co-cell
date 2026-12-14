import type { BoxCredential } from '../../protocol/cellbox-connector.mjs';
export function hasBoxConnector(boxId: string | undefined, sharedDirectory: string): Promise<boolean>;
export function readBoxCredential(boxId: string | undefined, sharedDirectory: string, signal: AbortSignal): Promise<BoxCredential | undefined>;
export function runBoxConnector(options: { boxId?: string; signal: AbortSignal; sharedDirectory?: string;
  credential?: (signal: AbortSignal) => Promise<BoxCredential | undefined>; codexUrl?: string; claudeUrl?: string;
  log?: (message: string) => void; onHealthy?: () => void; canOpen?: () => boolean; onDisconnect?: () => void }): Promise<void>;
