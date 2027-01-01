import { RemainingSegments } from './RemainingSegments';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { LogicalPosition } from '@tauri-apps/api/dpi';
import { listen } from '@tauri-apps/api/event';
import { useCommonMenu } from './CommonMenu';
import { call, closeWindow, openWindow, useTeams } from './api';
import { Button, Highlight, IconButton, Icon, Titlebar, useEnterSubmit } from './ui';
import { noticeAutoDismissMs, useNotices, type NoticeKind } from './notices';
import { useDeliveryProgress } from './useDeliveryProgress';
import { deliveryClick, useDeliveryButtons } from './useDeliveryButtons';
import { usePhraseClicks } from './usePhraseClicks';
import { usePendingDeliveryNotices } from './usePendingDeliveryNotices';
import { useCloseGuard, useEditorEscape } from './close';
import { categoryLabel, deliverySummary, type CommonPhrase, type DeliveryReport, type Library, type TargetContext } from './types';

/** 换行短语按真实布局导航：上下先找相邻行，再选择横向中心最近的项。 */
export function commonNavigationIndex(rects: Pick<DOMRect, 'left' | 'top' | 'width'>[], index: number, key: string) {
  if (key === 'ArrowLeft' || key === 'ArrowRight') return Math.max(0, Math.min(rects.length - 1, index + (key === 'ArrowRight' ? 1 : -1)));
  const current = rects[index]; if (!current) return index;
  const rows = rects.map((rect, i) => ({ rect, i })).filter(({ rect }) => key === 'ArrowDown' ? rect.top > current.top + 1 : rect.top < current.top - 1);
  if (!rows.length) return index;
  const top = rows.reduce((best, { rect }) => Math.abs(rect.top - current.top) < Math.abs(best - current.top) ? rect.top : best, rows[0].rect.top);
  const center = current.left + current.width / 2;
  return rows.filter(({ rect }) => Math.abs(rect.top - top) <= 1).reduce((best, item) => Math.abs(item.rect.left + item.rect.width / 2 - center) < Math.abs(best.rect.left + best.rect.width / 2 - center) ? item : best).i;
}

/** 两种布局共用短语和操作；新增按钮与短语一起自适应换行，空列表不占提示行。
 * 管理菜单由独立窗口承载，避免被窄底栏裁切。 */
