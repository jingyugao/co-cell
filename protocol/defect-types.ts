import type { SessionStatus } from './types.js';

export interface DefectReference {
  id: string;
  title: string;
  url: string;
}

export interface DefectRepair {
  sessionId: string;
  submission: 'ready' | 'unconfirmed' | 'submitted';
  status: SessionStatus;
  waitingForInput: boolean;
  archived: boolean;
}

export interface ProjectDefect extends DefectReference {
  key: string;
  priority: string | null;
  owner: string | null;
  status: string | null;
  closed: boolean;
  repair?: DefectRepair;
}

export function projectDefectsPath(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/defects`;
}
