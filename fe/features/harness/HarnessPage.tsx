import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { CellboxHarnessCatalog, HarnessImport } from '../../../protocol/harness-types';
import { api, errorMessage } from '../../lib/api';
import '../projects/ProjectsPage.css';
import '../images/ImagesPage.css';
import './HarnessPage.css';

const releasesPath = '/api/harness-releases';

export default function HarnessPage({ onMenu, onBack }: { onMenu: () => void; onBack: () => void }) {
  const [catalog, setCatalog] = useState<CellboxHarnessCatalog>();
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [importError, setImportError] = useState('');
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [image, setImage] = useState('');
  const lifetime = useRef<AbortController | null>(null);

  async function reload(signal: AbortSignal) {
    setLoading(true);
    setLoadError('');
    try {
      setCatalog(await api<CellboxHarnessCatalog>(releasesPath, { signal }));
    } catch (error) {
      if (!signal.aborted) setLoadError(errorMessage(error));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    void reload(controller.signal);
    return () => controller.abort();
  }, []);

  async function importRelease(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || importing) return;
    setImportError('');
    setNotice('');
    const reference = image.trim();
    if (!/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(reference)) {
      setImportError('请输入完整的 repository@sha256:digest 镜像引用。');
      return;
    }
    setImporting(true);
    try {
      let operation = await api<HarnessImport>(releasesPath, { method: 'POST', body: JSON.stringify({ image: reference }), signal });
      const deadline = Date.now() + 16 * 60_000;
      const path = `${releasesPath}/imports/${encodeURIComponent(operation.id)}`;
      while (operation.status === 'queued' || operation.status === 'running') {
        if (Date.now() >= deadline) throw new Error('等待导入结果超时，请刷新版本列表。');
        await new Promise(resolve => setTimeout(resolve, 1500));
        signal.throwIfAborted();
        operation = await api<HarnessImport>(path, { signal });
      }
      if (operation.status !== 'succeeded') throw new Error(operation.error || 'Harness 导入失败。');
      setImage('');
      setNotice('Harness 镜像已导入。');
      await reload(signal);
    } catch (error) {
      if (!signal.aborted) setImportError(errorMessage(error));
    } finally {
      if (!signal.aborted) setImporting(false);
    }
  }

  async function copyReference(reference: string) {
    try {
      await navigator.clipboard.writeText(reference);
      setNotice('已复制镜像引用。');
    } catch {
      setNotice('无法访问剪贴板，可以选中镜像引用手动复制。');
    }
  }

  return <main className="main-pane projects-page harness-page">
    <header className="topbar">
      <button className="icon-button mobile-only" aria-label="打开导航" onClick={onMenu}>☰</button>
      <div className="breadcrumbs"><span>系统管理</span><span className="slash">/</span><strong>Harness</strong></div>
      <button className="secondary-button" onClick={onBack}>返回对话</button>
    </header>
    <div className="projects-scroll">
      <div className="projects-heading">
        <div>
          <h1>Harness 管理</h1>
          {catalog?.repository && <div className="image-reference"><span>可信镜像仓库</span><code>{catalog.repository}</code></div>}
        </div>
        <button className="secondary-button" disabled={loading || importing}
          onClick={() => { if (lifetime.current) void reload(lifetime.current.signal); }}>刷新</button>
      </div>
      {catalog?.repository && <section className="project-create-panel">
        <h2>导入 Harness 镜像</h2>
        <form className="project-form" onSubmit={event => void importRelease(event)}>
          <label>镜像引用
            <input value={image} onChange={event => setImage(event.target.value)} required disabled={importing}
              placeholder={`${catalog.repository}@sha256:…`} autoCapitalize="none" autoComplete="off" spellCheck={false} maxLength={2048} />
          </label>
          {importError && <p className="project-error" role="alert">{importError}</p>}
          <div className="project-form-actions">
            <button className="primary-button" disabled={importing || !image.trim()} type="submit">{importing ? '导入中…' : '按 digest 导入'}</button>
          </div>
        </form>
      </section>}
      {catalog && !catalog.repository && <p className="project-notice">当前运行配置尚未指定可信 Harness 镜像仓库。</p>}
      {notice && <p className="project-notice" role="status">{notice}</p>}
      {loadError && <p className="project-error project-page-error" role="alert">{loadError}</p>}
      <section aria-labelledby="harness-versions">
        <div className="projects-toolbar"><h2 id="harness-versions">已导入版本{catalog && <span>{catalog.releases.length}</span>}</h2></div>
        {loading && !catalog && <p className="projects-empty" role="status">正在读取 Harness 版本…</p>}
        {catalog && !catalog.releases.length && <p className="projects-empty">尚未导入 Harness 镜像。</p>}
        <div className="image-library">
          {catalog?.releases.map(release => <article className="image-card harness-release" key={release.image}>
            <header>
              <div>
                <h2><code>sha256:{release.image.split('@sha256:')[1]?.slice(0, 12)}</code></h2>
                <time dateTime={release.importedAt}>{new Date(release.importedAt).toLocaleString('zh-CN')}</time>
              </div>
              <button className="secondary-button" onClick={() => void copyReference(release.image)}>复制镜像引用</button>
            </header>
            <div className="image-reference"><span>镜像引用</span><code>{release.image}</code></div>
            <div className="image-reference"><span>Harness 内容 SHA-256</span><code>{release.harnessRevision}</code></div>
            <div className="image-version">
              <div className="image-version-heading"><strong>模板版本引用</strong></div>
              {release.templates.length ? <ul>
                {release.templates.map(template => <li key={template.revisionId}>
                  {template.templateName} · {template.version} · <code>{template.revisionId}</code>
                  {template.status === 'retired' && ' · 已退休'}
                </li>)}
              </ul> : <p className="project-form-hint">暂无模板版本固定到此 Harness。</p>}
            </div>
          </article>)}
        </div>
      </section>
    </div>
  </main>;
}
