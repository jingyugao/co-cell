import type { CellboxOperation } from '../packages/sandbox/src/providers/cellbox/client.js';

export type { CellboxHarnessCatalog, CellboxHarnessRelease } from '../packages/sandbox/src/providers/cellbox/client.js';

export type HarnessImport = Pick<CellboxOperation, 'id' | 'status'> & { error?: string };
