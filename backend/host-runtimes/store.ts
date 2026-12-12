import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { connectorV1, type HostRuntimeSummary, type PairingCodeGrant, type WorkspaceRegistration, type WorkspaceScope } from '../../protocol/runtime-connector.js';
import { HttpError } from '../../util/errors.js';
import type { Session } from '../../protocol/types.js';
import { date, PROJECT_COLUMNS, projectValues, SESSION_COLUMNS, sessionFromRow, sessionValues } from '../infra/storage/relational-records.js';
import { isBoxId, type BoxRoute } from '../../protocol/cellbox-connector.mjs';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const workspaceIdFor = (runtimeId: string, path: string) => digest(runtimeId + '\0' + path);
const unauthorized = () => new ConnectorError(401, 'UNAUTHORIZED', 'Runtime 凭据无效或已撤销');
export class ConnectorError extends HttpError {
  constructor(status: number, readonly code: string, message: string) { super(status, message); }
}

function pathFormat(path: string) {
  const format = path.startsWith('/') ? posix : win32;
  if ((!path.startsWith('/') && !/^[A-Za-z]:\\/.test(path)) || /[\x00-\x1f\x7f]/.test(path)
    || !format.isAbsolute(path) || format.normalize(path) !== path
    || (path.endsWith(format.sep) && path !== format.parse(path).root))
    throw new HttpError(400, 'Workspace 必须使用 Host 校验后的规范绝对路径');
  return format;
}

interface RuntimeRow extends RowDataPacket {
  id: string; name: string; generation: number; connected: number; created_at: number; last_seen_at: number | null; revoked_at: number | null;
  codex?: number | null; claude?: number | null;
}
const runtimeColumns = 'id,name,generation,connected,created_at,last_seen_at,revoked_at';
interface BoxRow extends RowDataPacket {
  box_id: string; project_id: string; box_generation: number; runtime_id: string;
  generation: number; connected: number; last_seen_at: number | null; revoked_at: number | null;
}
const bindingFromRow = (row: BoxRow) => ({ boxId: row.box_id, projectId: row.project_id,
  boxGeneration: Number(row.box_generation), runtimeId: row.runtime_id });

export class HostRuntimeStore {
  constructor(private readonly pool: Pool, private readonly now = Date.now) {}

