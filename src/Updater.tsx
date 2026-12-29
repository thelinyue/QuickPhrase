import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, closeWindow, openWindow } from './api';
import { Button, Titlebar } from './ui';
import { useEditorEscape } from './close';
import { SettingInput, useSettingsCommit, useSettingsPreparation } from './settingsAutosave';

export interface UpdateConfig { channel?: 'stable' | 'beta'; automatic: boolean; route: 'default' | 'backup' | 'custom' | 'direct'; customProxy: string; storeUrl?: string; externalStoreUrl?: string }
export interface UpdateStatus {
  manualInstallAvailable?: boolean; promptDue?: boolean; manualOnly?: boolean; checkSource?: string; checkError?: string;
  config: UpdateConfig; phase: 'idle' | 'checking' | 'available' | 'current' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';
  release: { version: string; notes: string } | null; downloaded: number; total: number | null; message: string; lastCheck: number; revision: number;
}
const activePhases = ['checking', 'downloading', 'verifying', 'installing'];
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

/** 配置自动保存；手动检查先提交配置，发现新版后交给独立窗口。 */
export function UpdateSettings({ location }: { location?: { target: string } }) {
  const { status, accept, error, setError } = useUpdateStatus();
  const [draft, setDraft] = useState<UpdateConfig | null>(null);
  const candidate = useRef<UpdateConfig | null>(null), configVersion = useRef(0), failedVersion = useRef(-1);
  const saves = useRef(Promise.resolve(true)), savedConfig = useRef<UpdateConfig | null>(null), alive = useRef(true);
  const prepare = useSettingsPreparation();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [pending, setPending] = useState(false); const submitting = useRef(false);
  const [showConfig, setShowConfig] = useState(false);
  const [connection, setConnection] = useState('');
  const config = draft ?? status?.config;
  const ready = !!config;
  const channelControl = useRef<HTMLSelectElement>(null);
  const routeControl = useRef<HTMLSelectElement>(null);
  const preferences = useRef<HTMLButtonElement>(null);
  // 更新配置异步返回，首次从其它栏目搜索时控件尚未挂载。
  useEffect(() => {
    if (!ready || !location) return;
    if (location.target === 'updatePreferences') preferences.current?.focus();
    if (location.target !== 'updateRoute' && location.target !== 'updateChannel') return;
    setShowConfig(true);
    const frame = requestAnimationFrame(() => {
      const control = location.target === 'updateChannel' || !routeControl.current ? channelControl.current : routeControl.current;
      control?.focus();
      control?.scrollIntoView?.({ block: 'center' });
    });
    return () => cancelAnimationFrame(frame);
  }, [location, ready]);
  if (!candidate.current && status) savedConfig.current = status.config;
  function validation(value: UpdateConfig) {
    try {
      const store = value.storeUrl?.trim();
      const external = value.externalStoreUrl?.trim();
      if (external) {
        const url = new URL(external);
        if (store && new URL(store).href === url.href) return '内外网地址相同，请只保留一个。';
        if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '外网地址请使用不含账号、密码和参数的 HTTPS 地址。';
      }
      if (!store && !external && value.channel === 'beta') return 'Beta 更新仅来自工具商店，请先填写商店地址。';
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
    ++configVersion.current; failedVersion.current = -1; setDraft(candidate.current); setError(''); setConnection('');
    return Promise.resolve(true);
  }
  function edit(patch: Partial<UpdateConfig>) { void mark(patch); return saveConfig(); }
  function changeChannel(channel: 'stable' | 'beta') {
    // 切换到 Beta 时仅沿用已保存的正式线路，避免未填完的代理草稿被隐藏后阻止保存。
    const saved = savedConfig.current;
    void edit(channel === 'beta' && saved
      ? { channel, route: saved.route, customProxy: saved.customProxy }
      : { channel });
  }
  async function flushConfig() {
    const ok = await saveConfig();
    if (!ok) setShowConfig(true);
    return ok;
  }
  useSettingsCommit(flushConfig, true);
  const busy = pending || activePhases.includes(status?.phase || '');
  async function run(action: () => Promise<void>) {
    if (submitting.current) return; submitting.current = true; setPending(true); setError('');
    try { await action(); } catch (e) { setError(String(e)); } finally { submitting.current = false; setPending(false); }
  }
  const probe = () => run(async () => {
    setConnection('');
    if (!await prepare() || !await flushConfig()) return;
    setConnection(await call<string>('probe_update_store'));
  });
  const check = () => run(async () => {
    if (!config) return;
    if (!await prepare() || !await flushConfig()) return;
    const next = await call<UpdateStatus>('check_update');
    accept(next);
    if (!next.checkError && next.release && ['available', 'ready'].includes(next.phase)) await openWindow('update');
  });
  const phase = status?.phase;
  const checking = phase === 'checking';
  return <><section className="setting-block update-settings" data-setting="update" aria-label="软件更新">
    <div className="settings-section-heading">
      <h2 className="settings-heading" tabIndex={-1}>软件更新{config?.channel === 'beta' ? ' · Beta' : status?.manualOnly ? ' · 体验版' : ''}</h2>
      <div className="setting-buttons">
        {status?.release && <Button disabled={!!draft || pending} onClick={() => void run(() => openWindow('update'))}>查看更新</Button>}
        {status && <Button disabled={busy} onClick={() => void check()}>{checking ? '检查中…' : config?.channel === 'beta' ? '检查 Beta 版' : status.manualOnly ? '检查正式版' : phase === 'error' && !status.release ? '重试检查' : '检查更新'}</Button>}
      </div>
    </div>
    {!status && !error && <p>正在读取更新状态…</p>}
    {status?.message && !status.release && <p role="status">{status.message}</p>}
    {!!status?.lastCheck && <p className="settings-hint">上次检查 {new Date(status.lastCheck * 1000).toLocaleString('zh-CN')}{status.checkSource && ` · ${status.checkSource}`}</p>}
    {status?.checkError && status.checkError !== status.message && <p role="status">{status.checkError}</p>}
    {(phase === 'error' || status?.checkError || error) && config && <Button variant="text" onClick={() => {
      setShowConfig(true);
      document.getElementById('update-preferences')?.scrollIntoView?.({ block: 'nearest' });
    }}>打开更新设置</Button>}
    {error && <p role="alert" className="validation-error">{error}</p>}
  </section>
  {config && <section id="update-preferences" className="setting-block">
    <div className="settings-section-heading">
      <Button ref={preferences} variant="text" data-setting="updatePreferences" aria-expanded={showConfig} aria-controls="update-config" onClick={() => setShowConfig(!showConfig)}>更新设置</Button>
      {status?.manualOnly ? <span>体验版仅手动检查</span> : <label><input type="checkbox" disabled={busy} checked={config.automatic} onChange={e => { void edit({ automatic: e.target.checked }); }} />自动检查更新</label>}
    </div>
    {!status?.manualOnly && config.automatic && <p className="settings-hint">启动时及运行期间每 6 小时检查一次</p>}
    <fieldset id="update-config" hidden={!showConfig} disabled={busy} className="update-config">
      <label>更新通道<select ref={channelControl} data-setting="updateChannel" aria-label="更新通道" value={config.channel ?? 'stable'} onChange={e => changeChannel(e.target.value === 'beta' ? 'beta' : 'stable')}>
        <option value="stable">正式版</option><option value="beta">Beta 版 · 仅工具商店</option>
      </select></label>
      <label>局域网地址<SettingInput type="url" label="局域网地址" value={config.storeUrl ?? ''} placeholder="http://192.168.101.104:9863" onEdit={value => { void mark({ storeUrl: value }); }} save={value => edit({ storeUrl: value })}/></label>
      <label>外网地址<SettingInput type="url" label="外网地址" value={config.externalStoreUrl ?? ''} placeholder="https://ugd.linyue.vip" onEdit={value => { void mark({ externalStoreUrl: value }); }} save={value => edit({ externalStoreUrl: value })}/></label>
      <div className="settings-section-heading"><span role="status">{connection || '未检测'}</span>
        <Button size="compact" disabled={!config.storeUrl?.trim() && !config.externalStoreUrl?.trim()} onClick={probe}>检测连接</Button>
      </div>
      {config.channel !== 'beta' && <>
      <label>下载线路<select ref={routeControl} data-setting="updateRoute" aria-label="下载线路" value={config.route} onChange={e => { void edit({ route: e.target.value as UpdateConfig['route'] }); }}>
        <option value="default">默认代理 · gh-proxy.com</option><option value="backup">备用代理 · ghfast.top</option><option value="custom">自定义代理</option><option value="direct">不使用 GitHub 代理</option>
      </select></label>
      {config.route === 'custom' && <><label>代理地址<SettingInput type="url" label="代理地址" value={config.customProxy} placeholder="https://代理地址/" title="地址后拼接完整 GitHub 网址" onEdit={value => { void mark({ customProxy: value }); }} save={value => edit({ customProxy: value })} /></label></>}
      {config.route !== 'default' && <Button onClick={() => { void edit({ route: 'default', customProxy: '' }); }}>恢复默认线路</Button>}
      </>}
      <p className="settings-hint">更新包验证发布签名，程序和安装器无 Windows 代码签名。</p>
    </fieldset>
  </section>}

  </>;
}

function useCurrentVersion() {
  const [current, setCurrent] = useState('读取中…');
  useEffect(() => {
    let disposed = false;
    void getVersion().then(version => { if (!disposed) setCurrent(`v${version}`); }).catch(() => { if (!disposed) setCurrent('读取失败'); });
    return () => { disposed = true; };
  }, []);
  return current;
}

export function UpdateWindow() {
  const { status, accept, error, setError } = useUpdateStatus();
  const current = useCurrentVersion();
  const [pending, setPending] = useState(false);
  const submitting = useRef(false);
  const dismiss = async () => { try { await closeWindow(); } catch (e) { setError(String(e)); } };
  useEditorEscape(dismiss);
  const run = async (action: () => Promise<void>) => {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(String(failure)); }
    finally { submitting.current = false; setPending(false); }
  };
  const { release, phase, message, downloaded = 0, total } = status ?? {};
  const downloading = phase === 'downloading';
  const busy = activePhases.includes(phase || '');
  const percent = total ? Math.min(100, Math.floor(downloaded * 100 / total)) : null;
  const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  const manual = !busy && status?.manualInstallAvailable;
  const failed = phase === 'error' || manual;
  const action = manual ? '重试安装' : phase === 'error' ? '重新下载' : '立即更新';
  return <section className="client-window updater-window"><Titlebar title="闪语更新" />
    <main className="updater-body">
      <header><h1>{release ? `闪语 v${release.version}` : '软件更新'}</h1><p>当前版本 {current}</p></header>
      {release?.notes && <UpdateNotes notes={release.notes} />}
      {!status && !error && <p role="status">正在读取更新状态…</p>}
    </main>
    <footer className="updater-footer">
      {downloading && <div className="updater-progress">
        <div><span>正在下载</span><span>{megabytes(downloaded)}{total ? ` / ${megabytes(total)} · ${percent}%` : ''}</span></div>
        <progress aria-label="更新下载进度" value={total ? downloaded : undefined} max={total || undefined} />
      </div>}
      {!downloading && message && <p className={failed ? 'validation-error' : ''} role={failed ? 'alert' : 'status'}>{message}</p>}
      {error && <p className="validation-error" role="alert">{error}</p>}
      <div className="updater-actions">
        <Button onClick={() => void dismiss()}>{downloading ? '后台下载' : busy || !release ? '关闭' : '稍后'}</Button>
        {manual && <Button disabled={busy || pending} onClick={() => void run(() => call('open_update_download_directory'))}>打开下载目录</Button>}
        {downloading && <Button disabled={pending} onClick={() => void run(() => call('cancel_update'))}>取消下载</Button>}
        {release && !busy && <Button variant="primary" busy={pending} onClick={() => void run(async () => {
          accept(await call<UpdateStatus>('download_update'));
        })}>{action}</Button>}
      </div>
    </footer>
  </section>;
}

