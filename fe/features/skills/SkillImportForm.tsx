import { useRef, useState, type FormEvent } from 'react';
import type { SkillImportUpload, SkillSummary, SkillZipImportRequest } from '../../../protocol/skill-types';
import { api } from '../../lib/api';
import { SkillNameField } from './SkillPackageEditor';

type Props = {
  kind: 'github' | 'zip';
  skill?: SkillSummary;
  busy: boolean;
  onCancel: () => void;
  onImport: (operation: (signal: AbortSignal) => Promise<SkillSummary>) => void;
};

export default function SkillImportForm({ kind, skill, busy, onCancel, onImport }: Props) {
  const source = skill?.source.kind === 'github' ? skill.source : undefined;
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [repository, setRepository] = useState(source?.repository ?? '');
  const [directory, setDirectory] = useState(source?.directory ?? '');
  const [ref, setRef] = useState(source?.ref ?? '');
  const [file, setFile] = useState<File>();
  const [receipt, setReceipt] = useState<SkillImportUpload>();
  const [stage, setStage] = useState<'upload' | 'import'>();
  const fileInput = useRef<HTMLInputElement>(null);
  const title = kind === 'github'
    ? (skill ? '更新 GitHub Skill' : '导入 GitHub Skill')
    : (skill ? '更新 ZIP 包' : '导入 ZIP');

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (kind === 'github') {
      const path = skill ? '/api/skills/' + encodeURIComponent(skill.id) + '/github' : '/api/skills/github';
      const body = skill ? { ref: ref.trim(), expectedRevision: skill.revision }
        : { name, repository: repository.trim(), directory, ref: ref.trim() };
      onImport(signal => api<SkillSummary>(path, { method: skill ? 'PUT' : 'POST', body: JSON.stringify(body), signal }));
      return;
    }
    if (!file) return;
    onImport(async signal => {
      let uploaded = receipt;
      if (!uploaded) {
        setStage('upload');
        const body = new FormData();
        body.append('file', file);
        uploaded = await api<SkillImportUpload>('/api/skill-imports', { method: 'POST', body, signal });
        setReceipt(uploaded);
      }
      setStage('import');
      const params = { importId: uploaded.importId, name, description: description.trim() };
      const body: SkillZipImportRequest = skill ? { ...params, skillId: skill.id, expectedRevision: skill.revision } : params;
      return api<SkillSummary>('/api/skills/import-zip', { method: 'POST', body: JSON.stringify(body), signal });
    });
  }

  return <form className="skill-form" aria-label={title} onSubmit={submit}>
    <h2>{title}</h2>
    <fieldset disabled={busy}>
      {kind === 'github' ? <>
        {!skill && <SkillNameField name={name} onChange={setName} />}
        <label>GitHub 仓库<input type="url" value={repository} maxLength={300} required readOnly={Boolean(skill)}
          placeholder="https://github.com/owner/repo" onChange={event => setRepository(event.target.value)} /></label>
        <label>仓库子目录<input value={directory} maxLength={1024} readOnly={Boolean(skill)} placeholder="留空使用仓库根目录"
          onChange={event => setDirectory(event.target.value)} /></label>
        <label>Git 引用<input value={ref} maxLength={255} placeholder="留空使用 HEAD" onChange={event => setRef(event.target.value)} /></label>
      </> : <>
        {skill && <p className="skill-note">导入后将替换此 Skill 的整个文件包。</p>}
        <SkillNameField name={name} onChange={setName} disabled={Boolean(receipt)} />
        <label>描述<textarea value={description} maxLength={500} rows={2} disabled={Boolean(receipt)}
          onChange={event => setDescription(event.target.value)} /></label>
        <label>ZIP 文件<input type="file" ref={fileInput} accept=".zip,application/zip" required onChange={event => {
          setFile(event.target.files?.[0]);
          setReceipt(undefined);
        }} /></label>
        {receipt && <div className="skill-actions">
          <span className="skill-note">已上传，可继续使用此文件导入。</span>
          <button className="secondary-button" type="button" onClick={() => {
            if (fileInput.current) fileInput.current.value = '';
            setFile(undefined);
            setReceipt(undefined);
            fileInput.current?.focus();
          }}>重新选择文件</button>
        </div>}
      </>}
    </fieldset>
    {busy && <p className="skill-note" role="status">{kind === 'github' ? '正在从 GitHub 获取 Skill…'
      : stage === 'upload' ? '正在上传 ZIP…' : '正在导入 ZIP…'}</p>}
    <div className="skill-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>取消</button>
      <button type="submit" className="primary-button" disabled={busy}>{title}</button>
    </div>
  </form>;
}
