import { useEffect, useId, useRef, useState } from 'react';
import { open, save } from '@tauri-apps/plugin-dialog';
import { call, useTeams, useTeamView } from './api';
import { Button, FormDialog, type DialogSpec } from './ui';
import { useCloseGuard } from './close';
import { categoryLabel, localDate, type Library } from './types';

export type TransferTarget = { source: 'private'; libraryId: string; sessionEpoch: number; devicePart?: boolean } | { source: 'team'; teamId: string; version: number; lifecycleVersion: number; sessionEpoch: number };
interface PreviewCounts { categories: number; phrases: number; commonPhrases: number; files: number; images: number; recycled: number; rows: { category: string; title: string; text: string; partial?: boolean }[] }
interface Preview extends PreviewCounts {
  id: string; kind: string; filename: string; attachments: number; notes: string[]; target: TransferTarget; targetLabel: string; merge: boolean; restoreSettings: boolean; state: string;
  wecom?: { available: PreviewCounts; attachments: number; skipped: number; partial: number; issues: { group: string; ordinal: number; material: string | null; reason: string }[] };
}
interface ImportResult { state: string; message: string }

/** 界面只选择库和选项；预览目标、批次ID和实际素材由Rust固定，旧响应不能切回旧账号。 */
export function DataTransfer({ mode, library, initialTeamId = '', initialCategoryId = '' }: { mode: 'import' | 'export'; library: Library; initialTeamId?: string; initialCategoryId?: string }) {
  const { status, version } = useTeams();
  const [source, setSource] = useState<'private' | 'team'>(initialTeamId ? 'team' : 'private');
  const [teamId, setTeamId] = useState(initialTeamId); const { view, error } = useTeamView(teamId, status, version);
  const [category, setCategory] = useState(initialCategoryId); const [kind, setKind] = useState('backup');
  const [devicePart, setDevicePart] = useState(false); const [hasLegacy, setHasLegacy] = useState(false);
  const [hasWecom, setHasWecom] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false); const optionsId = useId();
  const optionsTrigger = useRef<HTMLButtonElement>(null), optionsPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!optionsOpen) return;
    const outside = (event: PointerEvent) => { if (!optionsTrigger.current?.contains(event.target as Node) && !optionsPanel.current?.contains(event.target as Node)) setOptionsOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOptionsOpen(false); optionsTrigger.current?.focus(); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, true); };
  }, [optionsOpen]);
  const [wecomAccounts, setWecomAccounts] = useState<string[]>([]);
  const [path, setPath] = useState(''); const [merge, setMerge] = useState(false); const [restore, setRestore] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null); const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false); const operation = useRef(''); const sequence = useRef(0); const failure = useRef('');
  const [activity, setActivity] = useState({ area: '', label: '' });
  const [previousResult, setPreviousResult] = useState(false);
  const partialChoice = useRef({ id: '', include: false });
  const [messageKind, setMessageKind] = useState<'success' | 'error' | 'warning'>('warning');
  useEffect(() => {
    if (!message || messageKind !== 'success') return;
    const timer = window.setTimeout(() => setMessage(''), 3500);
    return () => window.clearTimeout(timer);
  }, [message, messageKind]);
  function notify(text: string, kind: 'success' | 'error' | 'warning' = 'success') { setMessageKind(kind); setMessage(text); }
  useCloseGuard({ busy: () => !!operation.current });
  const target: TransferTarget | null = source === 'private' ? library.libraryId ? { source, libraryId: library.libraryId, sessionEpoch: status.sessionEpoch || 0, ...(devicePart ? { devicePart: true } : {}) } : null : view ? { source, teamId, version: view.team.version, lifecycleVersion: view.team.lifecycleVersion, sessionEpoch: status.sessionEpoch || 0 } : null;
  const stamp = source === 'private' ? `private:${library.libraryId}:${status.sessionEpoch || 0}:${devicePart}` : `team:${status.server}:${status.user?.id}:${teamId}:${view?.team.lifecycleVersion}:${status.sessionEpoch || 0}`;
  const currentStamp = useRef(stamp); currentStamp.current = stamp;
  const editable = source === 'private' || !!(view?.team.editable && !status.offline && !status.user?.mustChangePassword);
  const categories = source === 'private' ? library.categories.filter(c => !library.ownerLabel || c.kind === 'phrase') : view?.categories || [];
  const privateLabel = library.ownerLabel ? `个人话术 · ${library.ownerLabel}` : '个人话术';
  const label = source === 'private' ? privateLabel : `共享话术 · ${view?.team.name || ''}`;
  const packageLabel = source === 'private' && !category ? '完整备份' : '话术包';
  function invalidate() { partialChoice.current = { id: '', include: false }; sequence.current++; setPreview(null); setDialog(null); setMessage(''); setWecomAccounts([]); setPreviousResult(false); }
  function clearImport() {
    setPreview(null); setPath(''); setMerge(false); setRestore(false); setOptionsOpen(false);
    setWecomAccounts([]); setPreviousResult(false); partialChoice.current = { id: '', include: false };
  }
  // 只清理当前预览的临时文件。服务端按批次再次检查，已提交待核对的批次必须保留。
  function discard(saved: Preview) {
    void call('discard_import', { target: saved.target, previewId: saved.id }).catch(() => {});
  }
  const latestPreview = useRef(preview);
  latestPreview.current = preview;
  useEffect(() => () => {
    const current = latestPreview.current;
    if (current && current.state !== 'pending') discard(current);
  }, [stamp]);
  useEffect(() => {
    invalidate(); if (operation.current) void call('cancel_data_transfer', { operationId: operation.current }).catch(() => {});
    setCategory(initialCategoryId); clearImport();
    return () => { sequence.current++; if (operation.current) void call('cancel_data_transfer', { operationId: operation.current }).catch(() => {}); };
  }, [stamp]);
  useEffect(() => { if (category && !categories.some(c => c.id === category && !c.parentId)) setCategory(''); }, [categories, category]);
  useEffect(() => {
    if (mode !== 'import' || !target) return;
    const request = ++sequence.current;
    void call<Preview | null>('get_import_pending', { target, pendingOnly: true }).then(saved => {
      if (request !== sequence.current || !saved) return;
      if (saved.state !== 'pending') { discard(saved); return; }
      setPreview(saved); setMerge(saved.merge); setRestore(saved.restoreSettings);
      notify('上次导入结果待确认', 'warning');
    }).catch(e => { if (request === sequence.current) notify(String(e), 'error'); });
  }, [mode, stamp, !!target]);
  useEffect(() => {
    let disposed = false; setHasLegacy(false); setHasWecom(false);
    if (mode === 'import' && source === 'private' && !devicePart && library.libraryId) {
      void call<boolean>('has_legacy_private_content', { libraryId: library.libraryId }).then(value => { if (!disposed) setHasLegacy(value === true); }).catch(() => {});
      void call<boolean>('has_wecom_reply_source').then(value => { if (!disposed) setHasWecom(value === true); }).catch(() => {});
    }
    return () => { disposed = true; };
  }, [mode, stamp]);
  async function recoverLegacy() {
    if (!target || devicePart) return;
    setWecomAccounts([]);
    const next = await run(id => call<Preview>('preview_legacy_private_content', { target, operationId: id }), '预览中…', 'legacy');
    if (next) { setPath(''); setMerge(false); setRestore(false); setPreview(next); show(next); }
  }
  async function readWecom(account: string) {
    if (!target || target.source !== 'private' || devicePart) return;
    const next = await run(id => call<Preview>('preview_wecom_replies', { account, target, operationId: id }), '读取中…', 'wecom');
    if (next) { setPreviousResult(false); setWecomAccounts([]); setPath(''); setMerge(false); setRestore(false); setPreview(next); show(next); }
  }
  async function chooseWecom() {
    sequence.current++; setMessage(''); setWecomAccounts([]); setPreviousResult(!!preview);
    const scope = currentStamp.current;
    const accounts = await run(id => call<string[]>('wecom_reply_accounts', { operationId: id }), '读取中…', 'wecom');
    if (scope !== currentStamp.current) return;
    if (!accounts) return;
    if (!accounts.length) { notify('未找到可读取快捷回复的企业微信账号，请先在本机登录企业微信。', 'warning'); return; }
    if (accounts.length === 1) { await readWecom(accounts[0]); return; }
    setWecomAccounts(accounts);
  }
  async function run<T>(work: (id: string) => Promise<T>, activity = '预览中…', area = 'file'): Promise<T | undefined> {
    if (operation.current) return;
    const id = crypto.randomUUID(), scope = currentStamp.current; operation.current = id; setBusy(true); setActivity({ area, label: activity }); setMessage(''); failure.current = '';
    try { const result = await work(id); return scope === currentStamp.current ? result : undefined; }
    catch (e) { if (scope === currentStamp.current) { failure.current = e instanceof Error ? e.message : String(e); notify(failure.current, 'error'); } return undefined; }
    finally { if (operation.current === id) { operation.current = ''; setBusy(false); } }
  }
  async function choose() {
    const scope = currentStamp.current;
    await run(async () => { const selected = await open({ title: '选择导入文件', directory: false, multiple: false, filters: [{ name: '话术包或Excel', extensions: ['zip', 'xlsx'] }] }); if (typeof selected === 'string' && scope === currentStamp.current) { invalidate(); setPath(selected); setRestore(false); } });
  }
  async function prepare() {
    if (!target || !path) return;
    const next = await run(id => call<Preview>('preview_import', { path, target, merge, restoreSettings: restore, operationId: id }));
    if (next) { setPreview(next); show(next); }
  }
  function show(next: Preview, includePartial = partialChoice.current.id === next.id && partialChoice.current.include) {
    if (next.state === 'pending') return;
    partialChoice.current = { id: next.id, include: includePartial };
    const selected = includePartial && next.wecom ? next.wecom.available : next;
    const attachments = includePartial && next.wecom ? next.wecom.attachments : next.attachments;
    const counts = [`${selected.categories} 个分类`, `${selected.phrases} 条话术`, ...[
      [selected.images, '张图片'], [attachments, '个附件'], [selected.commonPhrases, '条常用短语'], [selected.recycled, '条回收记录'], [selected.files, '个文件关联'],
    ].filter(([count]) => Number(count) > 0).map(([count, unit]) => `${count} ${unit}`)].join(' · ');
    const skipped = next.wecom ? next.wecom.skipped + (includePartial ? 0 : next.wecom.partial) : 0;
    setDialog({ title: '导入预览', className: 'import-dialog', submit: '确认导入', hasDraft: false, submitDisabled: next.kind === 'wecom' && selected.phrases === 0, fields: <div className="import-preview"><dl className="transfer-summary"><div><dt>来源</dt><dd>{next.filename}</dd></div><div><dt>目标</dt><dd>{next.targetLabel}</dd></div></dl>
      <p className="import-counts" aria-live="polite">{counts}</p>
      {next.wecom && next.wecom.issues.length > 0 && <div className="import-issues">
        {next.wecom.partial > 0 && <label className="import-partial-option"><input type="checkbox" checked={includePartial} onChange={e => show(next, e.target.checked)} />保留不完整话术的可用内容</label>}
        <details className="import-issue-details"><summary className="ui-disclosure ui-disclosure--text"><span className="import-issue-count" role="status">已跳过 {skipped} 条话术{includePartial && next.wecom.partial > 0 && ` · ${next.wecom.partial} 条仅保留可用内容`}</span><span className="import-issue-link">查看详情<span aria-hidden="true">›</span></span></summary><ul>{next.wecom.issues.map((issue, i) => <li key={i}><div>{issue.group} · 第 {issue.ordinal} 条{issue.material && ` · ${issue.material}`}</div><p>{issue.reason}</p></li>)}</ul></details>
      </div>}
      {next.kind === 'wecom' && selected.phrases === 0 && <p className="settings-hint">当前选择没有可导入的话术。</p>}
      {selected.rows.length > 0 && <ul className="import-samples" aria-label="话术样例">{selected.rows.map((row, i) => <li key={i}><div className="import-sample-heading"><span>{row.category}</span>{row.title && <strong>{row.title}</strong>}{row.partial && <small className="import-partial-label">部分内容</small>}</div><p>{row.text}</p></li>)}</ul>}
      {selected.phrases > selected.rows.length && selected.rows.length > 0 && <p className="settings-hint">仅展示前 {selected.rows.length} 条话术</p>}
      {next.notes.map((note, i) => <p className="settings-hint import-note" key={i}>{note}</p>)}{next.kind !== 'wecom' && <p className="settings-hint import-note">{next.merge ? '合并同级唯一同名分类' : '分类独立导入'} · {next.restoreSettings ? '恢复设置，发送与快捷键另行确认' : '保留当前设置'}</p>}</div>, onSubmit: async () => {
      const result = await run(id => call<ImportResult>('confirm_import', { previewId: next.id, target: next.target, operationId: id, ...(next.kind === 'wecom' ? { includePartial } : {}) }), '提交中…', 'confirm');
      if (!result) throw new Error(failure.current || '导入未完成，请保留预览后重试。');
      notify(result.message, result.state === 'completed' ? 'success' : 'warning');
      if (result.state === 'completed') clearImport(); else setPreview({ ...next, state: result.state });
    } });
  }
  async function inspect() {
    if (!preview) return;
    const result = await run(id => call<ImportResult>('check_import_result', { previewId: preview.id, target: preview.target, operationId: id }));
    if (result) { notify(result.message, result.state === 'completed' ? 'success' : 'warning'); if (result.state === 'completed') clearImport(); else setPreview({ ...preview, state: result.state }); }
  }
  async function refreshPreview() {
    if (!preview) return;
    const next = await run(id => call<Preview | null>('refresh_import_preview', { previewId: preview.id, target: preview.target, operationId: id }));
    if (next) { setPreview(next); show(next); } else if (next === null) { clearImport(); notify('导入完成'); }
  }
  async function exportData() {
    if (!target) return;
    await run(async id => {
      const extension = kind === 'backup' ? 'zip' : 'xlsx'; const name = label.replace(/[<>:"/\\|?*]/g, '_');
      const selected = await save({ title: '导出话术', defaultPath: `闪语-${name}-${localDate()}.${extension}`, filters: [{ name: kind === 'backup' ? packageLabel : 'Excel文字', extensions: [extension] }] });
      if (!selected || currentStamp.current !== stamp) return;
      await call('export_data', { path: selected, kind, categoryId: category || null, target, operationId: id });
      if (currentStamp.current === stamp) notify('导出完成');
    }, '导出中…', 'export');
  }
  async function template() { const scope = currentStamp.current; await run(async () => { const selected = await save({ title: '保存文字模板', defaultPath: '闪语文字模板.xlsx', filters: [{ name: 'Excel', extensions: ['xlsx'] }] }); if (selected && scope === currentStamp.current) { await call('export_template', { path: selected }); if (scope === currentStamp.current) notify('文字模板已保存'); } }, '保存中…'); }
  const pending = preview?.state === 'pending';
  const wecomPreview = preview?.kind === 'wecom';
  const previewActions = <>{pending && <Button disabled={busy} onClick={() => void inspect()}>核对结果</Button>}{pending ? <span role="status">结果待确认</span> : <>{preview && !wecomPreview && <Button disabled={busy || !editable} onClick={() => void refreshPreview()}>重新预览</Button>}<Button variant="primary" disabled={busy || !target || !editable || (!path && !preview) || preview?.state === 'invalid'} onClick={() => preview ? show(preview) : void prepare()}>{preview ? '查看预览' : '预览导入'}</Button></>}</>;
  const progress = (area: string) => busy && activity.area === area && <><span role="status">{activity.label}</span><Button onClick={() => void call('cancel_data_transfer', { operationId: operation.current }).catch(e => notify(String(e), 'error'))}>取消</Button></>;
  return <div className="data-transfer"><h2 className="settings-heading">{mode === 'import' ? '导入话术' : '导出话术'}</h2>
    <div className="setting-block" data-export-scope={mode === 'export' || undefined}><label className="transfer-row"><span>{mode === 'import' ? '目标' : '来源'}</span><select aria-label={mode === 'import' ? '目标库' : '来源库'} value={source} disabled={busy} onChange={e => { invalidate(); setCategory(''); setSource(e.target.value as 'private' | 'team'); setDevicePart(false); if (!teamId) setTeamId(status.teams[0]?.teamId || ''); }}><option value="private">{privateLabel}</option><option value="team" disabled={!status.teams.length}>共享话术</option></select></label>
      {mode === 'import' && source === 'private' && <label className="transfer-row"><span>导入部分</span><select aria-label="导入部分" value={devicePart ? 'device' : 'personal'} disabled={busy || pending} onChange={e => { invalidate(); setDevicePart(e.target.value === 'device'); setRestore(false); }}><option value="personal">个人内容</option><option value="device">本机文件与设备设置</option></select></label>}
      {source === 'team' && <label className="transfer-row"><span>共享话术</span><select aria-label="选择共享话术" value={teamId} disabled={busy} onChange={e => { invalidate(); setCategory(''); setTeamId(e.target.value); }}>{status.teams.map(t => <option key={t.teamId} value={t.teamId}>{t.name}{mode === 'import' && !t.editable ? '（只读）' : ''}</option>)}</select></label>}
      {mode === 'export' && <label className="transfer-row"><span>分类</span><select aria-label="导出分类" value={category} disabled={busy} onChange={e => setCategory(e.target.value)}><option value="">全部分类</option>{categories.filter(c => !c.parentId).map(c => <option key={c.id} value={c.id}>{categoryLabel(c, categories)}{c.kind === 'file' ? '（文件关联）' : ''}</option>)}</select></label>}
      {status.offline && source === 'team' && <p className="settings-hint transfer-status">离线 · 使用已缓存内容</p>}
    </div>
    {mode === 'import' ? <><section className="setting-block"><div className="settings-section-heading"><h3 className="settings-heading">从文件导入</h3><span className="settings-hint">ZIP / Excel</span></div>
        <div className="transfer-file-actions">
          <div className="transfer-primary-actions"><Button disabled={busy || !target || !editable || pending} onClick={() => void choose()}>选择文件</Button>{!wecomPreview && (!busy || activity.area !== 'wecom') && previewActions}{progress('file')}</div>
          <div className="transfer-secondary-actions"><Button variant="text" disabled={busy} onClick={() => void template()}>下载文字模板</Button>{!wecomPreview && <Button ref={optionsTrigger} data-setting="importOptions" variant="text" className="settings-toggle" aria-expanded={optionsOpen} aria-controls={optionsId} onClick={() => setOptionsOpen(value => !value)}><span aria-hidden="true">›</span>导入选项</Button>}</div>
        </div>
        {!wecomPreview && <div ref={optionsPanel} id={optionsId} className="transfer-options" hidden={!optionsOpen}><label><input type="checkbox" checked={merge} disabled={busy || pending} onChange={e => { invalidate(); setMerge(e.target.checked); }} />合并同级唯一同名分类</label>{source === 'private' && <label><input type="checkbox" checked={restore} disabled={busy || pending || path.toLowerCase().endsWith('.xlsx')} onChange={e => { invalidate(); setRestore(e.target.checked); }} />{devicePart ? '恢复设备设置' : '恢复个人设置'}</label>}</div>}
        {path && <p className="import-path">{path}</p>}
        {!editable && <p className="settings-hint">导入需要联网及共享话术编辑权限。</p>}
      </section>
      {hasWecom && source === 'private' && !devicePart && <section className="setting-block wecom-import"><div className="setting-buttons"><Button variant={wecomPreview ? 'secondary' : 'primary'} disabled={busy || !target || pending} onClick={() => void chooseWecom()}>{wecomPreview ? '重新读取' : '从企业微信导入'}</Button>{wecomPreview && previewActions}{progress('wecom')}{wecomPreview && <span className="transfer-status">{preview.filename}{previousResult && ' · 上次结果'}</span>}</div>
        {wecomAccounts.length > 1 && <label className="transfer-row"><span>企业微信账号</span><select aria-label="企业微信账号" value="" disabled={busy} onChange={e => void readWecom(e.target.value)}><option value="" disabled>选择来源账号</option>{wecomAccounts.map(account => <option key={account} value={account}>{account}</option>)}</select></label>}
      </section>}
      {hasLegacy && <div className="setting-buttons"><Button variant="text" disabled={busy || !target || pending} onClick={() => void recoverLegacy()}>找回旧本机内容</Button>{progress('legacy')}</div>}
      {preview && !wecomPreview && !path && <p className="transfer-status">{preview.filename}</p>}
</>
      : <><div className="setting-block"><div className="transfer-row"><span>格式</span><div className="settings-options"><label><input type="radio" name="exportType" checked={kind === 'backup'} disabled={busy} onChange={() => setKind('backup')} />{packageLabel}（含图片、附件）</label><label><input type="radio" name="exportType" checked={kind === 'excel'} disabled={busy} onChange={() => setKind('excel')} />Excel（仅文字）</label></div></div><p className="settings-hint">{source === 'private' ? '导出当前本机版本，包含待同步修改。' : '仅导出在用话术，不含回收站、成员及权限。'}素材不足时请联网补齐。</p>{source === 'private' && !library.ownerLabel && <p className="settings-hint">独立文件库只保存路径关联，源文件需单独备份。</p>}</div><div className="setting-actions"><Button variant="primary" disabled={busy || !target} onClick={() => void exportData()}>导出</Button>{progress('export')}</div></>}

    {!dialog && (message || error) && <p className={error || messageKind === 'error' ? 'validation-error' : `transfer-message transfer-message--${messageKind}`} role={error || messageKind === 'error' ? 'alert' : 'status'}>{error || message}</p>}
    {dialog && <FormDialog spec={dialog} close={() => setDialog(null)} windowClose={false} />}
  </div>;
}
