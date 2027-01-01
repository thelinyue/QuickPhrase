import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { call, closeWindow } from './api';
import { Button, Highlight, Titlebar } from './ui';
import { useCloseGuard, useEditorEscape } from './close';
import { categoryLabel, type Library } from './types';

/** 常用短语只编辑文字，保存通过 Rust 服务完成，两处面板自动同步刷新。 */
export function CommonPhraseEditor({ library, id }: { library: Library; id: string }) {
  const origin = useRef({ libraryId: library.libraryId, revision: library.privateRevisions?.[`common:${id}`] || 0 });
  const phrase = library.commonPhrases.find(p => p.id === id);
  const [text, setText] = useState(phrase?.text || ''); const [error, setError] = useState(''); const [saving, setSaving] = useState(false); const [composing, setComposing] = useState(false);
  const saved = useRef(text), savingRef = useRef(false);
  useCloseGuard({ busy: () => savingRef.current, dirty: () => text !== saved.current });
  useEditorEscape(closeWindow);
  // 与 Rust 的 Unicode 字符计数一致，保留超限文本供用户自行修改。
  const length = Array.from(text).length;
  const tooLong = !composing && length > 16;
  const problem = tooLong ? '超出 ' + (length - 16) + ' 个字，请缩短后保存。' : error;
  return <section className="client-window common-editor"><Titlebar title={id ? '修改短语' : '新增短语'} minimize /><form onSubmit={e => {
    e.preventDefault(); if (savingRef.current || composing || tooLong) return; savingRef.current = true; setSaving(true);
    void call('save_common_phrase', { phrase: { id, text, position: 0 }, ...(origin.current.libraryId ? { libraryId: origin.current.libraryId, expectedRevision: origin.current.revision } : {}) }).then(async () => { saved.current = text; savingRef.current = false; await closeWindow(); }).catch(e => setError(e instanceof Error ? e.message : String(e))).finally(() => { savingRef.current = false; setSaving(false); });
  }}>
    <label htmlFor="common-text">短语内容<span>{length} / 16</span></label>
    <input id="common-text" type="text" aria-label="短语内容" value={text} disabled={saving}
      aria-invalid={tooLong} aria-describedby={problem ? 'common-error' : undefined} required autoFocus
      onChange={e => { setText(e.target.value); setError(''); }}
      onCompositionStart={() => setComposing(true)} onCompositionEnd={e => { setComposing(false); setText(e.currentTarget.value); }} />
    {problem && <p id="common-error" className="validation-error" role="alert">{problem}</p>}
    <div className="dialog-actions"><Button variant="secondary" type="button" disabled={saving} onClick={() => void closeWindow()}>取消</Button><Button variant="primary" type="submit" busy={saving} disabled={tooLong || composing}>确定</Button></div>
  </form></section>;
}

/** 排序只修改本窗口的顺序草稿，确认后以主键列表事务保存；取消不改数据库。
 * Pointer Events 支持 Ctrl 多选拖动，不依赖 Windows WebView 的文件拖放通道。 */
export function CommonPhraseSort({ library }: { library: Library }) {
  return <QuickSort items={library.commonPhrases} title="常用短语快速排序" listLabel="短语排序列表" empty="还没有常用短语" onSave={ids => call('reorder_common_phrases', { ids })} />;
}

/** 一级与二级分类共用现有排序交互；只提交同级分类主键，不改变分类归属或话术内容。 */
export function CategorySort({ library, parentId, kind }: { library: Library; parentId: string | null; kind: 'phrase' | 'file' }) {
  const items = library.categories.filter(c => c.kind === kind && c.parentId === parentId).map(c => ({ id: c.id, text: categoryLabel(c, library.categories) }));
  const parent = library.categories.find(c => c.id === parentId);
  return <QuickSort items={items} title={kind === 'file' ? '文件分类快速排序' : parentId ? `二级分类快速排序 · ${parent?.name || '分类已删除'}` : '一级分类快速排序'} listLabel="分类排序列表" empty="没有可排序的分类" onSave={ids => call('reorder_categories', { ids, kind, parentId })} />;
}

