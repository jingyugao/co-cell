export type ToolCredentialBootstrapRequest = {
  boxId: string;
  /** Omit for all files on initial bootstrap. */
  files?: readonly (typeof toolCredentialBootstrap.files)[number][];
};
export const toolCredentialBootstrap: Readonly<{
  path: '/api/tool-runtime/bootstrap';
  files: readonly ['.git-credentials', '.mylogin.cnf', '.ssh/id_ed25519', '.ssh/known_hosts'];
  maxFileBytes: number;
}>;
