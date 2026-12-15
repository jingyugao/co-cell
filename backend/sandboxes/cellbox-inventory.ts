import type { ProjectSummary, SandboxInventory, SandboxRecord, SessionSummary } from '../../protocol/types.js';
import type { CellboxSandboxProvider } from '../../packages/sandbox/src/providers/cellbox/index.js';
import type { SandboxInventoryReader } from './inventory.js';
/** Reports only the API client's boxes; listing never resumes a suspended Pod. */
export class CellboxSandboxInventory implements SandboxInventoryReader {
    constructor(private readonly provider: CellboxSandboxProvider) { }
    async read(sessions: SessionSummary[], projects: ProjectSummary[] = []): Promise<SandboxInventory> {
        const inventory = await this.provider.listInventory();
        const rows = [...inventory.boxes.map(row => ({ ...row, inventorySource: 'kubernetes' as const })),
            ...inventory.checkpoints.map(row => ({ ...row, inventorySource: 'node' as const }))];
        const byId = new Map(projects.map(project => [project.id, project]));
        const byBox = new Map(projects.filter(project => project.sandbox).map(project => [project.sandbox!.id, project]));
        // A preserved failed source remains owned even after its replacement becomes current.
        for (const project of projects) for (const ref of project.remoteArchives ?? []) {
            if (ref.storageType === 'cellbox-volume' && ref.sourceSandboxId && !byBox.has(ref.sourceSandboxId))
                byBox.set(ref.sourceSandboxId, project);
        }
        const associations = new Map<string, NonNullable<SandboxRecord['sessions']>>();
        for (const session of sessions) {
            const id = session.projectId ? byId.get(session.projectId)?.sandbox?.id : session.sandbox?.id;
            if (!id)
                continue;
            const entries = associations.get(id) ?? [];
            entries.push({ id: session.id, title: session.title, status: session.status });
            associations.set(id, entries);
        }
        return { enabled: true, fetchedAt: new Date().toISOString(), sandboxes: rows.map(row => {
                const project = byBox.get(row.id), linked = associations.get(row.id) ?? [];
                const paused = row.phase === 'suspended';
                return { id: row.id, template: row.profileId, phase: row.phase, inventorySource: row.inventorySource,
                    image: { reference: row.image, id: row.imageId ?? row.image, repoDigests: [] },
                    state: row.phase === 'running' ? 'running' : paused ? 'paused' : 'unknown',
                    cpuCount: 0, memoryMB: 0, startedAt: row.createdAt, endAt: '',
                    sessions: linked, session: linked[0] ?? null,
                    metrics: null, metricsSource: 'cellbox', metricsStatus: paused ? 'paused' : 'unavailable',
                    project: project ? { id: project.id, name: project.name, requirementUrl: project.requirementUrl, sessionCount: project.sessionCount } : null,
                    dangling: !project,
                };
            }) };
    }
}