export function CommonPhraseBar({ submitted, library, scope, compact = false, busy, onDeliver, onError, onHide }: {
  library: Library; submitted?: string; scope?: string; compact?: boolean; busy: boolean;
  onDeliver: (id: string, mode: 'insert' | 'send', triggerKey?: number, fixedTarget?: TargetContext | null) => Promise<boolean>; onError: (message: string) => void; onHide?: () => void;
}) {
  const [selected, setSelected] = useState('');
  const barRef = useRef<HTMLElement>(null);
  const openMenu = useCommonMenu(library, onError);
  const deliveryKey = (id: string) => library.libraryId ? `private:${library.libraryId}:common:${id}:${library.privateRevisions?.[`common:${id}`] || 0}` : id;
  const clicks = usePhraseClicks({
    scope: scope ?? library.libraryId ?? '',
    isVisible: key => library.commonPhrases.some(phrase => deliveryKey(phrase.id) === key),
    deliver: (key, mode, target) => onDeliver(key, mode, undefined, target),
    error: onError,
  });
  const { cancel, blur, sessionChanged } = clicks;
  const enterSubmit = useEnterSubmit();
  // 选中只属于当前短语栏；点击其他区域、失焦或窗口失焦后恢复普通背景，避免残留高亮。
  useEffect(() => {
    const clear = (e: globalThis.MouseEvent) => { if (!(e.target as Element).closest('[data-common]') || !barRef.current?.contains(e.target as Node)) { setSelected(''); cancel(); } };
    const clearAll = () => { setSelected(''); blur(); };
    let disposed = false; let off: (() => void) | undefined;
    document.addEventListener('click', clear);
    window.addEventListener('blur', clearAll);
    // Windows 切换前台窗口时 WebView 可能不触发 DOM blur，以原生窗口失焦补齐清除。
    void listen('tauri://blur', clearAll, { target: { kind: 'Window', label: compact ? 'common-dock' : 'main' } }).then(un => { if (disposed) un(); else off = un; });
    const session = listen('delivery-session-changed', sessionChanged, { target: compact ? 'common-dock' : 'main' });
    return () => { disposed = true; off?.(); void session.then(stop => stop()); document.removeEventListener('click', clear); window.removeEventListener('blur', clearAll); };
  }, [compact, cancel, blur, sessionChanged]);
  const run = (action: () => unknown) => { try { void Promise.resolve(action()).catch(e => onError(String(e))); } catch (e) { onError(String(e)); } };
  const add = () => openWindow('common-editor');
  async function popup(e: MouseEvent, phrase?: CommonPhrase) {
    e.preventDefault(); e.stopPropagation();
    cancel();
    if (phrase) setSelected(phrase.id);
    const trigger = e.currentTarget as HTMLElement;
    const box = trigger.getBoundingClientRect();
    const anchored = e.type === 'click' || (e.clientX === 0 && e.clientY === 0);
    await openMenu(trigger, anchored ? box.left : e.clientX, anchored ? box.bottom : e.clientY, phrase);
  }
  return <div className={compact ? 'dock-wrap' : 'short-wrap'}><section ref={barRef} className={`common-phrases${compact ? ' compact' : ''}`} style={{ maxHeight: compact ? Math.min(150, library.settings.dockCommonRows ? library.settings.dockCommonRows * 27 + 1 : 150) : (library.settings.commonHeight || 144) < 70 ? 40 : 70 }} aria-label="常用短语" tabIndex={-1} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget) || !e.relatedTarget?.closest('[data-common]')) setSelected(''); }} onContextMenu={e => run(() => popup(e))}>
    {compact && <IconButton className="common-dock-toggle" title="隐藏短语" aria-label="隐藏短语" disabled={busy || !onHide} onClick={onHide}><Icon name="eye" /></IconButton>}
    {compact && <Button variant="ghost" className="common-label" aria-label="常用短语菜单" title="常用短语菜单" onClick={e => run(() => popup(e))}>常用短语<span className="common-menu-arrow" /></Button>}
    <div className="common-phrase-list" role="listbox" aria-label="常用短语列表">{library.commonPhrases.map(phrase => <Button variant="ghost" key={phrase.id} role="option" aria-selected={selected === phrase.id} data-common={phrase.id} data-submitted={submitted === deliveryKey(phrase.id) || undefined} data-delivery-key={deliveryKey(phrase.id)} title={phrase.text + ' · 单击插入，双击或 Enter 发送'} disabled={busy}
      onMouseDown={e => { if (e.button === 0) e.preventDefault(); }}
      onClick={e => {
        if (busy || e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return;
        const native = deliveryClick();
        const key = deliveryKey(phrase.id);
        if (native?.mode) { cancel(); void onDeliver(key, native.mode); }
        else clicks.press(key, e.detail);
      }} onContextMenu={e => run(() => popup(e, phrase))}
      onFocus={() => setSelected(phrase.id)} onKeyDown={e => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault(); cancel(); const box = e.currentTarget.getBoundingClientRect();
          const trigger = e.currentTarget; run(() => openMenu(trigger, box.left, box.bottom, phrase)); return;
        }
        if (e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return;
        if (e.key === 'Enter') { e.preventDefault(); if (!busy && enterSubmit()) { cancel(); void onDeliver(deliveryKey(phrase.id), 'send', 13); } }
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
          e.preventDefault(); const buttons = [...barRef.current!.querySelectorAll<HTMLButtonElement>('[data-common]')];
          const next = buttons[commonNavigationIndex(buttons.map(button => button.getBoundingClientRect()), buttons.indexOf(e.currentTarget), e.key)];
          next?.focus();
          next?.scrollIntoView?.({ block: 'nearest' });
        }
      }}>{phrase.text}</Button>)}
    </div>
    <IconButton className="add-common" aria-label="新增常用短语" title="新增常用短语" onClick={() => run(add)}><Icon name="plus" /></IconButton>
  </section>
  </div>;
}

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