/** 文件排序仅保存当前分类中关联记录的顺序，不改动源文件。 */
export function FileSort({ library, categoryId }: { library: Library; categoryId: string }) {
  const items = library.files.filter(f => f.categoryId === categoryId).map(f => {
    const dot = f.name.lastIndexOf('.');
    return { id: f.id, text: f.name, suffixStart: dot > 0 ? dot : undefined };
  });
  return <QuickSort items={items} title="文件快速排序" listLabel="文件排序列表" empty="没有可排序的文件" onSave={ids => call('reorder_files', { ids, categoryId })} />;
}

function QuickSort({ items, title, listLabel, empty, onSave }: { items: { id: string; text: string; suffixStart?: number }[]; title: string; listLabel: string; empty: string; onSave: (ids: string[]) => Promise<void> }) {
  const byId = new Map(items.map(item => [item.id, item]));
  const [order, setOrder] = useState(() => items.map(p => p.id)); const [selected, setSelected] = useState(new Set<string>());
  const saved = useRef(order), savingRef = useRef(false);
  useCloseGuard({ busy: () => savingRef.current, dirty: () => JSON.stringify(order) !== JSON.stringify(saved.current) });
  useEditorEscape(closeWindow);
  const [drop, setDrop] = useState<{ id: string; after: boolean } | null>(null); const [error, setError] = useState(''); const [saving, setSaving] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const follow = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const row = follow.current;
    follow.current = null;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [order]);
  const drag = useRef<{ ids: Set<string>; clicked: string; ctrl: boolean; x: number; y: number; moved: boolean; over: { id: string; after: boolean } | null } | null>(null);
  useEffect(() => {
    const ids = items.map(p => p.id); const available = new Set(ids);
    saved.current = [...saved.current.filter(id => available.has(id)), ...ids.filter(id => !saved.current.includes(id))];
    setOrder(previous => [...previous.filter(id => available.has(id)), ...ids.filter(id => !previous.includes(id))]);
    setSelected(previous => new Set([...previous].filter(id => available.has(id))));
  }, [items]);
  useEffect(() => {
    let frame = 0;
    function track(x: number, y: number) {
      const active = drag.current, list = listRef.current;
      if (!active || !list) return;
      const bounds = list.getBoundingClientRect();
      const inside = x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom;
      // 指针停在边缘时继续滚动，按滚动后的实际行重新计算落点。
      const step = y < bounds.top + 26 ? -6 : y > bounds.bottom - 26 ? 6 : 0;
      if (inside && step) {
        const before = list.scrollTop;
        list.scrollTop += step;
        if (list.scrollTop !== before) frame = requestAnimationFrame(() => track(x, y));
      }
      const row = inside && document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-sort-id]');
      if (row) {
        const rect = row.getBoundingClientRect();
        active.over = { id: row.dataset.sortId!, after: y > rect.top + rect.height / 2 };
      } else {
        const after = y > bounds.top + 5;
        const edge = after ? list.lastElementChild : list.firstElementChild;
        const id = edge?.getAttribute('data-sort-id');
        active.over = inside && id ? { id, after } : null;
      }
      setDrop(active.over);
    }
    const move = (e: PointerEvent) => {
      const active = drag.current;
      if (!active || !active.moved && Math.hypot(e.clientX - active.x, e.clientY - active.y) < 4) return;
      active.moved = true;
      cancelAnimationFrame(frame);
      track(e.clientX, e.clientY);
    };
    const end = () => {
      cancelAnimationFrame(frame);
      const active = drag.current; drag.current = null; setDrop(null); if (!active) return;
      if (!active.moved && !active.ctrl) setSelected(new Set([active.clicked]));
      if (active.moved && active.over && !active.ids.has(active.over.id)) {
        const over = active.over;
        follow.current = listRef.current?.querySelector('[data-sort-id]:focus') ?? null;
        setOrder(previous => {
          const moving = previous.filter(id => active.ids.has(id)); const remaining = previous.filter(id => !active.ids.has(id));
          const index = remaining.indexOf(over.id) + (over.after ? 1 : 0);
          return [...remaining.slice(0, index), ...moving, ...remaining.slice(index)];
        });
      }
    };
    const cancel = () => { cancelAnimationFrame(frame); drag.current = null; setDrop(null); };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', end); document.addEventListener('pointercancel', cancel);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', end); document.removeEventListener('pointercancel', cancel); };
  }, []);
  function shift(row: HTMLButtonElement, id: string, direction: number) {
    follow.current = row;
    const moving = selected.has(id) ? selected : new Set([id]);
    setSelected(moving);
    setOrder(previous => {
      const next = [...previous];
      if (direction < 0) { for (let i = 1; i < next.length; i++) if (moving.has(next[i]) && !moving.has(next[i - 1])) [next[i - 1], next[i]] = [next[i], next[i - 1]]; }
      else { for (let i = next.length - 2; i >= 0; i--) if (moving.has(next[i]) && !moving.has(next[i + 1])) [next[i], next[i + 1]] = [next[i + 1], next[i]]; }
      return next;
    });
  }
  return <section className="client-window common-sort" onContextMenu={e => e.preventDefault()}><Titlebar title={title} maximize />
    <div ref={listRef} className="common-sort-list" role="listbox" aria-label={listLabel} aria-multiselectable="true">{order.map(id => {
      const phrase = byId.get(id); if (!phrase) return null;
      return <Button variant="ghost" key={id} title={phrase.text} data-sort-id={id} role="option" aria-selected={selected.has(id)} disabled={saving} className={drop?.id === id ? drop.after ? 'drop-after' : 'drop-before' : ''}
        onPointerDown={e => {
          if (e.button !== 0) return; e.preventDefault(); e.currentTarget.focus();
          const ctrl = e.ctrlKey || e.metaKey; let next: Set<string>;
          if (ctrl) { next = new Set(selected); if (next.has(id)) next.delete(id); else next.add(id); }
          else next = selected.has(id) ? new Set(selected) : new Set([id]);
          setSelected(next);
          if (next.has(id)) { drag.current = { ids: next, clicked: id, ctrl, x: e.clientX, y: e.clientY, moved: false, over: null }; e.currentTarget.setPointerCapture(e.pointerId); }
        }} onKeyDown={e => {
          if (e.altKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) { e.preventDefault(); shift(e.currentTarget, id, e.key === 'ArrowUp' ? -1 : 1); }
          else if (e.ctrlKey && e.key.toLowerCase() === 'a') { e.preventDefault(); setSelected(new Set(order)); }
          else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSelected(previous => { const next = e.ctrlKey ? new Set(previous) : new Set<string>(); if (e.ctrlKey && next.has(id)) next.delete(id); else next.add(id); return next; }); }
        }}><Highlight text={phrase.text} suffixStart={phrase.suffixStart} /></Button>;
    })}{!order.length && <span className="common-empty">{empty}</span>}</div>
    {error && <p className="validation-error" role="alert">{error}</p>}<footer className="common-sort-footer"><span role="status">{selected.size > 1 ? '已选 ' + selected.size + ' 项' : '拖动排序 · Ctrl 多选'} · Alt+↑/↓ 移动</span><Button disabled={saving} onClick={() => void closeWindow()}>取消</Button><Button variant="primary" disabled={saving} onClick={() => {
      if (savingRef.current) return; savingRef.current = true; setSaving(true); void onSave(order).then(async () => { saved.current = order; savingRef.current = false; await closeWindow(); }).catch(e => setError(String(e))).finally(() => { savingRef.current = false; setSaving(false); });
    }}>确定</Button></footer>
  </section>;
}
