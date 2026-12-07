import { useState, type FormEvent } from 'react';
import { Document, Scalar, isMap, isScalar, parseDocument } from 'yaml';
import type { SkillSummary } from '../../../protocol/skill-types';
import { errorMessage } from '../../lib/api';

const header = /^\uFEFF?---[ \t]*\r?\n((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/;

function splitMarkdown(markdown: string) {
  const match = header.exec(markdown);
  if (match) {
    const document = parseDocument(match[1], { logLevel: 'silent' });
    if (!document.errors.length && (isMap(document.contents) || document.contents === null)) {
      return { document, instructions: markdown.slice(match[0].length) };
    }
  }
  return { document: new Document(), instructions: markdown };
}

export function skillInstructions(markdown: string) {
  return splitMarkdown(markdown).instructions;
}

export function skillMarkdown(original: string, name: string, description: string, instructions: string) {
  const { document } = splitMarkdown(original);
  for (const [key, value] of Object.entries({ name, description })) {
    const previous = document.get(key, true);
    const scalar = new Scalar(value);
    if (isScalar(previous)) {
      scalar.anchor = previous.anchor;
      scalar.comment = previous.comment;
      scalar.commentBefore = previous.commentBefore;
    }
    document.set(key, scalar);
  }
  return ['---\n', document.toString({ directives: false, lineWidth: 0 }), '---\n', instructions].join('');
}

export type LocalSkillInput = { name: string; description: string; content: string };

export function SkillNameField({ name, onChange, disabled }: {
  name: string; onChange: (name: string) => void; disabled?: boolean;
}) {
  return <label>Skill 名称
    <input value={name} onChange={event => onChange(event.target.value)} required maxLength={64}
      disabled={disabled} pattern={'[a-z0-9][a-z0-9\\-]{0,63}'} title="使用小写字母、数字和连字符，首字符为字母或数字" />
  </label>;
}

export default function SkillPackageEditor({ skill, original = '', busy, onCancel, onSave }: {
  skill?: SkillSummary; original?: string; busy: boolean; onCancel: () => void;
  onSave: (input: LocalSkillInput) => void;
}) {
  const [name, setName] = useState(skill?.name ?? '');
  const [description, setDescription] = useState(skill?.description ?? '');
  const [instructions, setInstructions] = useState(() => skillInstructions(original));
  const [error, setError] = useState('');
  const title = skill ? '编辑 Skill' : '新建 Skill';

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    const trimmedDescription = description.trim();
    try {
      const content = skillMarkdown(original, name, trimmedDescription, instructions);
      onSave({ name, description: trimmedDescription, content });
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }

  return <form className="skill-form" aria-label={title} onSubmit={submit}>
    <h2>{title}</h2>
    {error && <p className="skill-error" role="alert">{error}</p>}
    <fieldset disabled={busy}>
      <SkillNameField name={name} onChange={setName} />
      <label>描述<textarea value={description} maxLength={500} rows={2} onChange={event => setDescription(event.target.value)} /></label>
      <label>使用说明<textarea className="skill-text-editor" value={instructions} rows={12} spellCheck={false}
        onChange={event => setInstructions(event.target.value)} /></label>
    </fieldset>
    <div className="skill-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>取消</button>
      <button type="submit" className="primary-button" disabled={busy}>保存 Skill</button>
    </div>
  </form>;
}

export type SkillTextFile = { path: string; content: string };

export function SkillTextFileEditor({ file, existingPaths, busy, onCancel, onSave }: {
  file?: SkillTextFile; existingPaths: string[]; busy: boolean; onCancel: () => void;
  onSave: (file: SkillTextFile) => void;
}) {
  const [path, setPath] = useState(file?.path ?? '');
  const [content, setContent] = useState(file?.content ?? '');
  const [error, setError] = useState('');
  const title = file ? '编辑文件' : '添加文本文件';

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const nextPath = file?.path ?? path;
    if (!nextPath || (!file && existingPaths.includes(nextPath))) {
      setError(nextPath ? '此文件路径已存在。' : '请输入文件路径。');
      return;
    }
    setError('');
    onSave({ path: nextPath, content });
  }

  return <form className="skill-form" aria-label={title} onSubmit={submit}>
    <h2>{title}</h2>
    {error && <p className="skill-error" role="alert">{error}</p>}
    <fieldset disabled={busy}>
      {file ? <p className="skill-file-path"><code>{file.path}</code></p> :
        <label>文件路径<input value={path} maxLength={2048} required placeholder="例如 guides/example.md" onChange={event => {
          setPath(event.target.value);
          setError('');
        }} /></label>}
      <label>文件内容<textarea className="skill-text-editor" value={content} rows={12} spellCheck={false}
        onChange={event => setContent(event.target.value)} /></label>
    </fieldset>
    <div className="skill-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>取消</button>
      <button type="submit" className="primary-button" disabled={busy}>保存文件</button>
    </div>
  </form>;
}
