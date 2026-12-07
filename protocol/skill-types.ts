export type SkillSource =
  | { kind: 'local' }
  | { kind: 'github'; repository: string; ref: string; directory: string; commit: string }
  | { kind: 'builtin' };

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  revision: string;
  source: SkillSource;
  createdAt: string;
  updatedAt: string;
}

export type SkillDetail = SkillSummary & {
  files: Array<{ path: string; size: number; editable: boolean; executable: boolean }>;
};

export interface SkillImportUpload {
  importId: string;
  sha256: string;
}

export type SkillZipImportRequest = {
  importId: string;
  name: string;
  description: string;
} & ({ skillId?: never; expectedRevision?: never } | { skillId: string; expectedRevision: string });
