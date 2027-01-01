import { prepareFirstFrame, useWindowAppearance } from './windowsTheme';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, openWindow, useLibrary } from './api';
import { Button, Titlebar } from './ui';
import { LoadingError, MainSkeleton, SettingsSkeleton, TeamEditorLoading, useLoadingPhase, type WindowLayout } from './Loading';
import { WindowCloseScope } from './close';
import { dismissPhrasePreview, PhrasePreviewWindow } from './PhrasePreview';
import { UsageGuideWindow } from './UsageGuide';
import { ReusableWindow } from './ReusableWindow';
import type { Library } from './types';

type PageProps = {
  startedAt: number;
  pendingAction: { current: string | null };
  setEditorReady: (ready: boolean) => void;
  library: Library; params: URLSearchParams; refresh: () => Promise<void>;
  setCacheActive: (active: boolean) => void;
  guideError: string; consumeGuideError: (value: string) => void;
};
type Page = (props: PageProps) => React.ReactNode;

// 在渲染前并行加载模块和数据，避免已显示加载页后再次触发 Suspense 的回退延迟。
async function loadPage(route: string): Promise<Page> {
  switch (route) {
    case 'editor': {
      const { Editor, TeamEditor } = await import('./Editor');
      return ({ library, params, startedAt, setEditorReady }) => {
        const props = { library, id: params.get('id') || '', afterId: params.get('afterId') || '', categoryId: params.get('categoryId') || '', groupId: params.get('groupId') || '' };
        const teamId = params.get('teamId');
        return teamId ? <TeamEditor {...props} teamId={teamId} startedAt={startedAt} setEditorReady={setEditorReady} /> : <Editor {...props} />;
      };
    }
    case 'quick-search': {
      const { QuickSearchHost } = await import('./QuickSearch');
      return ({ library }) => <QuickSearchHost library={library} />;
    }
    case 'file-editor': {
      const { FileEditor } = await import('./FileAssociation');
      return ({ library, params }) => <FileEditor library={library} id={params.get('id') || ''} categoryId={params.get('categoryId') || ''} />;
    }
    case 'settings': {
      const { SettingsWindow } = await import('./Settings');
      return ({ library, params, setCacheActive }) => <SettingsWindow onCacheActive={setCacheActive} library={library} initialTab={params.get('tab') || ''} initialCategoryId={params.get('categoryId') || ''} initialTeamId={params.get('teamId') || ''} />;
    }
    case 'update': return (await import('./Updater')).UpdateWindow;
    case 'team-management': case 'user-management': {
      const { TeamManagementWindow } = await import('./TeamManagement');
      return ({ params }) => route === 'user-management' ? <TeamManagementWindow mode="users" /> : <TeamManagementWindow mode="teams" tab={params.get('tab') || ''} teamId={params.get('teamId') || ''} />;
    }
    case 'company-files': return (await import('./CloudCenter')).CloudCenter;
    case 'common-editor': case 'common-dock': case 'common-sort': case 'category-sort': case 'file-sort': {
      const { CommonPhraseEditor, CommonDockWindow, CommonPhraseSort, CategorySort, FileSort } = await import('./CommonPhrases');
      if (route === 'common-editor') return ({ library, params }) => <CommonPhraseEditor library={library} id={params.get('id') || ''} />;
      if (route === 'common-dock') return CommonDockWindow;
      if (route === 'common-sort') return CommonPhraseSort;
      if (route === 'category-sort') return ({ library, params }) => <CategorySort library={library} parentId={params.get('categoryId') || null} kind={params.get('tab') === 'file' ? 'file' : 'phrase'} />;
      return ({ library, params }) => <FileSort library={library} categoryId={params.get('categoryId') || ''} />;
    }
    case 'recycle-bin': case 'delete-confirm': {
      const { RecycleWindow, DeletionWindow } = await import('./RecycleBin');
      if (route === 'recycle-bin') return ({ library, params }) => <RecycleWindow library={library} initialTeamId={params.get('teamId') || ''} />;
      return ({ library, params }) => <DeletionWindow library={library} id={params.get('id') || ''} kind={params.get('tab') || 'phrase'} />;
    }
    case 'search-history-confirm': return (await import('./SearchHistoryConfirm')).SearchHistoryConfirm;
    case 'company-picker': return (await import('./CompanyPicker')).CompanyPickerWindow;
    case 'shortcut-candidates': {
      const { ShortcutCandidatesWindow } = await import('./ShortcutCandidates');
      return ({ library }) => <ShortcutCandidatesWindow titleColor={library.settings.titleColor} />;
    }
    case 'phrase-preview': return PhrasePreviewWindow;
    case 'usage-guide': return ({ library }) => <UsageGuideWindow settings={library.settings} />;
    default: return (await import('./App')).MainWindow;
  }
}

