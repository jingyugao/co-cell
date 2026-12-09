export type ProjectArchiveRequest = { useExistingBackup?: boolean };
export type ProjectRestoreRequest = { imageVersionId?: string };

export function projectLifecyclePath(id: string, action: 'archive' | 'restore') {
  return `/api/projects/${encodeURIComponent(id)}/${action}`;
}
