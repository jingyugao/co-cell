import { useLayoutEffect, useRef, useState } from 'react';

export function useConversationScroll(binding: string, ready: boolean, canPage: boolean, loadOlder: () => Promise<boolean>) {
  const scrollArea = useRef<HTMLDivElement>(null);
  const followOutput = useRef(true);
  const lastTop = useRef(0);
  const anchor = useRef<{ element: Element; offset: number } | null>(null);
  const request = useRef(0);
  const [failed, setFailed] = useState(false);

  function remember(area: HTMLElement) {
    const top = area.getBoundingClientRect().top;
    const element = document.elementFromPoint(area.getBoundingClientRect().left + area.clientWidth / 2, top + 2)
      ?.closest('.turn [id], .turn') ?? Array.from(area.querySelectorAll('.turn')).find(el => el.getBoundingClientRect().bottom > top);
    anchor.current = element && area.contains(element) ? { element, offset: element.getBoundingClientRect().top - top } : null;
  }

  useLayoutEffect(() => {
    request.current++;
    followOutput.current = true;
    anchor.current = null;
    lastTop.current = scrollArea.current?.scrollTop ?? 0;
    setFailed(false);
  }, [binding, ready]);

  useLayoutEffect(() => {
    const area = scrollArea.current;
    if (!area || !ready) return;
    const align = () => {
      // A pending browser scroll takes priority over resize compensation.
      if (area.scrollTop !== lastTop.current && area.scrollTop < area.scrollHeight - area.clientHeight - 1) return;
      const saved = anchor.current;
      if (followOutput.current) area.scrollTop = area.scrollHeight;
      else if (saved?.element.isConnected) {
        area.scrollTop += saved.element.getBoundingClientRect().top - area.getBoundingClientRect().top - saved.offset;
      }
      lastTop.current = area.scrollTop;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(area);
    if (area.firstElementChild) observer.observe(area.firstElementChild);
    return () => observer.disconnect();
  }, [binding, ready]);

  async function loadOlderTurns() {
    const area = scrollArea.current;
    if (!area || !canPage) return;
    followOutput.current = false;
    remember(area);
    setFailed(false);
    const attempt = ++request.current;
    const loaded = await loadOlder();
    if (request.current === attempt && area === scrollArea.current) setFailed(!loaded);
  }

  function onScroll() {
    const area = scrollArea.current;
    if (!area || !ready || area.scrollTop === lastTop.current) return;
    if (area.scrollHeight <= area.clientHeight) { lastTop.current = 0; return; }
    const up = area.scrollTop < lastTop.current;
    lastTop.current = area.scrollTop;
    followOutput.current = !up && area.scrollHeight - area.scrollTop - area.clientHeight < 100;
    if (!followOutput.current) remember(area);
    if (up && area.scrollTop <= 0 && !failed) void loadOlderTurns();
  }
  return { scrollArea, followOutput, onScroll, loadOlderTurns, failed };
}