// 预热窗口只解析模块。等真实会话到达后再读库、注册表单和监听业务通知。
if (location.hash.startsWith('#standby?')) {
  const route = new URLSearchParams(location.hash.split('?')[1]).get('route');
  if (route === 'editor') void loadPage(route).catch(() => {});
}

export function App() {
  const route = location.hash.slice(1).split('?')[0];
  // 主窗保留 Rust 的托盘隐藏语义；搜索清空确认已有 Rust 级写入／关窗互斥。
  const guarded = ['quick-search', 'search-preload', 'editor', 'file-editor', 'settings', 'team-management', 'user-management', 'company-files', 'company-picker', 'common-editor', 'common-sort', 'category-sort', 'file-sort', 'recycle-bin', 'delete-confirm'].includes(route);
  const query = new URLSearchParams(location.hash.split('?')[1]);
  if (route === 'standby' || query.has('reusable')) {
    return <ReusableWindow>{() => <AppContent reusable />}</ReusableWindow>;
  }
  return <WindowCloseScope enabled={guarded}><AppContent /></WindowCloseScope>;
}
function AppContent({ reusable = false }: { reusable?: boolean }) {
  // 快捷搜索只用 hash 标记当前会话。库刷新时重载预热页会丢失关键词和选中项。
  const hashRoute = location.hash.slice(1).split('?')[0];
  const route = hashRoute === 'search-preload' ? 'quick-search' : hashRoute;
  const [cacheActive, setCacheActive] = useState(false);
  const { library, error, refresh } = useLibrary(cacheActive ? 'settings-cache' : route);
  const params = new URLSearchParams(location.hash.split('?')[1]);
  const [selectedTab, setSelectedTab] = useState('');
  if (selectedTab) params.set('tab', selectedTab);
  const [startedAt, setStartedAt] = useState(() => performance.now());
  const [initialLayout, setInitialLayout] = useState<WindowLayout>();
  const layout = library?.settings ?? initialLayout;
  useWindowAppearance(layout);
  const [Page, setPage] = useState<Page>();
  const [loadError, setLoadError] = useState('');
  useEffect(() => {
    let disposed = false;
    void loadPage(route).then(page => { if (!disposed) setPage(() => page); })
      .catch(() => { if (!disposed) setLoadError('窗口模块加载失败，请关闭后重新打开。'); });
    return () => { disposed = true; };
  }, [route]);
  const teamEditor = route === 'editor' && !!params.get('teamId');
  const [editorReady, setEditorReady] = useState(false);
  const loading = (!route || route === 'settings' || teamEditor) && !(library && Page) && !error && !loadError;
  const phase = useLoadingPhase(loading ? 'window' : '', startedAt);
  const showSkeleton = loading && phase !== 'waiting';
  useEffect(() => {
    if (!showSkeleton || layout) return;
    let active = true;
    // 快速首帧不追加 IPC。外观预读失败时沿用原来的页面就绪和超时显示路径。
    void call<WindowLayout>('get_window_layout').then(value => { if (active) setInitialLayout(value); }).catch(() => {});
    return () => { active = false; };
  }, [showSkeleton, layout]);
  const ready = !!(library && Page && (!teamEditor || editorReady)) || !!error || !!loadError || (showSkeleton && !!layout);
  const present = reusable || params.has('present');
  const shown = useRef(false);
  const [guidePresented, setGuidePresented] = useState(false);
  // 控件和外观提交后立即预约首帧，避免隐藏窗口绘制完内容后再等下一帧。
  useLayoutEffect(() => {
    const native = !route || route === 'update' || route === 'search-history-confirm' || route === 'common-dock';
    if (shown.current || (!present && !native)) return;
    // 取数过慢时允许用户看到加载状态并关闭窗口。原生管理的窗口由 Rust 兜底。
    if (!ready) {
      if (native) return;
      let cancelled = false;
      const timeout = setTimeout(() => {
        void prepareFirstFrame().then(() => {
          if (!cancelled) return getCurrentWindow().show();
        }).catch(e => setLoadError(String(e)));
      }, 2000);
      return () => { cancelled = true; clearTimeout(timeout); };
    }
    let disposed = false;
    void prepareFirstFrame().then(async () => {
      if (disposed || shown.current) return;
      shown.current = true;
      if (native) {
        await emit('frame-ready-' + (route || 'main'));
        return;
      }
      const current = getCurrentWindow();
      await current.show();
      if (!disposed && route === 'usage-guide') setGuidePresented(true);
      if (!disposed) await current.setFocus();
    }).catch(e => { if (!disposed) setLoadError('窗口显示失败：' + String(e)); });
    return () => { disposed = true; };
  }, [present, ready, route]);
  const [guideError, setGuideError] = useState('');
  const pendingAction = useRef<string | null>('');
  useEffect(() => {
    if (route) return;
    let disposed = false, opening = false, requested = false, stop: (() => void) | undefined;
    const check = async () => {
      // 状态读取期间的新唤起再读一轮，不能因旧快照尚未返回而丢掉首次展示请求。
      requested = true;
      if (disposed || opening) return; opening = true;
      try {
        do {
          requested = false;
          const state = await call<{ autoOpen: boolean }>('get_usage_guide_state');
          if (state.autoOpen && !disposed) await openWindow('usage-guide');
        } while (requested && !disposed);
      }
      catch (e) { if (!disposed) setGuideError(`使用指引暂时无法打开：${String(e)}`); }
      finally { opening = false; }
    };
    // 先订阅再读取快照，覆盖原生窗口先显示和页面先订阅两种顺序。
    void listen<string>('ui-action', e => {
      // 首帧可见后快捷键已经生效。主窗接管前只保留最后一次定位意图，避免重复执行。
      const action = e.payload.startsWith('search:') ? 'search' : e.payload;
      if (pendingAction.current !== null && ['show', 'search', 'common', 'settings'].includes(action)) pendingAction.current = e.payload;
      if (['launch', 'show', 'search', 'common'].includes(action)) void check();
    }).then(fn => { if (disposed) fn(); else { stop = fn; void check(); } }).catch(e => { if (!disposed) setGuideError(String(e)); });
    return () => { disposed = true; stop?.(); };
  }, [route]);

  useEffect(() => {
    if (route === 'phrase-preview' || route === 'shortcut-candidates') return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) dismissPhrasePreview(); };
    document.addEventListener('pointerdown', dismissPhrasePreview);
    document.addEventListener('scroll', dismissPhrasePreview, true);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismissPhrasePreview); document.removeEventListener('scroll', dismissPhrasePreview, true); document.removeEventListener('keydown', escape); };
  }, [route]);
  useEffect(() => {
    if (route === 'phrase-preview' || route === 'shortcut-candidates') return;
    // 失焦窗口保留的 DOM activeElement 不能覆盖另一窗口的输入状态；OS 切窗也重新同步。
    const updateInput = () => { const focused = document.hasFocus(); const modal = focused && !!document.querySelector('dialog[open],.context-menu,.team-dropdown,.footer-notice-detail'); const input = focused ? document.activeElement?.closest('input,textarea,select,[contenteditable="true"]') : null; const search = !modal && !!input?.hasAttribute('data-shortcut-search'); void call('set_shortcut_input', { active: modal || !!input, search }).catch(() => {}); };
    const changeFocus = () => queueMicrotask(updateInput);
    document.addEventListener('focusin', changeFocus); document.addEventListener('focusout', changeFocus);
    window.addEventListener('focus', changeFocus); window.addEventListener('blur', changeFocus);
    const observer = new MutationObserver(changeFocus); observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] }); updateInput();
    return () => { observer.disconnect(); document.removeEventListener('focusin', changeFocus); document.removeEventListener('focusout', changeFocus); window.removeEventListener('focus', changeFocus); window.removeEventListener('blur', changeFocus); };
  }, [route]);
  if (route === 'usage-guide') return <UsageGuideWindow settings={library?.settings} presented={guidePresented} />;
  if (!library || !Page) {
    const retry = loadError ? undefined : () => { setStartedAt(performance.now()); void refresh(); };
    if (teamEditor) return <TeamEditorLoading id={params.get('id') || ''} phase={phase} error={loadError || error} retry={retry} />;
    if (route === 'settings') {
      // 快速打开时窗口仍隐藏，避免为临时标题栏单独排版和绘制。
      if (!showSkeleton && !error && !loadError && !shown.current) return null;
      if (showSkeleton) return <SettingsSkeleton phase={phase} tab={params.get('tab') || ''} onSelect={setSelectedTab} />;
      return <section className="client-window settings-window"><Titlebar title="设置" minimize />
        {(error || loadError) && <LoadingError message={loadError || error} retry={retry} />}
      </section>;
    }
    if (showSkeleton && !route && layout) return <MainSkeleton phase={phase} layout={layout} />;
    return <div className="loading-screen"><strong>闪语</strong><span role={loadError || error ? 'alert' : 'status'}>{loadError || error || '正在读取本地话术…'}</span>{error && retry && <Button onClick={retry}>重试</Button>}</div>;
  }
  return <Page startedAt={startedAt} setEditorReady={setEditorReady} pendingAction={pendingAction} setCacheActive={setCacheActive} library={library} params={params} refresh={refresh} guideError={guideError} consumeGuideError={setGuideError} />;
}
