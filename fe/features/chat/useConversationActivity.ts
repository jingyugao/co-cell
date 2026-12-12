import { useEffect, useRef, useState } from 'react';
import { SESSION_ACTIVITY_BATCH_LIMIT, type SessionActivity, type SessionActivityEntry, type SessionSummary } from '../../../protocol/types';
import { api } from '../../lib/api';

export function useConversationActivity(items: SessionSummary[], archivedItems: SessionSummary[] = [],
  onActivity: (batch: SessionActivityEntry[]) => void) {
  const list = useRef<HTMLElement>(null);
  const [activities, setActivities] = useState<Map<string, SessionActivity>>(new Map());
  const itemIds = JSON.stringify([items.map(item => item.id).sort(), archivedItems.map(item => item.id).sort()]);

  useEffect(() => {
    const root = list.current;
    if (!root) return;
    const rows = root.querySelectorAll<HTMLElement>('[data-session-id]');
    const ids = new Set(Array.from(rows, row => row.dataset.sessionId!));
    setActivities(previous => new Map([...previous].filter(([id]) => ids.has(id))));

    const controller = new AbortController();
    const visible = new Set<string>();
    let reading = false;
    const refresh = async () => {
      if (reading || document.hidden || !visible.size) return;
      reading = true;
      const requested = [...visible];
      try {
        for (let start = 0; start < requested.length && !controller.signal.aborted && !document.hidden;
          start += SESSION_ACTIVITY_BATCH_LIMIT) {
          const query = new URLSearchParams();
          for (const id of requested.slice(start, start + SESSION_ACTIVITY_BATCH_LIMIT)) {
            if (visible.has(id)) query.append('id', id);
          }
          if (!query.has('id')) continue;
          const signal = AbortSignal.any?.([controller.signal, AbortSignal.timeout(10_000)]) ?? controller.signal;
          const batch = await api<SessionActivityEntry[]>(`/api/sessions/activity?${query}`, { signal }).catch(() => undefined);
          if (controller.signal.aborted || !batch) continue;
          onActivity(batch);
          setActivities(previous => {
            let next = previous;
            for (const { sessionId, status, hasPendingInput } of batch) {
              const current = previous.get(sessionId);
              if (current?.status === status && current.hasPendingInput === hasPendingInput) continue;
              if (next === previous) next = new Map(previous);
              next.set(sessionId, { status, hasPendingInput });
            }
            return next;
          });
        }
      } finally {
        reading = false;
      }
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.sessionId!;
        if (entry.isIntersecting) visible.add(id);
        else visible.delete(id);
      }
      void refresh();
    });
    rows.forEach(row => observer.observe(row));
    const timer = window.setInterval(refresh, 10_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      observer.disconnect();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [itemIds, onActivity]);

  return { list, activities };
}