/** 常用短语底栏沿用目标上下文与发送锁；通知高度变化不激活目标窗口。 */
export function CommonDockWindow({ library }: { library: Library }) {
  const { status: teamStatus } = useTeams();
  const [localBusy, setLocalBusy] = useState(false); const localBusyRef = useRef(false);
  const [nativeBusy, setNativeBusy] = useState(false); const nativeBusyRef = useRef(false);
  const busy = localBusy || nativeBusy;
  const [submitted, setSubmitted] = useState<{ id: string; scope: string }>();
  useEffect(() => {
    if (!submitted) return;
    const timer = setTimeout(() => setSubmitted(undefined), 600);
    return () => clearTimeout(timer);
  }, [submitted]);
  const notices = useNotices(); const setMessage = notices.error;
  const deliveryProgress = useDeliveryProgress('common-dock');
  const noticeScope = JSON.stringify([library.libraryId, teamStatus.server, teamStatus.user?.id, teamStatus.sessionEpoch]);
  useDeliveryButtons('common-dock', noticeScope, setMessage);
  const noticeScopeRef = useRef(noticeScope); const previousNoticeScope = useRef(noticeScope); noticeScopeRef.current = noticeScope;
  useEffect(() => { if (previousNoticeScope.current !== noticeScope) { previousNoticeScope.current = noticeScope; notices.clear(); } }, [noticeScope]);
  const pendingDeliveries = usePendingDeliveryNotices(noticeScope, 'common-dock');
  const pendingDelivery = pendingDeliveries.items[0];
  const showPending = !deliveryProgress.operation && !!pendingDelivery && (pendingDelivery.status === 'interrupted' || (!pendingDeliveries.problem && notices.current?.kind !== 'warning'));
  const showDeliveryProblem = !deliveryProgress.operation && !showPending && !!pendingDeliveries.problem && notices.current?.kind !== 'warning';
  const showProgress = !!deliveryProgress.waiting;
  const activeNotice: { message: string; kind: NoticeKind; title?: string } | undefined = showPending ? { message: pendingDelivery.message, kind: pendingDelivery.status === 'interrupted' ? 'warning' as const : 'error' as const, title: deliverySummary(pendingDelivery.message, pendingDelivery.status) } : showDeliveryProblem ? { message: pendingDeliveries.problem, kind: 'warning' as const, title: '请先检查目标，投递结果暂不可用' } : showProgress ? undefined : notices.current;
  const activeNoticeKey = showPending ? `pending-${pendingDelivery!.id}` : showDeliveryProblem ? 'delivery-problem' : activeNotice && notices.current ? `notice-${notices.current.id}` : '';
  const [noticeExpanded, setNoticeExpanded] = useState(false); const noticeRef = useRef<HTMLDivElement>(null);
  const [noticeHovered, setNoticeHovered] = useState(false);
  const [noticeFocused, setNoticeFocused] = useState(false);
  const [documentHidden, setDocumentHidden] = useState(() => document.hidden);
  const dismissActiveNotice = () => {
    if (showPending) void pendingDeliveries.dismiss(pendingDelivery!.id).catch(e => setMessage(String(e)));
    else if (showDeliveryProblem) pendingDeliveries.dismissProblem();
    else if (notices.current) notices.dismiss(notices.current.id);
  };
  const dismissActiveNoticeRef = useRef(dismissActiveNotice);
  dismissActiveNoticeRef.current = dismissActiveNotice;
  const content = useRef<HTMLElement>(null);
  const [hiding, setHiding] = useState(false); const hidingRef = useRef(false);
  useLayoutEffect(() => {
    const element = content.current?.querySelector('.common-dock-content'); if (!element) return;
    // 只有投递通知向上展开，常用短语仍固定在目标底部。
    const measure = () => {
      const height = Math.max(28, Math.min(420, Math.ceil(element.getBoundingClientRect().height)));
      const aboveHeight = Math.max(0, Math.min(height - 28, Math.ceil(noticeRef.current?.getBoundingClientRect().height || 0)));
      void call('set_common_dock_height', { height, aboveHeight }).catch(e => setMessage(String(e)));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);
  useEffect(() => { let disposed = false; let off: (() => void) | undefined;
    void listen<boolean>('delivery-busy', e => { nativeBusyRef.current = e.payload; setNativeBusy(e.payload); }).then(un => { if (disposed) un(); else off = un; });
    return () => { disposed = true; off?.(); };
  }, []);
  useEffect(() => {
    let disposed = false; let off: (() => void) | undefined;
    void listen<string>('ui-action', e => { if (e.payload === 'common') { (content.current?.querySelector<HTMLElement>('[data-common][aria-selected="true"]') || content.current?.querySelector<HTMLElement>('[data-common],.add-common'))?.focus(); } }).then(un => { if (disposed) un(); else off = un; });
    return () => { disposed = true; off?.(); };
  }, []);
  useEffect(() => {
    const syncVisibility = () => setDocumentHidden(document.hidden);
    const windowBlur = () => { setNoticeFocused(false); setNoticeHovered(false); };
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('blur', windowBlur);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('blur', windowBlur);
    };
  }, []);
  useLayoutEffect(() => {
    setNoticeExpanded(false);
    if (!activeNotice) { setNoticeHovered(false); setNoticeFocused(false); }
  }, [activeNoticeKey, !!activeNotice]);
  useEffect(() => {
    if (!activeNotice || documentHidden || noticeHovered || noticeFocused || noticeExpanded) return;
    const duration = showPending && pendingDelivery?.status === 'interrupted' ? 0 : noticeAutoDismissMs(activeNotice.kind);
    if (!duration) return;
    const timer = window.setTimeout(() => dismissActiveNoticeRef.current(), duration);
    return () => window.clearTimeout(timer);
  }, [activeNoticeKey, activeNotice?.kind, activeNotice?.message, activeNotice?.title, !!activeNotice, documentHidden, noticeHovered, noticeFocused, noticeExpanded]);
  async function deliver(id: string, mode: 'insert' | 'send', triggerKey?: number, fixedTarget?: TargetContext | null) {
    if (localBusyRef.current || (nativeBusyRef.current && fixedTarget === undefined)) return false;
    localBusyRef.current = true; setLocalBusy(true); const scope = noticeScopeRef.current;
    setSubmitted(undefined);
    const feedback = async (message: string, kind: 'success' | 'warning' | 'error', title?: string) => {
      if (scope !== noticeScopeRef.current) return;
      const forwarded = await call<boolean>('show_common_delivery_feedback', { feedback: { scope, message, kind, title } }).catch(() => false);
      if (!forwarded && scope === noticeScopeRef.current) notices.show(message, kind, title);
    };
    try {
      const click = fixedTarget === undefined ? deliveryClick() : undefined;
      const target = fixedTarget !== undefined ? fixedTarget : click?.target ?? await call<TargetContext | null>('get_target');
      if (!target) throw new Error('请先聚焦目标输入区，再使用话术。');
      const report = await call<DeliveryReport>('deliver_content', { id, kind: 'common', mode, target, ...(click ? { ticket: click.ticket } : {}), ...(triggerKey ? { triggerKey } : {}) });
      if (scope !== noticeScopeRef.current) return false;
      if (report.noticeStored) void pendingDeliveries.refresh();
      else if (report.status === 'submitted') setSubmitted({ id, scope });
      else if (report.status === 'interrupted') await feedback(report.error || '请先检查目标输入区和已发送内容，已执行的内容不会自动重发。', 'warning', '请先检查目标，操作已中断');
      else await feedback(report.error || '操作已停止', 'error');
      return report.status === 'submitted';
    } catch (e) { await feedback(String(e), 'error'); return false; }
    finally { localBusyRef.current = false; setLocalBusy(false); }
  }
  async function hideCommon() {
    if (hidingRef.current) return; hidingRef.current = true; setHiding(true);
    try {
      // 关闭整条短语区域并同步设置，原生跟随服务同时隐藏整个窗口。
      // 恢复入口使用界面设置中的“显示底部吸附常用短语”，不留下空横条或新增按钮。
      await call('patch_settings', { patch: { dockCommon: false } });
    } catch (e) { setMessage(String(e)); } finally { hidingRef.current = false; setHiding(false); }
  }
  return <section className="client-window common-dock" ref={content} onContextMenu={e => e.preventDefault()}><div className="common-dock-content">
    {activeNotice && <div className={`dock-notice dock-notice-${activeNotice.kind}`} ref={noticeRef}
      onMouseEnter={() => setNoticeHovered(true)} onMouseLeave={() => setNoticeHovered(false)}
      onFocusCapture={() => setNoticeFocused(true)} onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setNoticeFocused(false); }}>
      <div className="dock-notice-row" role="alert" title={activeNotice.message}><span className="dock-notice-mark" aria-hidden="true">!</span><span className="dock-notice-summary">{activeNotice.title || (noticeExpanded ? '提示详情' : activeNotice.message)}</span>{activeNotice.title && <span className="visually-hidden">{activeNotice.message}</span>}{pendingDeliveries.items.length + notices.count + (pendingDeliveries.problem ? 1 : 0) > 1 && <small>{pendingDeliveries.items.length + notices.count + (pendingDeliveries.problem ? 1 : 0)} 条</small>}<Button variant="ghost" type="button" aria-expanded={noticeExpanded} onClick={() => setNoticeExpanded(value => !value)}>{noticeExpanded ? '收起' : '查看'}</Button><IconButton type="button" aria-label="关闭提示" title="关闭提示" onClick={dismissActiveNotice}>×</IconButton></div>
      {noticeExpanded && <div className="dock-notice-detail">{activeNotice.message}{showPending && !!pendingDelivery?.remaining && <RemainingSegments key={pendingDelivery.id} notice={pendingDelivery.id} refresh={pendingDeliveries.refresh} />}</div>}
    </div>}
    {!activeNotice && showProgress && <div className="dock-notice dock-notice-progress" ref={noticeRef}><div className="dock-notice-row" role="status">
      <span className="dock-notice-summary">{deliveryProgress.summary}</span>
      {deliveryProgress.cancelOperation && <Button variant="ghost" type="button" onClick={() => void call('cancel_delivery', { operationId: deliveryProgress.cancelOperation }).catch(e => setMessage(String(e)))}>停止</Button>}
    </div></div>}
    <div className="dock-common-slot">
      {library.settings.dockCommon && <CommonPhraseBar submitted={submitted?.scope === noticeScope ? submitted.id : undefined} library={library} scope={noticeScope} compact busy={busy || hiding} onDeliver={deliver} onError={setMessage} onHide={() => void hideCommon()} />}
    </div>
    </div>
  </section>;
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
