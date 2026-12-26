import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { call } from './api';
import { AccountNotice } from './AccountControls';
import { IconButton, Button, FormDialog, DialogHeader, DialogWindowClose, Icon, type DialogSpec } from './ui';
import { useNotices } from './notices';
import { useCloseGuard, useModalClose } from './close';
import { DataSkeleton, LoadingError } from './Loading';
import { CommandSplitter } from './CommandSplitter';
import type { CloudCommand, CloudCommandDraft, CloudCommandSummary, CloudCommandsView, TeamStatus } from './types';

export const canUseCloudCommands = (s: TeamStatus) => !!s.cloudCommands && !!s.user && !s.user.disabled && !s.user.mustChangePassword && (!!s.user.admin || !!s.user.cloudCommandPermissions?.canUse);
const canManage = (s: TeamStatus) => canUseCloudCommands(s) && (!!s.user?.admin || !!s.user?.cloudCommandPermissions?.canManage);
const blank: CloudCommandDraft = { name: '', category: '', description: '', body: '', expectedRevision: null };
const date = (seconds: number) => new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false });

export function CloudCommands({ status, active = true }: { status: TeamStatus; active?: boolean }) {
  const epoch = status.sessionEpoch || 0, permissionVersion = status.user?.cloudCommandPermissions?.version || 0;
  const [query, setQuery] = useState(''), [category, setCategory] = useState<string | null>(null), [recycled, setRecycled] = useState(false);
  const [offset, setOffset] = useState(0), [size, setSize] = useState(10), [view, setView] = useState<CloudCommandsView | null>(null);
  const [selected, setSelected] = useState(''), [detail, setDetail] = useState<CloudCommand | null>(null), [mobileDetail, setMobileDetail] = useState(false);
  const [error, setError] = useState(''), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ id: string | null; draft: CloudCommandDraft } | null>(null), [action, setAction] = useState<DialogSpec | null>(null);
  const [detailError, setDetailError] = useState('');
  const catalogSequence = useRef(0), detailSequence = useRef(0), busyRef = useRef(false), listRef = useRef<HTMLDivElement>(null), scrollTop = useRef(0);
  const workspace = useRef<HTMLDivElement>(null);
  const latest = useRef({ epoch, status, permissionVersion }); latest.current = { epoch, status, permissionVersion };
  useCloseGuard({ busy: () => busyRef.current });
  const notices = useNotices(), online = canUseCloudCommands(status) && !status.offline, manage = canManage(status);
  const scope = `${epoch}:${permissionVersion}:${status.user?.admin}`;
  const currentScope = useRef(scope); currentScope.current = scope;
  useEffect(() => { busyRef.current = false; setBusy(false); setEditing(null); setAction(null); notices.clear(); }, [scope]);
  const valid = () => currentScope.current === scope && canUseCloudCommands(latest.current.status) && !latest.current.status.offline;
  const filter = JSON.stringify([scope, recycled, query, category, offset, size]);
  const currentFilter = useRef(filter); currentFilter.current = filter;
  const loaded = useRef('');
  const refresh = useCallback(async () => {
    if (currentFilter.current !== filter) return;
    const request = ++catalogSequence.current;
    if (!online) { setView(null); setDetail(null); setLoading(false); return; }
    setLoading(true); setError('');
    try {
      const next = await call<CloudCommandsView>('get_cloud_commands', { sessionEpoch: epoch, query: { q: query, category, recycled, offset, limit: size } });
      if (request !== catalogSequence.current || currentFilter.current !== filter) return;
      loaded.current = filter; setView(next);
      if (offset && offset >= next.total) { setOffset(Math.max(0, Math.ceil(next.total / size) - 1) * size); return; }
      setSelected(previous => next.commands.some(c => c.id === previous) ? previous : next.commands[0]?.id || '');
      setDetailError('');
    } catch (e) { if (request === catalogSequence.current && currentFilter.current === filter) { setView(null); setDetail(null); setError(String(e)); } }
    finally { if (request === catalogSequence.current && currentFilter.current === filter) setLoading(false); }
  }, [online, epoch, filter, recycled, query, category, offset, size]);
  useEffect(() => { setDetail(null); setDetailError(''); void refresh(); return () => { ++catalogSequence.current; }; }, [refresh]);
  useEffect(() => {
    let disposed = false, stop: (() => void) | undefined;
    void listen<number>('cloud-commands-changed', e => { if (!disposed && e.payload === epoch) void refresh(); }).then(fn => { if (disposed) fn(); else stop = fn; });
    return () => { disposed = true; stop?.(); };
  }, [epoch, refresh]);
  const catalog = online && loaded.current === filter ? view : null;
  const target = catalog?.commands.find(command => command.id === selected);
  const visibleDetail = target && detail?.id === target.id && detail.revision === target.revision ? detail : null;
  const needDetail = !!target && !visibleDetail && !detailError;
  useEffect(() => {
    // 等本次目录确认选中行再读取正文。刷新后修订未变可直接复用，旧筛选不能提前发出详情请求。
    if (!needDetail) return;
    const request = ++detailSequence.current;
    void call<CloudCommand>('get_cloud_command', { sessionEpoch: epoch, id: selected }).then(next => {
      if (request !== detailSequence.current || currentFilter.current !== filter) return;
      if (next.id !== selected || next.revision !== target?.revision) {
        setDetailError('命令已更新，请刷新目录。');
        return;
      }
      setDetail(next);
    }).catch(e => {
      if (request === detailSequence.current && currentFilter.current === filter) setDetailError(String(e));
    });
    return () => { ++detailSequence.current; };
  }, [needDetail, epoch, selected, target?.revision, filter]);
  useEffect(() => { if (!canUseCloudCommands(status) || !manage) { setEditing(null); setAction(null); } if (!online) { ++catalogSequence.current; ++detailSequence.current; setView(null); setDetail(null); setAction(null); } }, [online, manage, scope]);
  useEffect(() => () => { ++catalogSequence.current; ++detailSequence.current; }, []);
  async function run(work: () => Promise<void>) {
    if (busyRef.current || !valid()) return;
    busyRef.current = true; setBusy(true); notices.clear();
    try { await work(); }
    catch (e) {
      if (currentScope.current !== scope) return;
      if (currentFilter.current === filter) { setError(String(e)); setDetail(null); setView(null); }
      else notices.error(String(e));
    }
    finally { if (currentScope.current === scope) { busyRef.current = false; setBusy(false); } }
  }
  function edit(command?: CloudCommand) {
    if (!manage || !online) return;
    setEditing({ id: command?.id || null, draft: command ? { name: command.name, category: command.category, description: command.description, body: command.body, expectedRevision: command.revision } : { ...blank } });
  }
  function change(command: CloudCommand, operation: 'recycle' | 'restore' | 'purge') {
    setAction({ title: operation === 'purge' ? '永久删除云命令' : operation === 'restore' ? '恢复云命令' : '删除云命令', danger: operation !== 'restore', fields: <><p>{command.name}</p><p>{operation === 'purge' ? '永久删除后无法恢复，已复制到他处的文本无法收回。' : operation === 'restore' ? '恢复后，有使用权限的账号可立即查看和复制。' : '移入命令回收站，维护者可以恢复；已经复制的文本无法收回。'}</p></>, onSubmit: async () => {
      if (!valid() || !canManage(latest.current.status) || (operation === 'purge' && !latest.current.status.user?.admin)) throw new Error('权限或连接已变化，请刷新后重试。');
      await call('manage_cloud_command', { sessionEpoch: epoch, id: command.id, operation, request: { expectedRevision: command.revision, confirmName: operation === 'purge' ? command.name : null } });
      if (valid()) { setView(null); setDetail(null); await refresh(); }
    } });
  }
  const pages = Math.max(1, Math.ceil((catalog?.total || 0) / size)), page = Math.floor(offset / size);
  function resetFilter(work: () => void) { setMobileDetail(false); setOffset(0); scrollTop.current = 0; work(); }
  return <main className="company-content commands-content">
    <div className="company-toolbar"><div className="company-search"><input aria-label="搜索云命令" placeholder="搜索名称或说明" maxLength={200} value={query} onChange={e => resetFilter(() => setQuery(e.target.value))} /><Icon name="search" /></div>
      <select aria-label="命令分类" value={category == null ? '*' : `=${category}`} onChange={e => resetFilter(() => setCategory(e.target.value === '*' ? null : e.target.value.slice(1)))}><option value="*">全部分类</option>{[...new Set([...(category == null ? [] : [category]), ...(catalog?.categories || [])])].map(c => <option key={c} value={`=${c}`}>{c || '未分类'}</option>)}</select>
      <Button disabled={loading || busy} onClick={() => { if (busyRef.current) return; busyRef.current = true; setBusy(true); void call('team_refresh').then(() => { if (valid()) return refresh(); }).catch(e => { if (currentScope.current === scope) setError(String(e)); }).finally(() => { busyRef.current = false; setBusy(false); }); }}><Icon name="refresh" />刷新</Button>
      {manage && <><Button variant="primary" disabled={!online || busy || recycled} onClick={() => edit()}>新建命令</Button><details className="cloud-module-more"><summary className="ui-disclosure" aria-label="云命令更多操作"><Icon name="more" /></summary><div><Button variant="ghost" disabled={!online || busy} onClick={e => { e.currentTarget.closest('details')?.removeAttribute('open'); resetFilter(() => { setRecycled(!recycled); setCategory(null); }); }}>{recycled ? '返回云命令' : '命令回收站'}</Button></div></details></>}
    </div>
    {recycled && <div className="commands-recycle-heading"><Button onClick={() => resetFilter(() => { setRecycled(false); setCategory(null); })}><Icon name="back" />返回云命令</Button><strong>命令回收站</strong></div>}
    {!online && <p className="company-message" role="alert">云命令仅在线可用，连接中断后不显示旧目录或复制正文。请重连后刷新。</p>}
    {error && <p className="company-message" role="alert">{error}</p>}
    <AccountNotice message={notices.current?.message || ''} error={notices.current?.kind !== 'success'} clear={() => notices.current && notices.dismiss(notices.current.id)} />
    <div className={`commands-workspace${mobileDetail && target ? ' commands-show-detail' : ''}`} ref={workspace}>
      <div className="commands-list" id="cloud-command-list" ref={listRef} aria-label="命令列表" onScroll={e => { scrollTop.current = e.currentTarget.scrollTop; }}>
        {catalog?.commands.map(c => <Button variant="ghost" className={`command-list-row${selected === c.id ? ' selected' : ''}`} key={c.id} aria-pressed={selected === c.id} onClick={() => { setDetailError(''); setSelected(c.id); setMobileDetail(true); }}><span><strong>{c.name}</strong><small>{c.category || '未分类'}</small></span><p>{c.description || '暂无说明'}</p></Button>)}
        {!catalog && loading && online && active && <DataSkeleton key={filter} kind="records" label="正在加载命令…" />}
        {!catalog?.commands.length && (!online || error || catalog) && <div className="company-empty"><Icon name="document" /><p>{error ? '加载失败，请刷新重试' : !online ? '联网后可查看云命令' : query || category != null ? '没有匹配的命令' : recycled ? '命令回收站为空' : '暂无云命令'}</p></div>}
      </div>
      <article className="command-detail" aria-label="命令详情">
        {target && <Button variant="secondary" className="command-back" onClick={() => { const top = scrollTop.current; setMobileDetail(false); requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = top; }); }}><Icon name="back" />返回列表</Button>}
        {visibleDetail && <><header><div><small>{visibleDetail.category || '未分类'}</small><h1>{visibleDetail.name}</h1></div>{manage && <div className="company-actions">{!recycled && <Button disabled={busy} onClick={() => edit(visibleDetail)}><Icon name="pencil" />编辑</Button>}<details className="cloud-module-more"><summary className="ui-disclosure" aria-label="命令管理操作"><Icon name="more" /></summary><div>{recycled ? <><Button variant="ghost" disabled={busy} onClick={() => change(visibleDetail, 'restore')}>恢复命令</Button>{status.user?.admin && <Button variant="ghost" disabled={busy} danger onClick={() => change(visibleDetail, 'purge')}>永久删除</Button>}</> : <Button variant="ghost" disabled={busy} danger onClick={() => change(visibleDetail, 'recycle')}>删除命令</Button>}</div></details></div>}</header>
        <p className="command-description">{visibleDetail.description || '暂无说明'}</p>
        <div className="command-code"><div><span>命令正文</span><Button variant="primary" disabled={busy || recycled} onClick={() => void run(async () => { await call('copy_cloud_command', { sessionEpoch: epoch, id: visibleDetail.id, expectedRevision: visibleDetail.revision }); if (valid()) notices.success('命令已原样复制，尚未执行。'); })}>复制命令</Button></div><pre tabIndex={0}><code>{visibleDetail.body}</code></pre></div>
        <p className="command-risk">授权不代表脚本经过安全审查。请核对来源和参数，再自行在目标终端运行；已复制的文本无法收回。</p>
        <footer>维护人：{visibleDetail.maintainerName || '未知'}<span>更新于 {date(visibleDetail.updatedAt)}</span></footer>
        </>}
        {active && needDetail && <DataSkeleton key={selected} kind="detail" label="正在读取命令详情…" />}
        {target && detailError && <LoadingError message={detailError} retry={() => void refresh()} />}
        {catalog && !target && <div className="company-empty"><Icon name="document" /><p>选择命令，阅读详情后复制</p></div>}
      </article>
      <CommandSplitter workspace={workspace} active={active} />
    </div>
    <div className="company-pagination"><span>{catalog ? <>共 {catalog.total} 条 · 第 {Math.min(page + 1, pages)} / {pages} 页</> : '—'}</span><IconButton aria-label="命令上一页" disabled={!catalog || page === 0} onClick={() => setOffset(offset - size)}>‹</IconButton><IconButton aria-label="命令下一页" disabled={!catalog || page + 1 >= pages} onClick={() => setOffset(offset + size)}>›</IconButton><select aria-label="命令每页条数" value={size} onChange={e => resetFilter(() => setSize(Number(e.target.value)))}>{[10,20,50].map(n => <option key={n} value={n}>{n}条/页</option>)}</select></div>
    {editing && <CommandEditor key={`${editing.id}:${epoch}`} draft={editing.draft} categories={catalog?.categories || []} online={online && manage} close={async () => { if (!busyRef.current) setEditing(null); }} changed={draft => setEditing(previous => previous && { ...previous, draft })} save={async draft => {
      if (!valid() || !canManage(latest.current.status)) throw new Error('当前离线或权限已变化，草稿仅保留在本窗口。');
      busyRef.current = true; setBusy(true);
      try { const saved = await call<CloudCommand>('save_cloud_command', { sessionEpoch: epoch, id: editing.id, request: draft }); if (valid()) { setEditing(null); setSelected(saved.id); await refresh(); } }
      finally { busyRef.current = false; setBusy(false); }
    }} />}
    {action && <FormDialog spec={action} close={() => setAction(null)} />}
  </main>;
}

