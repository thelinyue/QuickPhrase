import { createContext, useContext, useLayoutEffect, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { open, save } from '@tauri-apps/plugin-dialog';
import { call } from './api';
import { accountTab, hasTab, initialSettingsTab, SettingsSidebar } from './SettingsSidebar';
import { Button, ColorPicker, Feedback, FormDialog, HelpPopover, Icon, IconButton, phraseTitleColor, Titlebar, type DialogSpec } from './ui';
import { colorModes, defaultCategoryBackground } from './categoryColors';
import { categoryLabel, type Category, type Library, type MainTab, type Settings } from './types';
import { mainTabLabels, mainTabOrder, moveMainTab } from './MainScopeTabs';
import { McpSettings } from './McpSettings';
import { TeamSettings } from './TeamSettings';
import { DataTransfer } from './DataTransfer';
import { UpdateSettings } from './Updater';
import { useBlurIssue } from './windowsTheme';
import { useSettingsSave } from './useSettingsSave';
import { useCloseBusy, useCloseGuard } from './close';
import { useNotices } from './notices';
import { SearchShortcutInput } from './SearchShortcutInput';
import { SettingInput, SettingsSaveScope, useSettingsCommit, useSettingsPreparation } from './settingsAutosave';

/** 序号只录入一次组合键。草稿显示到保存回执，失败保留草稿并显示错误，实际生效值仍由保存回执决定。 */
function SequenceBinding({ index, value, disabled, save, error }: { index: number; value: string; disabled: boolean; save: (value: string) => Promise<boolean>; error: (message: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const record = async (value: string) => { setDraft(value); if (await save(value)) setDraft(null); };
  return <div className="sequence-binding"><label htmlFor={`sequence-${index}`}>发送序号{index + 1}</label><input data-setting="sequenceBindingTarget" id={`sequence-${index}`} type="text" value={draft ?? value} placeholder="未绑定" readOnly disabled={disabled} title="点击后按单个组合键录入" onKeyDown={e => {
    if (e.key === 'Tab' || e.key === 'Escape') return;
    e.preventDefault();
    if (e.repeat || e.nativeEvent.isComposing || ['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    const key = /^(Key[A-Z]|Digit[0-9])$/.test(e.code) ? e.code.replace(/^(Key|Digit)/, '') : e.key.toUpperCase();
    const mods = [[e.ctrlKey, 'Ctrl'], [e.altKey, 'Alt'], [e.shiftKey, 'Shift'], [e.metaKey, 'Win']].filter(([active]) => active).map(([, name]) => name);
    if (!mods.length || !/^[A-Z0-9]$|^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key)) { error('序号快捷键请录入单个组合键，例如 Ctrl+1。'); return; }
    void record([...mods, key].join('+'));
  }} /><IconButton size="compact" aria-label={`清除序号${index + 1}快捷键`} title="清除快捷键" disabled={disabled || !(draft ?? value)} onClick={() => void record('')}><Icon name="close" /></IconButton></div>;
}

const FieldErrors = createContext<Record<string, string>>({});
function BlurStatus() {
  const issue = useBlurIssue();
  const [error, setError] = useState('');
  useEffect(() => setError(''), [issue]);
  if (!issue) return null;
  const message = {
    transparencyOff: 'Windows 透明效果已关闭', highContrast: '当前对比度主题限制了透明效果',
    unsupported: '当前 Windows 版本暂不支持磨砂效果', failed: '磨砂效果加载失败',
  }[issue];
  async function resolveIssue() {
    setError('');
    try {
      if (issue === 'transparencyOff') await call('open_transparency_settings');
      else await emit('windows-theme-changed');
    } catch (e) { setError(String(e)); }
  }
  return <div className="blur-status" role="status">
    <span>{message}</span>
    {(issue === 'transparencyOff' || issue === 'failed') && <Button variant="text" size="compact" onClick={() => void resolveIssue()}>
      {issue === 'transparencyOff' ? '前往开启 ↗' : '重试'}
    </Button>}
    {error && <span className="validation-error">{error}</span>}
  </div>;
}

function BlurSlider({ value, save }: { value: number; save: (next: number) => Promise<boolean> }) {
  const [preview, setPreview] = useState<number>();
  const draft = useRef<number | undefined>(undefined);
  const current = preview ?? value;
  // 拖动只更新各窗口材质，松手、切页或关闭时再写入设备设置。
  const frame = useRef<number | undefined>(undefined);
  const revision = useRef(0);
  const send = (level: number | null) => call('preview_window_blur', { level }).catch(() => {});
  useEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    if (draft.current !== undefined) void send(null);
  }, []);
  async function commit() {
    const level = draft.current;
    if (level === undefined) return true;
    const request = revision.current;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    draft.current = undefined;
    setPreview(undefined);
    try { return await save(level); }
    finally { if (request === revision.current) await send(null); }
  }
  useSettingsCommit(commit);
  return <>
    <div className="blur-slider">
      <input type="range" min="0" max="100" aria-label="全局磨砂" aria-valuetext={current ? current + '%' : '关闭'}
        data-setting="mainBlur" value={current} onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
        onChange={e => {
          const level = e.currentTarget.valueAsNumber;
          ++revision.current;
          draft.current = level;
          setPreview(level);
          if (frame.current === undefined) frame.current = requestAnimationFrame(() => {
            frame.current = undefined;
            if (draft.current !== undefined) void send(draft.current);
          });
        }} onLostPointerCapture={() => void commit()} onKeyUp={() => void commit()} onBlur={() => void commit()} />
      <output>{current ? current + '%' : '关闭'}</output>
    </div>
    {current > 0 && <BlurStatus />}
  </>;
}
function Row({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: string }) {
  const errors = useContext(FieldErrors), ref = useRef<HTMLDivElement>(null); const [message, setMessage] = useState('');
  useLayoutEffect(() => { setMessage([...new Set(Array.from(ref.current?.querySelectorAll<HTMLElement>('[data-setting]') || []).map(el => errors[el.dataset.setting!]).filter(Boolean))].join(' ')); }, [errors]);
  return <div ref={ref} className="settings-row" title={hint}><span className="settings-label">{label}</span><div className="settings-options">{children}</div>{hint && <p className="settings-hint">{hint}</p>}{message && <p role="alert" className="validation-error">{message}</p>}</div>;
}
function DockIllustration({ settings }: { settings: Settings }) {
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState('');
  const [feedback, setFeedback] = useState('');
  async function diagnose() {
    setChecking(true);
    setReport('');
    setFeedback('请在 10 秒内切换到钉钉或企业微信聊天窗口。');
    try {
      setReport(await call<string>('diagnose_dock'));
      setFeedback('');
    } catch (error) { setFeedback(String(error)); }
    finally { setChecking(false); }
  }
  async function copyReport() {
    try { await navigator.clipboard.writeText(report); setFeedback('已复制诊断信息'); }
    catch { setFeedback('复制失败，请选中上方诊断信息手动复制。'); }
  }
  const side = settings.dockSide === 'left' ? '左侧' : '右侧';
  const bottom = [settings.dockCommon && '常用短语'].filter(Boolean).join('与');
  return <figure className="dock-illustration"><figcaption>位置示意<HelpPopover name="位置示意说明"><p>底部常用短语可在“界面设置”中开关。</p></HelpPopover>
      <Button variant="text" busy={checking} onClick={diagnose}>检测窗口</Button>
    </figcaption>
    {report && <div className="dock-report">{report}<Button variant="text" onClick={copyReport}>复制诊断信息</Button></div>}
    {feedback && <p role="status">{feedback}</p>}
    <div className="dock-preview" data-side={settings.dockSide} data-custom-height={settings.customDockHeight || undefined} role="img" aria-label={`闪语位于聊天窗口${side}${settings.customDockHeight ? '，自定义高度' : ''}${bottom ? `，底部显示${bottom}` : '，底部面板已关闭'}`}>
      <div className="dock-preview-sidebar" aria-hidden="true"><strong>闪语</strong><i /><i /><i /><i /></div>
      <div className="dock-preview-chat" aria-hidden="true"><strong>聊天窗口</strong><div className="dock-preview-messages"><i /><i /></div><span>输入框</span></div>
      {bottom && <div className="dock-preview-bottom" aria-hidden="true">{settings.dockCommon && <div className="dock-preview-common">常用短语</div>}</div>}
    </div>
  </figure>;
}

const projectAddress = 'github.com/thelinyue/QuickPhrase';

function AboutBrand({ version, onError }: { version: string; onError: (message: string) => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyLabel = copied ? '项目地址已复制' : '复制项目地址';
  return <div className="about-brand">
    <img src="/quickphrase.png" width="40" height="40" alt="" draggable={false} />
    <div className="about-details">
      <div className="about-name"><h2 className="settings-heading">闪语 QuickPhrase</h2>{version && <span>v{version}</span>}</div>
      <div className="about-project">
        <Button variant="text" size="compact" role="link" className="project-address" title={`https://${projectAddress}`} onPointerDown={event => {
          // WebView2 点击已有选区时可能保留选区，只清掉地址内上次拖选的文字。
          const selection = window.getSelection();
          if (event.button === 0 && selection && event.currentTarget.contains(selection.anchorNode)) selection.removeAllRanges();
        }} onClick={event => {
          // 拖选地址结束时也可能收到 click，键盘激活仍应打开主页。
          const selection = window.getSelection();
          if (event.detail && selection && !selection.isCollapsed && event.currentTarget.contains(selection.anchorNode)) return;
          void call('open_project_homepage').catch(error => onError(error instanceof Error ? error.message : String(error)));
        }}><span>{projectAddress}</span></Button>
        <IconButton size="compact" aria-label={copyLabel} title={copyLabel} onClick={async () => {
          setCopied(false);
          try { await call('copy_project_address'); setCopied(true); }
          catch (error) { onError('复制项目地址失败，请重试。' + String(error)); }
        }}><Icon name={copied ? 'check' : 'copy'} /></IconButton>
      </div>
    </div>
  </div>;
}

/** 设置只展示本地可用功能；保存完成后通知各窗口，原生窗口行为也使用同一份设置。
 * 点击行为的新字段使用旧规则作为默认值，升级或恢复旧备份不会自动启用直接发送。 */
type SettingsWindowProps = { onCacheActive?: (active: boolean) => void; library: Library; initialTab: string; initialCategoryId?: string; initialTeamId?: string };
export function SettingsWindow(props: SettingsWindowProps) {
  return <SettingsSaveScope><SettingsContent {...props} /></SettingsSaveScope>;
}
const themeOptions = [
  ['windows', 'Windows 系统（默认）', 'var(--windows-accent, #0067c0)'], ['default', '雾蓝灰', '#49657d'],
  ['green', '清新绿', '#3e7256'], ['blue', '竹月蓝', '#30697e'], ['black', '鸦青黑', '#45515b'],
  ['pink', '少女粉', '#965672'], ['lavender', '长春花蓝', '#686294'], ['orange', '活力橙', '#9b5f30'],
] as const;

function SettingsContent({ library, onCacheActive, initialTab, initialCategoryId = '', initialTeamId = '' }: SettingsWindowProps) {
  const [tab, setTab] = useState<string>(() => initialSettingsTab(initialTab)); const [saving, setSaving] = useState(false);
  const notices = useNotices(); const setMessage = notices.error;
  const { settings, change, errors, busy, pending, flush } = useSettingsSave(library.settings, library.libraryId, library.settingsRevision);
  useEffect(() => { onCacheActive?.(tab === '数据管理'); }, [onCacheActive, tab]);
  const prepare = useSettingsPreparation(), navigating = useRef(false);
  const closeBusy = useCloseBusy();
  useSettingsCommit(async () => {
    if (await flush()) return true;
    setMessage('部分设置未保存，请检查提示后重试。'); return false;
  }, true);
  useCloseGuard({ busy: () => savingRef.current || choosingDirectoryRef.current || exportingLogsRef.current || navigating.current });
  const panel = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef(new Map<string, number>());
  const sequenceBindings = settings.sequenceBindings ?? Array.from({ length: 10 }, (_, i) => `Ctrl+${(i + 1) % 10}`);
  const [bindingsOpen, setBindingsOpen] = useState(false);
  const [location, setLocation] = useState<{ target: string }>();
  useLayoutEffect(() => {
    const root = panel.current;
    if (!root) return;
    const key = location?.target;
    const control = key && (root.querySelector<HTMLElement>(`[data-setting="${key}"]`)
      || (key === 'mainBlur' && root.querySelector<HTMLElement>('[data-setting="theme"]'))
      || (['categoryHeight', 'fileCategoryHeight'].includes(key) && root.querySelector<HTMLElement>('[data-setting="categoryLayout"]')));
    if (!control) {
      root.scrollTop = scrollPositions.current.get(tab) || 0;
      return;
    }
    const row = control.closest('.settings-row, .setting-block, .panel-options label, .hotkey-section-title, .sequence-binding') || control;
    // 单选组优先定位当前值。数据管理分区聚焦标题，避免再次回车触发清理或删除。
    let target: HTMLElement | null = control;
    if (control.matches('input[type="radio"]')) {
      target = row.querySelector('input[type="radio"]:checked:enabled') || control;
    } else if (control.matches('.setting-block')) {
      target = control.querySelector('.settings-heading');
    } else if (!control.matches('input, select, button, textarea')) {
      target = control.querySelector('button:enabled, input:enabled, select:enabled');
    }
    target?.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: 'center' });
    row.classList.add('setting-found');
    const timer = setTimeout(() => row.classList.remove('setting-found'), 1800);
    return () => { clearTimeout(timer); row.classList.remove('setting-found'); };
  }, [tab, location]);
  async function navigate(next: string, after?: () => void, target = '') {
    if (navigating.current || closeBusy() || document.querySelector('dialog[open]')) return;
    navigating.current = true;
    try {
      if (!await prepare()) return;
      scrollPositions.current.set(tab, panel.current?.scrollTop || 0);
      setLocation({ target });
      setTab(next);
      after?.();
    } catch (error) { setMessage(String(error)); }
    finally { navigating.current = false; }
  }
  const navigateRef = useRef(navigate); navigateRef.current = navigate;
  const [appVersion, setAppVersion] = useState('');
  const [dataDirectory, setDataDirectory] = useState<{ path: string; message: string } | null>(null);
  const [choosingDirectory, setChoosingDirectory] = useState(false);
  const choosingDirectoryRef = useRef(false);
  const [exportingLogs, setExportingLogs] = useState(false);
  const exportingLogsRef = useRef(false);
  useEffect(() => {
    if (tab !== '数据管理') return;
    let disposed = false;
    void call<{ path: string; message: string }>('get_data_directory').then(info => {
      if (!disposed) setDataDirectory(info);
    }).catch(error => { if (!disposed) setMessage(String(error)); });
    return () => { disposed = true; };
  }, [tab]);
  /** 选择不修改目录；确认后才由 Rust 保存迁移请求并重启，前端不复制或删除任何文件。 */
  async function chooseDataDirectory() {
    if (choosingDirectoryRef.current || !dataDirectory?.path) return;
    choosingDirectoryRef.current = true; setChoosingDirectory(true);
    try {
      const path = await open({ directory: true, multiple: false, title: '选择空数据文件夹', defaultPath: dataDirectory.path });
      if (typeof path !== 'string') return;
      setDialog({ title: '更换数据目录', submit: '迁移并重启', fields: <><p>当前目录</p><p className="data-path">{dataDirectory.path}</p><p>新目录</p><p className="data-path">{path}</p><p>迁移全部本地数据并重启。</p><p className="settings-hint">请选择空文件夹，并预留足够空间。</p><p className="settings-hint">请先保存并关闭编辑窗口，完成发送和传输。</p><p className="settings-hint">成功后清理原数据，保留外部源文件。</p></>, onSubmit: async () => {
        await call('change_data_directory', { path });
        notices.progress('正在重启并迁移…');
      } });
    } catch (error) { setMessage(String(error)); }
    finally { choosingDirectoryRef.current = false; setChoosingDirectory(false); }
  }
  async function exportLogs() {
    if (exportingLogsRef.current) return;
    exportingLogsRef.current = true; setExportingLogs(true);
    try {
      const now = new Date();
      const pad = (value: number) => String(value).padStart(2, '0');
      const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const path = await save({
        title: '导出诊断日志',
        defaultPath: `quickphrase-log-${stamp}.log`,
        filters: [{ name: '日志文件', extensions: ['log'] }],
      });
      if (typeof path !== 'string') return;
      await call<number>('export_logs', { path });
      notices.success('诊断日志已导出');
    } catch (error) { setMessage(String(error)); }
    finally { exportingLogsRef.current = false; setExportingLogs(false); }
  }
  // 使用 Tauri 实际版本，候选构建不会被两个设置入口误标为稳定版。
  useEffect(() => {
    let disposed = false;
    void getVersion().then(version => { if (!disposed) setAppVersion(version); }).catch(error => { if (!disposed) setMessage(`无法读取应用版本：${String(error)}`); });
    return () => { disposed = true; };
  }, []);
  const savingRef = useRef(false);
  const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const currentLibrary = useRef(library.libraryId); currentLibrary.current = library.libraryId;
  const phraseCategories = library.categories.filter(c => c.kind === 'phrase' && !c.readOnly);
  const [transferTeam, setTransferTeam] = useState(initialTeamId); const [transferCategory, setTransferCategory] = useState(initialCategoryId);
  const [cache, setCache] = useState(0);
  const [colorCategory, setColorCategory] = useState(initialCategoryId || library.categories.find(c => !c.parentId)?.id || '');
  const category = library.categories.find(c => c.id === colorCategory && !c.readOnly);
  // 恢复默认使用旧标记或空值，兼容已保存的自定义颜色。
  const defaultTitleColor = 'var(--phrase-title-color)';
  const defaultCategoryColor = defaultCategoryBackground;
  const previewCategory = (kind: Category['kind'], id?: string) => (color: string | null) => {
    void emit('category-color-preview', color ? { libraryId: library.libraryId, kind, id, color } : null).catch(() => {});
  };
  // 菜单入口既支持首次打开，也支持已有设置窗口切换页面和分类，不重新创建窗口。
  useEffect(() => {
    let disposed = false; let unlisten: (() => void) | undefined;
    void listen<{ tab: string; categoryId: string; teamId?: string }>('settings-navigation', e => {
      if (hasTab(accountTab(e.payload.tab))) void navigateRef.current(accountTab(e.payload.tab), () => {
        if (e.payload.categoryId) setColorCategory(e.payload.categoryId);
        if (['常用设置', '导入数据', '导出数据'].includes(e.payload.tab)) { setTransferTeam(e.payload.teamId || ''); setTransferCategory(e.payload.categoryId || ''); }
      });
    }).then(fn => disposed ? fn() : unlisten = fn).catch(e => setMessage(String(e)));
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useEffect(() => { if (!library.categories.some(c => c.id === colorCategory && !c.readOnly)) setColorCategory(library.categories.find(c => !c.parentId)?.id || ''); }, [library.categories, colorCategory]);
  useEffect(() => { if (tab === '数据管理') void call<number>('cache_info').then(setCache).catch(e => setMessage(String(e))); }, [tab]);
  async function categoryColor(background?: string) {
    if (savingRef.current || !category) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (background === undefined) {
        // 还原时仅移除本地覆盖，交由后端复核原记录，避免覆盖其他窗口的新修改。
        await call('review_category_colors', {
          libraryId: library.libraryId, kind: category.kind,
          items: [{ ...category, source: 'default', reset: false }],
        });
      } else {
        await call('save_category', { category: { ...category, background }, colorSource: 'manual' });
      }
    } catch (e) { setMessage(String(e)); }
    finally { savingRef.current = false; setSaving(false); }
  }
  const usingDefault = library.categoryColorSources?.[colorCategory] === 'default';
  const reviewable = library.categories.filter(c => {
    const source = library.categoryColorSources?.[c.id];
    return !c.readOnly && (source === 'legacy' || source === 'auto');
  });
  function reviewColors(kind: Category['kind']) {
    const items = reviewable.filter(c => c.kind === kind).map(c => ({ ...c, source: library.categoryColorSources![c.id] }));
    const names = new Map(library.categories.map(c => [c.id, categoryLabel(c, library.categories)]));
    const actionLabel = (selected: boolean) => selected ? '恢复所选默认色' : '保留全部';
    function updateAction(selected: boolean) {
      setDialog(current => current && { ...current, submit: actionLabel(selected) });
    }
    setDialog({ title: kind === 'phrase' ? '个人话术配色' : '文件配色', hasDraft: false,
      submit: actionLabel(items.some(item => item.source === 'auto')),
      fields: <>
        {items.length > 1 && <div className="color-review-actions">
          {['全选', '全不选'].map(action => <Button key={action} variant="text" size="compact" onClick={e => {
            const selected = action === '全选';
            e.currentTarget.form?.querySelectorAll<HTMLInputElement>('input[name="reset"]').forEach(box => { box.checked = selected; });
            updateAction(selected);
          }}>{action}</Button>)}
        </div>}
        <div className="color-review-list" onChange={e => updateAction(!!e.currentTarget.querySelector('input:checked'))}>{items.map(item => <label key={item.id}>
          <input type="checkbox" name="reset" value={item.id} defaultChecked={item.source === 'auto'} />
          <span style={{ backgroundColor: item.background }} aria-hidden="true" />
          {item.parentId && names.get(item.parentId) + ' / '}{names.get(item.id)}<small>{item.source === 'auto' ? '自动' : '旧版'}</small>
        </label>)}</div>
      </>,
      onSubmit: async form => {
        const selected = new Set(form.getAll('reset'));
        await call('review_category_colors', { libraryId: library.libraryId, kind, items: items.map(item => ({ ...item, reset: selected.has(item.id) })) });
      },
    });
  }
  const checkbox = (key: keyof Settings, text: string, label = text) => {
    const toggle = tab === '常用设置';
    return <label className={toggle ? 'account-switch' : undefined}>
      <input type="checkbox" aria-label={label} data-setting={key} checked={key === 'dockWecom' ? settings.dockWecom !== false : Boolean(settings[key])} disabled={busy(key)} onChange={e => void change({ [key]: e.target.checked })} />
      {toggle ? <i aria-hidden="true" /> : text}
    </label>;
  };
  const radio = (key: keyof Settings, value: string | number | boolean, text: ReactNode, disabled = false) => {
    const current = settings[key] ?? (key === 'appearance' ? 'light' : key === 'customDockHeight' || key === 'doubleLinePhrases' ? false : undefined);
    return <label><input type="radio" name={key} value={String(value)} data-setting={key} checked={current === value} disabled={busy(key) || disabled} onChange={() => void change({ [key]: value })} />{text}</label>;
  };
  const number = (key: keyof Settings, label: string, min: number, max: number) => <SettingInput data-setting={key} label={label} type="number" min={min} max={max} value={String(settings[key])} validate={text => !text || !Number.isInteger(Number(text)) || Number(text) < min || Number(text) > max ? `${label}应为${min}—${max}的整数。` : ''} save={text => change({ [key]: Number(text) })} />;
  async function clear(kind: string) { try { await call('clear_cache', { kind }); setCache(await call<number>('cache_info')); notices.success('缓存已清理'); } catch (e) { setMessage(String(e)); } }
  /** 确认窗口固定本次内容主键；其他窗口新增或删除后由后端拒绝旧列表，避免误删未确认内容。 */
  function deleteLocal(kind: 'phrase' | 'common') {
    const ids = kind === 'phrase' ? library.deletionIds ?? library.phrases.map(item => item.id) : library.commonPhrases.map(item => item.id); const label = kind === 'phrase' ? '个人话术' : '常用短语';
    const libraryId = library.libraryId;
    const categoryIds = phraseCategories.map(c => c.id);
    const rootCount = phraseCategories.filter(c => !c.parentId).length;
    const groupCount = phraseCategories.length - rootCount;
    setDialog({ title: `删除全部${label}`, hasDraft: false, submit: '确认删除', danger: true, fields: <div className="cache-delete-confirm"><p>将删除全部 {ids.length} 条{label}，请谨慎操作。</p>
      {kind === 'phrase' ? <><p>同时删除 {rootCount} 个一级分类、{groupCount} 个二级分类。</p><label><input type="checkbox" name="recycle" defaultChecked />话术和分类移入回收站（可以还原）</label><p className="settings-hint">取消勾选将永久删除，无法恢复。</p><p className="settings-hint">常用短语、文件关联、图片素材和源文件会保留。</p></> : <><p className="validation-error">常用短语不进入回收站，删除后无法恢复。建议先导出完整备份。</p><p className="settings-hint">个人话术、分类、图片素材和文件关联会保留。</p></>}
    </div>, onSubmit: async data => {
      if (currentLibrary.current !== libraryId) throw new Error('个人库已切换，请关闭确认窗口后重新操作。');
      const count = await call<number>('delete_local_content', { kind, ids, libraryId, recycle: kind === 'phrase' && data.has('recycle'), ...(kind === 'phrase' ? { categoryIds } : {}) });
      notices.success(kind === 'phrase' ? `已删除 ${count} 条个人话术、${rootCount} 个一级分类、${groupCount} 个二级分类` : `已删除 ${count} 条${label}`);
    } });
  }
  const folder = (kind: string) => void call('open_directory', { kind }).catch(e => setMessage(String(e)));
  let content: ReactNode;
  const selectTheme = (theme: string) => void change(theme === 'windows' ? { windowsTheme: true }
    : { theme: theme as Settings['theme'], ...(settings.windowsTheme ? { windowsTheme: false } : {}) });
  if (tab === '常用设置') content = <div className="general-settings">
    <section className="settings-section"><h2 className="settings-section-title">应用与窗口</h2>
      <Row label="开机启动">{checkbox('startup', '开机启动')}</Row>
      <Row label="最小化到托盘">{checkbox('tray', '最小化到托盘')}</Row>
      <Row label="最小化显示悬浮窗">{checkbox('showFloatingOnMinimize', '最小化显示悬浮窗')}</Row>
      <Row label={<>贴边隐藏<HelpPopover name="贴边隐藏说明"><p>独立窗口贴近屏幕左右边缘后自动收起。悬停或单击边条可展开。</p></HelpPopover></>}>{checkbox('edgeAutoHide', '悬浮时贴边自动隐藏')}</Row>
      {settings.edgeAutoHide && <Row label="停留展开">{radio('edgeRevealDelay', 0, '不等待')}{radio('edgeRevealDelay', 500, '等0.5秒')}{radio('edgeRevealDelay', 1000, '等1秒')}</Row>}
    </section>
  </div>;
  else if (tab === '搜索与发送') content = <div className="general-settings">
    <section className="settings-section"><h2 className="settings-section-title">发送</h2>
      <Row label={<>发送按键<HelpPopover name="发送按键说明"><p>需与目标软件的发送按键一致。</p><p>发送图文时，企业微信和钉钉会一并发送已有草稿。钉钉 9 只发附件时会保留草稿。</p></HelpPopover></>}>{radio('enter', 'enter', 'Enter 键')}{radio('enter', 'ctrl-enter', 'Ctrl+Enter 键')}</Row>
      <Row label="搜索结果双击" hint={settings.phraseDoubleClick === 'send' ? '发送图文时会一并提交已有草稿。' : undefined}>{radio('phraseDoubleClick', 'insert', '插入输入框')}{radio('phraseDoubleClick', 'send', '直接发送')}</Row>
      <Row label="分段间隔" hint={settings.interval != null && ![100, 500, 1000].includes(settings.interval) ? `当前间隔 ${settings.interval} 毫秒` : undefined}><div className="interval-presets">{radio('interval', 100, '100 毫秒')}{radio('interval', 500, '500 毫秒')}{radio('interval', 1000, '1000 毫秒')}</div></Row>
    </section>
    <section className="settings-section"><h2 className="settings-section-title">搜索</h2>
      <Row label="匹配方式">{radio('searchMode', 'fuzzy', '模糊匹配')}{radio('searchMode', 'exact', '精确匹配')}</Row>
      <Row label="使用结果后">{radio('exitSearch', true, '退出搜索')}{radio('exitSearch', false, '保留搜索')}</Row>
    </section>
  </div>;
  else if (tab === '界面设置') content = <div className="interface-settings">
    <nav className="interface-jumps" aria-label="界面设置分组">
      {([['面板', 'showSearch'], ['主题', 'appearance'], ['分类', 'mainTabOrder'], ['话术显示', 'fontSize'], ['短语', 'commonHeight']] as const).map(([label, target]) =>
        <Button key={target} size="compact" variant="text" onClick={() => setLocation({ target })}>{label}</Button>)}
    </nav>
    <section className="settings-section"><h2 className="settings-section-title">面板与显示</h2><div className="panel-settings"><div className="panel-options">{checkbox('showSearch', '显示主窗口搜索功能')}{checkbox('showCommon', '显示主窗口常用短语')}{checkbox('dockCommon', '显示底部吸附常用短语')}{checkbox('freeResize', '支持窗口自由拉宽拉窄')}{checkbox('showNumbers', '显示话术序号')}{checkbox('rememberDock', '记住主窗口吸附状态')}{checkbox('pinned', '主窗口置顶')}</div></div></section>
    <section className="settings-section"><h2 className="settings-section-title">主题与外观</h2>
    <Row label="外观">{radio('appearance', 'light', '浅色')}{radio('appearance', 'dark', '深色')}{radio('appearance', 'system', '跟随系统')}</Row>
    <Row label="主题风格">
      <select aria-label="主题风格" data-setting="theme" value={settings.windowsTheme ? 'windows' : settings.theme}
        disabled={busy('theme') || busy('windowsTheme')} onChange={e => selectTheme(e.target.value)}>
        {themeOptions.map(([value, label, color]) => (
          <option key={value} value={value} style={{ '--theme-chip': color } as CSSProperties}>{label}</option>
        ))}
      </select>
    </Row>
    {location?.target === 'mainBlur' && !settings.windowsTheme && <p className="settings-hint">选择 Windows 系统主题后可调节全局磨砂。</p>}
    {settings.windowsTheme && <Row label="全局磨砂"><BlurSlider value={settings.mainBlur ?? 60} save={mainBlur => change({ mainBlur })} /></Row>}
    </section><section className="settings-section"><h2 className="settings-section-title">分类与列表<HelpPopover name="区域高度说明"><p>个人话术、共享话术和文件共用一级分类布局。顶部自动模式下，话术分类按最小高度换行，文件分类按指定高度显示。</p><p>限制行数后可滚动查看更多分类。左侧布局可拖动两栏交界处调宽，双击恢复默认宽度。</p></HelpPopover></h2>
    <Row label="一级分类布局"><select aria-label="一级分类布局" data-setting="categoryLayout" value={settings.categoryLayout ?? 'auto'} disabled={busy('categoryLayout')}
      onChange={e => void change({ categoryLayout: e.target.value as Settings['categoryLayout'] })}>
      <option value="auto">顶部自动</option><option value="oneRow">顶部最多一行</option>
      <option value="twoRows">顶部最多两行</option><option value="left">左侧纵向排列</option><option value="right">右侧纵向排列</option>
    </select></Row>
    {(!settings.categoryLayout || settings.categoryLayout === 'auto') && <>
      <Row label="话术分类（像素）">{number('categoryHeight', '一级分类区域高度', 31, 200)}</Row>
      <Row label="文件分类（像素）">{number('fileCategoryHeight', '文件分类区域高度', 31, 200)}</Row>
    </>}
    <Row label="显示顺序"><div className="setting-tab-order" role="group" aria-label="内容入口显示顺序">{mainTabOrder(settings).map((item, index, order) => <select key={index} aria-label={`内容入口第${index + 1}位`} data-setting="mainTabOrder" value={item} disabled={busy('mainTabOrder')} onChange={e => {
      if (e.target.value !== item) void change({ mainTabOrder: moveMainTab(order, e.target.value as MainTab, index) });
    }}>{Object.entries(mainTabLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>)}</div></Row>
    <Row label="分类默认背景色"><span data-setting="phraseCategoryColor"><ColorPicker label="个人分类" onPreview={previewCategory('phrase')} value={settings.phraseCategoryColor} defaultColor={defaultCategoryColor} disabled={busy('phraseCategoryColor')} onChange={color => void change({ phraseCategoryColor: color })} /></span><span data-setting="fileCategoryColor"><ColorPicker label="文件分类" onPreview={previewCategory('file')} value={settings.fileCategoryColor} defaultColor={defaultCategoryColor} disabled={busy('fileCategoryColor')} onChange={color => void change({ fileCategoryColor: color })} /></span></Row>
    <Row label="单个分类背景色"><select data-setting="categoryColor" aria-label="背景色所属分类" value={colorCategory} disabled={saving} onChange={e => setColorCategory(e.target.value)}>{library.categories.filter(c => !c.readOnly).map(c => {
      const parent = library.categories.find(item => item.id === c.parentId);
      return <option value={c.id} key={c.id}>{parent && categoryLabel(parent, library.categories) + ' / '}{categoryLabel(c, library.categories)}{c.kind === 'file' ? '（文件）' : ''}</option>;
    })}</select><ColorPicker key={colorCategory} onPreview={category && previewCategory(category.kind, category.id)} label={category?.name || '分类'} value={usingDefault ? '' : category?.background || ''} defaultColor={(category?.parentId ? '' : category?.kind === 'file' ? settings.fileCategoryColor : settings.phraseCategoryColor) || defaultCategoryColor} disabled={saving || !category} onChange={color => void categoryColor(color)} />
      {usingDefault && category && <Button variant="text" disabled={saving} onClick={() => void categoryColor()}>还原旧色</Button>}
    </Row>
    {reviewable.length > 0 && <Row label="整理分类配色">
      {reviewable.some(c => c.kind === 'phrase') && <Button onClick={() => reviewColors('phrase')}>个人话术</Button>}
      {reviewable.some(c => c.kind === 'file') && <Button onClick={() => reviewColors('file')}>文件</Button>}
    </Row>}
    <Row label="新增二级分类">
      {checkbox('autoGroupColor', '自动配色', '新增二级分类时自动配色')}
      {settings.autoGroupColor && <select aria-label="分类配色偏好" data-setting="groupColorMode" value={settings.groupColorMode ?? 'soft'} disabled={busy('groupColorMode')}
        onChange={e => void change({ groupColorMode: e.target.value as Settings['groupColorMode'] })}>
        {Object.entries(colorModes).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>}
    </Row>
    </section><section className="settings-section"><h2 className="settings-section-title">话术显示</h2>
    <Row label="话术字体大小"><select aria-label="话术字体大小" data-setting="fontSize" value={settings.fontSize} disabled={busy('fontSize')} onChange={e => void change({ fontSize: Number(e.target.value) })}>{[...new Set([10, 12, 14, 16, 18, settings.fontSize ?? 14])].sort((a, b) => a - b).map(value => <option key={value} value={value}>{value}</option>)}</select></Row>
    <Row label={<>标题颜色<HelpPopover name="标题颜色说明"><p>单条话术自行设置的颜色优先。</p></HelpPopover></>}><span data-setting="titleColor"><ColorPicker label="话术标题" kind="font" value={phraseTitleColor('', settings.titleColor) || ''} defaultColor={defaultTitleColor} disabled={busy('titleColor')} onChange={color => void change({ titleColor: color || '#ff5100' })} /></span></Row>
    <Row label="新增话术">{checkbox('autoPhraseBackground', '自动设置标题背景色', '新增话术自动设置标题背景色')}</Row>
    <Row label="话术显示模式">{([[true, true, '显示标题和内容'], [true, false, '只显示标题'], [false, true, '只显示内容']] as const).map(([showTitle, showPreview, text]) => <label key={text}><input type="radio" name="display-mode" checked={settings.showTitle === showTitle && settings.showPreview === showPreview} data-setting="showTitle" disabled={busy('showTitle', 'showPreview')} onChange={() => void change({ showTitle, showPreview })} />{text}</label>)}</Row>
    <Row label="标题与内容排列">
      {radio('doubleLinePhrases', false, '单行显示', !settings.showTitle || !settings.showPreview)}
      {radio('doubleLinePhrases', true, '双行显示', !settings.showTitle || !settings.showPreview)}
    </Row>
    <Row label="二级分类下的话术">{radio('expand', true, '默认展开')}{radio('expand', false, '默认收起')}</Row>
    </section><section className="settings-section"><h2 className="settings-section-title">常用短语</h2>
    <Row label="主窗口短语行数"><select data-setting="commonHeight" aria-label="主窗口短语最多显示行数" value={settings.commonHeight < 70 ? 1 : 2} disabled={busy('commonHeight')} onChange={e => void change({ commonHeight: e.target.value === '1' ? 40 : 70 })}><option value="1">最多一行</option><option value="2">最多两行</option></select></Row>
    <Row label="底部短语行数">{radio('dockCommonRows', 1, '一行')}{radio('dockCommonRows', 2, '两行')}{radio('dockCommonRows', 3, '三行')}{radio('dockCommonRows', 0, '自适应')}</Row></section>
  </div>;
  else if (tab === '吸附设置') content = <><Row label="跟随位置">{radio('dockSide', 'left', '聊天窗口左侧')}{radio('dockSide', 'right', '聊天窗口右侧')}</Row><Row label="侧栏吸附">{checkbox('dock', '开启吸附')}</Row>
    <Row label={<>侧栏高度<HelpPopover name="侧栏高度说明"><p>自定义时拖动上下边缘调整高度，拖动标题栏上下移动。闪语会记住高度和位置，并继续贴靠聊天窗口。</p></HelpPopover></>}
      hint={settings.customDockHeight && settings.freeResize === false ? '请在「界面设置」开启「支持窗口自由拉宽拉窄」后拖动边缘。' : undefined}>
      {radio('customDockHeight', false, '跟随聊天窗口')}{radio('customDockHeight', true, '自定义高度')}
    </Row>
    <Row label="吸附软件" hint={settings.dockWecom === false && !settings.dockDingTalk ? '已暂停吸附，勾选软件后恢复。' : undefined}>{checkbox('dockWecom', '企业微信')}{checkbox('dockDingTalk', '钉钉')}</Row>
    <DockIllustration settings={settings} /></>;
  else if (tab === '导入数据' || tab === '导出数据') content = <DataTransfer key={`${tab}:${transferTeam}:${transferCategory}`} mode={tab === '导入数据' ? 'import' : 'export'} library={library} initialTeamId={transferTeam} initialCategoryId={transferCategory} />;
  else if (tab === '快捷键') content = <div className="hotkey-settings">
    <div className="settings-section-heading"><HelpPopover name="键盘操作说明" text><p>搜索结果用上下键选择，Enter 添加到输入框，Esc 退出。</p><p>侧栏用左右键选择分类，上下键选择内容，Enter 添加到输入框。</p><p>常用短语用方向键选择，Enter 直接发送。</p></HelpPopover></div>
    {([['主窗口搜索', 'searchHotkey'], ['快捷搜索', 'quickSearchHotkey']] as const).map(([label, key]) => <Row key={key} label={<>{label}<HelpPopover name={`${label}说明`}><p>{key === 'searchHotkey' ? '显示主窗口并聚焦搜索，支持 F 键及组合键。' : '在当前输入位置上方打开，选择话术后按 Enter 提交发送。支持 F 键、标点单键及组合键。'}</p><p>点击录入框直接按键，Esc 退出录入；清除表示停用。</p></HelpPopover></>}><SearchShortcutInput label={label} setting={key} contextual={key === 'quickSearchHotkey'} value={settings[key] ?? (key === 'quickSearchHotkey' ? 'Slash' : 'Q')} disabled={busy(key)} save={value => change({ [key]: value })} /></Row>)}
    {([['显示／隐藏侧栏', 'windowHotkey'], ['定位到常用短语', 'commonHotkey']] as const).map(([label, key]) => <Row key={key} label={label}><div className="alt-shortcut-control"><strong>Alt</strong><span>＋</span><SettingInput data-setting={key} type="text" maxLength={1} value={settings[key]} label={`${label}快捷键`} onFocus={e => e.target.select()} validate={value => /^[a-z0-9]$/i.test(value) ? '' : '请输入一个字母或数字。'} save={value => change({ [key]: value.toUpperCase() })} /></div></Row>)}
    <div className="sequence-settings"><div className="hotkey-section-title sequence-heading"><strong>序号话术快捷键</strong><div>{checkbox('sequenceHotkeys', '开启', '开启序号快捷键')}{checkbox('sequenceDirectSend', '直接发送')}<HelpPopover name="序号发送说明"><p>默认只插入话术。勾选「直接发送」后，发送图文会一并提交已有草稿。</p></HelpPopover></div></div>
      {!settings.sequenceHotkeys && <Row label="序号绑定">
        <Button data-setting="sequenceBindingTarget" size="compact" variant="secondary" aria-expanded={bindingsOpen} aria-controls="sequence-bindings"
          aria-label={bindingsOpen ? '收起序号绑定' : '展开序号绑定'} onClick={() => setBindingsOpen(open => !open)}>
          {bindingsOpen ? '收起' : '展开'} {sequenceBindings.length} 项<Icon name="down" />
        </Button>
      </Row>}
      <div id="sequence-bindings" className="sequence-bindings" hidden={!settings.sequenceHotkeys && !bindingsOpen}>{sequenceBindings.map((binding, index) => <SequenceBinding key={index} index={index} value={binding} disabled={busy('sequenceBindings')} error={setMessage} save={value => { const bindings = [...sequenceBindings]; bindings[index] = value; return change({ sequenceBindings: bindings }); }} />)}</div>
    </div>
    <div className="custom-hotkey-settings"><div className="hotkey-section-title"><strong>自定义话术快捷键</strong>{checkbox('customHotkeys', '开启', '开启自定义快捷键')}</div>
      <div className="hotkey-section-title"><strong>生效范围</strong><div>{checkbox('globalPhraseHotkeys', '全局生效')}<HelpPopover name="快捷键生效范围说明"><p>适用于序号和自定义话术快捷键。默认仅在闪语或目标窗口生效，开启后可用于其他窗口。设置窗口内编辑时暂停，切到目标窗口即可使用。</p></HelpPopover></div></div>
    </div>

  </div>;
  else if (tab === '数据管理') content = <div className="cache-settings">
    <section className="setting-block" data-setting="directory"><div className="settings-section-heading"><h2 className="settings-heading" tabIndex={-1}>本地数据目录</h2><div className="setting-buttons"><Button variant="text" onClick={() => folder('data')}>打开数据文件夹</Button><Button busy={exportingLogs} disabled={choosingDirectory || saving || pending} onClick={() => void exportLogs()}>{exportingLogs ? '导出中…' : '导出日志'}</Button><Button disabled={!dataDirectory?.path || choosingDirectory || saving || pending} onClick={() => void chooseDataDirectory()}>{choosingDirectory ? '选择中…' : '更换目录'}</Button></div></div><p className="data-path" title={dataDirectory?.path}>{dataDirectory?.path || '正在读取…'}</p>{dataDirectory?.message && <p role="status">{dataDirectory.message}</p>}</section>
    <section className="setting-block" data-setting="cache"><div className="settings-section-heading"><h2 className="settings-heading" tabIndex={-1}>本地缓存</h2><span className="settings-hint">{(cache / 1024 / 1024).toFixed(2)} MB</span></div><div className="setting-buttons"><Button onClick={() => void clear('thumbnails')}>清理缩略图</Button><Button onClick={() => void clear('temp')}>清理临时文件</Button><Button variant="text" onClick={() => folder('cache')}>打开缓存文件夹</Button></div></section>
    <section className="setting-block" data-setting="remove"><h2 className="settings-heading" tabIndex={-1}>删除内容</h2><div className="setting-buttons"><Button danger disabled={(!!onCacheActive && !library.deletionIds) || (!(library.deletionIds ?? library.phrases).length && !phraseCategories.length)} onClick={() => deleteLocal('phrase')}>删除个人话术</Button><Button danger disabled={!library.commonPhrases.length} onClick={() => deleteLocal('common')}>删除常用短语</Button></div></section>
  </div>;
  else content = <>
    <AboutBrand version={appVersion} onError={setMessage} />
    <UpdateSettings location={location} />
  </>;
  if (tab === '账号与团队') content = <TeamSettings />;
  if (tab === 'AI 连接') content = <McpSettings library={library} />;
  return <FieldErrors.Provider value={errors}><section className="client-window settings-window"><Titlebar title="设置" minimize /><div className="settings-layout"><SettingsSidebar tab={tab} version={appVersion} onSelect={(next, target) => void navigate(next, undefined, target)} /><div ref={panel} key={`${tab}:${library.libraryId || ''}`} className="settings-content">{content}{[...new Set(Object.entries(errors).filter(([key]) => ['sequenceBindings', 'sequenceDirectSend', 'sequenceHotkeys', 'customHotkeys', 'globalPhraseHotkeys'].includes(key)).map(([, error]) => error))].map(error => <p key={error} role="alert" className="validation-error">{error}</p>)}</div></div>{dialog && <FormDialog spec={dialog} close={() => setDialog(null)} />}<Feedback message={notices.current?.message || ''} kind={notices.current?.kind} title={notices.current?.title} count={notices.count} clear={() => notices.current && notices.dismiss(notices.current.id)} /></section></FieldErrors.Provider>;
}
