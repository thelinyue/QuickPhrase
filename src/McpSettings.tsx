import { Button } from './ui';
import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { confirm, open } from '@tauri-apps/plugin-dialog';
import { call, useTeams } from './api';
import type { Library } from './types';
import { SettingInput, useSettingsCommit } from './settingsAutosave';

type Grant = { source: 'private' | 'team'; libraryId: string };
type Root = { id: string; path: string };
type Config = { enabled: boolean; port: number; grants: Grant[]; roots: Root[] };
type Status = { account: string; config: Config; running: boolean; error: string };
/** AI 连接只保存明确勾选的库。单项排队提交，端口草稿及其他选项不随保存重建。 */
export function McpSettings({ library }: { library: Library }) {
  const { status: teams } = useTeams();
  const scope = JSON.stringify([library.libraryId, teams.server, teams.user?.id, teams.sessionEpoch]);
  const owner = useRef(scope); owner.current = scope;
  const [snapshot, setSnapshot] = useState<Status | null>(null);
  const [pending, setPending] = useState<Partial<Config>>({}); const pendingRef = useRef<Partial<Config>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const queue = useRef(Promise.resolve(true)); const failed = useRef(new Set<string>()); const [copying, setCopying] = useState(false); const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetDone, setResetDone] = useState(false);
  async function resetToken() {
    const current = scope;
    setResetting(true);
    try {
      if (!await confirm('旧连接将立即失效，所有已连接的 AI 客户端都需要更新配置。', {
        title: '重置令牌？', kind: 'warning', okLabel: '重置令牌', cancelLabel: '取消',
      }) || owner.current !== current) return;
      setCopied(false);
      setResetDone(false);
      setErrors(v => ({ ...v, connection: '' }));
      await call('reset_mcp_token');
      if (owner.current === current) setResetDone(true);
    } catch (e) {
      if (owner.current === current) setErrors(v => ({ ...v, connection: String(e) }));
    } finally {
      if (owner.current === current) setResetting(false);
    }
  }
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 3500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    let disposed = false, sequence = 0; let off: (() => void) | undefined;
    setSnapshot(null); setErrors({}); setPending({}); pendingRef.current = {}; setCopied(false); setCopying(false); setResetting(false); setResetDone(false); failed.current.clear();
    const read = async () => { const request = ++sequence; try { const value = await call<Status>('get_mcp_status'); if (!disposed && request === sequence) { setSnapshot(value); if (value.error) setErrors(e => ({ ...e, load: value.error })); } } catch (e) { if (!disposed) setErrors({ load: String(e) }); } };
    void listen('mcp-changed', () => void read()).then(stop => { if (disposed) stop(); else { off = stop; void read(); } });
    return () => { disposed = true; off?.(); };
  }, [scope]);
  useSettingsCommit(async () => { const current = scope; let task; do { task = queue.current; await task; } while (task !== queue.current); return owner.current === current && failed.current.size === 0; }, true);
  function save(patch: Partial<Config>): Promise<boolean> {
    if (!snapshot) return Promise.resolve(false);
    const key = Object.keys(patch)[0] as keyof Config;
    if (key in pendingRef.current) return Promise.resolve(false);
    const accountKey = snapshot.account, current = scope;
    pendingRef.current = { ...pendingRef.current, ...patch }; setPending({ ...pendingRef.current });
    setErrors(e => ({ ...e, [key]: '' }));
    queue.current = queue.current.then(async () => {
      if (owner.current !== current) return false;
      try { const next = await call<Status>('patch_mcp_settings', { accountKey, patch }); if (owner.current !== current) return false; setSnapshot(next); if (next.error) failed.current.add(key); else failed.current.delete(key); setErrors(e => ({ ...e, [key]: next.error })); return !next.error; }
      catch (error) { if (owner.current === current) { failed.current.add(key); setErrors(e => ({ ...e, [key]: String(error) })); } return false; }
      finally { if (owner.current === current) { delete pendingRef.current[key]; setPending({ ...pendingRef.current }); } }
    });
    return queue.current;
  }
  const cfg = snapshot ? { ...snapshot.config, ...pending } : null;
  const error = (key: string) => errors[key] ? <p role="alert" className="validation-error">{errors[key]}</p> : null;
  const libraries: (Grant & { name: string })[] = [
    ...(library.libraryId ? [{ source: 'private' as const, libraryId: library.libraryId, name: '个人话术' }] : []),
    ...teams.teams.map(t => ({ source: 'team' as const, libraryId: t.teamId, name: t.name })),
  ];
  return <div className="mcp-settings"><h2 className="visually-hidden">AI 连接</h2>{error('load')}{cfg && <>
    <section className="account-section"><div className="settings-section-heading"><label><input type="checkbox" checked={cfg.enabled} disabled={'enabled' in pending} onChange={e => save({ enabled: e.target.checked })} />启用本机 MCP 服务</label><span role="status" className="account-status">{snapshot?.running ? '运行中' : '已停止'}</span></div>{error('enabled')}
      <label className="default-team-setting">端口<SettingInput key={scope} label="MCP 端口" type="number" min={1024} max={65535} value={String(cfg.port)} validate={value => !value || !Number.isInteger(Number(value)) || Number(value) < 1024 || Number(value) > 65535 ? '端口应为1024—65535。' : ''} save={value => save({ port: Number(value) })} /></label>{error('port')}
      <div className="setting-buttons"><Button variant="secondary" disabled={copying || resetting} onClick={async () => { const current = scope; setCopying(true); setErrors(v => ({ ...v, connection: '' })); try { const config = await call('get_mcp_connection'); if (owner.current !== current) return; await navigator.clipboard.writeText(JSON.stringify(config, null, 2)); if (owner.current === current) { setCopied(true); setResetDone(false); } } catch (e) { if (owner.current === current) setErrors(v => ({ ...v, connection: String(e) })); } finally { if (owner.current === current) setCopying(false); } }}>{copied ? '已复制连接配置' : resetDone ? '复制新连接配置' : '复制连接配置'}</Button>
        <Button danger variant="text" busy={resetting} disabled={copying} onClick={() => void resetToken()}>重置令牌</Button>
      </div>
      {resetDone && <p role="status">令牌已重置，请更新 AI 客户端配置。</p>}{error('connection')}<p className="account-hint">配置含令牌，仅限可信客户端。重置会断开旧连接。</p>
    </section>
    <section className="account-section"><h3>授权话术库</h3><p className="account-hint">AI 可读取、整理和回收话术，共享库受编辑权限限制。</p>{libraries.map(item => <label className="mcp-grant" key={`${item.source}:${item.libraryId}`}><input type="checkbox" checked={cfg.grants.some(g => g.source === item.source && g.libraryId === item.libraryId)} disabled={'grants' in pending} onChange={e => save({ grants: e.target.checked ? [...cfg.grants, { source: item.source, libraryId: item.libraryId }] : cfg.grants.filter(g => g.source !== item.source || g.libraryId !== item.libraryId) })} />{item.source === 'team' ? `共享话术 · ${item.name}` : item.name}</label>)}{error('grants')}</section>
    <section className="account-section"><h3>素材目录</h3><p className="account-hint">AI 仅可从已授权目录导入图片和附件。</p>{cfg.roots.map(root => <div className="mcp-root" key={root.id}><span title={root.path}>{root.path}<small>标识：{root.id}</small></span><Button variant="secondary" disabled={'roots' in pending} onClick={() => save({ roots: cfg.roots.filter(r => r.id !== root.id) })}>移除</Button></div>)}<Button variant="secondary" disabled={'roots' in pending} onClick={async () => { const current = scope; try { const path = await open({ directory: true, multiple: false, title: '授权 AI 导入素材的目录' }); if (typeof path === 'string' && owner.current === current && !cfg.roots.some(r => r.path === path)) save({ roots: [...cfg.roots, { id: crypto.randomUUID(), path }] }); } catch (e) { if (owner.current === current) setErrors(v => ({ ...v, roots: String(e) })); } }}>添加素材目录</Button>{error('roots')}</section>
  </>}</div>;
}
