import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, openWindow } from './api';
import { Button, DialogHeader } from './ui';
import { useModalClose } from './close';
import { SettingInput, useSettingsCommit, useSettingsPreparation } from './settingsAutosave';

export interface UpdateConfig { automatic: boolean; route: 'default' | 'backup' | 'custom' | 'direct'; customProxy: string; storeUrl?: string }
export interface UpdateStatus {
  manualInstallAvailable?: boolean; startupRelease?: boolean; checkSource?: string; checkError?: string;
  config: UpdateConfig; phase: 'idle' | 'checking' | 'available' | 'current' | 'downloading' | 'ready' | 'installing' | 'error';
  release: { version: string; notes: string } | null; downloaded: number; total: number | null; message: string; lastCheck: number; revision: number;
}
/** 先订阅后读取快照；后端序号防止迟到的查询覆盖下载进度。监听器随窗口销毁清理。 */
function useUpdateStatus() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [error, setError] = useState('');
  const revision = useRef(-1);
  const accept = (value: UpdateStatus) => {
    if (value && typeof value.revision === 'number' && value.revision >= revision.current) { revision.current = value.revision; setStatus(value); }
  };
  useEffect(() => {
    let disposed = false; let stop: (() => void) | undefined;
    void listen<UpdateStatus>('update-state', e => { if (!disposed) accept(e.payload); }).then(async fn => {
      if (disposed) { fn(); return; } stop = fn;
      const value = await call<UpdateStatus>('get_update_status'); if (!disposed) accept(value);
    }).catch(e => { if (!disposed) setError(String(e)); });
    return () => { disposed = true; stop?.(); };
  }, []);
  return { status, accept, error, setError };
}

