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

export interface DefectOperator {
  key: string;
  name: string;
}

export interface ProjectDefect extends DefectReference {
  key: string;
  repair?: DefectRepair;
  operators?: DefectOperator[];
}

export function projectDefectsPath(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}/defects`;
}