  async init() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS host_pairing_codes (
      code_hash CHAR(64) PRIMARY KEY, expires_at BIGINT NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS host_runtimes (
      id CHAR(36) PRIMARY KEY, name VARCHAR(100) NOT NULL, credential_hash CHAR(64) NOT NULL UNIQUE,
      generation BIGINT NOT NULL DEFAULT 0, connected BOOLEAN NOT NULL DEFAULT FALSE,
      created_at BIGINT NOT NULL, last_seen_at BIGINT NULL, revoked_at BIGINT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS host_runtime_engines (
      id CHAR(36) PRIMARY KEY, codex BOOLEAN NOT NULL, claude BOOLEAN NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS cellbox_connector_bindings (
      box_id VARCHAR(128) PRIMARY KEY, project_id CHAR(36) NOT NULL, box_generation BIGINT NOT NULL,
      runtime_id CHAR(36) NOT NULL UNIQUE
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS host_conversation_bindings (
      session_id CHAR(36) PRIMARY KEY, runtime_id CHAR(36) NOT NULL, workspace_id CHAR(64) NOT NULL,
      project_id CHAR(36) NOT NULL, agent_kind VARCHAR(32) NOT NULL, native_id CHAR(36) NOT NULL,
      import_mode VARCHAR(16) NULL, import_request_id CHAR(36) NULL, created_at BIGINT NOT NULL,
      UNIQUE (runtime_id,agent_kind,native_id), UNIQUE (project_id,import_request_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=ascii`);
  }

  private async transaction<T>(run: (db: PoolConnection) => Promise<T>): Promise<T> {
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      const result = await run(db);
      await db.commit();
      return result;
    } catch (error) { await db.rollback(); throw error; }
    finally { db.release(); }
  }

  async issueCode(): Promise<PairingCodeGrant> {
    const code = randomBytes(18).toString('base64url');
    const now = this.now(), expires = now + 5 * 60_000;
    await this.pool.query('DELETE FROM host_pairing_codes WHERE expires_at <= ?', [now]);
    await this.pool.query('INSERT INTO host_pairing_codes (code_hash,expires_at) VALUES (?,?)', [digest(code), expires]);
    return { code, expiresAt: new Date(expires).toISOString() };
  }

  async register(code: string, name: string) {
    return this.transaction(async db => {
      const [used] = await db.query<ResultSetHeader>('DELETE FROM host_pairing_codes WHERE code_hash=? AND expires_at>?', [digest(code), this.now()]);
      if (!used.affectedRows) throw new ConnectorError(401, 'INVALID_PAIRING_CODE', '配对码无效、已使用或已过期');
      const runtimeId = randomUUID(), credential = randomBytes(32).toString('base64url');
      await db.query('INSERT INTO host_runtimes (id,name,credential_hash,created_at) VALUES (?,?,?,?)', [runtimeId, name, digest(credential), this.now()]);
      return { runtimeId, credential };
    });
  }

  private async active(db: Pick<Pool, 'query'>, token: string, lock: boolean, box = false) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw unauthorized();
    const [rows] = await db.query<RuntimeRow[]>(`SELECT ${runtimeColumns} FROM host_runtimes WHERE credential_hash=?
      AND ${box ? '' : 'NOT '}EXISTS (SELECT 1 FROM cellbox_connector_bindings b WHERE b.runtime_id=host_runtimes.id)${lock ? ' FOR UPDATE' : ''}`, [digest(token)]);
    if (!rows[0] || rows[0].revoked_at !== null) throw unauthorized();
    return rows[0];
  }

  async authenticate(token: string, box = false) { await this.active(this.pool, token, false, box); }

  async bindBox(route: BoxRoute, secret: string) {
    const { boxId, projectId, boxGeneration } = route;
    if (!isBoxId(boxId) || !Number.isSafeInteger(boxGeneration) || boxGeneration < 1) throw new Error('Invalid Box identity');
    return this.transaction(async db => {
      // Serialize issuance for a project, including retries of the initial insert.
      const [projects] = await db.query<RowDataPacket[]>(`SELECT id FROM projects WHERE id=? AND removed_at IS NULL
        AND execution_mode='sandbox' FOR UPDATE`, [projectId]);
      if (!projects[0]) throw unauthorized();
      const [rows] = await db.query<BoxRow[]>(`SELECT b.*,r.generation,r.revoked_at,r.credential_hash FROM cellbox_connector_bindings b
        JOIN host_runtimes r ON r.id=b.runtime_id WHERE b.box_id=? FOR UPDATE`, [boxId]);
      const previous = rows[0];
      if (previous && (previous.project_id !== projectId || previous.revoked_at !== null)) throw unauthorized();
      if (previous && boxGeneration < Number(previous.box_generation))
        throw new ConnectorError(409, 'STALE_GENERATION', 'Box generation 已更换');
      const runtimeId = previous?.runtime_id ?? randomUUID();
      const credential = createHmac('sha256', secret).update(JSON.stringify(['cocell-box-v2', runtimeId, projectId, boxId, boxGeneration])).digest('base64url');
      let replacedGeneration: number | undefined;
      if (!previous) {
        await db.query('INSERT INTO host_runtimes (id,name,credential_hash,created_at) VALUES (?,?,?,?)',
          [runtimeId, 'Cellbox Connector', digest(credential), this.now()]);
        await db.query('INSERT INTO cellbox_connector_bindings (box_id,project_id,box_generation,runtime_id) VALUES (?,?,?,?)',
          [boxId, projectId, boxGeneration, runtimeId]);
      } else if (boxGeneration !== Number(previous.box_generation) || digest(credential) !== previous.credential_hash) {
        replacedGeneration = Number(previous.generation);
        await db.query('UPDATE cellbox_connector_bindings SET box_generation=? WHERE box_id=?', [boxGeneration, boxId]);
        await db.query('UPDATE host_runtimes SET credential_hash=?,connected=0 WHERE id=?', [digest(credential), runtimeId]);
      }
      return { binding: { boxId, projectId, boxGeneration, runtimeId }, credential, replacedGeneration };
    });
  }

  async boxBinding(boxId: string) {
    const [rows] = await this.pool.query<BoxRow[]>('SELECT * FROM cellbox_connector_bindings WHERE box_id=?', [boxId]);
    if (rows[0]) return bindingFromRow(rows[0]);
  }

  async boxScope({ boxId, projectId, boxGeneration }: BoxRoute) {
    const [rows] = await this.pool.query<BoxRow[]>(`SELECT b.*,r.generation,r.connected,r.last_seen_at,r.revoked_at,
      p.current_box_id,p.pending_sandbox_cleanup_json,p.sandbox_operation_json
      FROM cellbox_connector_bindings b JOIN host_runtimes r ON r.id=b.runtime_id
      JOIN projects p ON p.id=b.project_id WHERE b.box_id=? AND b.project_id=? AND p.removed_at IS NULL`, [boxId, projectId]);
    const row = rows[0];
    if (!row || row.revoked_at !== null) throw unauthorized();
    if (boxGeneration !== Number(row.box_generation)) throw new ConnectorError(409, 'STALE_GENERATION', 'Box generation 已更换');
    // Staged restore verifies the candidate before publishing it as current.
    const stored = (value: unknown) => typeof value === 'string' ? JSON.parse(value) : value;
    const operation = stored(row.sandbox_operation_json);
    if (row.current_box_id !== boxId && !(operation?.kind === 'restore' && operation.status === 'running'
      && stored(row.pending_sandbox_cleanup_json)?.some((candidate: { id: string }) => candidate.id === boxId))) throw unauthorized();
    if (!row.connected || row.last_seen_at === null || this.now() - Number(row.last_seen_at) >= connectorV1.timeoutMs)
      throw new ConnectorError(503, 'RUNTIME_OFFLINE', 'Box Connector 离线');
    return { runtimeId: row.runtime_id, generation: Number(row.generation) };
  }

  async registerWorkspace(token: string, path: string, name?: string): Promise<WorkspaceRegistration> {
    const format = pathFormat(path);
    return this.transaction(async db => {
      const { id: runtimeId } = await this.active(db, token, true);
      // One Project per Workspace in v1. Hash the bytes to preserve filesystem case
      // and avoid indexing long paths with the database's default collation.
      const workspaceId = workspaceIdFor(runtimeId, path);
      const [existing] = await db.query<RowDataPacket[]>('SELECT id,status,removed_at FROM projects WHERE workspace_id=? FOR UPDATE', [workspaceId]);
      if (existing[0]?.removed_at) throw new HttpError(409, '工作区项目已删除');
      if (existing[0]?.status === 'deleting') throw new HttpError(409, '工作区正在删除');
      if (existing[0]) return { runtimeId, workspaceId, projectId: existing[0].id, path };
      const projectId = randomUUID(), at = new Date(this.now()).toISOString();
      const values = projectValues({ id: projectId, workspaceId, runtimeId, name: name ?? (format.basename(path) || path).slice(0, 100),
        workingDirectory: path, executionMode: 'local', status: 'active', type: 1, requirementUrl: null, createdAt: at, updatedAt: at });
      await db.query(`INSERT INTO projects (${PROJECT_COLUMNS}) VALUES (${values.map(() => '?').join(',')})`, values);
      return { runtimeId, workspaceId, projectId, path };
    });
  }

  async connect(token: string, box = false) {
    return this.transaction(async db => {
      const row = await this.active(db, token, true, box);
      const generation = Number(row.generation) + 1;
      await db.query('UPDATE host_runtimes SET generation=?,connected=1,last_seen_at=? WHERE id=?', [generation, this.now(), row.id]);
      return { runtimeId: row.id, generation };
    });
  }

  async heartbeat(id: string, generation: number, workspace?: WorkspaceScope, engines?: NonNullable<HostRuntimeSummary['engines']>) {
    return this.transaction(async db => {
      const [rows] = await db.query<RuntimeRow[]>('SELECT generation,connected,last_seen_at,revoked_at FROM host_runtimes WHERE id=? FOR UPDATE', [id]);
      if (!rows[0] || rows[0].revoked_at !== null) throw unauthorized();
      if (!rows[0].connected || Number(rows[0].generation) !== generation)
        throw new ConnectorError(409, 'STALE_GENERATION', 'Runtime 连接已被替换');
      const now = this.now();
      if (rows[0].last_seen_at === null || now - Number(rows[0].last_seen_at) >= connectorV1.timeoutMs)
        throw new ConnectorError(408, 'HEARTBEAT_TIMEOUT', '心跳已过期，请重新连接');
      let rejectedWorkspace;
      if (workspace) {
        const { workspaceId, projectId, path } = workspace;
        if (workspaceId !== workspaceIdFor(id, path)) throw new ConnectorError(403, 'WORKSPACE_DENIED', '目录未获授权');
        const [grants] = await db.query<RowDataPacket[]>(`SELECT id,working_directory FROM projects
          WHERE runtime_id=? AND workspace_id=? AND removed_at IS NULL AND status IN ('active','completed','archived') FOR UPDATE`, [id, workspaceId]);
        const grant = grants[0];
        if (grant && grant.working_directory !== path) throw new ConnectorError(403, 'WORKSPACE_DENIED', '目录未获授权');
        if (!grant || (projectId !== undefined && grant.id !== projectId)) rejectedWorkspace = { workspaceId, projectId };
      }
      await db.query('UPDATE host_runtimes SET last_seen_at=? WHERE id=?', [now, id]);
      if (engines) await db.query(`INSERT INTO host_runtime_engines (id,codex,claude) VALUES (?,?,?)
        ON DUPLICATE KEY UPDATE codex=VALUES(codex),claude=VALUES(claude)`,
        [id, Number(engines.includes('codex')), Number(engines.includes('claude-code'))]);
      return rejectedWorkspace;
    });
  }

  async executionScope(projectId: string, write: boolean) {
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT p.workspace_id,p.runtime_id,p.working_directory,p.status,
      r.generation,r.connected,r.last_seen_at,r.revoked_at
      FROM projects p JOIN host_runtimes r ON r.id=p.runtime_id WHERE p.id=? AND p.removed_at IS NULL`, [projectId]);
    const row = rows[0];
    if (!row?.workspace_id || !['active', 'completed', 'archived'].includes(row.status) || (write && row.status !== 'active'))
      throw new ConnectorError(403, 'WORKSPACE_DENIED', '项目工作区当前未授权');
    if (row.revoked_at !== null) throw unauthorized();
    if (!row.connected || row.last_seen_at === null || this.now() - Number(row.last_seen_at) >= connectorV1.timeoutMs)
      throw new ConnectorError(503, 'RUNTIME_OFFLINE', 'Host Connector 离线');
    if (row.workspace_id !== workspaceIdFor(row.runtime_id, row.working_directory))
      throw new ConnectorError(403, 'WORKSPACE_DENIED', '项目工作区当前未授权');
    return { runtimeId: row.runtime_id as string, generation: Number(row.generation),
      workspace: { projectId, workspaceId: row.workspace_id as string, path: row.working_directory as string } };
  }

  async boundTitles(projectId: string, kind: Session['agentKind'], nativeIds: string[]) {
    if (!nativeIds.length) return new Map<string, string>();
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT b.native_id,s.title FROM host_conversation_bindings b
      JOIN sessions s ON s.id=b.session_id AND s.project_id=b.project_id AND s.thread_id=b.native_id AND s.agent_kind=b.agent_kind
      WHERE b.project_id=? AND b.agent_kind=? AND b.native_id IN (${nativeIds.map(() => '?').join(',')})`,
    [projectId, kind, ...nativeIds]);
    return new Map<string, string>(rows.map(row => [row.native_id, row.title]));
  }

  async importedSession(projectId: string, requestId: string, kind: Session['agentKind'], nativeId: string) {
    // A reused request key must fail even when the requested thread also has a binding.
    const [requests] = await this.pool.query<RowDataPacket[]>(`SELECT agent_kind,native_id FROM host_conversation_bindings
      WHERE project_id=? AND import_request_id=?`, [projectId, requestId]);
    if (requests[0] && (requests[0].agent_kind !== kind || requests[0].native_id !== nativeId))
      throw new ConnectorError(409, 'REQUEST_CONFLICT', '导入请求标识已用于另一条原生会话');
    const [rows] = await this.pool.query<RowDataPacket[]>(`SELECT b.session_id,b.project_id,b.workspace_id,p.workspace_id AS current_workspace
      FROM projects p JOIN host_conversation_bindings b ON b.runtime_id=p.runtime_id
      WHERE p.id=? AND b.agent_kind=? AND b.native_id=?`, [projectId, kind, nativeId]);
    const binding = rows[0];
    if (!binding) return;
    if (binding.project_id !== projectId || binding.workspace_id !== binding.current_workspace)
      throw new ConnectorError(409, 'BINDING_CONFLICT', '此原生会话已绑定其他项目，请在原项目中打开');
    const [sessions] = await this.pool.query<RowDataPacket[]>(`SELECT ${SESSION_COLUMNS} FROM sessions
      WHERE id=? AND project_id=? AND agent_kind=? AND thread_id=?`, [binding.session_id, projectId, kind, nativeId]);
    if (!sessions[0]) throw new ConnectorError(409, 'BINDING_REMOVED', '原绑定会话已删除或失效，无法重新导入');
    return sessionFromRow(sessions[0]);
  }

  async bindConversation(session: Session, nativeId: string, importRequestId?: string) {
    if (!session.projectId) throw new ConnectorError(403, 'WORKSPACE_DENIED', '项目工作区当前未授权');
    try {
      await this.transaction(async db => {
        const [projects] = await db.query<RowDataPacket[]>(`SELECT id,runtime_id,workspace_id,working_directory,status FROM projects
          WHERE id=? AND removed_at IS NULL FOR UPDATE`, [session.projectId]);
        const project = projects[0];
        if (!project?.workspace_id || project.working_directory !== session.settings.workingDirectory
          || !['active', 'completed', 'archived'].includes(project.status) || importRequestId && project.status !== 'active')
          throw new ConnectorError(403, 'WORKSPACE_DENIED', '项目工作区当前未授权');
        const [bindings] = await db.query<RowDataPacket[]>('SELECT native_id,import_request_id,agent_kind FROM host_conversation_bindings WHERE session_id=? FOR UPDATE', [session.id]);
        if (bindings[0]) {
          if (bindings[0].native_id !== nativeId || bindings[0].agent_kind !== session.agentKind
            || importRequestId && bindings[0].import_request_id !== importRequestId)
            throw new ConnectorError(409, 'BINDING_CONFLICT', '原生会话绑定冲突');
          return;
        }
        await db.query(`INSERT INTO host_conversation_bindings
          (session_id,runtime_id,workspace_id,project_id,agent_kind,native_id,import_mode,import_request_id,created_at)
          VALUES (?,?,?,?,?,?,?,?,?)`, [session.id, project.runtime_id, project.workspace_id, project.id, session.agentKind, nativeId,
          importRequestId ? 'direct' : null, importRequestId ?? null, this.now()]);
        if (importRequestId) {
          const values = sessionValues({ ...session, threadId: nativeId });
          await db.query(`INSERT INTO sessions (${SESSION_COLUMNS}) VALUES (${values.map(() => '?').join(',')})`, values);
        } else {
          const [result] = await db.query<ResultSetHeader>(`UPDATE sessions SET thread_id=?, updated_at=GREATEST(updated_at,?) WHERE id=? AND project_id=? AND agent_kind=?
            AND (thread_id IS NULL OR thread_id=?)`, [nativeId, date(new Date(this.now()).toISOString()), session.id, session.projectId, session.agentKind, nativeId]);
          if (!result.affectedRows) throw new ConnectorError(409, 'BINDING_CONFLICT', '无法保存原生会话绑定');
        }
      });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ER_DUP_ENTRY')
        throw new ConnectorError(409, 'BINDING_CONFLICT', '此原生会话已有可写绑定');
      throw error;
    }
  }

  async disconnect(id: string, generation: number) {
    await this.pool.query('UPDATE host_runtimes SET connected=0 WHERE id=? AND generation=?', [id, generation]);
  }

  async revoke(id: string) {
    const [result] = await this.pool.query<ResultSetHeader>('UPDATE host_runtimes SET revoked_at=COALESCE(revoked_at,?),connected=0 WHERE id=?', [this.now(), id]);
    if (!result.affectedRows) throw new HttpError(404, 'Runtime 不存在');
  }

  async list(ids?: string[]): Promise<HostRuntimeSummary[]> {
    if (ids?.length === 0) return [];
    const where = ` WHERE NOT EXISTS (SELECT 1 FROM cellbox_connector_bindings b WHERE b.runtime_id=r.id)`
      + (ids ? ` AND r.id IN (${ids.map(() => '?').join(',')})` : '');
    const columns = runtimeColumns.split(',').map(column => 'r.' + column).join(',');
    const [rows] = await this.pool.query<RuntimeRow[]>(`SELECT ${columns},e.codex,e.claude
      FROM host_runtimes r LEFT JOIN host_runtime_engines e ON e.id=r.id${where} ORDER BY r.created_at,r.id`, ids ?? []);
    const iso = (ms: number) => new Date(Number(ms)).toISOString();
    return rows.map(r => ({ id: r.id, name: r.name, kind: 'host', configurationMode: 'native', protocolVersion: 1,
      status: r.revoked_at !== null ? 'revoked' : r.connected && r.last_seen_at !== null && this.now() - Number(r.last_seen_at) < connectorV1.timeoutMs ? 'online' : 'offline',
      generation: Number(r.generation), createdAt: iso(r.created_at), lastSeenAt: r.last_seen_at === null ? null : iso(r.last_seen_at),
      revokedAt: r.revoked_at === null ? null : iso(r.revoked_at),
      ...(r.codex === null || r.codex === undefined ? {} : { engines: [...(r.codex ? ['codex' as const] : []), ...(r.claude ? ['claude-code' as const] : [])] }) }));
  }
}