function UpdateNotes({ notes }: { notes: string }) {
  const groups = ['新增', '优化', '修复', '升级须知'];
  const sections = new Map<string, string[]>();
  let heading = '';
  for (const raw of notes.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const section = /^(?:#{1,6}\s+)?(新增|优化|修复|升级须知)[：:]?$/.exec(line);
    if (section) { heading = section[1]; continue; }
    if (/^#\s/.test(line) && !heading) continue;
    const items = sections.get(heading) ?? [];
    items.push(line);
    sections.set(heading, items);
  }
  return <div className="update-notes" tabIndex={0} aria-label="更新说明">
    {[...groups, ''].map(group => {
      const items = sections.get(group);
      if (!items?.length) return null;
      const isBullet = (line: string) => /^[-*+]\s/.test(line);
      return <div key={group}>{group && <strong>{group}</strong>}
        {(group || items.some(isBullet)) && <ul>{items.filter(line => group || isBullet(line)).map((line, index) => <li key={index}>{line.replace(/^[-*+]\s+/, '')}</li>)}</ul>}
        {!group && items.filter(line => !isBullet(line)).map((line, index) => <p key={index}>{line}</p>)}
      </div>;
    })}
  </div>;
}

/** 配置自动保存，检查、下载和安装仍由用户明确触发；未填完的自定义线路只保留草稿。 */
export function UpdateSettings({ children }: { children?: React.ReactNode }) {
  const { status, accept, error, setError } = useUpdateStatus();
  const [draft, setDraft] = useState<UpdateConfig | null>(null);
  const candidate = useRef<UpdateConfig | null>(null), configVersion = useRef(0), failedVersion = useRef(-1);
  const saves = useRef(Promise.resolve(true)), savedConfig = useRef<UpdateConfig | null>(null), alive = useRef(true);
  const prepare = useSettingsPreparation();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [pending, setPending] = useState(false); const submitting = useRef(false);
  const [showConfig, setShowConfig] = useState(false);
  const config = draft ?? status?.config;
  if (!candidate.current && status) savedConfig.current = status.config;
  function validation(value: UpdateConfig) {
    try {
      const store = value.storeUrl?.trim();
      if (store) { const url = new URL(store); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return '工具商店请填写不含账号、密码和参数的 HTTP 或 HTTPS 地址。'; }
      if (value.route === 'custom' && !value.customProxy.trim()) return '请填写自定义代理地址。';
      if (value.customProxy.trim()) { const url = new URL(value.customProxy.trim()); if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '代理地址请使用不含账号、密码和参数的 HTTPS 地址。'; }
      return '';
    } catch { return '地址尚未填写完整，请检查后重试。'; }
  }
  function saveConfig() {
    const version = configVersion.current;
    saves.current = saves.current.then(async () => {
      if (!alive.current) return false;
      if (!candidate.current || version !== configVersion.current) return true;
      const message = validation(candidate.current);
      if (message) { setError(message); return false; }
      if (failedVersion.current === version) return false;
      const value = candidate.current;
      try {
        const next = await call<UpdateStatus>('save_update_config', { config: value });
        if (!alive.current) return false;
        accept(next); savedConfig.current = next.config;
        if (version === configVersion.current) { candidate.current = null; setDraft(null); setError(''); }
        return true;
      } catch (e) { if (alive.current && version === configVersion.current) { failedVersion.current = version; setError(String(e)); } return false; }
    });
    return saves.current;
  }
  function mark(patch: Partial<UpdateConfig>) {
    if (!config) return Promise.resolve(false);
    candidate.current = { ...(candidate.current ?? savedConfig.current ?? config), ...patch };
    ++configVersion.current; failedVersion.current = -1; setDraft(candidate.current); setError('');
    return Promise.resolve(true);
  }
  function edit(patch: Partial<UpdateConfig>) { void mark(patch); return saveConfig(); }
  async function flushConfig() {
    const ok = await saveConfig();
    if (!ok) setShowConfig(true);
    return ok;
  }
  useSettingsCommit(flushConfig, true);
  const busy = pending || ['checking', 'downloading', 'installing'].includes(status?.phase || '');
  async function run(action: () => Promise<void>) {
    if (submitting.current) return; submitting.current = true; setPending(true); setError('');
    try { await action(); } catch (e) { setError(String(e)); } finally { submitting.current = false; setPending(false); }
  }
  const check = () => run(async () => {
    if (!config) return;
    if (!await prepare() || !await flushConfig()) return;
    accept(await call<UpdateStatus>('check_update'));
  });
  const phase = status?.phase;
  const update = () => run(async () => { accept(await call<UpdateStatus>('download_update')); });
  return <><section className="setting-block update-settings" aria-label="软件更新">
    <div className="settings-section-heading">
      <h2 className="settings-heading">{status?.release ? `新版 v${status.release.version}` : '软件更新'}</h2>
      <div className="setting-buttons">
        {phase === 'ready' && <Button variant="primary" disabled={busy || !!draft} onClick={() => void update()}>立即更新</Button>}
        {phase === 'downloading' && <Button disabled={pending} onClick={() => void run(() => call('cancel_update'))}>取消下载</Button>}
        {status?.release && (phase === 'available' || phase === 'error') && <Button variant="primary" disabled={busy || !!draft} onClick={() => void update()}>{phase === 'error' ? '重试更新' : '立即更新'}</Button>}
        {status && phase !== 'downloading' && phase !== 'installing' && <Button disabled={busy} onClick={() => void check()}>{phase === 'checking' ? '检查中…' : phase === 'error' && !status.release ? '重试检查' : '检查更新'}</Button>}
      </div>
    </div>
    {!status && !error && <p>正在读取更新状态…</p>}
    {status?.phase === 'downloading' && <><progress aria-label="更新下载进度" value={status.total ? status.downloaded : undefined} max={status.total || undefined} /><p>{(status.downloaded / 1024 / 1024).toFixed(1)} MB{status.total ? ` / ${(status.total / 1024 / 1024).toFixed(1)} MB` : ''}</p></>}
    {status?.message && <p role="status">{status.message}</p>}
    {!!status?.lastCheck && <p className="settings-hint">上次检查 {new Date(status.lastCheck * 1000).toLocaleString('zh-CN')}{status.checkSource && ` · ${status.checkSource}`}</p>}
    {status?.checkError && status.checkError !== status.message && <p role="status">{status.checkError}</p>}
    {(phase === 'error' || status?.checkError || error) && config && <Button variant="text" onClick={() => {
      setShowConfig(true);
      document.getElementById('update-preferences')?.scrollIntoView?.({ block: 'nearest' });
    }}>打开更新设置</Button>}
    {status?.manualInstallAvailable && <Button disabled={busy} onClick={() => void run(() => call('open_update_download_directory'))}>打开下载目录</Button>}
    {error && <p role="alert" className="validation-error">{error}</p>}
    {status?.release?.notes && <UpdateNotes notes={status.release.notes} />}
  </section>
  {children}
  {config && <section id="update-preferences" className="setting-block">
    <div className="settings-section-heading">
      <Button variant="text" aria-expanded={showConfig} aria-controls="update-config" onClick={() => setShowConfig(!showConfig)}>更新设置</Button>
      <label><input type="checkbox" disabled={busy} checked={config.automatic} onChange={e => { void edit({ automatic: e.target.checked }); }} />启动时自动检查更新</label>
    </div>
    <fieldset id="update-config" hidden={!showConfig} disabled={busy} className="update-config">
      <label>工具商店<SettingInput type="url" label="工具商店" value={config.storeUrl ?? ''} placeholder="http://192.168.101.104:9863" onEdit={value => { void mark({ storeUrl: value }); }} save={value => edit({ storeUrl: value })}/></label>
      <label>下载线路<select aria-label="下载线路" value={config.route} onChange={e => { void edit({ route: e.target.value as UpdateConfig['route'] }); }}>
        <option value="default">默认代理 · gh-proxy.com</option><option value="backup">备用代理 · ghfast.top</option><option value="custom">自定义代理</option><option value="direct">不使用 GitHub 代理</option>
      </select></label>
      {config.route === 'custom' && <><label>代理地址<SettingInput type="url" label="代理地址" value={config.customProxy} placeholder="https://代理地址/" onEdit={value => { void mark({ customProxy: value }); }} save={value => edit({ customProxy: value })} /></label><p className="settings-hint">使用“代理地址／完整 GitHub URL”的 HTTPS 下载代理。</p></>}
      {config.route !== 'default' && <Button onClick={() => { void edit({ route: 'default', customProxy: '' }); }}>恢复默认线路</Button>}
      <p className="settings-hint">更新使用发布签名验证。程序和安装器未附带 Windows 代码签名。</p>
    </fieldset>
  </section>}

  </>;
}

function StartupUpdateDialog({ status, current, close, accept }: { status: UpdateStatus; current: string; close: () => void; accept: (next: UpdateStatus) => void }) {
  const titleId = useId();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const modal = useModalClose({ close, busy: () => submitting.current });
  const run = async (action: () => Promise<void>) => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(String(failure)); }
    finally { submitting.current = false; setPending(false); }
  };
  return createPortal(<dialog ref={modal.ref} className="small-dialog startup-update-dialog" aria-labelledby={titleId} onCancel={modal.onCancel} onKeyDown={modal.onKeyDown}>
    <DialogHeader title="发现新版本" id={titleId} busy={pending} close={() => void modal.requestClose()} />
    <p>当前版本 {current} · 新版 v{status.release?.version}</p>
    {status.release?.notes && <UpdateNotes notes={status.release.notes} />}
    {status.phase === 'ready' && status.message && <p role="status">{status.message}</p>}
    <p className="settings-hint">安装完成后自动重开闪语。</p>
    {(error || modal.error) && <p className="validation-error" role="alert">{error || modal.error}</p>}
    <div className="dialog-actions">
      <Button disabled={pending} onClick={() => void modal.requestClose()}>稍后</Button>
      <Button variant="primary" busy={pending} onClick={() => void run(async () => {
        accept(await call<UpdateStatus>('download_update'));
        close();
      })}>立即更新</Button>
    </div>
  </dialog>, document.body);
}

