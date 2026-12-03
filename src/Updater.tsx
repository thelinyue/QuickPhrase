import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, openWindow } from './api';
import { Button, DialogHeader, FormDialog, HelpPopover } from './ui';
import { useModalClose } from './close';
import { SettingInput, useSettingsCommit, useSettingsPreparation } from './settingsAutosave';

export interface UpdateConfig { automatic: boolean; route: 'default' | 'backup' | 'custom' | 'direct'; customProxy: string; storeUrl?: string }
export interface UpdateStatus {
  manualInstallAvailable?: boolean; startupRelease?: boolean;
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

/** 配置自动保存，检查、下载和安装仍由用户明确触发；未填完的自定义线路只保留草稿。 */
export function UpdateSettings() {
  const { status, accept, error, setError } = useUpdateStatus();
  const [draft, setDraft] = useState<UpdateConfig | null>(null);
  const candidate = useRef<UpdateConfig | null>(null), configVersion = useRef(0), failedVersion = useRef(-1);
  const saves = useRef(Promise.resolve(true)), savedConfig = useRef<UpdateConfig | null>(null), alive = useRef(true);
  const prepare = useSettingsPreparation();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [pending, setPending] = useState(false); const submitting = useRef(false);
  const [confirm, setConfirm] = useState(false); const [later, setLater] = useState(false);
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
    if (!ok) document.querySelector<HTMLInputElement>('.update-config input[type="url"]:not(:disabled)')?.focus();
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
    setLater(false); accept(await call<UpdateStatus>('check_update'));
  });
  return <section className="setting-block update-settings" aria-label="软件更新">
    <h2 className="settings-heading">软件更新<HelpPopover name="下载说明"><p>公共代理暂时不可用时，可更换线路或直连重试。</p></HelpPopover></h2>
    {config && <fieldset disabled={busy} className="update-config">
      <label><input type="checkbox" checked={config.automatic} onChange={e => { void edit({ automatic: e.target.checked }); }} />启动时自动检查更新</label>
      <label>工具商店<SettingInput type="url" label="工具商店" value={config.storeUrl ?? ''} placeholder="http://192.168.101.104:9863" onEdit={value => { void mark({ storeUrl: value }); }} save={value => edit({ storeUrl: value })}/></label>
      <label>下载线路<select aria-label="下载线路" value={config.route} onChange={e => { void edit({ route: e.target.value as UpdateConfig['route'] }); }}>
        <option value="default">默认代理 · gh-proxy.com</option><option value="backup">备用代理 · ghfast.top</option><option value="custom">自定义代理</option><option value="direct">不使用 GitHub 代理</option>
      </select></label>
      {config.route === 'custom' && <><label>代理地址<SettingInput type="url" label="代理地址" value={config.customProxy} placeholder="https://代理地址/" onEdit={value => { void mark({ customProxy: value }); }} save={value => edit({ customProxy: value })} /></label><p className="settings-hint">使用“代理地址／完整 GitHub URL”的 HTTPS 下载代理。</p></>}
      <div className="setting-buttons"><Button onClick={() => void check()}>{status?.phase === 'checking' ? '检查中…' : '检查更新'}</Button>{config.route !== 'default' && <Button onClick={() => { void edit({ route: 'default', customProxy: '' }); }}>恢复默认线路</Button>}</div>
    </fieldset>}
    {!status && !error && <p>正在读取更新设置…</p>}
    {status?.release && <><p><strong>新版本 v{status.release.version}</strong></p>{status.release.notes && <div className="update-notes">{status.release.notes}</div>}</>}
    {status?.phase === 'downloading' && <><progress aria-label="更新下载进度" value={status.total ? status.downloaded : undefined} max={status.total || undefined} /><p>{(status.downloaded / 1024 / 1024).toFixed(1)} MB{status.total ? ` / ${(status.total / 1024 / 1024).toFixed(1)} MB` : ''}</p><Button disabled={pending} onClick={() => void run(async () => { await call('cancel_update'); })}>取消下载</Button></>}
    {status?.release && ['available', 'error'].includes(status.phase) && <Button variant="primary" disabled={busy || !!draft} onClick={() => void run(async () => { setLater(false); accept(await call<UpdateStatus>('download_update')); })}>{status.phase === 'error' ? '重新下载' : '下载更新'}</Button>}
    {status?.phase === 'ready' && <div className="setting-buttons"><Button variant="primary" disabled={busy} onClick={() => setConfirm(true)}>退出并安装</Button><Button disabled={busy} onClick={() => setLater(true)}>稍后</Button></div>}
    {status?.manualInstallAvailable && <Button disabled={busy} onClick={() => void run(async () => { await call('open_update_download_directory'); })}>打开下载目录</Button>}
    {status?.message && <p role="status">{later && status.phase === 'ready' ? '可以继续使用，稍后回到此处安装。' : status.message}</p>}
    {error && <p role="alert" className="validation-error">{error}</p>}
    <p className="settings-hint">下载后验证发布签名，程序和安装器未附带 Windows 代码签名。</p>

    {confirm && <FormDialog close={() => setConfirm(false)} spec={{ title: '退出并安装更新', submit: '退出并安装', fields: <><p>请先保存并关闭编辑、排序和管理窗口，等待发送及传输完成。</p><p>安装版沿用原安装目录；免安装版将转为安装版，原文件夹保留。</p><p>安装和升级保留本地数据。安装向导启动后，闪语将退出。</p></>, onSubmit: async () => { await call('install_update'); } }} />}
  </section>;
}

