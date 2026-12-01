import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { DefectReference, DefectRepair } from '../../protocol/defect-types.js';

export interface DefectBinding {
  projectId: string;
  defectKey: string;
  sessionId: string;
  submission: DefectRepair['submission'];
  reference: DefectReference;
}

type BindingRow = RowDataPacket & {
  project_id: string; defect_key: string; session_id: string;
  submission: DefectBinding['submission']; defect_id: string; title: string; url: string;
};

export class DefectStore {
  constructor(private readonly pool: Pool) {}

  async init() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS project_defect_repairs (
      project_id CHAR(36) NOT NULL, defect_key CHAR(64) NOT NULL, session_id CHAR(36) NOT NULL,
      submission ENUM('ready','unconfirmed','submitted') NOT NULL,
      defect_id VARCHAR(40) NOT NULL, title VARCHAR(255) NOT NULL, url TEXT NOT NULL,
      PRIMARY KEY(project_id,defect_key), UNIQUE KEY defect_repair_session(session_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  }

  private binding(row: BindingRow): DefectBinding {
    return { projectId: row.project_id, defectKey: row.defect_key, sessionId: row.session_id, submission: row.submission,
      reference: { id: row.defect_id, title: row.title, url: row.url } };
  }

  async list(projectId: string) {
    const [rows] = await this.pool.execute<BindingRow[]>('SELECT * FROM project_defect_repairs WHERE project_id=?', [projectId]);
    return rows.map(row => this.binding(row));
  }

  async forSession(projectId: string, sessionId: string) {
    const [rows] = await this.pool.execute<BindingRow[]>(`SELECT repair.* FROM project_defect_repairs repair JOIN sessions s
      ON s.id=repair.session_id AND s.project_id=repair.project_id WHERE repair.project_id=? AND repair.session_id=?`, [projectId, sessionId]);
    return rows[0] ? this.binding(rows[0]) : undefined;
  }

  async reserve(binding: DefectBinding) {
    await this.pool.execute(`INSERT INTO project_defect_repairs(project_id,defect_key,session_id,submission,defect_id,title,url)
      VALUES(?,?,?,?,?,?,?)`, [binding.projectId, binding.defectKey, binding.sessionId, binding.submission,
      binding.reference.id, binding.reference.title, binding.reference.url]);
  }

  async claimSubmission(binding: DefectBinding) {
    const [result] = await this.pool.execute<ResultSetHeader>(
      "UPDATE project_defect_repairs SET submission='unconfirmed' WHERE session_id=? AND submission='ready'", [binding.sessionId]);
    return result.affectedRows === 1;
  }

  async confirmSubmission(binding: DefectBinding) {
    await this.pool.execute("UPDATE project_defect_repairs SET submission='submitted' WHERE session_id=?", [binding.sessionId]);
  }
}
