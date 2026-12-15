// Shared by the current Box client and the launcher for older releases.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

export function decodeCliResult(value) {
  const invalid = () => new Error('Invalid CoCell CLI response');
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 ||
      !Number.isInteger(value.exitCode) || value.exitCode < 0 || value.exitCode > 255) throw invalid();
  function decode(text) {
    if (typeof text !== 'string') throw invalid();
    const bytes = Buffer.from(text, 'base64');
    if (bytes.toString('base64') !== text) throw invalid();
    return bytes;
  }
  const stdout = decode(value.stdout), stderr = decode(value.stderr);
  if (stdout.length + stderr.length > 1024 * 1024) throw invalid();
  return { stdout, stderr, exitCode: value.exitCode };
}

export async function runCliGateway(origin, tool, args) {
  if (tool !== 'lark-cli' && tool !== 'meegle') throw new Error('Unsupported CLI');
  const dispatch = origin.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = Buffer.from(JSON.stringify({ args }));
  const response = await new Promise((resolve, reject) => {
    dispatch(origin, { path: '/proxy/_cocell/tools/' + tool + '/run', method: 'POST', agent: false,
      signal: AbortSignal.timeout(65_000),
      headers: { 'content-type': 'application/json', 'content-length': body.length },
    }, resolve).once('error', reject).end(body);
  });
  // Only an explicit broker decision before execution may use the native path.
  if (response.statusCode === 204 && response.headers['x-cocell-tool'] === 'native') {
    response.resume();
    return false;
  }
  if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '')) {
    response.destroy();
    throw new Error('CoCell CLI gateway request failed (HTTP ' + response.statusCode + ')');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    if ((size += chunk.length) > 2 * 1024 * 1024) throw new Error('CoCell CLI response exceeds limit');
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('Invalid CoCell CLI response'); }
  const { stdout, stderr, exitCode } = decodeCliResult(value);
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = exitCode;
  return true;
}
