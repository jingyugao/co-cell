import { createContext, useContext, useLayoutEffect, useState, type ComponentProps, type ReactNode } from 'react';

export const FoldScope = createContext('');
const storageKey = 'cocell.folds.v1';
const preferences = new Map<string, boolean>();
try {
  const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
  for (const [id, open] of stored.slice(-500))
    if (typeof id === 'string' && typeof open === 'boolean') preferences.set(id, open);
} catch { /* Storage can be disabled. */ }

// Store opaque keys only. Never store message or command text.
function foldKey(scope: string, id: string) {
  let hash = 2166136261;
  for (const char of JSON.stringify([scope, id])) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return (hash >>> 0).toString(36);
}

function remember(key: string, open: boolean) {
  preferences.delete(key);
  preferences.set(key, open);
  if (preferences.size > 500) preferences.delete(preferences.keys().next().value!);
  try { sessionStorage.setItem(storageKey, JSON.stringify([...preferences])); } catch { /* In-memory fallback. */ }
}

export function Disclosure({ idKey, inherit = [], children, ...props }: ComponentProps<'details'> & {
  idKey: string; inherit?: string[];
}) {
  const scope = useContext(FoldScope);
  const key = foldKey(scope, idKey);
  const [open, setOpen] = useState(() => Boolean(scope && (preferences.get(key)
    ?? inherit.some(id => preferences.get(foldKey(scope, id))))));
  return <details {...props} open={open} onClick={event => {
    if ((event.target as Element).closest('summary')?.parentElement !== event.currentTarget) return;
    if (scope) remember(key, !event.currentTarget.open);
  }} onToggle={event => {
    setOpen(event.currentTarget.open);
    props.onToggle?.(event);
  }}>{children}</details>;
}

export const FullMessageText = createContext(false);

export function LongText({ idKey, text, children, reveal }: { idKey: string; text: string; children: ReactNode; reveal?: boolean }) {
  const scope = useContext(FoldScope);
  const key = foldKey(scope, idKey);
  const [open, setOpen] = useState(() => !!scope && preferences.get(key) === true);
  useLayoutEffect(() => { if (reveal) setOpen(true); }, [reveal]);
  const full = useContext(FullMessageText);
  if (full && (idKey === 'prompt' || idKey.startsWith('item:'))) return children;
  const lines = text.split(/\r?\n/, 25);
  let fence = '', codeLines = 0;
  const longCode = lines.some(line => {
    if (!fence) { fence = line.match(/^\s*(`{3,}|~{3,})/)?.[1] ?? ''; return false; }
    if (line.trim().startsWith(fence)) { fence = ''; codeLines = 0; return false; }
    return ++codeLines > 16;
  });
  if (lines.length <= 24 && !longCode && (text.length <= 1200 || (text.length <= 2400 && [...text].length <= 1200)))
    return children;
  const preview = [...lines.slice(0, 4).join('\n').slice(0, 482)].slice(0, 240).join('');
  return <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
    {open ? children : <div style={{ whiteSpace: 'pre-wrap' }}>{preview}…</div>}
    <button type="button" className="muted" aria-expanded={open} onClick={() => {
      if (scope) remember(key, !open);
      setOpen(!open);
    }}>{open ? '收起' : '展开全文'}</button>
  </div>;
}
