import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { MODEL_OPTIONS } from '../../../util/models';
import type { ModelOption } from '../../../protocol/model-types';
import { claudeEffortLevels, type ClaudeEffort, type Settings } from '../../../protocol/types';
import { errorMessage } from '../../lib/api';
import { useMobileLayout } from './useMobileViewport';
import './ModelPicker.css';

type ModelSettings = Pick<Settings, 'model' | 'modelEntryId' | 'modelReasoningEffort' | 'fastMode' | 'claudeEffort'>;
const efforts: Record<Settings['modelReasoningEffort'], string> = {
  minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra', persistent: 'Persistent',
};
const claudeEfforts: Record<ClaudeEffort, string> = {
  default: '默认', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max',
};

function SelectArrows() {
  return <svg className="model-config-arrows" width="14" height="18" viewBox="0 0 14 18" fill="none" aria-hidden="true"><path d="m4 6 3-3 3 3M4 12l3 3 3-3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function ModelConfiguration({ current, defaults, choices, managed, strict, isClaude, disabled, anchor, onSave, onClose }: {
  current: ModelSettings; defaults?: ModelSettings; choices: readonly ModelOption[]; managed: boolean; strict: boolean; isClaude: boolean; disabled: boolean;
  anchor: RefObject<HTMLButtonElement | null>;
  onSave: (patch: Partial<ModelSettings>) => Promise<void>; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const mobile = useMobileLayout();
  const [draft, setDraft] = useState(current);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement as HTMLElement | null;
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    return () => { dialog.close(); if (previous?.isConnected) previous.focus(); };
  }, []);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (mobile) {
      for (const property of ['left', 'top', 'max-height']) dialog.style.removeProperty(property);
      return;
    }
    const position = () => {
      const trigger = anchor.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const above = rect.top - 20, below = window.innerHeight - rect.bottom - 20;
      const opensAbove = above >= below;
      dialog.style.maxHeight = `${Math.max(0, Math.min(480, opensAbove ? above : below))}px`;
      dialog.style.left = `${Math.max(12, Math.min(rect.right - dialog.offsetWidth, window.innerWidth - dialog.offsetWidth - 12))}px`;
      dialog.style.top = `${opensAbove ? Math.max(12, rect.top - dialog.offsetHeight - 8) : rect.bottom + 8}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(dialog);
    if (anchor.current) observer.observe(anchor.current);
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [anchor, mobile]);

  async function save() {
    if (disabled || saving.current) return;
    const patch: Partial<ModelSettings> = {};
    if (draft.model !== current.model || draft.modelEntryId !== current.modelEntryId) {
      patch.model = draft.model;
      patch.modelEntryId = draft.modelEntryId;
    }
    if (isClaude) {
      if ((draft.claudeEffort ?? 'default') !== (current.claudeEffort ?? 'default')) patch.claudeEffort = draft.claudeEffort ?? 'default';
    } else {
      if (draft.modelReasoningEffort !== current.modelReasoningEffort) patch.modelReasoningEffort = draft.modelReasoningEffort;
      if (Boolean(draft.fastMode) !== Boolean(current.fastMode)) patch.fastMode = Boolean(draft.fastMode);
    }
    if (!Object.keys(patch).length) { onClose(); return; }
    saving.current = true;
    setPending(true);
    setError('');
    try { await onSave(patch); onClose(); }
    catch (err) { setError(errorMessage(err)); }
    finally { saving.current = false; setPending(false); }
  }

  const currentId = managed ? draft.modelEntryId || '' : draft.model;
  const selected = strict ? choices.find(option => option.id === currentId && option.model === draft.model)
    : choices.find(option => option.id === currentId) ?? choices.find(option => option.channelId === 'agent' && option.model === draft.model);
  const value = selected?.id ?? (strict ? '' : currentId);
  const locked = disabled || pending;
  return createPortal(<dialog ref={ref} className="model-config" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!pending) onClose(); }}
    onClick={event => {
      if (pending || event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose();
    }}>
    <div className="model-config-handle" aria-hidden="true" />
    <h2 id={titleId}>配置</h2>
    <form onSubmit={event => { event.preventDefault(); void save(); }} aria-busy={pending}>
      <fieldset className="model-config-fields" disabled={locked}>
        <label className="model-config-row"><span>模型</span><span className="model-config-value" title={selected?.label || draft.model}>{selected?.label || draft.model || '选择模型'}</span><SelectArrows />
          <select aria-label="模型" value={value} onChange={event => {
            const choice = choices.find(option => option.id === event.target.value);
            if (choice) setDraft(previous => ({ ...previous, model: choice.model, modelEntryId: managed ? choice.id : undefined }));
          }}>
            {!selected && <option value={value} disabled>{draft.model || '请选择模型'}{draft.modelEntryId ? '（不可用）' : ''}</option>}
            {choices.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
          </select>
        </label>
        <label className="model-config-row"><span>推理强度</span><span className="model-config-value">{isClaude ? claudeEfforts[draft.claudeEffort ?? 'default'] : efforts[draft.modelReasoningEffort]}</span><SelectArrows />
          <select aria-label="推理强度" value={isClaude ? draft.claudeEffort ?? 'default' : draft.modelReasoningEffort}
            onChange={event => {
              const value = event.target.value;
              setDraft(previous => isClaude ? { ...previous, claudeEffort: value as ClaudeEffort }
                : { ...previous, modelReasoningEffort: value as Settings['modelReasoningEffort'] });
            }}>
            {isClaude ? claudeEffortLevels.map(level => <option key={level} value={level}>{claudeEfforts[level]}</option>)
              : Object.entries(efforts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        {!isClaude && <label className="model-config-row"><span>速度</span><span className="model-config-value">{draft.fastMode ? 'Fast' : 'Standard'}</span><SelectArrows />
          <select aria-label="速度" value={draft.fastMode ? 'fast' : 'standard'} onChange={event => setDraft(previous => ({ ...previous, fastMode: event.target.value === 'fast' }))}>
            <option value="standard">Standard</option><option value="fast">Fast · 优先处理，可能产生更高费用</option>
          </select>
        </label>}
      </fieldset>
      {error && <p className="model-config-error" role="alert">{error}</p>}
      <div className="model-config-actions">
        <button className="model-config-reset" type="button" disabled={locked || !defaults} onClick={() => { if (defaults) setDraft({ ...defaults }); }}>恢复默认</button>
        <button className="model-config-done" type="submit" disabled={locked || strict && !selected}>{pending ? '保存中…' : '完成'}</button>
      </div>
    </form>
  </dialog>, document.body);
}

export default function ModelPicker({ model, modelEntryId, effort, claudeEffort = 'default', disabled, fastMode = false, defaults, onSettingsChange, models, modelOptions, strict = false, isClaude = false }: {
  model: string; modelEntryId?: string; effort: Settings['modelReasoningEffort']; disabled: boolean; fastMode?: boolean;
  claudeEffort?: ClaudeEffort;
  defaults?: ModelSettings; onSettingsChange: (patch: Partial<ModelSettings>) => Promise<void>;
  models?: readonly string[]; modelOptions?: readonly ModelOption[]; strict?: boolean; isClaude?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const managed = modelOptions !== undefined;
  const choices = modelOptions ?? (models?.length ? models : MODEL_OPTIONS).map(value => ({ id: value, model: value, label: value, channelId: '', channelName: '' }));
  const selected = strict ? choices.find(option => option.id === modelEntryId && option.model === model)
    : choices.find(option => option.id === (managed ? modelEntryId : model)) ?? choices.find(option => option.channelId === 'agent' && option.model === model);
  const displayModel = selected?.model ?? model;
  return <div className="model-picker">
    <button ref={trigger} type="button" className="model-picker-trigger" aria-label={`配置模型，当前 ${displayModel}${selected?.channelName ? `，${selected.channelName}` : ''}，${isClaude ? claudeEfforts[claudeEffort] : `${efforts[effort]}${fastMode ? '，Fast' : ''}`}`}
      aria-haspopup="dialog" aria-expanded={open} title={selected?.label || model} disabled={disabled} onClick={() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        trigger.current?.focus({ preventScroll: true });
        setOpen(true);
      }}>
      <span className="model-picker-name">{displayModel || '选择模型'}</span><span className="model-picker-effort">{isClaude ? claudeEfforts[claudeEffort] : efforts[effort]}</span>
    </button>
    {open && <ModelConfiguration current={{ model, modelEntryId, modelReasoningEffort: effort, fastMode, claudeEffort }} defaults={defaults} choices={choices} managed={managed} strict={strict} isClaude={isClaude}
      disabled={disabled} anchor={trigger} onSave={onSettingsChange} onClose={() => setOpen(false)} />}
  </div>;
}
