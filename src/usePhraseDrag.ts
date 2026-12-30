import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { call } from './api';
import { categoryLabel, type Library } from './types';

type Kind = 'root' | 'group' | 'phrase';
type Item = { id: string; groupId: string | null };
type Source = {
  kind: Kind; id: string; ids: string[]; original: string[]; root: string; groupId: string | null; items: Item[];
};
type Drop = { place: 'before' | 'after'; id: string } | { place: 'move'; root: string; groupId: string | null };
type Point = { x: number; y: number };
type Gesture = { pointerId: number; origin: Point; point: Point; source: Source; dragging: boolean };
const emptyView = { source: null, drop: null, previewRoot: '', scrollTop: 0 } as {
  source: Source | null; drop: Drop | null; previewRoot: string; scrollTop: number;
};
const emptySelection = { scope: '', ids: [] as string[], anchor: '' };

function insert(original: string[], ids: string[], drop: Extract<Drop, { id: string }>) {
  const selected = new Set(ids);
  const rest = original.filter(id => !selected.has(id));
  const index = rest.indexOf(drop.id);
  if (index < 0) return original;
  rest.splice(index + (drop.place === 'after' ? 1 : 0), 0, ...original.filter(id => selected.has(id)));
  return rest;
}

export function usePhraseDrag(options: {
  library: Library; root: string; scope: string; enabled: boolean; collapsed: Set<string>;
  container: RefObject<HTMLElement | null>; list: RefObject<HTMLDivElement | null>;
  categoryBar: RefObject<HTMLElement | null>; verticalCategories: boolean;
  refresh: () => Promise<void>; success: (message: string) => void; error: (message: string) => void;
  onStart: () => void;
}) {
  const [view, setView] = useState(emptyView);
  const [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState(emptySelection);
  const latest = useRef(options); latest.current = options;
  const selectionRef = useRef(selection);
  const gesture = useRef<Gesture | null>(null);
  const committing = useRef(false);
  const suppressClick = useRef(false);
  const previewScroll = useRef<number | null>(null);
  const recalculateDrop = useRef<(() => void) | null>(null);
  const selected = selection.scope === options.scope ? selection.ids : emptySelection.ids;
  const sortingGroups = view.source?.kind === 'group';

  useLayoutEffect(() => {
    const list = options.list.current;
    if (!list) return;
    if (view.previewRoot || sortingGroups) {
      previewScroll.current = view.scrollTop;
      list.scrollTop = 0;
      recalculateDrop.current?.();
    } else if (previewScroll.current !== null) {
      list.scrollTop = previewScroll.current;
      previewScroll.current = null;
    }
  }, [options.list, sortingGroups, view.previewRoot, view.scrollTop]);

  function select(next: typeof selection) { selectionRef.current = next; setSelection(next); }
  function clearSelection() { if (selectionRef.current.ids.length) select(emptySelection); }
  function makeSource(kind: Kind, id: string, modifier?: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, selectNow = true) {
    const { root, library, collapsed, scope } = latest.current;
    const { categories, phrases } = library;
    const origin = { kind, id, root, ids: [id], groupId: null, items: [] };
    if (kind !== 'phrase') {
      const parent = kind === 'root' ? null : root;
      const original = categories.filter(c => c.kind === 'phrase' && !c.readOnly && c.parentId === parent).map(c => c.id);
      return original.includes(id) && original.length > 1 ? { ...origin, original } : null;
    }
    const phrase = phrases.find(p => p.id === id && p.rootId === root);
    if (!phrase || phrase.contentRef?.source === 'member') return null;
    const groupId = phrase.groupId || null;
    const order = new Map([null, ...categories.filter(c => c.parentId === root && !c.readOnly).map(c => c.id)].map((group, index) => [group, index]));
    const visible = phrases.filter(p => p.rootId === root && order.has(p.groupId || null) && !collapsed.has(p.groupId || ''))
      .map(p => ({ id: p.id, groupId: p.groupId || null }))
      .sort((a, b) => (order.get(a.groupId) ?? 0) - (order.get(b.groupId) ?? 0));
    const original = visible.filter(p => p.groupId === groupId).map(p => p.id);
    const previous = selectionRef.current.scope === scope ? selectionRef.current : emptySelection;
    let ids = previous.ids.includes(id) ? previous.ids : [id];
    let anchor = id;
    if (modifier?.shiftKey && previous.anchor) {
      const from = visible.findIndex(p => p.id === previous.anchor), to = visible.findIndex(p => p.id === id);
      if (from >= 0 && to >= 0) {
        ids = visible.slice(Math.min(from, to), Math.max(from, to) + 1).map(p => p.id);
        anchor = previous.anchor;
      }
    } else if (modifier?.ctrlKey || modifier?.metaKey) {
      ids = previous.ids.includes(id) ? previous.ids.filter(item => item !== id) : [...previous.ids, id];
    }
    const picked = new Set(ids);
    const items = visible.filter(p => picked.has(p.id));
    if (selectNow) select({ scope, ids: items.map(item => item.id), anchor });
    return items.some(item => item.id === id) ? { ...origin, ids: items.map(item => item.id), original, groupId, items } : null;
  }

  async function save(source: Source, drop: Drop) {
    const current = latest.current;
    if (committing.current || !current.enabled) return;
    const libraryId = current.library.libraryId;
    const ids = drop.place === 'move' ? source.ids : insert(source.original, source.ids, drop);
    if (ids === source.original || (drop.place !== 'move' && ids.every((id, index) => id === source.original[index]))) return;
    committing.current = true;
    setSaving(true);
    try {
      if (drop.place === 'move') {
        await call('move_phrases', { libraryId, request: { sourceRoot: source.root, rootId: drop.root, groupId: drop.groupId, items: source.items } });
        if (latest.current.scope === current.scope) {
          clearSelection();
          current.success(`已将 ${ids.length} 条话术移到 ${destination(current.library, drop)}`);
        }
      } else if (source.kind === 'phrase') {
        await call('reorder_phrases', { libraryId, rootId: source.root, groupId: source.groupId, ids, original: source.original });
      } else {
        await call('reorder_categories', { libraryId, kind: 'phrase', parentId: source.kind === 'group' ? source.root : null, ids, original: source.original });
      }
      await current.refresh();
    } catch (error) {
      if (latest.current.scope === current.scope) current.error(String(error));
      await current.refresh().catch(() => {});
    } finally {
      committing.current = false;
      setSaving(false);
    }
  }

  const saveRef = useRef(save); saveRef.current = save;
  function press(kind: Kind, id: string, event: PointerEvent<HTMLElement>) {
    if (!latest.current.enabled || committing.current || event.button !== 0 || gesture.current) return;
    if ((event.target as Element).closest('.row-send')) {
      event.preventDefault();
    }
    const source = makeSource(kind, id, event, event.ctrlKey || event.metaKey || event.shiftKey);
    if (!source) return;
    const point = { x: event.clientX, y: event.clientY };
    gesture.current = { pointerId: event.pointerId, origin: point, point, source, dragging: false };
  }

  function key(kind: Kind, id: string, event: KeyboardEvent<HTMLElement>) {
    if (!latest.current.enabled || committing.current || event.nativeEvent.isComposing) return;
    const horizontal = kind === 'root' && !latest.current.verticalCategories;
    const previous = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const next = horizontal ? 'ArrowRight' : 'ArrowDown';
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === previous || event.key === next)) {
      event.preventDefault();
      event.stopPropagation();
      const source = makeSource(kind, id);
      if (!source || source.items.some(item => item.groupId !== source.groupId)) return;
      const selected = new Set(source.ids);
      const direction = event.key === previous ? -1 : 1;
      const edge = source.original.filter(row => selected.has(row)).at(direction < 0 ? 0 : -1);
      const end = edge ? source.original.indexOf(edge) : -1;
      const neighbor = source.original[end + direction];
      if (neighbor) void save(source, { place: direction < 0 ? 'before' : 'after', id: neighbor });
    } else if (kind === 'phrase' && (event.key === ' ' || event.key === 'Enter')) {
      event.preventDefault();
      event.stopPropagation();
      makeSource(kind, id, event);
    }
  }

  useEffect(() => {
    let frame = 0, hoverTimer = 0, hoverRoot = '', previewRoot = '', scrollTop = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      clearTimeout(hoverTimer);
      const active = gesture.current;
      const container = latest.current.container.current;
      gesture.current = null;
      if (active?.dragging) {
        if (container?.hasPointerCapture?.(active.pointerId)) container.releasePointerCapture(active.pointerId);
        suppressClick.current = true;
        setView(emptyView);
      }
      frame = 0; hoverTimer = 0; hoverRoot = ''; previewRoot = '';
    };
    const showDrop = (active: Gesture, drop: Drop | null) => {
      setView(old => sameDrop(old.drop, drop) && old.source === active.source && old.previewRoot === previewRoot
        ? old : { source: active.source, drop, previewRoot, scrollTop });
    };
    const update = (active: Gesture) => {
      const { x, y } = active.point;
      const hit = document.elementFromPoint(x, y);
      const drop = findDrop(active.source, hit, active.point, latest.current);
      const nextHover = active.source.kind === 'phrase' ? hit?.closest<HTMLElement>('[data-drag-root]')?.dataset.dragRoot || '' : '';
      if (nextHover !== hoverRoot) {
        clearTimeout(hoverTimer);
        hoverRoot = nextHover;
        if (nextHover && nextHover !== (previewRoot || active.source.root)) {
          hoverTimer = window.setTimeout(() => {
            if (gesture.current !== active) return;
            previewRoot = nextHover === active.source.root ? '' : nextHover;
            showDrop(active, drop);
          }, 280);
        }
      }
      showDrop(active, drop);
      return drop;
    };
    recalculateDrop.current = () => {
      const active = gesture.current;
      if (active?.dragging) update(active);
    };
    const renderDrag = () => {
      frame = 0;
      const active = gesture.current;
      if (!active?.dragging) return;
      update(active);
      const { list, container, categoryBar } = latest.current;
      const { x, y } = active.point;
      // 限行和侧栏都可能有屏外落点，拖动分类或话术时滚动鼠标所在的区域。
      const bar = categoryBar.current;
      const inBar = active.source.kind !== 'group' && bar?.contains(document.elementFromPoint(x, y));
      const element = inBar ? bar : list.current;
      if (!element || (!inBar && active.source.kind === 'root')) return;
      const { left, top, right, bottom } = element.getBoundingClientRect();
      const visibleBottom = inBar ? bottom : Math.min(bottom, container.current?.querySelector('.main-floating-tools')?.getBoundingClientRect().top ?? bottom);
      if (x < left || x >= right || y < top || y >= visibleBottom) return;
      const edge = Math.min(34, (visibleBottom - top) / (inBar ? 4 : 2));
      const depth = Math.max(0, edge - Math.min(y - top, visibleBottom - y));
      if (!depth) return;
      const delta = Math.max(1, Math.round(12 * (depth / edge) ** 2)) * (y - top < visibleBottom - y ? -1 : 1);
      const before = element.scrollTop;
      element.scrollTop += delta;
      if (before === element.scrollTop) return;
      frame = requestAnimationFrame(renderDrag);
    };
    const move = (event: globalThis.PointerEvent) => {
      const active = gesture.current;
      if (!active || active.pointerId !== event.pointerId) return;
      active.point = { x: event.clientX, y: event.clientY };
      if (!active.dragging) {
        if (Math.hypot(active.point.x - active.origin.x, active.point.y - active.origin.y) < 4) return;
        active.dragging = true;
        latest.current.onStart();
        if (active.source.kind === 'phrase' && !selectionRef.current.ids.includes(active.source.id)) {
          select({ scope: latest.current.scope, ids: active.source.ids, anchor: active.source.id });
        }
        scrollTop = latest.current.list.current?.scrollTop || 0;
        // 分类预览与虚拟滚动会卸载原行，由稳定的主窗容器持有鼠标捕获。
        latest.current.container.current?.setPointerCapture?.(event.pointerId);
      }
      event.preventDefault();
      if (!frame) frame = requestAnimationFrame(renderDrag);
    };
    const up = (event: globalThis.PointerEvent) => {
      const active = gesture.current;
      if (!active || active.pointerId !== event.pointerId) return;
      const point = { x: event.clientX, y: event.clientY };
      const drop = active.dragging ? findDrop(active.source, document.elementFromPoint(point.x, point.y), point, latest.current) : null;
      stop();
      if (drop) void saveRef.current(active.source, drop);
    };
    const escape = (event: globalThis.KeyboardEvent) => {
      const selection = selectionRef.current;
      if (event.key !== 'Escape' || (!gesture.current && !(latest.current.enabled && selection.scope === latest.current.scope && selection.ids.length))) return;
      event.preventDefault();
      event.stopPropagation();
      stop();
      clearSelection();
    };
    const click = (event: MouseEvent) => {
      if (!suppressClick.current || event.detail === 0) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClick.current = false;
    };
    const resetClick = () => { suppressClick.current = false; };
    document.addEventListener('pointerdown', resetClick, true);
    document.addEventListener('pointermove', move, { passive: false });
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', stop);
    document.addEventListener('lostpointercapture', stop);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('click', click, true);
    window.addEventListener('blur', stop);
    return () => {
      recalculateDrop.current = null;
      stop();
      document.removeEventListener('pointerdown', resetClick, true);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', stop);
      document.removeEventListener('lostpointercapture', stop);
      document.removeEventListener('keydown', escape, true);
      document.removeEventListener('click', click, true);
      window.removeEventListener('blur', stop);
    };
  }, [options.scope, options.enabled]);

  function mark(kind: Kind, id: string) {
    const drop = view.drop;
    if (!drop) return undefined;
    if (drop.place === 'move') return kind === 'root' && drop.root === id && !drop.groupId || kind === 'group' && drop.groupId === id ? 'move' : undefined;
    return view.source?.kind === kind && drop.id === id ? drop.place : undefined;
  }
  return {
    press, key, mark, selected, clearSelection, saving, dragging: !!view.source, sortingGroups, previewRoot: view.previewRoot,
    draggingPhrases: view.source?.kind === 'phrase',
  };
}

