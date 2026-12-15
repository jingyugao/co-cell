const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV = /^(?:HOME|PATH|PWD|CODEX_HOME|NODE_OPTIONS|XDG_.*|LD_.*|DYLD_.*|CELLBOX_.*|COCELL_.*)$/;
const COMMAND_EXECUTABLE = /^[A-Za-z][A-Za-z0-9_.+-]{0,254}$/;
const NATIVE_EXECUTABLE = /^\/(?:usr\/bin|usr\/local\/bin)\/[A-Za-z0-9._+-]+$/;
const PACKAGE_EXECUTABLE = /^\/var\/lib\/cellbox\/shared\/tools\/packages\/[a-f0-9]{64}\/(?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+$/;

export const MAX_TOOL_TIMEOUT_MS = 60 * 60 * 1000;
const utf8 = new TextEncoder();

function safePath(path, maxLength) {
  return typeof path === 'string' && path.length <= maxLength && !path.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(path) && !path.split('/').some(part => part === '.' || part === '..');
}

export function validToolPackagePath(path) {
  return safePath(path, 512) && /^(?:[A-Za-z0-9._+-]+\/)*[A-Za-z0-9._+-]+$/.test(path);
}

function nativeExecutable(path) {
  return COMMAND_EXECUTABLE.test(path) || NATIVE_EXECUTABLE.test(path);
}

function allowedName(path) {
  return path !== 'co-cell' && !path.endsWith('/co-cell');
}

/** Package entries in a definition are relative to the selected version. */
export function validToolEntry(path, packaged) {
  return (packaged ? validToolPackagePath(path) : safePath(path, 4096) && nativeExecutable(path)) && allowedName(path);
}

/** Validate broker-selected dynamic execution data before it reaches spawn(). */
export function validateDynamicToolExecution(value, { credentialAvailable } = {}) {
  const path = value?.executable;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['executable', 'args', 'env', 'timeoutMs'].includes(key)) ||
      !safePath(path, 4096) || !allowedName(path) || !(nativeExecutable(path) || PACKAGE_EXECUTABLE.test(path)))
    throw new Error('Invalid dynamic tool execution');
  validateToolOptions(value, credentialAvailable);
  return value;
}

export function validateToolOptions(value, credentialAvailable) {
  if (!Array.isArray(value.args) || value.args.length > 32 ||
      value.args.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
      value.args.reduce((size, arg) => size + utf8.encode(arg).byteLength, 0) > 8192 ||
      !value.env || typeof value.env !== 'object' || Array.isArray(value.env) || Object.keys(value.env).length > 64 ||
      !Number.isInteger(value.timeoutMs) || value.timeoutMs < 100 || value.timeoutMs > MAX_TOOL_TIMEOUT_MS)
    throw new Error('Invalid dynamic tool execution');
  let environmentBytes = 0;
  for (const [key, template] of Object.entries(value.env)) {
    if (!ENV_NAME.test(key) || RESERVED_ENV.test(key) || typeof template !== 'string' ||
        template.includes('\0') || /\$\{(?!HOME\}|CREDENTIAL\})/.test(template))
      throw new Error('Invalid dynamic tool environment');
    if (credentialAvailable === false && template.includes('${CREDENTIAL}'))
      throw new Error('Dynamic tool requires a configured credential');
    environmentBytes += utf8.encode(key).byteLength + utf8.encode(template).byteLength;
  }
  if (environmentBytes > 64 * 1024) throw new Error('Dynamic tool environment is too large');
}
