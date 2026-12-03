import type { CellboxTemplateRevision } from '../../packages/sandbox/src/providers/cellbox/client.js';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const entry = 'docker run -w /home/agent/workspace --entrypoint /opt/cellbox/bin/cellbox-container-agent';

export function prepareImageRequest(url: string) {
  return {
    url,
    platform: 'linux/amd64' as const,
    runCommand: `${entry} ${quote(url)} mounted-workload`,
  };
}

export function isMountedImageRevision(revision: CellboxTemplateRevision, profileId: string) {
  const { baseImage, image, resolvedBaseImage, runCommand, buildCommand } = revision;
  if (revision.profileId !== profileId || buildCommand || image !== resolvedBaseImage ||
      !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) return false;
  // CoCell quotes image arguments. The deployment CLI omits quotes for simple digest references.
  return runCommand === prepareImageRequest(baseImage).runCommand || runCommand === `${entry} ${baseImage} mounted-workload`;
}