/** 主窗口共享版本快照。启动提示只消费一次，底栏角标提供后续查看入口。 */
export function UpdateBadge({ allowStartupPrompt = false }: { allowStartupPrompt?: boolean }) {
  const { status, accept } = useUpdateStatus();
  const [current, setCurrent] = useState('读取中…');
  const [error, setError] = useState('');
  const [prompt, setPrompt] = useState(false);
  const prompted = useRef(false);
  const canPrompt = allowStartupPrompt && status?.startupRelease && ['available', 'ready'].includes(status.phase) && !!status.release;
  useEffect(() => {
    if (!canPrompt || prompted.current) return;
    const main = getCurrentWindow();
    let disposed = false;
    let stop: (() => void) | undefined;
    let checking = false;
    const show = () => {
      if (disposed || prompted.current || checking || document.querySelector('dialog[open]')) return;
      checking = true;
      // WebView2 可在窗口隐藏时仍报告文档有焦点，启动提示以原生窗口状态为准。
      void Promise.all([main.isVisible(), main.isFocused(), call<{ pending: boolean }>('get_usage_guide_state')]).then(([visible, focused, guide]) => {
        if (disposed || prompted.current || !visible || !focused || guide.pending || document.querySelector('dialog[open]')) return;
        prompted.current = true;
        observer.disconnect();
        setPrompt(true);
      }).catch(() => {}).finally(() => { checking = false; });
    };
    // 同窗弹窗关闭后可能不会产生原生焦点事件，提示只能在页面空闲时补弹。
    const observer = new MutationObserver(records => {
      if (records.some(record => record.target instanceof HTMLDialogElement
        || [...record.removedNodes].some(node => node instanceof Element && (node.matches('dialog') || node.querySelector('dialog'))))) show();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    void main.onFocusChanged(event => { if (event.payload) show(); }).then(unlisten => {
      if (disposed) unlisten();
      else { stop = unlisten; show(); }
    }).catch(() => {});
    show();
    window.addEventListener('focus', show);
    document.addEventListener('visibilitychange', show);
    return () => {
      disposed = true;
      observer.disconnect();
      stop?.();
      window.removeEventListener('focus', show);
      document.removeEventListener('visibilitychange', show);
    };
  }, [canPrompt]);
  useEffect(() => {
    let disposed = false;
    void getVersion().then(version => { if (!disposed) setCurrent(`v${version}`); }).catch(() => { if (!disposed) setCurrent('读取失败'); });
    return () => { disposed = true; };
  }, []);
  if (!status?.release) return <span className="brand-name">闪语</span>;
  const hint = `当前版本 ${current}\n最新版本 v${status.release.version}\n点击查看并升级`;
  return <>
    <span className="brand-update" role="status"><Button variant="ghost" className="brand-name brand-update-button" title={error || hint} aria-label={error || hint} onClick={() => { setError(''); void openWindow('settings', '', '', '关于').catch(e => setError(String(e))); }}>闪语<span className="brand-update-badge" aria-hidden="true">新</span></Button></span>
    {prompt && canPrompt && <StartupUpdateDialog status={status} current={current} accept={accept} close={() => setPrompt(false)} />}
  </>;
}
