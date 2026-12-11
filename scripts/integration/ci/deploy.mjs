import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, copyFile, writeFile, appendFile, rm } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { prepareCiSharedRoot } from './shared-directory.mjs';

assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_OS === 'Linux', 'Only deploy on a disposable GitHub Linux runner');
assert(process.env.CODEX_API_KEY && process.env.COCELL_E2E_MODEL, 'Configure the integration model and API key');
const exec = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
const namespace = 'co-cell-ci', context = 'cocell-ci';
const kube = args => ['--context', context, '-n', namespace, ...args];
const nodes = JSON.parse(exec('kubectl', kube(['get', 'nodes', '-o', 'json']))).items;
assert(nodes.length === 1 && nodes[0].metadata.labels['cocell-ci-run'] === process.env.GITHUB_RUN_ID, 'Refusing to deploy to an unrelated cluster');
const nodeName = nodes[0].metadata.name;
const nodeIP = nodes[0].status.addresses.find(address => address.type === 'InternalIP')?.address;
assert(nodeIP && nodeIP === process.env.COCELL_CI_NODE_IP, 'K3s node address does not match the configured disposable registry address');
const cellbox = process.env.CELLBOX_SOURCE_DIR;
assert(cellbox && process.env.RUNNER_TEMP && process.env.CELLBOX_RUNSC_PATH && process.env.CELLBOX_SHIM_PATH,
  'The Cellbox runtime paths must be exported by setup-k3s.sh');
const work = join(process.env.RUNNER_TEMP, 'cocell-ci');
await mkdir(work, { recursive: true, mode: 0o700 });
const sharedDirectory = { enabled: true, hostPath: `/var/lib/cocell-ci-shared-${process.env.GITHUB_RUN_ID}`, nodeName };
const mountsFile = join(work, 'mounts.json');
await writeFile(mountsFile, JSON.stringify({ sharedDirectory }));
prepareCiSharedRoot(sharedDirectory.hostPath);
const harness = 'deploy/scripts/cellbox/harness_release.py';
const bundle = join(work, 'cocell-harness.tar.gz');
exec('uv', ['run', '--no-project', 'python', harness, 'prepare'], { stdio: 'inherit' });
const harnessDigest = exec('uv', ['run', '--no-project', 'python', harness, 'pack', '--output', bundle]).trim();
assert(/^[a-f0-9]{64}$/.test(harnessDigest), 'Harness build did not produce a digest');
const uv = exec('which', ['uv']).trim();
exec('sudo', [uv, 'run', '--no-project', 'python', harness, 'publish', bundle, '--sha256', harnessDigest,
  '--shared-root', sharedDirectory.hostPath], { stdio: 'inherit' });
const credentials = { token: randomBytes(32).toString('hex'), masterKey: randomBytes(32).toString('base64'),
  databasePassword: randomBytes(24).toString('hex'), storagePassword: randomBytes(24).toString('hex') };
for (const value of Object.values(credentials)) console.log('::add-mask::' + value);
await writeFile(join(work, 'credentials.json'), JSON.stringify(credentials), { mode: 0o600 });

// The disposable node and image importer use a per-run HTTP registry. Docker pushes
// through localhost; the server and containerd reach the same host registry by node IP.
const registryName = `cocell-ci-registry-${process.env.GITHUB_RUN_ID}`;
exec('docker', ['run', '-d', '--name', registryName, '--network', 'host', '--restart', 'no', 'registry:2']);
for (let attempt = 0; attempt < 60; attempt++) {
  try { if ((await fetch(`http://${nodeIP}:5000/v2/`)).ok) break; } catch {}
  if (attempt === 59) throw new Error('Disposable CI registry did not become ready');
  await new Promise(resolve => setTimeout(resolve, 500));
}

