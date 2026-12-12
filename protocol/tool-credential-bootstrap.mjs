export const toolCredentialBootstrap = Object.freeze({
  path: '/api/tool-runtime/bootstrap',
  files: /** @type {const} */ (['.git-credentials', '.mylogin.cnf']),
  maxFileBytes: 1024 * 1024,
});