function CommandEditor({ draft, categories, online, close, changed, save }: { draft: CloudCommandDraft; categories: string[]; online: boolean; close: () => Promise<void>; changed: (draft: CloudCommandDraft) => void; save: (draft: CloudCommandDraft) => Promise<void> }) {
  const busyRef = useRef(false), initial = useRef(JSON.stringify(draft));
  const modal = useModalClose({ close, busy: () => busyRef.current, dirty: () => JSON.stringify(draft) !== initial.current });
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const field = (key: keyof CloudCommandDraft, value: string) => changed({ ...draft, [key]: value });
  return <dialog className="small-dialog cloud-command-editor" ref={modal.ref} aria-labelledby="command-editor-title" onCancel={modal.onCancel} onKeyDown={modal.onKeyDown}>{modal.windowClose && <DialogWindowClose busy={busy} />}<form onSubmit={async e => { e.preventDefault(); if (busyRef.current || modal.isClosing() || !online) return; busyRef.current = true; setBusy(true); setError(''); try { await save(draft); } catch (e) { setError(String(e)); } finally { busyRef.current = false; setBusy(false); } }}>
    <DialogHeader title={draft.expectedRevision == null ? '新建命令' : '编辑命令'} id="command-editor-title" busy={busy} close={() => void modal.requestClose()} /><div className="command-editor-scroll"><fieldset className="dialog-fields" disabled={busy}>
      <label>名称<input autoFocus required maxLength={100} value={draft.name} onChange={e => field('name', e.target.value)} /></label>
      <label>分类<input list="command-categories" maxLength={50} placeholder="未分类" value={draft.category} onChange={e => field('category', e.target.value)} /><datalist id="command-categories">{categories.filter(Boolean).map(c => <option key={c} value={c} />)}</datalist></label>
      <label>说明<textarea maxLength={5000} rows={3} value={draft.description} onChange={e => field('description', e.target.value)} /></label>
      <label>命令正文<textarea className="command-body-input" required spellCheck={false} rows={9} value={draft.body} onChange={e => field('body', e.target.value)} /></label>
      <p>只保存文本，不托管或执行脚本；空分类归入“未分类”。</p>{!online && <p role="alert">连接已断开，草稿仅保留在当前窗口，重连核权后才能保存。</p>}{(error || modal.error) && <p className="validation-error" role="alert">{error || modal.error}</p>}
    </fieldset></div><div className="dialog-actions"><Button variant="secondary" type="button" disabled={busy} onClick={() => void modal.requestClose()}>取消</Button><Button variant="primary" type="submit" disabled={busy || !online}>{busy ? '保存中…' : '保存命令'}</Button></div>
  </form></dialog>;
}