function sameDrop(a: Drop | null, b: Drop | null) {
  return !a || !b ? a === b : a.place === 'move' ? b.place === 'move' && a.root === b.root && a.groupId === b.groupId
    : b.place === a.place && b.id === a.id;
}

function destination(library: Library, drop: Extract<Drop, { place: 'move' }>) {
  const root = library.categories.find(c => c.id === drop.root);
  const group = library.categories.find(c => c.id === drop.groupId);
  return [root && categoryLabel(root, library.categories), group ? categoryLabel(group, library.categories) : '未分组'].filter(Boolean).join(' / ');
}

function findDrop(source: Source, hit: Element | null, point: Point, { library, verticalCategories }: { library: Library; verticalCategories: boolean }): Drop | null {
  if (!hit) return null;
  const orderTarget = (node: HTMLElement | null | undefined, id: string | undefined, horizontal = false): Drop | null => {
    if (!node || !id || !source.original.includes(id) || source.ids.includes(id)) return null;
    const rect = node.getBoundingClientRect();
    const before = horizontal ? point.x < rect.left + rect.width / 2 : point.y < rect.top + rect.height / 2;
    return { place: before ? 'before' : 'after', id };
  };
  const root = hit.closest<HTMLElement>('[data-drag-root]');
  const group = hit.closest<HTMLElement>('[data-drag-group]');
  if (source.kind === 'root') return orderTarget(root, root?.dataset.dragRoot, !verticalCategories);
  if (source.kind === 'group') return orderTarget(group, group?.dataset.dragGroup);
  const row = hit.closest<HTMLElement>('[data-drag-phrase]');
  const ungrouped = hit.closest<HTMLElement>('[data-drop-ungrouped]')?.dataset.dropUngrouped;
  // 跨组可落在标题或组内话术。同组的话术仍由行的前后半区决定排序。
  const rootId = root?.dataset.dragRoot || ungrouped;
  const groupId = hit.closest<HTMLElement>('[data-drop-group]')?.dataset.dropGroup || group?.dataset.dragGroup;
  if (rootId || groupId) {
    const category = library.categories.find(c => c.id === (groupId || rootId) && c.kind === 'phrase' && !c.readOnly);
    if (!category) return null;
    const targetRoot = category.parentId || category.id;
    if (source.root !== targetRoot || source.items.some(item => item.groupId !== (groupId || null))) {
      return { place: 'move', root: targetRoot, groupId: groupId || null };
    }
  }
  if (source.items.some(item => item.groupId !== source.groupId)) return null;
  return orderTarget(row, row?.dataset.dragPhrase);
}
