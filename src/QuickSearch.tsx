import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { call, openCloudResult, useTeams } from './api';
import { useMembers } from './useMembers';
import { listen } from '@tauri-apps/api/event';
import { useCloseGuard } from './close';
import { Button, Icon, IconButton, Feedback, Highlight, useEnterSubmit } from './ui';
import { useSearchHistory } from './SearchHistory';
import { SearchResults, orderSearchResults } from './SearchResults';
import { PhraseRow } from './PhraseRow';
import { dismissPhrasePreview } from './PhrasePreview';
import { showDoubleLine, expandPhrase, type CompactPhrase, searchDeliveryKey, searchHitKey, type DeliveryReport, type Library, type SearchHit, type CloudSearchHit } from './types';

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
type LocalResult = SearchHit & { summaryIndex?: number };
type QuickResult = LocalResult | CloudSearchHit;
const scopes = { phrases: '话术', all: '全部', file: '文件', knowledge: '知识', command: '命令' };
type SearchScope = keyof typeof scopes;
type QuickHit = SearchHit | [CompactPhrase, string?, string?, number?] | [string, number, string, number, string, number, string];
function quickResult(hit: QuickHit, libraryId: string): LocalResult {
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
  const [retry, setRetry] = useState(0);
  const [remoteState, setRemoteState] = useState<'loading' | 'failed' | null>(null);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [busy, setBusy] = useState(false), [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null), locked = useRef(false), composingRef = useRef(false);
  const root = useRef<HTMLElement>(null);
  const enterSubmit = useEnterSubmit(); const { status } = useTeams();
  const members = useMembers(status, 'status');
  const epoch = status.sessionEpoch || 0;
  const [choice, choose] = useState<{ kind: SearchScope; epoch: number }>({ kind: 'phrases', epoch });
  const [change, invalidate] = useState(0);
  // 仅用户主动选择云范围后才提交关键词，切号和每次重新呼出都恢复本机话术搜索。
  const authorized = !!status.user && !status.user.disabled && !status.user.mustChangePassword;
  const commands = authorized && (status.user?.admin || status.user?.cloudCommandPermissions?.canUse);
  const kind = choice.epoch === epoch ? choice.kind : 'phrases';
  // 撤权后保留用户选中的范围，避免回车从查看命令突然变为发送话术。
  const denied = kind === 'command' && !commands;
  const cloud = authorized && !status.offline && !denied && kind !== 'phrases' && kind !== 'file';
  useEffect(() => {
    const events: string[] = [];
    if (cloud) events.push('knowledge-changed', 'cloud-commands-changed');
    if (kind === 'all' || kind === 'file') events.push('company-files-changed');
    const stops = events.map(event => listen<number>(event, e => {
      if (e.payload === epoch) invalidate(n => n + 1);
    }));
    return () => { for (const stop of stops) void stop.then(fn => fn()); };
  }, [kind, cloud, epoch]);
  // 同步时间、离线提示和重复通知不影响搜索；共享缓存真正就绪时再更新内容版本。
  const scope = JSON.stringify([kind, change, cloud, denied, cloud && status.user?.cloudCommandPermissions, library.libraryId, status.server, status.user?.id, status.sessionEpoch, status.user?.disabled, status.user?.mustChangePassword, status.memberPhraseSync, members?.subscription, status.teams.map(t => [t.teamId, t.membershipVersion, t.lifecycleVersion])]);
  const teamContent = JSON.stringify(status.teams.map(t => [t.teamId, t.version, status.teamContentVersions?.[t.teamId]]));
  // 搜索在 Rust 中执行，库刷新只需要使当前查询失效，不序列化整库正文。
  const stamp = useMemo(() => ({ query, scope }), [query, scope, library.phrases, library.settings.searchMode, members?.phrases, teamContent, (kind === 'file' || kind === 'all') && library.files]);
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
      if (hit.kind !== 'phrase') return [];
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
        if (item.kind === 'phrase' && item.summaryIndex !== undefined && phrase) updated[i] = { ...item, phrase, summaryIndex: undefined };
      }
      // 云端结果可能在补齐摘要期间追加，不能用较短的旧数组覆盖它们。
      setSnapshot(latest => latest?.stamp === stamp
        ? { ...latest, hits: updated.concat(latest.hits.slice(updated.length)) } : latest);
    }).catch(e => {
      if (active && currentStamp.current === stamp) {
        setMessage('所选话术加载失败，请重新搜索。' + String(e).replace(/^Error: /, ''));
        setFailedStamp(stamp);
      }
    });
    return () => { active = false; };
  }, [range, snapshot, pending, library.libraryId, stamp]);
  const waiting = expanded && pending && failedStamp !== stamp;
  const waitingRef = useRef(waiting); waitingRef.current = waiting;
  const measureWindow = useRef<() => void>(() => {});
  const history = useSearchHistory(valid ? session.libraryId : undefined, setMessage);
  const showHistory = kind === 'phrases' && !expanded && valid && history.items.length > 0;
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
  const selected = useRef<QuickResult | undefined>(undefined); selected.current = snapshot?.query === query ? snapshot.hits[index] : undefined;
  const selectionIndex = useRef(index); selectionIndex.current = index;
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
    const retryRemote = snapshot?.stamp === stamp && remoteState === 'failed';
    if (!retryRemote && snapshot?.stamp === stamp && remoteState !== 'loading' && failedStamp !== stamp) return;
    setRemoteState(null);
    if (!query.trim()) { previousQuery.current = query; setSnapshot({ stamp, query, scope, hits: [] }); return; }
    if (denied || (!cloud && (kind === 'knowledge' || kind === 'command'))) {
      setMessage(denied ? '命令权限已变化，请切换搜索范围。' : '请联网登录闪云后搜索。');
      setFailedStamp(stamp); return;
    }
    setFailedStamp(null);
    setMessage('');
    const refresh = previousQuery.current === query;
    previousQuery.current = query;
    const localScope = kind === 'phrases' ? 'phrases' : kind === 'all' ? 'quick-all' : kind === 'file' ? 'quick-files' : null;
    const current = () => active && currentStamp.current === stamp;
    // 本机结果就绪即可操作。只有等待同一条云结果回来时才暂存原选择。
    let waitingKey: string | undefined;
    let localCount = 0;
    async function localSearch() {
      if (!localScope) return true;
      try {
        const rows = await call<QuickHit[]>('search_scoped_content', { query, scope: localScope, summaryLibraryId: library.libraryId });
        if (!current()) return false;
        const localHits = rows.map(hit => quickResult(hit, library.libraryId!));
        const requested = kind === 'file' ? 'file' : 'phrase';
        const found = orderSearchResults(localHits.filter(hit => kind === 'all' || hit.kind === requested));
        localCount = found.length;
        const previous = selected.current;
        const key = previous && searchHitKey(previous);
        if (previous?.kind === 'knowledge' || previous?.kind === 'command') waitingKey = key;
        const next = key ? found.findIndex(hit => searchHitKey(hit) === key) : selectionIndex.current < 0 ? -1 : 0;
        setIndex(next);
        setSnapshot({ stamp, query, scope, hits: found });
        return true;
      } catch (error) {
        if (current()) { setMessage(`搜索失败：${error}`); setFailedStamp(stamp); setRemoteState(null); }
        return false;
      }
    }
    let timer: ReturnType<typeof setTimeout>;
    const local = retryRemote ? Promise.resolve(true) : new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(localSearch()), refresh ? 0 : 40);
    });
    if (cloud) setRemoteState('loading');
    const remoteTimer = cloud ? setTimeout(async () => {
      const catalog = await call<CloudSearchHit[]>('search_cloud_catalog', { sessionEpoch: epoch, query, kind })
        .then(rows => ({ rows }), error => ({ error }));
      if (!await local || !current()) return;
      if ('error' in catalog) {
        setRemoteState('failed');
        if (!localScope) setFailedStamp(stamp);
        setMessage(localScope ? '仅显示本机结果，闪云搜索失败：' + catalog.error : '搜索失败：' + catalog.error);
        return;
      }
      setRemoteState(null);
      if (localScope) {
        // 使用最新快照追加，避免覆盖滚动期间补齐的摘要及用户重新选择的行。
        setSnapshot(previous => previous?.stamp === stamp ? { ...previous, hits: [...previous.hits, ...catalog.rows] } : previous);
        if (waitingKey) {
          const restored = catalog.rows.findIndex(hit => searchHitKey(hit) === waitingKey);
          if (restored >= 0) setIndex(previous => previous < 0 ? localCount + restored : previous);
        }
      } else {
        const key = selected.current && searchHitKey(selected.current);
        setIndex(previous => key ? catalog.rows.findIndex(hit => searchHitKey(hit) === key) : previous < 0 ? -1 : 0);
        setSnapshot({ stamp, query, scope, hits: catalog.rows });
      }
    }, refresh ? 0 : 180) : undefined;
    return () => { active = false; clearTimeout(timer); clearTimeout(remoteTimer); };
  }, [stamp, valid, composing, retry]);
  // 大批命中时先显示标题。摘要就绪前不接收发送意图，补齐后仍须用户再次按键或点击。
  const ready = (hit: QuickResult) => !busy && !pending && failedStamp !== stamp
    && (hit.kind !== 'phrase' || hit.summaryIndex === undefined);
  async function send(hit: QuickResult, triggerKey?: number) {
    if (locked.current || !ready(hit) || composingRef.current || currentStamp.current !== stamp) return;
    dismissPhrasePreview(); locked.current = true; setBusy(true); setMessage('');
    try {
      // 文件只在资源管理器定位，知识和命令只在闪云中阅读，均不进入聊天投递路径。
      if (hit.kind !== 'phrase') {
        if ('file' in hit) await call('open_linked_file', { id: hit.id, reveal: true });
        else await openCloudResult(hit.kind, hit.id, hit.teamId, epoch);
        await close();
        return;
      }
      const report = await call<DeliveryReport>('deliver_quick_search', { sessionId, id: searchDeliveryKey(hit), query, ...(triggerKey ? { triggerKey } : {}) });
      if (report.status !== 'submitted') setMessage(report.error || '操作已停止，请检查目标输入区及已提交的内容。');
    } catch (e) { setMessage(String(e)); }
    finally { locked.current = false; setBusy(false); }
  }
  function keyDown(event: KeyboardEvent) {
    dismissPhrasePreview();
    // 阻断行／按钮的 Enter 处理，但保留浏览器默认动作让输入法确认候选。
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || composingRef.current) { event.stopPropagation(); return; }
    if (event.target instanceof HTMLSelectElement) return;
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
    if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); if (!event.repeat && hits[index] && ready(hits[index]) && enterSubmit()) void send(hits[index], 13); }
  }
  const selectedKind = hits[index]?.kind || 'phrase';
  const actions = { phrase: '发送', file: '定位文件', knowledge: '查看', command: '查看' };
  const progress = selectedKind === 'phrase' ? '正在提交 · Esc 停止' : '正在打开…';
  const hint = failedStamp === stamp ? '请重新搜索' : index < 0 ? '↑↓ 重新选择'
    : hits[index] && !ready(hits[index]) ? '正在加载所选话术' : `↑↓ 选择 · Enter ${actions[selectedKind]}`;
  let emptyText = kind === 'all' ? '没有匹配结果' : `没有匹配的${scopes[kind]}`;
  if (failedStamp === stamp) emptyText = message ? '' : '搜索失败，请修改关键词重试';
  else if ((!visible && pending) || remoteState === 'loading') emptyText = '正在搜索…';
  return <section ref={root} className={`quick-search-window${expanded ? ' is-expanded' : ''}`} onKeyDownCapture={keyDown}>
    <header className="quick-search-bar">
      <select aria-label="搜索范围" value={kind} disabled={!valid || busy} onChange={e => {
        choose({ kind: e.currentTarget.value as SearchScope, epoch }); setIndex(0); setHistoryIndex(-1); setMessage(''); input.current?.focus();
      }}>
        <option value="phrases">话术</option><option value="file">文件</option>
        {authorized && <><option value="all">全部</option><option value="knowledge">知识</option></>}
        {(commands || kind === 'command') && <option value="command" disabled={!commands}>命令</option>}
      </select>
      <input ref={input} aria-label={`搜索${scopes[kind]}`} aria-controls={showHistory ? 'quick-search-history' : expanded ? 'quick-results' : undefined} aria-activedescendant={showHistory && historyIndex >= 0 ? `quick-history-${historyIndex}` : !pending && hits[index] ? 'search-option-' + index : undefined} placeholder={cloud ? '搜索闪云' : showHistory ? '搜索话术，↓ 选历史' : '输入关键词或拼音'} value={query} disabled={!valid || busy} onChange={e => { setQuery(e.target.value); setIndex(0); setHistoryIndex(-1); setMessage(''); }}
      onCompositionStart={() => { composingRef.current = true; setComposing(true); }} onCompositionEnd={e => { composingRef.current = false; setComposing(false); setQuery(e.currentTarget.value); }} />
      <IconButton aria-label="关闭搜索" title="关闭（Esc）" onClick={() => void close()}><Icon name="close" /></IconButton></header>
    <div id="quick-search-history" hidden={!showHistory} className="quick-search-history" role="listbox" aria-label="历史搜索" title="↑↓←→ 选择历史词，Enter 搜索">
      {history.items.map((item, i) => <Button id={`quick-history-${i}`} key={item} variant="secondary" role="option" aria-selected={i === historyIndex} title={item} onFocus={() => setHistoryIndex(i)} onClick={() => chooseHistory(item)}><span>{item}</span></Button>)}
    </div>
    <div id="quick-results" hidden={!expanded} className="quick-search-results" role="listbox" aria-label="搜索结果"
      onFocus={event => {
        // Tab 可落在话术行或行内发送按钮，底栏动作与方向键的基准都必须跟随焦点。
        const row = event.target.closest<HTMLElement>('[data-row-index]');
        if (row) setIndex(Number(row.dataset.rowIndex));
      }} aria-busy={!!query.trim() && pending} data-quick-search-results>
      <div className="quick-search-content">
        {expanded && hits.length > 0 && <SearchResults doubleLine={showDoubleLine(library.settings)} onPhraseRange={setRange} selectedIndex={index} results={hits} renderRow={(hit, row) => {
          if (hit.kind !== 'phrase') {
            const title = 'file' in hit ? hit.file?.name : hit.title;
            const source = 'file' in hit ? hit.sourceLabel : hit.source;
            return <Button key={searchHitKey(hit)} role="option" id={'search-option-' + row} aria-selected={row === index} data-row-index={row}
              className={`content-row quick-resource${row === index ? ' selected' : ''}`} variant="ghost" disabled={!ready(hit)}
              onClick={() => void send(hit)}>
              <span className="row-origin">{scopes[hit.kind]}</span><span className="row-title"><Highlight text={title || ''} query={query} /></span><span className="row-source">{source}</span>
            </Button>;
          }
          return <PhraseRow previewSource={hit.previewSource} source={hit.sourceLabel} snippet={hit.snippet} key={searchHitKey(hit)} phrase={hit.phrase || undefined} index={row} selected={row === index} busy={!ready(hit)} settings={library.settings} query={[query, hit.matched].filter(Boolean).join(' ')} searchSendOnly onSelect={() => setIndex(row)} onDeliver={(_, triggerKey) => void send(hit, triggerKey)} onContext={event => event.preventDefault()} />;
        }} />}
        {expanded && !hits.length && emptyText && <p className="quick-search-empty">{emptyText}</p>}
      </div></div>
    <footer hidden={!busy && (!expanded || !hits.length || pending)} className="quick-search-footer"><span>{busy ? progress : hint}</span></footer>
    <div className="quick-search-notice">{remoteState === 'failed' && <Button variant="text" size="compact" disabled={busy} onClick={() => setRetry(n => n + 1)}>重试闪云搜索</Button>}<Feedback message={message} clear={() => setMessage('')} /></div>
  </section>;
}
