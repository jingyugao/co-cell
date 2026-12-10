import { readFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { pipeline } from 'node:stream/promises';

export const resourceUsage = 'Usage: co-cell api list\n       co-cell api get <resource> [/<path>?<query>]';

export async function runResourceCommand(args) {
  const [action, name, suffix = '/', ...extra] = args;
  if (!action || ['help', '-h', '--help'].includes(action)) {
    console.log(resourceUsage);
    return;
  }

  let path;
  if (action === 'list' && args.length === 1) path = '/proxy';
  else if (action === 'get' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name ?? '') && !extra.length &&
      suffix.startsWith('/') && !suffix.startsWith('//') && !/[#\\\u0000-\u0020\u007f]/.test(suffix)) {
    path = '/proxy/' + name + suffix;
  } else {
    throw new Error(resourceUsage);
  }

  const origin = await readProxyOrigin();
  // The proxy resolves the project from the Sandbox connection's source IP.
  const get = origin.protocol === 'https:' ? httpsGet : httpGet;
  const signal = AbortSignal.timeout(65_000);
  const response = await new Promise((resolve, reject) => {
    get(origin, { path, agent: false, signal, headers: { accept: 'application/json' } }, resolve).once('error', reject);
  });
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    response.destroy();
    throw new Error(`CoCell API resource request failed (HTTP ${status})`);
  }
  await pipeline(response, process.stdout, { end: false, signal });
}

export async function readProxyOrigin() {
  const value = await readFile('/var/lib/cellbox/shared/runtime/api-proxy-origin', 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('CoCell API resource proxy is not configured');
    throw error;
  });
  const origin = URL.parse(value.trim());
  if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.origin !== value.trim())
    throw new Error('Invalid CoCell API resource proxy origin');
  return origin;
}
