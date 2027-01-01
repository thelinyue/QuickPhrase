import { RemainingSegments } from './RemainingSegments';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { LogicalPosition } from '@tauri-apps/api/dpi';
import { listen } from '@tauri-apps/api/event';
import { useCommonMenu } from './CommonMenu';
import { call, openWindow, useTeams } from './api';
import { Button, IconButton, Icon, useEnterSubmit } from './ui';
import { noticeAutoDismissMs, useNotices, type NoticeKind } from './notices';
import { useDeliveryProgress } from './useDeliveryProgress';
import { deliveryClick, useDeliveryButtons } from './useDeliveryButtons';
import { usePhraseClicks } from './usePhraseClicks';
import { usePendingDeliveryNotices } from './usePendingDeliveryNotices';
import { deliverySummary, type CommonPhrase, type DeliveryReport, type Library, type TargetContext } from './types';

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
