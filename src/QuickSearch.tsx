import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { call, useTeams } from './api';
import { useMembers } from './useMembers';
import { listen } from '@tauri-apps/api/event';
import { useCloseGuard } from './close';
import { Button, Icon, IconButton, Feedback, useEnterSubmit } from './ui';
import { useSearchHistory } from './SearchHistory';
import { SearchResults, orderSearchResults } from './SearchResults';
import { PhraseRow } from './PhraseRow';
import { dismissPhrasePreview } from './PhrasePreview';
import { expandPhrase, type CompactPhrase, searchDeliveryKey, searchHitKey, type DeliveryReport, type Library, type SearchHit } from './types';

interface Session { sessionId: string; libraryId: string; epoch: number; punctuation: boolean }
/** 页面常驻但会话不常驻；每次呼出重挂搜索组件，旧关键词和异步响应随会话丢弃。 */
export function QuickSearchHost({ library }: { library: Library }) {
  const [session, setSession] = useState<Session | null>(null);
  useEffect(() => {
    let disposed = false, stop: (() => void) | undefined, revision = 0;
    const update = (value: Session | null) => {
      if (disposed) return;
      history.replaceState(null, '', value ? `#quick-search?sessionId=${encodeURIComponent(value.sessionId)}` : '#search-preload');
      setSession(value);
    };
    void listen<Session | null>('quick-search-session', event => { revision++; update(event.payload); }).then(async fn => {
      if (disposed) { fn(); return; } stop = fn;
      // 先订阅再读取，首次预加载恰好遇到呼出时也不会漏掉会话；迟到快照不能覆盖关闭事件。
      const requested = revision;
      const value = await call<Session>('get_quick_search_session').catch(() => null);
      if (revision === requested) update(value);
    }).catch(() => {});
    return () => { disposed = true; stop?.(); };
  }, []);
  return session ? <QuickSearch key={session.sessionId} library={library} sessionId={session.sessionId} initialSession={session} /> : null;
}
type QuickResult = SearchHit & { summaryIndex?: number };
type QuickHit = SearchHit | [CompactPhrase, string?, string?, number?] | [string, number, string, number, string, number, string];
function quickResult(hit: QuickHit, libraryId: string): QuickResult {
  if (!Array.isArray(hit)) return hit;
  if (hit.length === 7) {
    const [id, revision, snippet, , matched, summaryIndex, title] = hit;
    const phrase = expandPhrase([id, '', null, title, '', '', '', 0, 0, [], revision, null], libraryId);
    return { id, kind: 'phrase', phrase, file: null, sourceLabel: '个人话术', snippet, matched, summaryIndex };
  }
  const [row, snippet, matched] = hit;
  const phrase = expandPhrase(row, libraryId);
  return { id: phrase.id, kind: 'phrase', phrase, file: null, sourceLabel: '个人话术', snippet, matched };
}