// Import images directly into this node; no registry credentials or image pushes.
const suffix = exec('git', ['rev-parse', '--short=12', 'HEAD']).trim();
const images = Object.fromEntries(['web', 'server', 'sandbox', 'minio'].map(name => [name, `docker.io/cocell-ci/${name}:${suffix}`]));
const build = args => exec('docker', ['build', ...args], { stdio: 'inherit' });
build(['-f', 'deploy/web/Dockerfile', '-t', images.web, '.']);
build(['-f', join(cellbox, 'images/cellbox-server.Dockerfile'), '-t', images.server, join(cellbox, 'dist/release')]);
const sandboxContext = join(work, 'sandbox'); await mkdir(sandboxContext);
build(['-f', join(process.cwd(), 'deploy/ci/UserImage.Dockerfile'), '-t', images.sandbox, sandboxContext]);
const localSandboxImage = `localhost:5000/cocell-ci/sandbox:${suffix}`;
exec('docker', ['tag', images.sandbox, localSandboxImage]);
exec('docker', ['push', localSandboxImage], { stdio: 'inherit' });
const sandboxManifest = await fetch(`http://${nodeIP}:5000/v2/cocell-ci/sandbox/manifests/${suffix}`, { method: 'HEAD',
  headers: { Accept: 'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json' } });
assert(sandboxManifest.ok, 'Cannot read the pushed Sandbox image manifest');
const sandboxDigest = sandboxManifest.headers.get('docker-content-digest');
assert(/^sha256:[a-f0-9]{64}$/.test(sandboxDigest ?? ''), 'Cannot resolve the pushed Sandbox image digest');
const sandboxImage = `${nodeIP}:5000/cocell-ci/sandbox@${sandboxDigest}`;
// The old public MinIO image is no longer pullable. Build its pinned official
// source instead of depending on an unverified image mirror.
const minioCommit = '0d7408fc9969caf07de6a8c3a84f9fbb10a6739e';
const minioContext = join(work, 'minio'); await mkdir(minioContext);
exec('go', ['install', `github.com/minio/minio@${minioCommit}`], {
  env: { ...process.env, GOBIN: minioContext, CGO_ENABLED: '0' }, stdio: 'inherit',
});
build(['-f', join(process.cwd(), 'deploy/ci/Minio.Dockerfile'), '-t', images.minio, minioContext]);
for (const image of Object.values(images)) {
  exec('bash', ['-o', 'pipefail', '-c', 'docker save "$1" | sudo k3s ctr images import -', 'image-import', image], { stdio: 'inherit' });
}
exec('kubectl', ['--context', context, 'create', 'namespace', namespace]);
function apply(items) {
  exec('kubectl', kube(['apply', '-f', '-']), { input: JSON.stringify({ apiVersion: 'v1', kind: 'List', items }), stdio: ['pipe', 'inherit', 'inherit'] });
}
const secret = (name, stringData) => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace }, type: 'Opaque', stringData });
apply([
  secret('ci-infra', { MYSQL_ROOT_PASSWORD: credentials.databasePassword, MYSQL_ROOT_HOST: '%', MYSQL_DATABASE: 'cocell', MINIO_ROOT_USER: 'cocell-ci', MINIO_ROOT_PASSWORD: credentials.storagePassword }),
  secret('ci-storage', { OSS_ACCESS_KEY: 'cocell-ci', OSS_SECRET_KEY: credentials.storagePassword }),
  secret('co-cell-runtime', { COCELL_ACCESS_TOKEN: credentials.token, COCELL_SECRET_MASTER_KEY: credentials.masterKey,
    MYSQL_URL: `mysql://root:${credentials.databasePassword}@mysql:3306/cocell`, CODEX_API_KEY: process.env.CODEX_API_KEY }),
]);
function service(name, port) {
  return { apiVersion: 'v1', kind: 'Service', metadata: { name, namespace }, spec: { selector: { app: name }, ports: [{ port, targetPort: port }] } };
}
function deployment(name, image, port, extra) {
  return { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name, namespace }, spec: { replicas: 1,
    selector: { matchLabels: { app: name } }, template: { metadata: { labels: { app: name } }, spec: {
      containers: [{ name, image, ports: [{ containerPort: port }], envFrom: [{ secretRef: { name: 'ci-infra' } }],
        volumeMounts: [{ name: 'data', mountPath: name === 'mysql' ? '/var/lib/mysql' : '/data' }],
        readinessProbe: name === 'mysql' ? { exec: { command: ['sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqladmin ping -h 127.0.0.1 --silent'] }, periodSeconds: 3 }
          : { httpGet: { path: '/minio/health/ready', port }, periodSeconds: 3 }, ...extra }],
      volumes: [{ name: 'data', emptyDir: {} }],
    } } } };
}
apply([service('mysql', 3306), deployment('mysql', 'mysql:8.4', 3306, {}),
  service('minio', 9000), deployment('minio', images.minio, 9000, { imagePullPolicy: 'Never', args: ['server', '/data'] })]);