/** 主窗口共享版本快照。提醒间隔由原生层按版本记录，标题栏角标随已验证候选保留。 */
export function UpdateBadge({ allowPrompt = false }: { allowPrompt?: boolean }) {
  const { status } = useUpdateStatus();
  const current = useCurrentVersion();
  const [error, setError] = useState('');
  const promptVersion = allowPrompt && status?.config.automatic && !status.manualOnly && status.promptDue
    && ['available', 'ready'].includes(status.phase) ? status.release?.version : undefined;
  useEffect(() => {
    if (!promptVersion) return;
    const main = getCurrentWindow();
    let disposed = false;
    let stop: (() => void) | undefined;
    let checking = false;
    const show = () => {
      if (disposed || checking || document.querySelector('dialog[open]')) return;
      checking = true;
      // WebView2 可在窗口隐藏时仍报告文档有焦点，启动提示以原生窗口状态为准。
      void Promise.all([main.isVisible(), main.isFocused(), call<{ pending: boolean }>('get_usage_guide_state')]).then(([visible, focused, guide]) => {
        if (disposed || !visible || !focused || guide.pending || document.querySelector('dialog[open]')) return;
        return openWindow('update', promptVersion);
      }).catch(e => { if (!disposed) setError(String(e)); }).finally(() => { checking = false; });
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
  }, [promptVersion]);
  const version = current.startsWith('v') ? current : '';
  if (!status?.release || status.manualOnly) return <span className="main-brand" data-tauri-drag-region><strong data-tauri-drag-region>闪语</strong>{version && <span className="brand-version" data-tauri-drag-region>{version}</span>}</span>;
  const hint = `当前版本 ${current}\n最新版本 v${status.release.version}\n点击查看并升级`;
  return <span className="brand-update" role="status"><Button variant="ghost" className="main-brand brand-update-button" title={error || hint} aria-label={hint} onClick={() => { setError(''); void openWindow('update').catch(e => setError(String(e))); }}><strong>闪语</strong>{version && <span className="brand-version">{version}</span>}<span className="brand-update-badge" aria-hidden="true">新</span></Button></span>;
}