/** 同词刷新保留列表与选择；查询或授权变化立即禁止旧结果提交，原生仍核验修订。 */
export function QuickSearch({ library, sessionId, initialSession }: { library: Library; sessionId: string; initialSession?: Session }) {
  const [session, setSession] = useState<Session | null>(initialSession || null), [query, setQuery] = useState(''), [index, setIndex] = useState(0);
  const [snapshot, setSnapshot] = useState<{ stamp: object; query: string; scope: string; hits: QuickResult[] } | null>(null), [message, setMessage] = useState('');
  const [failedStamp, setFailedStamp] = useState<object | null>(null);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [busy, setBusy] = useState(false), [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null), locked = useRef(false), composingRef = useRef(false);
  const root = useRef<HTMLElement>(null);
  const enterSubmit = useEnterSubmit(); const { status } = useTeams();
  const members = useMembers(status, 'status');
  // 同步时间、离线提示和重复通知不影响搜索；共享缓存真正就绪时再更新内容版本。
  const scope = JSON.stringify([library.libraryId, status.server, status.user?.id, status.sessionEpoch, status.user?.disabled, status.user?.mustChangePassword, status.memberPhraseSync, members?.subscription, status.teams.map(t => [t.teamId, t.membershipVersion, t.lifecycleVersion])]);
  const teamContent = JSON.stringify(status.teams.map(t => [t.teamId, t.version, status.teamContentVersions?.[t.teamId]]));
  // 搜索在 Rust 中执行，库刷新只需要使当前查询失效，不序列化整库正文。
  const stamp = useMemo(() => ({ query, scope }), [query, scope, library.phrases, library.settings.searchMode, members?.phrases, teamContent]);
  const currentStamp = useRef(stamp); currentStamp.current = stamp;
  const valid = !!session && session.libraryId === library.libraryId;
  const expanded = !!query.trim();
  const pending = !valid || composing || snapshot?.stamp !== stamp;
  const visible = valid && snapshot?.query === query && snapshot.scope === scope;
  const hits = visible ? snapshot.hits : [];
  const [range, setRange] = useState({ start: 0, end: 0 });
  useEffect(() => {
    if (!snapshot || pending || !library.libraryId || snapshot.hits.length <= 100) return;
    const rows = snapshot.hits.slice(range.start, range.end + 32).flatMap(hit => {
      const ref = hit.phrase?.contentRef;
      return hit.summaryIndex !== undefined && ref?.source === 'private' ? [[hit.summaryIndex, ref.id, ref.revision]] : [];
    });
    if (!rows.length) return;
    let active = true;
    const libraryId = library.libraryId;
    void call<CompactPhrase[]>('quick_phrase_rows', { libraryId, rows }).then(data => {
      if (!active || currentStamp.current !== stamp) return;
      const summaries = new Map(data.map(row => [row[0], expandPhrase(row, libraryId)]));
      const updated = snapshot.hits.slice();
      for (let i = range.start; i < Math.min(range.end + 32, updated.length); ++i) {
        const item = updated[i], phrase = summaries.get(item.id);
        if (item.summaryIndex !== undefined && phrase) updated[i] = { ...item, phrase, summaryIndex: undefined };
      }
      setSnapshot({ ...snapshot, hits: updated });
    }).catch(e => { if (active) { setMessage(String(e)); setFailedStamp(stamp); } });
    return () => { active = false; };
  }, [range, snapshot, pending, library.libraryId, stamp]);
  const waiting = expanded && pending && failedStamp !== stamp;
  const waitingRef = useRef(waiting); waitingRef.current = waiting;
  const measureWindow = useRef<() => void>(() => {});
  const history = useSearchHistory(valid ? session.libraryId : undefined, setMessage);
  const showHistory = !expanded && valid && history.items.length > 0;
  const chooseHistory = (value: string) => { setHistoryIndex(-1); setQuery(value); setIndex(0); setMessage(''); input.current?.focus(); };
  useEffect(() => {
    if (showHistory && historyIndex >= 0) document.getElementById(`quick-history-${historyIndex}`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [historyIndex, showHistory]);
  useLayoutEffect(() => {
    if (!valid || !root.current) return;
    const header = root.current.querySelector('header')!, footer = root.current.querySelector('footer')!, historyRow = root.current.querySelector('.quick-search-history')!, notice = root.current.querySelector('.quick-search-notice')!;
    const results = root.current.querySelector('.quick-search-content')!;
    const parts = [header, historyRow, results, footer, notice];
    let disposed = false, frame = 0, shown = root.current.getBoundingClientRect().height || 48, target = shown, from = shown, started = 0, inFlight = false;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    // 测量内层自然高度，避免把动画中的滚动视口当作内容高度，原生层再按输入区上方的空间限高。
    const step = (now: number) => {
      frame = 0;
      if (disposed || inFlight) return;
      const progress = reduced?.matches ? 1 : Math.min(1, (now - started) / 100);
      const height = Math.round(from + (target - from) * (1 - (1 - progress) ** 3));
      if (height === shown) { if (progress < 1) frame = requestAnimationFrame(step); return; }
      inFlight = true; shown = height;
      void call('resize_quick_search', { sessionId, height }).then(() => {
        if (!disposed && shown !== target && !frame) frame = requestAnimationFrame(step);
      }).catch(e => { if (!disposed) setMessage(String(e)); }).finally(() => { inFlight = false; });
    };
    const measure = () => {
      if (disposed) return;
      // 改词等待时维持已有高度，首次输入只展开一行等待提示。
      if (waitingRef.current && target > 48) return;
      const natural = parts.reduce((sum, part) => sum + part.getBoundingClientRect().height, 2);
      const height = Math.min(420, Math.max(48, Math.ceil(natural)));
      if (height === target) return;
      from = root.current?.getBoundingClientRect().height || shown; target = height; started = performance.now();
      cancelAnimationFrame(frame); frame = requestAnimationFrame(step);
    };
    const observer = new ResizeObserver(measure);
    measureWindow.current = measure;
    parts.forEach(element => observer.observe(element));
    reduced?.addEventListener('change', measure);
    void document.fonts?.ready.then(() => { if (!disposed) measure(); }); measure();
    return () => { disposed = true; measureWindow.current = () => {}; cancelAnimationFrame(frame); observer.disconnect(); reduced?.removeEventListener('change', measure); };
  }, [valid, sessionId]);
  useLayoutEffect(() => { measureWindow.current(); }, [expanded, waiting, hits.length, showHistory, message]);
  // 改词、撤权和会话结束都撤销旧正文预览及尚未到期的悬停请求。
  useEffect(() => { dismissPhrasePreview(); return dismissPhrasePreview; }, [stamp, valid]);
  useLayoutEffect(() => { if (valid) input.current?.focus(); }, [valid]);
  const selected = useRef<SearchHit | undefined>(undefined); selected.current = hits[index];
  const previousQuery = useRef('');
  const close = async (removeTrigger = false) => { dismissPhrasePreview(); try { await call('close_quick_search', { sessionId, ...(removeTrigger ? { removeTrigger: true } : {}) }); } catch (e) { setMessage(String(e)); } };
  useCloseGuard({ beforeClose: async () => { await close(); return false; } });
  useEffect(() => {
    if (initialSession) return;
    let active = true;
    void call<Session>('get_quick_search_session', { sessionId }).then(value => { if (active) { setSession(value); input.current?.focus(); } }).catch(e => { if (active) setMessage(String(e)); });
    return () => { active = false; };
  }, [sessionId, initialSession]);
  useEffect(() => {
    if (!valid || composing) return;
    let active = true;
    if (!query.trim()) { previousQuery.current = query; setSnapshot({ stamp, query, scope, hits: [] }); return; }
    if (snapshot?.stamp === stamp && failedStamp !== stamp) return;
    setFailedStamp(null);
    // 同一词的内容更新立即刷新，不重新等待输入。
    const delay = previousQuery.current === query ? 0 : 40;
    previousQuery.current = query;
    const timer = setTimeout(() => { void call<QuickHit[]>('search_scoped_content', { query, scope: 'phrases', summaryLibraryId: library.libraryId }).then(results => {
      if (active) {
        const rows = results.map(hit => quickResult(hit, library.libraryId!));
        const found = orderSearchResults(rows.filter(hit => hit.kind === 'phrase'));
        const key = selected.current && searchHitKey(selected.current);
        setIndex(Math.max(0, found.findIndex(hit => searchHitKey(hit) === key)));
        setSnapshot({ stamp, query, scope, hits: found });
      }
    }).catch(e => { if (active) { setMessage(`搜索失败：${String(e)}`); setFailedStamp(stamp); } }); }, delay);
    return () => { active = false; clearTimeout(timer); };
  }, [stamp, valid, composing]);
  async function send(hit: QuickResult, triggerKey?: number) {
    if (hit.summaryIndex !== undefined) return;
    if (locked.current || pending || failedStamp === stamp || composingRef.current || currentStamp.current !== stamp || !valid) return;
    dismissPhrasePreview(); locked.current = true; setBusy(true); setMessage('');
    try {
      const report = await call<DeliveryReport>('deliver_quick_search', { sessionId, id: searchDeliveryKey(hit), query, ...(triggerKey ? { triggerKey } : {}) });
      if (report.status !== 'submitted') setMessage(report.error || '操作已停止，请检查目标输入区及已提交的内容。');
    } catch (e) { setMessage(String(e)); }
    finally { locked.current = false; setBusy(false); }
  }
  function keyDown(event: KeyboardEvent) {
    dismissPhrasePreview();
    // 阻断行／按钮的 Enter 处理，但保留浏览器默认动作让输入法确认候选。
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingRef.current) { event.stopPropagation(); return; }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!event.repeat) void close(); return; }
    if (event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
    if (event.key === 'Backspace' && event.target === input.current && !query && session?.punctuation) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat && !locked.current) { locked.current = true; void close(true).finally(() => { locked.current = false; }); }
      return;
    }
    if (showHistory && (event.target === input.current || (event.target as HTMLElement).closest('.quick-search-history'))) {
      if (['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
        event.preventDefault(); event.stopPropagation();
        const forward = event.key === 'ArrowDown' || event.key === 'ArrowRight';
        setHistoryIndex(i => i < 0 ? (forward ? 0 : history.items.length - 1) : (i + (forward ? 1 : -1) + history.items.length) % history.items.length);
        input.current?.focus(); return;
      }
      if (event.key === 'Enter' && historyIndex >= 0 && history.items[historyIndex]) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) chooseHistory(history.items[historyIndex]); return;
      }
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); event.stopPropagation(); setIndex(i => Math.max(0, Math.min(hits.length-1, i+(event.key === 'ArrowDown' ? 1 : -1)))); input.current?.focus(); }
    // Tab 聚焦的发送／关闭／历史按钮保留自身语义，不能让捕获事件误发送另一条选中话术。
    if ((event.target as HTMLElement).closest('button,[role="option"]')) return;
    if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (!event.repeat && !pending && failedStamp !== stamp && hits[index] && enterSubmit()) void send(hits[index], 13); }
  }
  let emptyText = '没有匹配的话术';
  if (failedStamp === stamp) emptyText = message ? '' : '搜索失败，请修改关键词重试';
  else if (!visible && pending) emptyText = '正在搜索…';
  return <section ref={root} className={`quick-search-window${expanded ? ' is-expanded' : ''}`} onKeyDownCapture={keyDown}>
    <header className="quick-search-bar"><input ref={input} aria-label="搜索话术" aria-controls={showHistory ? 'quick-search-history' : undefined} aria-activedescendant={showHistory && historyIndex >= 0 ? `quick-history-${historyIndex}` : undefined} placeholder={showHistory ? '搜索话术，↓ 选历史' : '输入关键词或拼音'} value={query} disabled={!valid || busy} onChange={e => { setQuery(e.target.value); setIndex(0); setHistoryIndex(-1); setMessage(''); }}
      onCompositionStart={() => { composingRef.current = true; setComposing(true); }} onCompositionEnd={e => { composingRef.current = false; setComposing(false); setQuery(e.currentTarget.value); }} />
      <IconButton aria-label="关闭搜索" title="关闭（Esc）" onClick={() => void close()}><Icon name="close" /></IconButton></header>
    <div id="quick-search-history" hidden={!showHistory} className="quick-search-history" role="listbox" aria-label="历史搜索" title="↑↓←→ 选择历史词，Enter 搜索">
      {history.items.map((item, i) => <Button id={`quick-history-${i}`} key={item} variant="secondary" role="option" aria-selected={i === historyIndex} title={item} onFocus={() => setHistoryIndex(i)} onClick={() => chooseHistory(item)}><span>{item}</span></Button>)}
    </div>
    <div hidden={!expanded} className="quick-search-results" role="listbox" aria-label="搜索结果" aria-busy={!!query.trim() && pending} data-quick-search-results>
      <div className="quick-search-content">
        {expanded && hits.length > 0 && <SearchResults onPhraseRange={setRange} selectedIndex={index} results={hits} renderRow={(hit, row) => <PhraseRow previewSource={hit.previewSource} source={hit.sourceLabel} snippet={hit.snippet} key={searchHitKey(hit)} phrase={hit.phrase || undefined} index={row} selected={row === index} busy={busy || pending || hits[row].summaryIndex !== undefined || failedStamp === stamp} settings={library.settings} query={[query, hit.matched].filter(Boolean).join(' ')} searchSendOnly onSelect={() => setIndex(row)} onDeliver={(_, triggerKey) => void send(hit, triggerKey)} onContext={event => event.preventDefault()} />} />}
        {expanded && !hits.length && emptyText && <p className="quick-search-empty">{emptyText}</p>}
      </div></div>
    <footer hidden={!busy && (!expanded || !hits.length || pending)} className="quick-search-footer"><span>{busy ? '正在提交 · Esc 停止' : '↑↓ 选择 · Enter 发送'}</span></footer>
    <div className="quick-search-notice"><Feedback message={message} clear={() => setMessage('')} /></div>
  </section>;
}