function StartupUpdateDialog({ status, current, close, accept }: { status: UpdateStatus; current: string; close: () => void; accept: (next: UpdateStatus) => void }) {
  const titleId = useId();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState('');
  const downloading = status.phase === 'downloading';
  const installing = status.phase === 'installing';
  const modal = useModalClose({ close, busy: () => submitting.current || installing || downloading });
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
    <DialogHeader title="发现新版本" id={titleId} busy={pending || downloading || installing} close={() => void modal.requestClose()} />
    <p>当前版本 {current} · 新版 v{status.release?.version}</p>
    {status.release?.notes && <div className="update-notes" tabIndex={0} aria-label="更新说明">{status.release.notes}</div>}
    {downloading && <>
      <progress aria-label="更新下载进度" value={status.total ? status.downloaded : undefined} max={status.total || undefined} />
      <p role="status">{(status.downloaded / 1024 / 1024).toFixed(1)} MB{status.total ? ` / ${(status.total / 1024 / 1024).toFixed(1)} MB` : ''}</p>
    </>}
    {!downloading && status.message && (status.phase !== 'available' || status.message === '下载已取消。')
      && <p role={status.phase === 'error' || status.phase === 'ready' ? 'alert' : 'status'}>{status.message}</p>}
    {(error || modal.error) && <p className="validation-error" role="alert">{error || modal.error}</p>}
    {(status.phase === 'available' || status.phase === 'error') && <p>下载并校验完成后，闪语将退出并启动安装向导。</p>}
    <div className="dialog-actions">
      {downloading ? <Button disabled={pending} onClick={() => void run(() => call('cancel_update'))}>取消下载</Button>
        : !installing && <Button disabled={pending} onClick={() => void modal.requestClose()}>稍后</Button>}
      {status.manualInstallAvailable && <Button disabled={pending || installing} onClick={() => void run(() => call('open_update_download_directory'))}>打开下载目录</Button>}
      {status.phase === 'ready' && <Button variant="primary" busy={pending} onClick={() => void run(() => call('install_update'))}>退出并安装</Button>}
      {(status.phase === 'available' || status.phase === 'error') && <Button variant="primary" busy={pending} onClick={() => void run(async () => {
        accept(await call<UpdateStatus>('download_update', { installAfterDownload: true }));
      })}>{status.phase === 'error' ? '重试下载并安装' : '下载并安装'}</Button>}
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
  const canPrompt = allowStartupPrompt && status?.startupRelease && status.phase === 'available' && !!status.release;
  useEffect(() => {
    if (!canPrompt || prompted.current) return;
    const main = getCurrentWindow();
    let disposed = false;
    let stop: (() => void) | undefined;
    const show = () => {
      if (disposed || prompted.current || document.querySelector('dialog[open]')) return;
      // WebView2 可在窗口隐藏时仍报告文档有焦点，启动提示以原生窗口状态为准。
      void Promise.all([main.isVisible(), main.isFocused(), call<{ pending: boolean }>('get_usage_guide_state')]).then(([visible, focused, guide]) => {
        if (disposed || prompted.current || !visible || !focused || guide.pending || document.querySelector('dialog[open]')) return;
        prompted.current = true;
        setPrompt(true);
      }).catch(() => {});
    };
    void main.onFocusChanged(event => { if (event.payload) show(); }).then(unlisten => {
      if (disposed) unlisten();
      else { stop = unlisten; show(); }
    }).catch(() => {});
    show();
    window.addEventListener('focus', show);
    document.addEventListener('visibilitychange', show);
    return () => {
      disposed = true;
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
    {prompt && status.startupRelease && <StartupUpdateDialog status={status} current={current} accept={accept} close={() => setPrompt(false)} />}
  </>;
}
