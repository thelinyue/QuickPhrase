import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

const overscan = 8;
type Measure = (top: number, height: number) => void;
const lists = new WeakMap<HTMLElement, { groups: Map<HTMLElement, Measure>; resize?: ResizeObserver; update: () => void }>();

// 每个滚动容器只订阅一次，所有分组共享同一帧的视口几何。
function observeGroup(list: HTMLElement, element: HTMLElement, measure: Measure) {
  let viewport = lists.get(list);
  if (!viewport) {
    const groups = new Map<HTMLElement, Measure>();
    const update = () => {
      const top = list.getBoundingClientRect().top, height = list.clientHeight;
      for (const callback of groups.values()) callback(top, height);
    };
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update);
    viewport = { groups, update, resize };
    lists.set(list, viewport);
    list.addEventListener('scroll', update, { passive: true });
    resize?.observe(list);
  }
  viewport.groups.set(element, measure);
  viewport.resize?.observe(element);
  measure(list.getBoundingClientRect().top, list.clientHeight);
  return () => {
    viewport.groups.delete(element);
    viewport.resize?.unobserve(element);
    if (!viewport.groups.size) {
      viewport.resize?.disconnect();
      list.removeEventListener('scroll', viewport.update);
      lists.delete(list);
    }
  };
}

// 分组标题留在文档流内，右键空白区仍能按标题位置确定分类。行高跟随样式变量，
// 只在大列表中用上下留白代替屏外行，序号始终是整份列表中的位置。
export function WindowedRows({ offset, count, total, renderRow, onRange }: {
  onRange?: (range: { start: number; end: number }) => void;
  offset: number; count: number; total: number; renderRow: (index: number) => ReactNode;
}) {
  const group = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const windowed = total > 100;
  useLayoutEffect(() => { if (windowed) onRange?.(range); }, [windowed, range, onRange]);
  useLayoutEffect(() => {
    const element = group.current;
    const list = element?.closest<HTMLElement>('.content-list, #search-results, .quick-search-results');
    if (!element || !list) return;
    let previousStart = -1, previousEnd = -1;
    return observeGroup(list, element, (viewportTop, viewportHeight) => {
      const bounds = element.getBoundingClientRect();
      const height = bounds.height / count;
      if (!height) return;
      const top = viewportTop - bounds.top;
      const start = Math.max(0, Math.min(count, Math.floor(top / height) - overscan));
      const end = Math.min(count, Math.max(0, Math.ceil((top + viewportHeight) / height) + overscan));
      if (start === previousStart && end === previousEnd) return;
      previousStart = start; previousEnd = end;
      setRange(old => old.start === start && old.end === end ? old : { start, end });
    });
  }, [windowed, count, offset, total]);

  if (!windowed) return <div className="group-rows">{Array.from({ length: count }, (_, i) => renderRow(offset + i))}</div>;
  const rows = [];
  for (let i = range.start; i < Math.min(range.end, count); i++) rows.push(renderRow(offset + i));
  return <div ref={group} className="group-rows" data-row-start={offset} data-row-count={count}
    style={{ height: `calc(${count} * var(--list-row-height))`, paddingTop: `calc(${Math.min(range.start, count)} * var(--list-row-height))`, overflowAnchor: 'none' }}>
    {rows}
  </div>;
}

/** 键盘可以直接从首行跳到未挂载的末行，也可能在鼠标滚动后回到原选中项。 */
export function revealSelectedRow(list: Element | null, index: number) {
  if (!list) return;
  const row = list.querySelector(`[aria-selected="true"][data-row-index="${index}"]`);
  if (row) { row.scrollIntoView?.({ block: 'nearest' }); return; }
  for (const group of list.querySelectorAll<HTMLElement>('[data-row-start]')) {
    const local = index - Number(group.dataset.rowStart), count = Number(group.dataset.rowCount);
    if (local < 0 || local >= count) continue;
    const bounds = group.getBoundingClientRect();
    const top = bounds.top - list.getBoundingClientRect().top + local * bounds.height / count;
    list.scrollTop += top - list.clientHeight / 2;
    break;
  }
}