for (const name of ['mysql', 'minio']) exec('kubectl', kube(['rollout', 'status', `deployment/${name}`, '--timeout=5m']), { stdio: 'inherit' });
const forward = spawn('kubectl', kube(['port-forward', 'service/minio', ':9000', '--address=127.0.0.1']), { stdio: ['ignore', 'pipe', 'pipe'] });
forward.stderr.resume();
try {
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MinIO port-forward did not start')), 15000);
    forward.once('error', reject); forward.once('exit', () => reject(new Error('MinIO port-forward exited')));
    forward.stdout.on('data', data => { const match = /127\.0\.0\.1:(\d+)/.exec(String(data)); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  exec('aws', ['--endpoint-url', `http://127.0.0.1:${port}`, 's3api', 'create-bucket', '--bucket', 'cocell-ci'], {
    env: { ...process.env, AWS_ACCESS_KEY_ID: 'cocell-ci', AWS_SECRET_ACCESS_KEY: credentials.storagePassword, AWS_DEFAULT_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true' },
  });
} finally { forward.kill('SIGTERM'); }

const cellboxValues = { server: { image: images.server, imagePullPolicy: 'Never', nodeName },
  storage: { hostPath: `/var/lib/cellbox-data-${process.env.GITHUB_RUN_ID}` },
  api: { replicas: 1, namespace, config: { clientId: 'cocell-ci', startupTimeoutSeconds: 180, dataDir: '/var/lib/cellbox-data',
    volumeBackups: { enabled: true },
    profiles: [{ id: 'cocell-ci', provider: 'resumable-k8s-pod', image: sandboxImage, namespace, nodeName, cpu: 1, memoryMiB: 1024 }] } },
  controller: { criDirectory: '/run/k3s/containerd', criSocket: '/run/k3s/containerd/containerd.sock',
    runsc: process.env.CELLBOX_RUNSC_PATH, shim: process.env.CELLBOX_SHIM_PATH },
  buildkit: { enabled: false, registryHost: `${nodeIP}:5000`, registryHTTP: true },
  objectStorage: { endpoint: `http://minio.${namespace}.svc.cluster.local:9000`, bucket: 'cocell-ci', credentialsSecret: 'ci-storage' },
};
const profile = JSON.parse(exec('uv', ['run', '--no-project', 'python', 'deploy/scripts/cellbox/patch-cocell-profile.py',
  'cocell-ci', sandboxImage, 'deploy/box-wrap/profile.sample.json'], {
  input: JSON.stringify(cellboxValues), env: { ...process.env, COCELL_MOUNTS_CONFIG: mountsFile },
}));
cellboxValues.api.config = profile.api.config;
const webValues = { image: { repository: 'docker.io/cocell-ci/web', tag: suffix, pullPolicy: 'Never' }, existingSecret: 'co-cell-runtime',
  cellbox: { apiUrl: `http://cellbox-api.${namespace}.svc.cluster.local:8090`, clientId: 'cocell-ci', profile: 'cocell-ci' },
  publicUrl: 'http://127.0.0.1:3001', config: { codexModel: process.env.COCELL_E2E_MODEL, openaiBaseUrl: process.env.OPENAI_BASE_URL ?? '',
    codexModelMetadata: JSON.parse(process.env.CODEX_MODEL_METADATA_JSON || '{}') },
  multiApi: { enabled: true, replicas: 2 }, persistence: { size: '1Gi' }, sharedDirectory,
};
const checkDirectory = await mkdtemp(join(cellbox, '.cocell-config-check-'));
try {
  const check = join(checkDirectory, 'main.go');
  await copyFile('scripts/integration/ci/check-cellbox-config.go', check);
  exec('go', ['run', '-buildvcs=false', check], { cwd: cellbox, input: JSON.stringify(cellboxValues.api.config), stdio: ['pipe', 'inherit', 'inherit'] });
} finally { await rm(checkDirectory, { recursive: true, force: true }); }
const cellboxValuesFile = join(work, 'cellbox-values.json'); await writeFile(cellboxValuesFile, JSON.stringify(cellboxValues), { mode: 0o600 });
exec('helm', ['upgrade', '--install', 'cellbox', join(cellbox, 'charts/cellbox'), '--kube-context', context,
  '-n', namespace, '-f', cellboxValuesFile, '--wait', '--timeout', '5m'], { stdio: 'inherit' });
const bootstrapOutput = exec('uv', ['run', '--no-project', 'python', 'deploy/scripts/cellbox/bootstrap-template.py', sandboxImage], { env: {
  ...process.env, COCELL_KUBE_CONTEXT: context, COCELL_CELLBOX_NAMESPACE: namespace, CELLBOX_PROFILE: 'cocell-ci',
  CELLBOX_CLIENT_ID: 'cocell-ci', COCELL_CELLBOX_CREATE_TEMPLATE: '1', COCELL_CELLBOX_TEMPLATE_NAME: `cocell-ci-${suffix}`,
  COCELL_SANDBOX_IMAGE_TAG: `v0.0.${process.env.GITHUB_RUN_ID}`,
} });
const revisionId = /^CELLBOX_REVISION_ID=(.+)$/m.exec(bootstrapOutput)?.[1];
assert(revisionId, 'Template build did not produce a revision selector');
const templateId = /^Created template family ([A-Za-z0-9_-]+)$/m.exec(bootstrapOutput)?.[1];
webValues.cellbox.revisionId = revisionId;
const webValuesFile = join(work, 'co-cell-values.json');
await writeFile(webValuesFile, JSON.stringify(webValues), { mode: 0o600 });
exec('helm', ['upgrade', '--install', 'co-cell', 'deploy/helm/co-cell', '--kube-context', context, '-n', namespace,
  '-f', webValuesFile, '--wait', '--timeout', '5m'], { stdio: 'inherit' });
// The runner also hosts the cluster, so it can reach both Pod IPs directly.
const { spec: { selector } } = JSON.parse(exec('kubectl', kube(['get', 'service', 'co-cell', '-o', 'json'])));
const labels = Object.entries(selector).map(([key, value]) => `${key}=${value}`).join(',');
const { items: webPods } = JSON.parse(exec('kubectl', kube(['get', 'pods', '-l', labels, '-o', 'json'])));
const apiIPs = webPods.filter(pod => !pod.metadata.deletionTimestamp &&
  pod.status.conditions?.some(condition => condition.type === 'Ready' && condition.status === 'True'))
  .map(pod => pod.status.podIP);
assert(apiIPs.length === 2 && apiIPs.every(isIPv4) && apiIPs[0] !== apiIPs[1], 'Expected two distinct ready CoCell API Pods');
await appendFile(process.env.GITHUB_ENV, `COCELL_E2E_API_A_URL=http://${apiIPs[0]}:3001\nCOCELL_E2E_API_B_URL=http://${apiIPs[1]}:3001\n`);
// Keep the provenance, not configuration or credentials, in the uploaded report.
await mkdir('tmp/integration/ci', { recursive: true });
await writeFile('tmp/integration/ci/deployment.json', JSON.stringify({ commit: exec('git', ['rev-parse', 'HEAD']).trim(),
  cellboxCommit: exec('git', ['-C', cellbox, 'rev-parse', 'HEAD']).trim(), minioCommit, nodeName, images, sandboxImage,
  runtimeVersion: exec(process.env.CELLBOX_RUNSC_PATH, ['--version']).trim(),
  ...(templateId ? { templateId } : {}), revisionId, harnessDigest }, null, 2));
