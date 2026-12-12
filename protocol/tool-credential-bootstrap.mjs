export const toolCredentialBootstrap = Object.freeze({
  path: '/api/tool-runtime/bootstrap',
  files: /** @type {const} */ (['.git-credentials', '.mylogin.cnf', '.ssh/id_ed25519', '.ssh/known_hosts']),
  maxFileBytes: 1024 * 1024,
});
