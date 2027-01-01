import { revealSelectedRow, WindowedRows } from './WindowedRows';
import { FooterNotice } from './FooterNotice';
import { orderSearchResults, SearchResults } from './SearchResults';
import { cloudRenameDialog } from './cloudRename';
import { useSettingsSave } from './useSettingsSave';
import { RemainingSegments } from './RemainingSegments';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { listen } from '@tauri-apps/api/event';
import { confirm } from '@tauri-apps/plugin-dialog';
import { call, openCloudResult, openWindow, warmWindow, useTeams, useTeamView } from './api';
import { Button, IconButton, CategoryColorGrid, CategoryPicker, FormDialog, Icon, Highlight, PhraseBackgroundField, useEnterSubmit, type DialogSpec } from './ui';
import { categoryStyle, nextGroupColor, type ColorPreview } from './categoryColors';
import { CategoryNameInput } from './CategoryNameInput';
import { CategorySplitter } from './CategorySplitter';
import { MemberCategoryButton } from './MemberCategoryButton';
import { PhraseRow } from './PhraseRow';
import { SearchHistoryBar, useSearchHistory, type SearchUsage } from './SearchHistory';
import { dismissPhrasePreview } from './PhrasePreview';
import { ShortcutDialog } from './ShortcutDialog';
import { CompanyFilePicker } from './CompanyFiles';
import { useDefaultTeam } from './useDefaultTeam';
import { TeamSelector } from './TeamSelector';
import { MainScopeTabs, mainTabOrder } from './MainScopeTabs';
import { CategorySkeleton, LoadingError, PhraseSkeleton, useLoadingPhase } from './Loading';
import { useMembers } from './useMembers';
import { UpdateBadge } from './Updater';
import { CommonPhraseBar } from './CommonPhrases';
import { useNotices } from './notices';
import { useDeliveryProgress } from './useDeliveryProgress';
import { deliveryClick, useDeliveryButtons } from './useDeliveryButtons';
import { usePhraseClicks } from './usePhraseClicks';
import { usePhraseDrag } from './usePhraseDrag';
import { usePendingDeliveryNotices } from './usePendingDeliveryNotices';
import { showDoubleLine, categoryLabel, deliverySummary, contentKey, searchHitKey, searchDeliveryKey, labelOf, type CompanyView, type Category, type DeliveryReport, type Library, type LinkedFile, type Phrase, type CloudSearchHit, type SearchHit, type TargetContext, type TeamView } from './types';

type MenuItem = { checked?: boolean; label: string; action: () => unknown; enabled?: boolean; nextPage?: boolean; danger?: boolean; editor?: boolean; setting?: never }
  | { label: string; setting: 'showCommon' | 'showSearch' } | null;
type MainSetting = 'dock' | 'pinned' | 'showCommon' | 'showSearch';
interface Menu {
  x: number; y: number; bottom?: number; items: MenuItem[]; primary?: boolean; phrase?: boolean; search?: boolean;
  categoryPage?: { title: string; manage: boolean; home: MenuItem[]; actions: MenuItem[] };
  phrasePage?: { title: string; home: MenuItem[] };
  returnLabel?: string;
  focusPanel?: boolean;
  colors?: Category;
}
// 搜索结果的菜单属于同一次搜索交互，获得焦点不能卸载结果；其他菜单仍按离开搜索处理。
const searchInteractionSelector = '#search-bar,.search-history,.search-panel,[data-search-menu="true"]';

type ResultRow = SearchHit | CloudSearchHit;
const isResource = (row: ResultRow): row is CloudSearchHit => row.kind === 'knowledge' || row.kind === 'command';

async function searchAll(query: string, library: Library, active: () => boolean): Promise<SearchHit[]> {
  const args = { query, scope: 'all' };
  if (!library.libraryId || library.phrases.length <= 100) return call('search_scoped_content', args);
  const hits = await call<(SearchHit | [string, number, string?, number?, string?])[]>('search_scoped_content', { ...args, summaryLibraryId: library.libraryId });
  if (!active()) return [];
  if (!hits.some(Array.isArray)) return hits as SearchHit[];
  const summaries = new Map(library.phrases.map(phrase => [phrase.id, phrase]));
  const results: SearchHit[] = [];
  for (const hit of hits) {
    if (!Array.isArray(hit)) { results.push(hit); continue; }
    const [id, revision, snippet, , matched] = hit;
    const phrase = summaries.get(id);
    const ref = phrase?.contentRef;
    // 同步可能先于界面刷新完成。快照不一致时重新取完整结果，避免把旧摘要配给新修订。
    if (!phrase || ref?.source !== 'private' || ref.libraryId !== library.libraryId || ref.id !== id || ref.revision !== revision) {
      return call('search_scoped_content', args);
    }
    results.push({ id, kind: 'phrase', phrase, file: null, sourceLabel: '个人话术', snippet, matched });
  }
  return results;
}

/** 吸附、置顶与面板开关统一保存设置；快捷键打开搜索时会先展开被隐藏的搜索栏。 */
export function MainWindow({ library: privateLibrary, refresh, guideError, consumeGuideError, pendingAction }: { library: Library; refresh: () => Promise<void>; pendingAction?: { current: string | null }; guideError?: string; consumeGuideError?: (value: string) => void }) {
  const { status: teamStatus, version: teamVersion } = useTeams(); const [teamId, setTeamId] = useState('');
  const defaultTeam = useDefaultTeam(teamStatus);
  const [teamRetry, setTeamRetry] = useState(0);
  const { view: teamView, error: teamError } = useTeamView(teamId, teamStatus, teamVersion, true, teamRetry);
  const members = useMembers(teamStatus, 'summary');
  const library = useMemo(() => {
    const files = privateLibrary.files.filter(f => !f.cloud || (f.cloud.server === teamStatus.server && f.cloud.userId === teamStatus.user?.id));
    return teamId ? { ...privateLibrary, files, categories: [...(teamView?.categories || []), ...privateLibrary.categories.filter(c => c.kind === 'file')], phrases: teamView?.phrases || [] } : { ...privateLibrary, files, categories: [...privateLibrary.categories, ...(members?.categories || [])], phrases: [...privateLibrary.phrases, ...(members?.phrases || [])] };
  }, [privateLibrary, teamId, teamView, members, teamStatus.server, teamStatus.user?.id]);
  const scopeCanEdit = !teamId || (!!teamView?.team.editable && !teamStatus.offline && !teamStatus.user?.mustChangePassword);
  const writableCategory = (id: string) => scopeCanEdit && library.categories.some(c => c.id === id && !c.readOnly);
  const scopeMemory = useRef(new Map<string, { root: string; collapsed: Set<string>; scroll: number }>());
  const pendingScope = useRef<string | null>(null);
  const sequenceGeneration = useRef(Date.now() * 1000);
  const [kind, setKind] = useState<'phrase' | 'file'>('phrase'); const [root, setRoot] = useState(() => library.categories.find(c => c.kind === 'phrase' && !c.parentId)?.id || ''); const [fileCategory, setFileCategory] = useState(() => library.categories.find(c => c.kind === 'file')?.id || '');
  const [selected, setSelected] = useState(''); const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const awaitingTeam = kind === 'phrase' && !!teamId && !teamView;
  const teamPhase = useLoadingPhase(awaitingTeam && !teamError ? teamId + ':' + teamRetry : '');
  const canEdit = scopeCanEdit && !library.categories.find(c => c.id === root)?.readOnly;
  const [selectedFiles, setSelectedFiles] = useState<string[]>([]); const fileAnchor = useRef('');
  const [searchSendFocused, setSearchSendFocused] = useState(false);
  const [query, setQuery] = useState(''); const [storedResults, setResults] = useState<ResultRow[]>([]); const [searchIndex, setSearchIndex] = useState(0); const [searching, setSearching] = useState(false);
  // 比较搜索实际使用的内容，忽略主题、同步时间等状态。身份与内容分开：同一来源更新可保留列表，换源不能保留。
  const [resourceVersion, refreshResources] = useState(0);
  useEffect(() => {
    const stop = listen<number>('workspace-cache-changed', e => {
      if (e.payload === teamStatus.sessionEpoch) refreshResources(v => v + 1);
    });
    return () => { void stop.then(fn => fn()); };
  }, [teamStatus.sessionEpoch]);
  const canRead = !!teamStatus.user && !teamStatus.user.disabled && !teamStatus.user.mustChangePassword;
  const canReadCommands = canRead && teamStatus.cloudCommands && (teamStatus.user?.admin || teamStatus.user?.cloudCommandPermissions?.canUse);
  const searchPlaceholder = '搜索话术、文件' + (canRead ? '、知识' : '') + (canReadCommands ? '、命令' : '');
  const searchScope = JSON.stringify([teamStatus.user?.disabled, teamStatus.user?.admin, teamStatus.user?.cloudCommandPermissions, privateLibrary.libraryId, teamStatus.server, teamStatus.user?.id, teamStatus.sessionEpoch, teamStatus.user?.mustChangePassword, teamStatus.memberPhraseSync, members?.subscription, teamStatus.teams.map(t => [t.teamId, t.membershipVersion, t.lifecycleVersion])]);
  const teamContent = JSON.stringify(teamStatus.teams.map(t => [t.teamId, t.version]));
  // 只比较有序内容引用及修订，避免主题刷新重置正在操作的搜索结果。旧格式没有引用时比较原数据。
  const searchStamp = useMemo(() => JSON.stringify([
    privateLibrary.settings.searchMode, privateLibrary.phrases.map(p => p.contentRef || p),
    privateLibrary.categories, privateLibrary.files, members?.phrases.map(p => p.contentRef || p), members?.categories, teamContent, resourceVersion,
  ]), [privateLibrary.settings.searchMode, privateLibrary.phrases, privateLibrary.categories, privateLibrary.files, members?.phrases, members?.categories, teamContent, resourceVersion]);
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchSource, setSearchSource] = useState<{ query: string; scope: string; source: string; valid: boolean } | null>(null);
  const results = searchSource?.query === query && searchSource.scope === searchScope ? storedResults : [];
  const searchSelection = useRef<ResultRow | undefined>(undefined); searchSelection.current = searchSource?.query === query ? storedResults[searchIndex] : undefined;
  const composing = useRef(false); const [compositionVersion, endComposition] = useState(0); const searchRef = useRef<HTMLInputElement>(null); const libraryRef = useRef(library); libraryRef.current = library;
  const searchPending = searching || composing.current || searchSource?.query !== query || searchSource.scope !== searchScope || searchSource.source !== searchStamp || !searchSource.valid;
  const searchGuard = useRef({ query, scope: searchScope, source: searchStamp, pending: searchPending }); searchGuard.current = { query, scope: searchScope, source: searchStamp, pending: searchPending };
  const [menu, setMenu] = useState<Menu | null>(null); const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const notices = useNotices(); const setMessage = notices.error;
  const deliveryProgress = useDeliveryProgress('main');
  const [issue, setIssue] = useState<{ scope: string; id?: number; message: string; status: 'failed' | 'interrupted' }>();
  const [openRequest, setOpenRequest] = useState(0);
  const noticeScope = JSON.stringify([privateLibrary.libraryId, teamStatus.server, teamStatus.user?.id, teamStatus.sessionEpoch]);
  const renameScope = JSON.stringify([noticeScope, teamId, kind, root, fileCategory]);
  const [rename, setRename] = useState<{ id: string; scope: string }>();
  const renameScopeRef = useRef(renameScope); renameScopeRef.current = renameScope;
  const canRename = (c: Category) => !c.readOnly && (c.kind === 'file' || scopeCanEdit);
  const renaming = rename?.scope === renameScope && library.categories.some(c => c.id === rename.id && canRename(c)) ? rename : undefined;
  useLayoutEffect(() => { if (rename && !renaming) setRename(undefined); }, [rename, renaming]);
  useDeliveryButtons('main', noticeScope, setMessage);
  const noticeScopeRef = useRef(noticeScope); const previousNoticeScope = useRef(noticeScope); noticeScopeRef.current = noticeScope;
  useEffect(() => { if (previousNoticeScope.current !== noticeScope) { previousNoticeScope.current = noticeScope; notices.clear(); } }, [noticeScope]);
  const pendingDeliveries = usePendingDeliveryNotices(noticeScope, 'main');
  useEffect(() => {
    if (guideError) { setMessage(guideError); consumeGuideError?.(''); }
  }, [guideError, consumeGuideError, setMessage]);
  const currentIssue = issue?.scope === noticeScope ? issue : undefined;
  const matchingNotice = currentIssue?.id ? pendingDeliveries.items.find(item => item.id === currentIssue.id) : currentIssue;
  const pendingDelivery = matchingNotice ?? pendingDeliveries.items[0];
  const showPending = !deliveryProgress.waiting && !!pendingDelivery && (!!matchingNotice || pendingDelivery.status === 'interrupted' || (!pendingDeliveries.problem && notices.current?.kind !== 'warning'));
  const showDeliveryProblem = !deliveryProgress.waiting && !showPending && !!pendingDeliveries.problem && notices.current?.kind !== 'warning';
  const showProgress = !!deliveryProgress.waiting;
  const activeNotice = showPending ? { message: pendingDelivery.message, kind: pendingDelivery.status === 'interrupted' ? 'warning' as const : 'error' as const, title: deliverySummary(pendingDelivery.message, pendingDelivery.status) } : showDeliveryProblem ? { message: pendingDeliveries.problem, kind: 'warning' as const, title: '请核对聊天窗口' } : showProgress ? undefined : notices.current;
  // 选择云文件时固定账号、库和分类，后续切换不能把附件保存到另一个目标。
  const [cloudTarget, setCloudTarget] = useState<{ epoch: number; server: string; userId: string; libraryId?: string; teamId: string; lifecycle?: number; categoryId: string; groupId: string } | null>(null);
  const cloudAvailable = !!teamStatus.companyFiles && !!teamStatus.user && !teamStatus.offline && !teamStatus.user.mustChangePassword && scopeCanEdit && (!teamId || teamStatus.teams.some(t => t.teamId === teamId && t.editable));
  const cloudContext = useRef({ teamStatus, teamId, library, privateLibrary, cloudAvailable }); cloudContext.current = { teamStatus, teamId, library, privateLibrary, cloudAvailable };
  const [settingsPreview, setSettingsPreview] = useState<ColorPreview | null>(null);
  const [menuPreview, setMenuPreview] = useState<string | null>(null);
  useEffect(() => {
    const off = listen<ColorPreview | null>('category-color-preview', e => setSettingsPreview(e.payload));
    return () => { void off.then(stop => stop()); };
  }, []);
  const menuTrigger = useRef<HTMLElement | null>(null);
  const history = useSearchHistory(privateLibrary.libraryId, setMessage);
  // 历史只在用户进入搜索区域后展示；窗口启动和后台记录刷新不能占用列表空间。
  const [historyActive, setHistoryActive] = useState(false); const [focusSearch, setFocusSearch] = useState(false);
  const [searchVersion, repeatSearch] = useState(0);
  const searchUsage = (): SearchUsage | undefined => privateLibrary.libraryId ? { query, libraryId: privateLibrary.libraryId } : undefined;
  const chooseHistory = (value: string) => { composing.current = false; setQuery(value); setResults([]); setSearchSource(null); setSearchIndex(0); setSearching(true); repeatSearch(v => v + 1); searchRef.current?.focus(); };
  const [shortcutPhrase, setShortcutPhrase] = useState<(Phrase & { shortcutEpoch?: number }) | null>(null);
  useEffect(() => {
    if (!menu) return;
    const panel = document.querySelector<HTMLElement>('.context-menu');
    const buttons = [...(panel?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])];
    const first = menu.returnLabel ? buttons.find(button => button.textContent === menu.returnLabel)
      : menu.categoryPage?.manage || menu.phrasePage ? panel?.querySelector<HTMLElement>('.category-menu-back') : !menu.primary && buttons[0];
    (menu.focusPanel ? panel : first || panel)?.focus();
  }, [menu]);
  useEffect(() => { setMenu(null); }, [teamStatus.sessionEpoch, teamStatus.server, teamStatus.user?.id, teamStatus.offline, teamStatus.companyFiles, teamStatus.user?.mustChangePassword, scopeCanEdit, cloudAvailable, teamId, privateLibrary.libraryId]);
  const [localBusy, setLocalBusy] = useState(false); const localBusyRef = useRef(false);
  const [nativeBusy, setNativeBusy] = useState(false); const nativeBusyRef = useRef(false);
  const busy = localBusy || nativeBusy;
  const settingsSave = useSettingsSave(privateLibrary.settings, privateLibrary.libraryId, privateLibrary.settingsRevision);
  const settings = settingsSave.settings;
  const doubleLine = showDoubleLine(settings);
  const searchSession = useRef<number | undefined>(undefined);
  const [temporarySearch, setTemporarySearch] = useState(false);
  const searchVisible = settings.showSearch || temporarySearch;
  const hasDockTarget = settings.dockWecom !== false || !!settings.dockDingTalk;
  const [materials, setMaterials] = useState(new Map<string, string>());
  useEffect(() => {
    setMaterials(new Map());
    let disposed = false;
    const off = listen<[string, string, number]>('material-status', ({ payload: [key, label, epoch] }) => {
      if (disposed || epoch !== teamStatus.sessionEpoch) return;
      setMaterials(previous => {
        const next = new Map(previous);
        if (label) next.set(key, label); else next.delete(key);
        return next;
      });
    });
    return () => { disposed = true; void off.then(stop => stop()); };
  }, [noticeScope]);
  const [leftSide, setLeftSide] = useState(false);
  const [targetStatus, setTargetStatus] = useState('');
  const followEnabled = hasDockTarget && settings.dock;
  const panelSide = followEnabled ? settings.dockSide : leftSide ? 'left' : 'right';
  const directionLabel = followEnabled ? (panelSide === 'left' ? '切换到右侧吸附' : '切换到左侧吸附') : (leftSide ? '移到屏幕右侧' : '移到屏幕左侧');
  const needsTarget = targetStatus === '请先点击输入框' || targetStatus === '目标已切换，请重新选择';
  const [operationRow, setOperationRow] = useState<{ key: string; scope: string; state: 'working' | DeliveryReport['status'] }>();
  useEffect(() => {
    if (!operationRow || operationRow.state === 'working') return;
    const duration = { submitted: 600, failed: 2000, interrupted: 3000 }[operationRow.state];
    const timer = setTimeout(() => setOperationRow(undefined), duration);
    return () => clearTimeout(timer);
  }, [operationRow]);
  libraryRef.current = { ...library, settings };
  useEffect(() => { const error = Object.values(settingsSave.errors).filter(Boolean).join(' '); if (error) setMessage(`设置保存失败：${error}`); }, [settingsSave.errors]);
  const [focusCommon, setFocusCommon] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const cancelPhraseClicks = useRef<() => void>(() => {});
  const categoryLayout = settings.categoryLayout ?? 'auto';
  const categorySide = categoryLayout === 'left' || categoryLayout === 'right' ? categoryLayout : undefined;
  const fixedFiles = kind === 'file' && categoryLayout === 'auto';
  const wrapCategories = !categorySide && (!fixedFiles || settings.fileCategoryHeight > 31);
  const categorySize = fixedFiles ? { height: settings.fileCategoryHeight }
    : categoryLayout === 'auto' ? { minHeight: `min(${settings.categoryHeight ?? 31}px, var(--category-limit, 200px))` } : undefined;
  const categoryBar = useRef<HTMLElement>(null);
  const dragEnabled = kind === 'phrase' && !teamId && !(historyActive && query.trim()) && !busy && !dialog;
  const drag = usePhraseDrag({
    library: privateLibrary, root, scope: JSON.stringify([noticeScope, teamId, root, kind]), enabled: dragEnabled,
    collapsed, container: mainRef, list: listRef, categoryBar, verticalCategories: !!categorySide, refresh, success: notices.success, error: setMessage,
    onStart: () => cancelPhraseClicks.current(),
  });
  const sorting = drag.dragging || drag.saving;
  const displayRoot = drag.previewRoot || root;
  useLayoutEffect(() => {
    const bar = categoryBar.current;
    if (!bar || drag.dragging) return;
    const reveal = () => bar.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    // 限行后切换分类时栏高通常不变，隐藏窗口也可能暂停观察回调。
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [kind, displayRoot, fileCategory, categoryLayout, drag.dragging]);
  const workspaceRef = useRef<HTMLDivElement>(null), floatingToolsRef = useRef<HTMLDivElement>(null);
  const showingResults = searchVisible && historyActive && !!query.trim();
  useLayoutEffect(() => {
    const area = workspaceRef.current, tools = floatingToolsRef.current;
    if (!area) return;
    const panel = area.querySelector<HTMLElement>('.search-panel');
    // 短语换行、窗口缩放和字号变化都会改变遮挡高度，滚动留白与浮层位置使用同一测量值。
    const measure = () => {
      // 顶部分类可滚动，先给两行话术、短语和搜索框留位。用配置计算，避免被裁切后的工具高度反过来挤占布局。
      if (!categorySide) {
        const commonSpace = settings.showCommon ? (settings.commonHeight < 70 ? 40 : 70) : 0;
        const toolSpace = commonSpace + (searchVisible ? 36 : 0) + (commonSpace && searchVisible ? 6 : 0);
        const rowSpace = doubleLine ? 2 * (2 * (settings.fontSize || 14) + 20) + 14 : 90;
        const heading = listRef.current?.querySelector<HTMLElement>('.group-heading');
        const reserve = Math.max(toolSpace + rowSpace + (heading?.offsetHeight || 0), searchVisible ? 196 : 0);
        const available = area.clientHeight - (area.querySelector('.scope-bar')?.clientHeight || 32) - reserve;
        area.style.setProperty('--category-limit', Math.max(31, Math.min(200, available)) + 'px');
      }
      area.style.setProperty('--floating-tools-height', `${tools?.offsetHeight || 0}px`);
      area.style.setProperty('--search-panel-height', `${panel?.offsetHeight || 0}px`);
    };
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(area);
    if (tools) {
      observer?.observe(tools);
      if (panel) observer?.observe(panel);
    }
    // 隐藏的 WebView 可能推迟 ResizeObserver，切换布局和窗口恢复时也要同步留白。
    window.addEventListener('resize', measure);
    document.addEventListener('visibilitychange', measure);
    measure();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      document.removeEventListener('visibilitychange', measure);
    };
  }, [settings.showCommon, searchVisible, settings.commonHeight, settings.fontSize, doubleLine, categoryLayout, historyActive, showingResults, kind, displayRoot, library.categories]);
  useEffect(() => { scopeMemory.current.clear(); }, [teamStatus.server, teamStatus.user?.id]);
  const previousPrivateLibrary = useRef(privateLibrary.libraryId);
  useEffect(() => { if (previousPrivateLibrary.current === privateLibrary.libraryId) return; previousPrivateLibrary.current = privateLibrary.libraryId; setSelected(''); setQuery(''); setResults([]); setSearchSource(null); setRoot(''); scopeMemory.current.clear(); void call('sync_sequence_map', { ids: [], loading: true, generation: ++sequenceGeneration.current }); }, [privateLibrary.libraryId]);
  function rememberScope() {
    scopeMemory.current.set(teamId, { root, collapsed: new Set(collapsed), scroll: listRef.current?.scrollTop || 0 });
  }
  function changeScope(id?: string) {
    if (id === undefined) {
      if (kind === 'phrase') return;
      id = teamId;
    }
    if (kind === 'phrase') rememberScope();
    void call('sync_sequence_map', { ids: [], loading: true, generation: ++sequenceGeneration.current });
    setSelected(''); setQuery(''); setResults([]); setSearchSource(null); setMenu(null);
    const remembered = scopeMemory.current.get(id); setRoot(remembered?.root || ''); setCollapsed(remembered?.collapsed || new Set());
    pendingScope.current = id; setTeamId(id);
  }
  function showScope(id: string) {
    if (kind === 'phrase' && id === teamId) { clearSearch(); return; }
    changeScope(id);
    setKind('phrase');
  }
  function showFiles() {
    if (kind === 'phrase') rememberScope();
    setKind('file');
    clearSearch();
  }
  const scopeNavigation = useRef(changeScope); scopeNavigation.current = changeScope;
  useEffect(() => {
    let disposed = false; let stop: (() => void) | undefined;
    void listen<{ teamId: string }>('team-scope-navigation', e => { setKind('phrase'); scopeNavigation.current(e.payload.teamId); }).then(fn => { if (disposed) fn(); else stop = fn; });
    return () => { disposed = true; stop?.(); };
  }, []);
  useEffect(() => { if (teamId && !teamStatus.teams.some(t => t.teamId === teamId)) changeScope(''); }, [teamStatus]);
  useEffect(() => {
    if (kind !== 'phrase' || pendingScope.current !== teamId || (teamId && !teamView)) return;
    pendingScope.current = null; const remembered = scopeMemory.current.get(teamId);
    setRoot(remembered && library.categories.some(c => c.id === remembered.root) ? remembered.root : library.categories.find(c => c.kind === 'phrase' && !c.parentId)?.id || '');
    setCollapsed(remembered?.collapsed || (privateLibrary.settings.expand ? new Set() : new Set(library.categories.filter(c => c.parentId).map(c => c.id))));
    requestAnimationFrame(() => { if (listRef.current) listRef.current.scrollTop = remembered?.scroll || 0; });
  }, [kind, teamId, teamView, library.categories]);
  const enterSubmit = useEnterSubmit();
  const roots = library.categories.filter(c => c.kind === 'phrase' && !c.parentId); const fileCats = library.categories.filter(c => c.kind === 'file');
  const currentGroups = library.categories.filter(c => c.kind === 'phrase' && c.parentId === root);
  const groupsExpanded = currentGroups.some(c => !collapsed.has(c.id));
  function toggleCurrentGroups() {
    setCollapsed(previous => {
      const next = new Set(previous);
      const collapse = currentGroups.some(c => !previous.has(c.id));
      currentGroups.forEach(c => { if (collapse) next.add(c.id); else next.delete(c.id); });
      return next;
    });
  }
  const hasCategory = kind === 'phrase' ? roots.some(c => c.id === root) : fileCats.some(c => c.id === fileCategory);
  useEffect(() => { setSelectedFiles([]); fileAnchor.current = ''; }, [kind, fileCategory]);
  useEffect(() => { setSelectedFiles(previous => previous.filter(id => library.files.some(f => f.id === id))); }, [library.files]);
  useEffect(() => { if (!roots.some(c => c.id === root)) setRoot(roots[0]?.id || ''); if (!fileCats.some(c => c.id === fileCategory)) setFileCategory(fileCats[0]?.id || ''); }, [library.categories]);
  useEffect(() => { setCollapsed(settings.expand ? new Set() : new Set(library.categories.filter(c => c.parentId).map(c => c.id))); }, [settings.expand]);
  const run = (action: () => unknown) => { try { Promise.resolve(action()).catch(e => setMessage(String(e))); } catch (e) { setMessage(String(e)); } };
  const clearSearch = () => { setQuery(''); setResults([]); setSearchIndex(0); setSearching(false); };
  function finishSearch(id = searchSession.current) {
    if (id === undefined || id !== searchSession.current) return;
    searchSession.current = undefined;
    setTemporarySearch(false);
    setHistoryActive(false);
    run(() => call('window_action', { action: 'finish-search', searchId: id }));
  }
  function changeSettings(key: MainSetting, value?: boolean) {
    void settingsSave.change({ [key]: value ?? !settings[key] });
  }
  useEffect(() => { if (!searchVisible) { clearSearch(); setHistoryActive(false); } }, [searchVisible]);
  useEffect(() => { if (focusSearch && searchVisible) { setHistoryActive(true); searchRef.current?.focus(); setFocusSearch(false); } }, [focusSearch, searchVisible]);
  useEffect(() => { const blur = () => setHistoryActive(false); window.addEventListener('blur', blur); return () => window.removeEventListener('blur', blur); }, []);
  useEffect(() => {
    if (focusCommon && settings.showCommon) {
      const selected = document.querySelector<HTMLElement>('.main-window [data-common][aria-selected="true"]');
      (selected || document.querySelector<HTMLElement>('.main-window [data-common],.main-window .add-common'))?.focus();
      setFocusCommon(false);
    }
  }, [focusCommon, settings.showCommon]);
  const deliver = useCallback(async (id: string, kind: string, mode: 'insert' | 'send', triggerKey?: number, usage?: SearchUsage, fixedTarget?: TargetContext | null) => {
    if (usage && (searchGuard.current.pending || searchGuard.current.query !== usage.query || searchGuard.current.scope !== searchScope || searchGuard.current.source !== searchStamp)) return false;
    // 已受理的点击按序等待本窗请求返回。原生解除忙碌的通知可能晚到，实际占用由 Rust 投递锁核对。
    if (localBusyRef.current || (nativeBusyRef.current && fixedTarget === undefined) || sorting) return false;
    const session = searchSession.current;
    localBusyRef.current = true; setLocalBusy(true); const scope = noticeScopeRef.current;
    setIssue(undefined); setOpenRequest(0);
    const visibleKey = fixedTarget === undefined && kind === 'phrase' && !id.startsWith('team:') && !id.startsWith('private:') && !id.startsWith('member:') ? results.find((hit): hit is SearchHit => hit.kind === 'phrase' && hit.id === id)?.privateKey || (libraryRef.current.phrases.find(p => p.id === id) ? contentKey(libraryRef.current.phrases.find(p => p.id === id)!) : id) : id;
    const current = { key: visibleKey, scope };
    setOperationRow({ ...current, state: 'working' });
    try {
      const click = fixedTarget === undefined ? deliveryClick() : undefined;
      const mainPhraseSend = kind === 'phrase' && mode === 'send';
      const target = fixedTarget !== undefined ? fixedTarget : click?.target ?? (mainPhraseSend ? null : await call<TargetContext | null>('get_target'));
      if (!target && (!mainPhraseSend || fixedTarget === null)) throw new Error('请先聚焦目标输入区，再返回闪语使用话术。');
      const report = await call<DeliveryReport>('deliver_content', { id: visibleKey, kind, mode, ...(target ? { target } : {}), ...(click ? { ticket: click.ticket } : {}), ...(triggerKey ? { triggerKey } : {}) });
      if (scope !== noticeScopeRef.current) return false;
      setOperationRow({ ...current, state: report.status });
      if (report.noticeStored) void pendingDeliveries.refresh();
      if (report.status !== 'submitted' && usage && session === searchSession.current) setHistoryActive(true);
      if (report.status === 'submitted') {
        setSelected('');
        if (kind === 'file') setSelectedFiles([]);
        if (settings.exitSearch) clearSearch();
        if (usage) void history.record(usage);
        if (session !== undefined) finishSearch(session);
        return true;
      }
      if (!report.noticeStored || report.noticeId) {
        setIssue({ scope, id: report.noticeId, status: report.status, message: report.error || '请检查目标输入区和已发送内容。' });
      }
    } catch (e) {
      if (scope === noticeScopeRef.current) {
        if (usage && session === searchSession.current) setHistoryActive(true);
        setOperationRow({ ...current, state: 'failed' });
        setIssue({ scope, status: 'failed', message: String(e).replace(/^Error: /, '') });
      }
    } finally {
      setOperationRow(row => row?.state === 'working' ? undefined : row);
      localBusyRef.current = false; setLocalBusy(false);
    }
    return false;
  }, [settings.exitSearch, results, history.record, searchScope, searchStamp, sorting]);
  const phraseClicks = usePhraseClicks({
    scope: JSON.stringify([searchScope, teamId, root, kind, !!(historyActive && query.trim()), !!dialog]),
    isVisible: id => !sorting && visible.some(item => item.phrase && contentKey(item.phrase) === id),
    deliver: (id, mode, target) => deliver(id, 'phrase', mode, undefined, undefined, target),
    error: setMessage,
  });
  cancelPhraseClicks.current = phraseClicks.cancel;
  useEffect(() => {
    let disposed = false; const unlisteners: (() => void)[] = [];
    const on = <T,>(name: string, fn: (payload: T) => void) => { void listen<T>(name, e => fn(e.payload)).then(un => disposed ? un() : unlisteners.push(un)); };
    const handleAction = (action: string) => {
      const session = /^search:(\d+)$/.exec(action);
      if (action !== 'settings') {
        searchSession.current = session ? Number(session[1]) : undefined;
        setTemporarySearch(!!session);
      }
      if (session || action === 'search') {
        setFocusSearch(true);
        if (!session && !libraryRef.current.settings.showSearch) void changeSettings('showSearch', true);
      }
      if (action === 'show') { clearSearch(); setHistoryActive(false); listRef.current?.focus(); }
      if (action === 'common') {
        clearSearch(); setHistoryActive(false); scopeNavigation.current(); setKind('phrase'); setFocusCommon(true);
        if (!libraryRef.current.settings.showCommon) void changeSettings('showCommon', true);
      }
      if (action === 'settings') run(() => openWindow('settings'));
    };
    on<string>('ui-action', handleAction);
    if (pendingAction?.current) handleAction(pendingAction.current);
    if (pendingAction) pendingAction.current = null;
    on<DeliveryReport>('shortcut-delivery', report => { if (report.noticeStored) void pendingDeliveries.refresh(); if (report.status === 'submitted') { if (libraryRef.current.settings.exitSearch) clearSearch(); } else if (!report.noticeStored && report.status === 'interrupted') notices.show(report.error || '请先检查目标输入区和已发送内容，已执行的内容不会自动重发。', 'warning', '已中断，请核对聊天窗口'); else if (!report.noticeStored) setMessage(report.error || '快捷键操作已停止'); });
    on<{ scope: string; kind: 'success' | 'warning' | 'error'; message: string; title?: string }>('common-delivery-feedback', notice => {
      if (notice.scope === noticeScopeRef.current) notices.show(notice.message, notice.kind, notice.title);
    });
    void listen<string>('search-history-focus', e => { if (e.payload === libraryRef.current.libraryId) { setQuery(''); setFocusSearch(true); } }).then(un => disposed ? un() : unlisteners.push(un));
    // Windows 切换前台窗口时 WebView 可能仍报告 DOM 有焦点，以原生窗口失焦补齐收起并清除话术选中态。
    void listen('tauri://blur', () => { setHistoryActive(false); setSelected(''); phraseClicks.blur(); }, { target: { kind: 'Window', label: 'main' } }).then(un => disposed ? un() : unlisteners.push(un));
    on<boolean>('standalone-layout', setLeftSide);
    // 切换会话只清除原行标记，保留这次失败原因，直到提示关闭或下一次明确投递。
    const clearRow = () => setOperationRow(row => row?.state === 'working' ? row : undefined);
    on<string>('delivery-target-status', status => { setTargetStatus(status); clearRow(); });
    on<void>('delivery-session-changed', () => { clearRow(); phraseClicks.sessionChanged(); });
    void call<string>('delivery_target_status').then(value => { if (!disposed) setTargetStatus(current => current || value); }).catch(() => {});
    on<string>('native-error', setMessage); on<boolean>('delivery-busy', value => { nativeBusyRef.current = value; setNativeBusy(value); });
    void call<string | null>('native_status').then(e => { if (e) setMessage(e); });
    return () => { disposed = true; unlisteners.forEach(un => un()); };
  }, []);
  useEffect(() => {
    if (!query.trim() || composing.current) { if (!query.trim()) setResults([]); return; }
    let active = true; setSearching(true); setSearchFailed(false);
    const timer = setTimeout(async () => {
      // 两路均为本地检索。首批话术和文件可先操作，追加资料不得重置用户刚移动的选择。
      const resources = canRead
        ? call<CloudSearchHit[]>('search_cloud_catalog', { sessionEpoch: teamStatus.sessionEpoch, query }).catch(e => {
          if (active) setMessage(String(e));
          return [];
        })
        : Promise.resolve([]);
      const publish = (found: ResultRow[]) => {
        const selected = searchSelection.current;
        // 同词刷新失去原项时保留未选中态，避免回车插入另一条话术。
        setSearchIndex(previous => selected ? found.findIndex(hit => searchHitKey(hit) === searchHitKey(selected)) : previous < 0 ? -1 : 0);
        setResults(found);
        setSearchSource({ query, scope: searchScope, source: searchStamp, valid: true });
        setSearching(false);
      };
      try {
        const local = orderSearchResults(await searchAll(query, privateLibrary, () => active));
        if (!active) return;
        const previous = searchSelection.current;
        const shown = local.length > 0 && (!previous || !isResource(previous));
        if (shown) publish(local);
        const extra = await resources;
        if (!active) return;
        if (!shown) publish([...local, ...(extra || [])]);
        else if (extra?.length) setResults([...local, ...extra]);
      } catch (e) {
        if (!active) return;
        setSearchSource(previous => previous ? { ...previous, valid: false } : null);
        setMessage(String(e));
        setSearching(false);
        setSearchFailed(true);
      }
    }, 40);
    return () => { active = false; clearTimeout(timer); };
  }, [query, searchScope, searchStamp, compositionVersion, searchVersion]);
  useEffect(() => { const close = (e: globalThis.MouseEvent) => { if (!(e.target as Element).closest('.context-menu,.display-options-trigger')) setMenu(null); }; const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && !composing.current && !document.querySelector('dialog[open]')) { if (document.querySelector('.context-menu')) { e.preventDefault(); setMenu(null); menuTrigger.current?.focus(); } else if (!e.repeat && !localBusyRef.current && !nativeBusyRef.current) {
      if (document.querySelector('.search-panel,.search-history')) {
        clearSearch(); setHistoryActive(false); listRef.current?.focus();
      } else { clearSearch(); finishSearch(); }
    } } }; const blur = () => setMenu(null); window.addEventListener('blur', blur); document.addEventListener('pointerdown', close); document.addEventListener('keydown', escape); return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape); window.removeEventListener('blur', blur); }; }, []);
  const popup = (items: MenuItem[], x: number, y: number, options: Pick<Menu, 'primary' | 'bottom' | 'search' | 'phrase' | 'colors' | 'focusPanel'> = {}) => {
    const { primary, bottom, search, phrase, colors, focusPanel } = options;
    menuTrigger.current = document.activeElement as HTMLElement;
    const height = items.reduce((n, item) => n + (item ? 32 : 7), colors ? 164 : 4);
    setMenu({ items, primary, phrase, bottom, search, colors, focusPanel, x: Math.max(2, Math.min(x, innerWidth - (colors ? 248 : primary || phrase ? 178 : 190))), y: Math.max(2, Math.min(y, innerHeight - height)) });
  };
  const newContent = () => { if (kind === 'phrase' && !writableCategory(root)) return; return openWindow(kind === 'phrase' ? 'editor' : 'file-editor', '', '', '', kind === 'phrase' ? root : fileCategory, '', kind === 'phrase' ? teamId : ''); };
  const chooseCategory = (c: Category) => c.kind === 'phrase' ? setRoot(c.parentId || c.id) : setFileCategory(c.id);
  const newPhrase = (c: Category) => { if (!writableCategory(c.id)) return; return openWindow('editor', '', '', '', c.parentId || c.id, c.parentId ? c.id : '', teamId); };
  /** 空白区域按标题的视口位置归属，折叠不改变边界；菜单打开时捕获分类，避免后续布局改变目标。 */
  function listMenu(e: MouseEvent<HTMLDivElement>) {
    if ((e.target as Element).closest('.content-row,.group-heading')) return;
    e.preventDefault(); e.currentTarget.focus();
    let groupId = '';
    if (kind === 'phrase') for (const heading of e.currentTarget.querySelectorAll<HTMLElement>('[data-group-id]')) {
      if (heading.getBoundingClientRect().top > e.clientY) break;
      groupId = heading.dataset.groupId || '';
    }
    popup(kind === 'phrase' ? [
      { label: '新增话术', editor: true, enabled: hasCategory && canEdit, action: () => openWindow('editor', '', '', '', root, groupId, teamId) },
      ...cloudItems(hasCategory ? root : '', groupId),
      { label: '新增二级分类', enabled: hasCategory && canEdit, action: () => categoryDialog(root, 'phrase') },
    ] : [{ label: '关联文件', enabled: hasCategory, action: () => openWindow('file-editor', '', '', '', fileCategory) }, { label: '刷新', action: refresh }], e.clientX, e.clientY);
  }
  function validCloudTarget(target: NonNullable<typeof cloudTarget>) {
    const current = cloudContext.current, status = current.teamStatus;
    return current.cloudAvailable && current.teamId === target.teamId && current.privateLibrary.libraryId === target.libraryId && status.server === target.server && status.user?.id === target.userId && (status.sessionEpoch || 0) === target.epoch
      && (!target.teamId || status.teams.some(t => t.teamId === target.teamId && t.editable && t.lifecycleVersion === target.lifecycle))
      && current.library.categories.some(c => c.kind === 'phrase' && !c.parentId && !c.readOnly && c.id === target.categoryId)
      && (!target.groupId || current.library.categories.some(c => c.kind === 'phrase' && c.parentId === target.categoryId && c.id === target.groupId));
  }
  function newCloudFile(categoryId: string, groupId = '') {
    const target = { epoch: teamStatus.sessionEpoch || 0, server: teamStatus.server, userId: teamStatus.user?.id || '', libraryId: privateLibrary.libraryId, teamId, lifecycle: teamStatus.teams.find(t => t.teamId === teamId)?.lifecycleVersion, categoryId, groupId };
    if (!validCloudTarget(target)) { setMessage('账号、分类或编辑权限已变化，请重新选择。'); return; }
    setCloudTarget(target);
  }
  const cloudItems = (categoryId: string, groupId = ''): MenuItem[] => teamStatus.companyFiles ? [{ label: '从云文件新建话术', enabled: cloudAvailable && writableCategory(categoryId), action: () => newCloudFile(categoryId, groupId) }] : [];
  useEffect(() => { if (cloudTarget && !validCloudTarget(cloudTarget)) { setCloudTarget(null); setMessage('账号、分类或编辑权限已变化，请重新选择云文件。'); } }, [cloudTarget, teamStatus, teamId, privateLibrary.libraryId, library.categories, cloudAvailable]);
  async function saveCategory(category: Category, colorSource?: 'auto' | 'manual') {
    if (teamId && category.kind === 'phrase') {
      await call('save_team_category', { teamId, expectedVersion: teamView!.team.version, expectedLifecycleVersion: teamView!.team.lifecycleVersion, category });
      return;
    }
    return call<string>('save_category', { category, colorSource });
  }
  function categoryDialog(parentId: string | null = null, categoryKind = kind) {
    if (categoryKind === 'phrase' && (!scopeCanEdit || (parentId && !writableCategory(parentId)))) return;
    setDialog({ title: parentId ? '新增二级分类' : '新增一级分类', fields: <label>分类名称<input name="name" type="text" maxLength={40} required autoFocus /></label>, onSubmit: async form => {
      const current = libraryRef.current;
      const name = String(form.get('name'));
      const background = parentId && current.settings.autoGroupColor ? nextGroupColor(current.categories.map(c => ({ ...c, background: displayedColor(c) })), parentId, current.settings.groupColorMode) : '';
      const id = await saveCategory({ id: '', name, kind: categoryKind, parentId, position: current.categories.length, background }, background ? 'auto' : undefined);
      if (id && !parentId) { if (categoryKind === 'phrase') setRoot(id); else setFileCategory(id); }
    } });
  }
  function startRename(c: Category) {
    if (!canRename(c)) return;
    setMenu(null);
    setRename({ id: c.id, scope: renameScope });
  }
  function renameInput(c: Category, edit: NonNullable<typeof rename>) {
    return <CategoryNameInput key={edit.id} name={c.name} error={setMessage}
      save={async name => {
        const latest = libraryRef.current.categories.find(item => item.id === c.id);
        if (renameScopeRef.current !== edit.scope || !latest || !canRename(latest)) throw new Error('分类或编辑权限已变化，请重新选择。');
        await saveCategory({ ...latest, name });
      }}
      close={restoreFocus => {
        setRename(current => current === edit ? undefined : current);
        if (restoreFocus) requestAnimationFrame(() => {
          if (renameScopeRef.current !== edit.scope) return;
          const category = Array.from(mainRef.current?.querySelectorAll<HTMLElement>('[data-category-id],[data-group-id]') || [])
            .find(element => (element.dataset.categoryId || element.dataset.groupId) === c.id);
          (category?.querySelector<HTMLElement>('.group-toggle') ?? category)?.focus();
        });
      }} />;
  }
  // 旧批次仅在本机按默认色绘制，改名和同步仍使用原始记录。共享与只读分类独立处理。
  function displayedColor(category: Category) {
    const local = !category.readOnly && (category.kind === 'file' || !teamId);
    return local && library.categoryColorSources?.[category.id] === 'default' ? '' : category.background;
  }
  // 预览仅覆盖绘制值，保存、重命名和自动配色均读取原始数据。
  function paintedColor(category: Category) {
    if (menuPreview && menu?.colors?.id === category.id) return menuPreview;
    const personal = !category.readOnly && (category.kind === 'file' || !teamId);
    const preview = personal && settingsPreview?.libraryId === privateLibrary.libraryId && settingsPreview?.kind === category.kind ? settingsPreview : null;
    if (preview?.id === category.id) return preview.color;
    const saved = displayedColor(category);
    if (saved || category.parentId || !personal) return saved;
    if (preview && !preview.id) return preview.color;
    return category.kind === 'file' ? settings.fileCategoryColor : settings.phraseCategoryColor;
  }
  function applyCategoryColor(category: Category, background: string) {
    setMenu(null);
    menuTrigger.current?.focus();
    run(async () => {
      const latest = libraryRef.current.categories.find(item => item.id === category.id);
      if (!latest || latest.readOnly || (latest.kind === 'phrase' && !writableCategory(latest.id))) throw new Error('分类或编辑权限已变化，请刷新后重试。');
      if (teamId && latest.kind === 'phrase' && latest.background === background) return;
      await saveCategory({ ...latest, background }, 'manual');
    });
  }
  async function deleteCategory(c: Category) {
    if (teamId && c.kind === 'phrase') { if (await confirm(`将「${c.name}」及其中的话术移入「${teamView?.team.name}」回收站？`, { title: '删除分类', kind: 'warning' })) await call('delete_team_content', { teamId, request: { expectedVersion: teamView!.team.version, expectedLifecycleVersion: teamView!.team.lifecycleVersion, kind: 'category', id: c.id } }); return; }
    if (c.kind === 'phrase') { await openWindow('delete-confirm', c.id, '', 'category'); return; }
    if (await confirm(`删除「${c.name}」及其中的文件关联记录？原文件会保留。`, { title: '删除分类', kind: 'warning' })) {
      await call('delete_category', { id: c.id }); await refresh();
    }
  }
  function keepCategoryPhrases(c: Category) {
    if (c.parentId) {
      run(async () => { if (await confirm(`删除「${c.name}」，其中的话术移至原一级分类，不保留此分组。`, { title: '删除但保留话术', kind: 'warning' })) { await call('delete_category', { id: c.id, keepPhrases: true }); await refresh(); } });
    } else {
      const targets = roots.filter(v => !v.readOnly && v.id !== c.id);
      setDialog({ title: '删除但保留话术', submit: '删除分类并保留话术', fields: <><p>删除「{c.name}」及二级分类，所有话术移至所选一级分类，不保留分组。</p><label>保留话术到<select name="target" required>{targets.map(v => <option key={v.id} value={v.id}>{categoryLabel(v, library.categories)}</option>)}</select></label></>, onSubmit: async f => { const targetId = String(f.get('target')); await call('delete_category', { id: c.id, keepPhrases: true, targetId }); setRoot(targetId); await refresh(); } });
    }
  }
  function transferCategory(c: Category, copy: boolean) {
    const targets = roots.filter(v => !v.readOnly && v.id !== (c.parentId || c.id));
    setDialog({ title: copy ? '复制到' : '移动到', fields: <><p>将「{c.name}」的话术和二级分组{copy ? '复制' : '移动'}到目标一级分类，同名二级分组合并到列表中第一组。{copy ? '复制的话术不保留快捷键。' : '完成后移除来源分类，保留话术快捷键。'}</p><label>目标一级分类<select name="target" required>{targets.map(v => <option key={v.id} value={v.id}>{categoryLabel(v, library.categories)}</option>)}</select></label></>, onSubmit: async f => { const targetId = String(f.get('target')); const count = await call<number>('move_copy_category', { id: c.id, targetId, copy }); if (!copy) setRoot(targetId); await refresh(); notices.success(`已${copy ? '复制' : '移动'}${count}条话术`); } });
  }
  function categoryMenu(c: Category, e: MouseEvent | ReactKeyboardEvent) {
    const trigger = e.currentTarget as HTMLElement;
    trigger.focus(); menuTrigger.current = trigger;
    const anchor = trigger.getBoundingClientRect();
    const { x, y } = 'clientX' in e && (e.clientX || e.clientY) ? { x: e.clientX, y: e.clientY } : { x: anchor.left, y: anchor.bottom };
    if (c.readOnly) { e.preventDefault(); e.stopPropagation(); chooseCategory(c); popup(readOnlyCategoryItems(c), x, y); return; }
    if (c.kind === 'phrase' && !c.parentId) { e.preventDefault(); e.stopPropagation(); chooseCategory(c); showPrimaryCategoryMenu(c, e, true); return; }
    e.preventDefault(); e.stopPropagation(); chooseCategory(c);
    if (c.parentId) setSelected('');
    if (teamId && c.kind === 'phrase') {
      popup([{ label: '新增话术', enabled: canEdit, action: () => newPhrase(c) }, ...cloudItems(c.parentId || c.id, c.id), { label: '新增同级分类', enabled: canEdit, action: () => categoryDialog(c.parentId, c.kind) }, { label: '重命名', enabled: canEdit, action: () => startRename(c) }, { label: '移入回收站', enabled: canEdit, action: () => deleteCategory(c) }], x, y, { primary: true, colors: canEdit ? c : undefined });
      return;
    }
    if (c.kind === 'file') { popup([
      { label: '关联文件', action: () => openWindow('file-editor', '', '', '', c.id) },
      { label: '新增分类', action: () => categoryDialog(null, 'file') },
      { label: '重命名', action: () => startRename(c) },
      { label: '删除', action: () => deleteCategory(c) },
      { label: '快速排序', enabled: fileCats.length > 1, action: () => openWindow('category-sort', '', '', 'file') },
    ], x, y, { primary: true, colors: c }); return; }
    const targets = roots.filter(v => !v.readOnly && v.id !== (c.parentId || c.id));
    const items: MenuItem[] = [
      { label: '新增话术', editor: true, action: () => newPhrase(c) },
      ...cloudItems(c.parentId || c.id, c.id),
      { label: '新增同级分类', action: () => categoryDialog(c.parentId, c.kind) },
      { label: '重命名', action: () => startRename(c) },
      { label: '删除', danger: true, action: () => deleteCategory(c) },
      { label: '删除但保留话术', action: () => keepCategoryPhrases(c) },
      { label: '复制到', enabled: targets.length > 0, action: () => transferCategory(c, true) },
      { label: '移动到', enabled: targets.length > 0, action: () => transferCategory(c, false) },
    ];
    popup(items, x, y, { primary: true, colors: c });
  }
  async function phraseMenu(p: Phrase, e: MouseEvent, isSearch = false) {
    e.preventDefault();
    const trigger = e.currentTarget as HTMLElement;
    trigger.focus();
    const { clientX, clientY } = e;
    setSelected(p.id);
    const usage = isSearch ? searchUsage() : undefined;
    const followed = p.contentRef?.source === 'member';
    const guard = { ...searchGuard.current };
    const sourceTeam = p.contentRef?.source === 'team' ? p.contentRef.teamId : '';
    let sourceView: TeamView | null = sourceTeam && sourceTeam === teamId ? teamView : null;
    if (sourceTeam && !sourceView) { try { sourceView = await call<TeamView>('get_team_view', { teamId: sourceTeam }); } catch (error) { setMessage(String(error)); return; } }
    if (searchGuard.current.scope !== guard.scope || (isSearch && (searchGuard.current.pending || searchGuard.current.query !== guard.query || searchGuard.current.source !== guard.source))) return;
    if (!trigger.isConnected || document.activeElement !== trigger) return;
    const canEdit = !followed && (!sourceTeam || (!!sourceView?.team.editable && !teamStatus.offline && !teamStatus.user?.mustChangePassword));
    const key = contentKey(p);
    const items: MenuItem[] = [
      { label: '添加到输入区', action: () => deliver(key, 'phrase', 'insert', undefined, usage) },
      { label: '直接发送', action: () => deliver(key, 'phrase', 'send', undefined, usage) },
      { label: '复制话术', action: () => copyPhrase(key) }, null,
    ];
    const page = (label: string, actions: MenuItem[]): MenuItem => ({
      label, nextPage: true,
      action: () => setMenu(current => current && { ...current, items: actions, phrasePage: { title: label, home: current.items }, returnLabel: undefined }),
    });
    if (followed) {
      items.push(
        { label: '自定义快捷键', action: () => setShortcutPhrase({ ...p, shortcutEpoch: teamStatus.sessionEpoch }) },
        { label: '下载全部素材', enabled: !!teamStatus.user && !teamStatus.offline, action: () => call('download_member_materials', { ids: [key], attachments: true }) },
      );
    } else {
      const newPhraseAt = (tab = '') => openWindow('editor', '', '', tab, p.rootId, p.groupId || '', sourceTeam);
      if (canEdit) items.push({ label: '编辑话术', editor: true, action: () => sourceTeam ? openWindow('editor', p.id, '', '', '', '', sourceTeam) : openWindow('editor', p.id) });
      if (!sourceTeam) items.push(page('话术设置', [
        { label: '标题背景色', action: () => setDialog({ title: '标题背景色', fields: <PhraseBackgroundField initial={p.background} />, onSubmit: async f => { await call('change_phrase_metadata', { key, background: String(f.get('background')) }); } }) },
        { label: '自定义快捷键', action: () => setShortcutPhrase(p) },
      ]));
      if (canEdit) {
        items.push(null, page('新建话术', [
          { label: '在当前分类新建', action: () => newPhraseAt() },
          ...(!sourceTeam ? [{ label: '在此条下方新建', action: () => openWindow('editor', '', p.id) }] : []),
          { label: '从本机文件新建', action: () => newPhraseAt('local-file') },
          ...(isSearch ? [] : cloudItems(p.rootId, p.groupId || '')),
        ]));
      }
      const organize: MenuItem[] = [];
      if (sourceTeam) {
        organize.push(
          { label: '下载全部素材', action: () => call('prepare_team_phrase', { id: p.id }) },
          { label: '复制到个人话术', action: async () => { if (await confirm(`将「${labelOf(p)}」及其图片、文件复制到个人库？副本之后独立维护。`, { title: '复制到个人话术' })) await call('copy_team_to_private', { id: p.id }); } },
        );
      } else {
        for (const copy of [false, true]) {
          organize.push({ label: copy ? '复制到分类…' : '移动到分类…', action: () => setDialog({ title: copy ? '复制话术' : '移动话术', fields: <CategoryPicker categories={privateLibrary.categories.filter(c => !c.readOnly)} rootId={p.rootId} groupId={p.groupId} />, onSubmit: async f => { await call('move_copy_phrase', { id: p.id, rootId: f.get('root'), groupId: f.get('group') || null, copy }); await refresh(); } }) });
        }
        if (!teamStatus.offline && !teamStatus.user?.mustChangePassword && teamStatus.teams.some(t => t.editable)) organize.push({ label: '复制到共享话术…', action: () => publishToTeam(p.id, 'phrase') });
        if (p.ready === false) organize.push({ label: '下载素材', enabled: !!teamStatus.user && !teamStatus.offline, action: async () => { await call('download_private_materials', { ids: [p.id], attachments: true }); notices.success('素材下载完成'); } });
      }
      items.push(page('整理话术', organize));
      if (canEdit) items.push(null, {
        label: '移入回收站', danger: true, action: async () => {
          if (!sourceTeam) return openWindow('delete-confirm', p.id, '', 'phrase');
          if (!sourceView || sourceView.phrases.find(item => item.contentRef?.id === p.contentRef?.id)?.contentRef?.revision !== p.contentRef?.revision) throw new Error('话术已更新，请重新搜索后操作。');
          if (await confirm(`将「${labelOf(p)}」移入「${sourceView.team.name}」的回收站？`, { title: '删除话术', kind: 'warning' })) {
            await call('delete_team_content', { teamId: sourceTeam, request: { expectedVersion: sourceView.team.version, expectedLifecycleVersion: sourceView.team.lifecycleVersion, kind: 'phrase', id: p.contentRef!.id } });
          }
        },
      });
    }
    popup(items, clientX, clientY, { search: isSearch, phrase: true });
  }
  async function copyPhrase(id: string) {
    await call('copy_phrase', { id });
    notices.success('已复制话术');
  }
  function publishToTeam(id: string, contentKind: 'phrase' | 'category') {
    const phrases = privateLibrary.phrases.filter(p => contentKind === 'phrase' ? p.id === id : p.rootId === id);
    setDialog({ title: '复制到共享话术', submit: '确认复制', fields: <><p>将{contentKind === 'phrase' ? `「${labelOf(phrases[0])}」` : `该一级分类的 ${phrases.length} 条话术`}连同图片、附件复制到目标共享话术，新建独立分类。成员将可以看到这些内容。</p><label>目标共享话术<select name="team" required>{teamStatus.teams.filter(t => t.editable).map(t => <option key={t.teamId} value={t.teamId}>{t.name}</option>)}</select></label><div className="publish-preview">{phrases.slice(0, 20).map(p => <p key={p.id}>{labelOf(p)} · 图片 {p.segments.flatMap(s => s.blocks).filter(b => b.kind === 'image').length} · 文件 {p.segments.flatMap(s => s.blocks).filter(b => b.kind === 'file').length}</p>)}</div></>, onSubmit: async f => { await call('publish_private_to_team', { teamId: String(f.get('team')), id, kind: contentKind }); notices.success('已复制到共享话术'); } });
  }
  /** 文件右键绑定点击时的主键集合；多选复制、移动与移除均由 Rust 事务处理。 */
  function fileMenu(f: LinkedFile, e: MouseEvent, isSearch = false) {
    e.preventDefault(); (e.currentTarget as HTMLElement).focus(); const ids = !query && selectedFiles.includes(f.id) ? selectedFiles : [f.id]; setSelectedFiles(ids); setSelected(f.id);
    const single = ids.length === 1; const targets = fileCats.filter(c => c.id !== f.categoryId);
    const usage = isSearch ? searchUsage() : undefined;
    popup([
      { label: '发到输入区（双击）', enabled: single && !busy && !f.missing, action: () => deliver(f.id, 'file', 'insert', undefined, usage) },
      { label: '直接发送', enabled: single && !busy && !f.missing, action: () => deliver(f.id, 'file', 'send', undefined, usage) },
      { label: '复制文件', enabled: !busy, action: async () => { await call('copy_linked_files', { ids }); notices.success(`已复制 ${ids.length} 个文件`); } }, null,
      { label: '新增', action: () => openWindow('file-editor', '', '', '', f.categoryId) },
      { label: '修改显示名', enabled: single, action: () => setDialog({ title: '修改显示名', fields: <><label>显示名<input type="text" name="name" defaultValue={f.name} maxLength={200} required autoFocus /></label><p>只修改列表显示名，源文件名称保持不变；云端名称也不会修改。</p></>, onSubmit: async form => { await call('rename_linked_file', { id: f.id, name: String(form.get('name')) }); } }) },
      ...(f.cloud && f.canRename ? [{ label: '重命名云文件', enabled: single, action: async () => {
        const epoch = teamStatus.sessionEpoch || 0, view = await call<CompanyView>('get_company_files', { sessionEpoch: epoch, recycled: false, query: '' });
        const file = view.files.find(item => item.assetId === f.cloud!.assetId); if (!file) throw new Error('云文件已不可用，请刷新。');
        setDialog(cloudRenameDialog(file, epoch, refresh));
      } }] : []),
      { label: '移除关联', action: async () => { if (await confirm(`确定移除${ids.length > 1 ? `选中的${ids.length}个文件` : `「${f.name}」`}的关联？源文件会保留。`, { title: '移除文件关联', kind: 'warning' })) await call('remove_linked_files', { ids }); } }, null,
      { label: '快速排序文件', enabled: library.files.filter(v => v.categoryId === f.categoryId).length > 1, action: () => openWindow('file-sort', '', '', '', f.categoryId) },
      { label: '移动到其它分类', enabled: targets.length > 0, action: () => setDialog({ title: '移动到其它分类', fields: <><p>移动{ids.length}条文件关联，源文件路径保持不变。</p><label>目标分类<select name="target" required>{targets.map(c => <option key={c.id} value={c.id}>{categoryLabel(c, library.categories)}</option>)}</select></label></>, onSubmit: async form => { const targetId = String(form.get('target')); await call('move_linked_files', { ids, categoryId: targetId }); setFileCategory(targetId); } }) },
      { label: '打开文件', enabled: single && !f.missing, action: () => call('open_linked_file', { id: f.id }) },
      { label: '打开文件位置', enabled: single, action: () => call('open_linked_file', { id: f.id, reveal: true }) },
      { label: '重新关联文件', enabled: single, action: () => openWindow('file-editor', f.id) },
      { label: '刷新文件关联状态', action: refresh }, null,
      { label: '如何批量操作？', action: () => setDialog({ title: '文件批量操作', submit: '知道了', fields: <><p>按住 Ctrl 单击可多选，Shift 单击可选择连续文件，Ctrl+A 选择当前分类全部文件。</p><p>右键可批量复制、移动分类或移除关联。发送、修改显示名和打开文件使用单项选择。</p><p>新增窗口可一次关联多个文件；快速排序支持 Ctrl 多选拖动，确定后保存。</p><p>所有关联管理操作均保留磁盘上的源文件。</p></>, onSubmit: async () => {} }) },
    ], e.clientX, e.clientY, { search: isSearch });
  }
  function selectFile(f: LinkedFile, e: MouseEvent) {
    const siblings = library.files.filter(v => v.categoryId === f.categoryId).map(v => v.id);
    if (e.shiftKey && siblings.includes(fileAnchor.current)) { const a = siblings.indexOf(fileAnchor.current), b = siblings.indexOf(f.id); setSelectedFiles(siblings.slice(Math.min(a, b), Math.max(a, b) + 1)); }
    else if (e.ctrlKey || e.metaKey) { setSelectedFiles(previous => previous.includes(f.id) ? previous.filter(id => id !== f.id) : [...previous, f.id]); fileAnchor.current = f.id; }
    else { setSelectedFiles([f.id]); fileAnchor.current = f.id; }
    setSelected(f.id);
  }
  const readOnlyCategoryItems = (c: Category): MenuItem[] => [
    { label: `来自${c.sourceLabel} · 分类只读`, enabled: false, action: () => {} },
    { label: '成员话术', action: () => openWindow('settings', '', '', '账号') },
    { label: '新增本人一级分类', action: () => categoryDialog(null, 'phrase') },
  ];
  function showPrimaryCategoryMenu(c: Category | undefined, e: MouseEvent | ReactKeyboardEvent, manage = false) {
    const trigger = e.currentTarget as HTMLElement;
    trigger.focus();
    const anchor = trigger.getBoundingClientRect();
    const atPointer = manage && 'clientX' in e && (e.clientX || e.clientY);
    const x = atPointer ? e.clientX : anchor.left, y = atPointer ? e.clientY : anchor.bottom;
    if (c?.readOnly) { popup(readOnlyCategoryItems(c), x, y); return; }
    const editable = !!c && writableCategory(c.id);
    const transfer = roots.filter(category => !category.readOnly).length > 1;
    const home: MenuItem[] = [
      { label: '新增话术', editor: true, enabled: editable, action: () => c && newPhrase(c) },
      ...cloudItems(c?.id || ''),
      { label: '新增二级分类', enabled: editable, action: () => c && categoryDialog(c.id, 'phrase') },
      { label: '管理当前分类', nextPage: true, enabled: !!c || !!teamId, action: () => switchCategoryPage(true) },
    ];
    const actions: MenuItem[] = [
      { label: '重命名', enabled: editable, action: () => c && startRename(c) },
      ...(teamId ? [
        { label: '回收站', enabled: scopeCanEdit, action: () => openWindow('recycle-bin', '', '', '', '', '', teamId) },
        { label: '导入数据', enabled: scopeCanEdit, action: () => openWindow('settings', '', '', '导入数据', '', '', teamId) },
      ] : [
        { label: '复制到…', enabled: editable && transfer, action: () => c && transferCategory(c, true) },
        { label: '移动到…', enabled: editable && transfer, action: () => c && transferCategory(c, false) },
        { label: '复制到共享话术', enabled: editable && !teamStatus.offline && !teamStatus.user?.mustChangePassword && teamStatus.teams.some(t => t.editable), action: () => c && publishToTeam(c.id, 'category') },
      ]),
      { label: c ? '导出本分类话术' : '导出数据', enabled: !!c || !!teamId, action: () => openWindow('settings', '', '', '导出数据', c?.id || '', '', teamId) },
      null,
      { label: '移入回收站', enabled: editable, danger: true, action: () => c && deleteCategory(c) },
    ];
    // 两页共用一个锚点，预留管理页的高度，窄窗切页时不会跳位或盖到窗口外。
    const height = actions.reduce((sum, item) => sum + (item ? 32 : 7), editable ? 196 : 36);
    menuTrigger.current = trigger;
    setMenu({ x: Math.max(2, Math.min(x, innerWidth - (editable && c ? 248 : 178))), y: Math.max(2, Math.min(y, innerHeight - height)), primary: true, items: manage ? actions : home, colors: editable ? c : undefined,
      categoryPage: { title: c ? categoryLabel(c, library.categories) : '共享话术', manage, home, actions } });
  }
  function switchCategoryPage(manage: boolean) {
    setMenu(current => {
      const page = current?.categoryPage;
      return current && page ? { ...current, items: manage ? page.actions : page.home, categoryPage: { ...page, manage } } : current;
    });
  }
  function backFromMenuPage() {
    if (!menu?.phrasePage) { switchCategoryPage(false); return; }
    const { title, home } = menu.phrasePage;
    setMenu({ ...menu, items: home, phrasePage: undefined, returnLabel: title });
  }
  const topCategoryMenu = (e: MouseEvent) => showPrimaryCategoryMenu(roots.find(v => v.id === root), e);
  const displayOptionsOpen = !!menu?.items[0]?.setting;
  function displayOptions(e: MouseEvent) {
    if (displayOptionsOpen) { setMenu(null); return; }
    const trigger = e.currentTarget as HTMLElement;
    trigger.focus();
    const anchor = trigger.getBoundingClientRect();
    popup([
      { label: '常用短语', setting: 'showCommon' },
      { label: '搜索框', setting: 'showSearch' },
    ], anchor.left, anchor.top, { bottom: innerHeight - anchor.top + 4, focusPanel: e.detail > 0 });
  }
  function dockMenu(e: MouseEvent) {
    e.preventDefault();
    const button = e.currentTarget as HTMLElement;
    button.focus();
    const box = button.getBoundingClientRect();
    const option = (label: string, dock: boolean, dockCommon: boolean): MenuItem => ({
      label, checked: settings.dock === dock && settings.dockCommon === dockCommon,
      enabled: !settingsSave.busy('dock', 'dockCommon'),
      action: () => settingsSave.change({ dock, dockCommon }),
    });
    popup([option('侧栏和底栏吸附', true, true), option('仅侧栏吸附', true, false),
      option('仅底栏吸附', false, true), option('完全独立', false, false)], box.left, box.bottom + 4);
  }
  function mainMenu(e: MouseEvent) {
    if (e.currentTarget instanceof HTMLElement) e.currentTarget.focus();
    const anchor = e.currentTarget.getBoundingClientRect();
    popup([
      { label: '设置', action: () => openWindow('settings', '', '', '常用设置', kind === 'phrase' ? root : fileCategory, '', kind === 'phrase' ? teamId : '') },
      ...((teamStatus.companyFiles || teamStatus.cloudCommands) ? [{ label: '闪云中心', enabled: !!teamStatus.user && !teamStatus.user.mustChangePassword, action: () => openWindow('company-files') }] : []),
      { label: '回收站', action: () => openWindow('recycle-bin', '', '', '', '', '', teamId) },
      { label: '使用指引', action: () => openWindow('usage-guide') },
    ], anchor.left, anchor.top, { bottom: innerHeight - anchor.top + 4, focusPanel: e.detail > 0 });
  }
  const categoriesById = useMemo(() => new Map(library.categories.map(category => [category.id, category])), [library.categories]);
  const row = (p: Phrase | null, f: LinkedFile | null, index: number, isSearch = false, hit?: SearchHit) => {
    const id = (p?.id || f?.id)!;
    const deliveryKey = p ? hit ? searchDeliveryKey(hit) : contentKey(p) : id;
    const ordinaryPhrase = !!p && !isSearch;
    // 忙碌时暂停手势，行的整理能力和原生按钮几何仍然稳定，避免上一轮刷新冲掉下一次点击。
    const canReorder = !isSearch && !!p && !teamId && p.contentRef?.source !== 'member' && writableCategory(p.groupId || p.rootId);
    const reorder = canReorder && p && dragEnabled
      ? { drop: drag.mark('phrase', id), picked: drag.selected.includes(id), press: (e: React.PointerEvent<HTMLDivElement>) => { if (e.button === 0) setSelected(''); drag.press('phrase', id, e); }, key: (e: React.KeyboardEvent<HTMLButtonElement>) => drag.key('phrase', id, e), clear: drag.clearSelection } : undefined;
    const primary = p && categoriesById.get(p.rootId);
    const specialSource = hit?.sourceLabel ?? (p?.contentRef?.source === 'team' ? teamView?.team.name : primary?.sourceLabel);
    const path = p && (specialSource || p.contentRef?.source === 'member')
      ? [specialSource, primary?.name, p.groupId && categoriesById.get(p.groupId)?.name].filter(Boolean).join(' / ') : undefined;
    return <PhraseRow onInspect={() => setOpenRequest(value => value + 1)} canReorder={canReorder} previewSource={hit?.previewSource || path} material={materials.get(f?.cloud?.assetId || deliveryKey)} source={hit?.sourceLabel} snippet={hit?.snippet} action={operationRow?.scope === noticeScope && operationRow.key === deliveryKey ? operationRow.state : undefined} key={hit ? searchHitKey(hit) : id} deliveryKey={sorting ? undefined : deliveryKey} onCopy={needsTarget && p ? () => run(() => copyPhrase(deliveryKey)) : undefined} sendDirection={panelSide === 'left' ? 'right' : 'left'} phrase={p || undefined} file={f || undefined} index={index} settings={settings} selected={isSearch ? index === searchIndex : f ? selectedFiles.includes(id) : selected === id || phraseClicks.highlighted.includes(deliveryKey)} query={isSearch ? [query, hit?.matched].filter(Boolean).join(' ') : undefined} busy={busy || sorting || (isSearch && searchPending)} reorder={reorder}
      onPhraseClick={ordinaryPhrase ? detail => { setSelected(''); phraseClicks.press(deliveryKey, detail, p?.ready === false); } : undefined}
      onSelect={e => { if (f && !isSearch) selectFile(f, e); else setSelected(id); if (isSearch) setSearchIndex(index); }} onDeliver={(mode, triggerKey) => { if (isSearch && searchGuard.current.pending) return; if (ordinaryPhrase) phraseClicks.cancel(); void deliver(deliveryKey, f ? 'file' : 'phrase', mode, triggerKey, isSearch ? searchUsage() : undefined); }} onContext={e => { if (isSearch && searchPending) { e.preventDefault(); return; } p ? phraseMenu(p, e, isSearch) : fileMenu(f!, e, isSearch); }} />;
  };
  // 一次按二级分类归组。键盘、序号和素材预取使用完整顺序，滚动只更新行组件。
  const { visible, groups } = useMemo(() => {
    const visible: { id: string; kind: 'phrase' | 'file'; phrase: Phrase | null; file: LinkedFile | null }[] = [];
    const groups: { category?: Category; offset: number; count: number }[] = [];
    if (kind === 'file') {
      for (const file of library.files) if (file.categoryId === fileCategory) visible.push({ id: file.id, kind, phrase: null, file });
      groups.push({ offset: 0, count: visible.length });
    } else {
      const byGroup = new Map<string, Phrase[]>();
      for (const phrase of drag.sortingGroups ? [] : library.phrases) {
        if (phrase.rootId !== displayRoot) continue;
        const id = phrase.groupId || '';
        if (!byGroup.has(id)) byGroup.set(id, []);
        byGroup.get(id)!.push(phrase);
      }
      for (const category of [undefined, ...library.categories.filter(c => c.parentId === displayRoot)]) {
        const all = byGroup.get(category?.id || '') || [];
        const items = category && collapsed.has(category.id) ? [] : all;
        groups.push({ category, offset: visible.length, count: items.length });
        for (const phrase of items) visible.push({ id: phrase.id, kind, phrase, file: null });
      }
    }
    return { visible, groups };
  }, [kind, library, displayRoot, fileCategory, collapsed, drag.sortingGroups]);
  const content: ReactNode[] = [];
  for (const { category: c, offset, count } of groups) {
    const group: ReactNode[] = [];
    if (c) {
      const isCollapsed = drag.sortingGroups || collapsed.has(c.id);
      const reorder = dragEnabled && writableCategory(c.id);
      const editing = renaming?.id === c.id ? renaming : undefined;
      const background = paintedColor(c);
      const toggle = () => {
        setSelected('');
        setCollapsed(previous => { const next = new Set(previous); if (next.has(c.id)) next.delete(c.id); else next.add(c.id); return next; });
      };
      group.push(<div className={`group-heading${isCollapsed ? ' collapsed' : ''}`} style={categoryStyle(background)} key={c.id} data-group-id={c.id} data-default-color={!background ? '' : undefined} data-category-editing={editing ? '' : undefined} data-drag-group={reorder && !editing ? c.id : undefined} data-drop={drag.mark('group', c.id)} tabIndex={-1} onContextMenu={e => { if (!(e.target as Element).closest('input')) categoryMenu(c, e); }}
        onPointerDown={reorder && !editing ? e => { if (!(e.target as Element).closest('.group-edit')) drag.press('group', c.id, e); } : undefined}>
        {editing ? <div className="group-toggle"><span className="group-arrow"><Icon name="down" /></span>{renameInput(c, editing)}</div>
          : <Button variant="ghost" className="group-toggle" aria-expanded={!isCollapsed} onClick={toggle} onKeyDown={e => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) categoryMenu(c, e); }}><span className="group-arrow"><Icon name="down" /></span><span className="group-name" title={c.name}>{c.name}</span></Button>}
        {reorder && <IconButton aria-label={`拖动分组 ${c.name}`} title="点击展开或折叠，按住拖动（Alt+↑/↓ 排序）" className="reorder-grip group-grip" onKeyDown={e => drag.key('group', c.id, e)} onClick={toggle}><Icon name="grip" /></IconButton>}
        {writableCategory(c.id) && <IconButton className="group-edit" aria-label={`编辑分类 ${c.name}`} onClick={() => startRename(c)}><Icon name="pencil" /></IconButton>}
      </div>);
    }
    if (count) group.push(<WindowedRows key={`rows:${c?.id || ''}`} offset={offset} count={count} total={visible.length}
      renderRow={i => row(visible[i].phrase, visible[i].file, i)} />);
    if (c) content.push(<div key={c.id} className="phrase-group" data-drop-group={dragEnabled && writableCategory(c.id) ? c.id : undefined}>{group}</div>);
    else content.push(...group);
  }
  const sequenceIds = JSON.stringify(sorting ? [] : searchVisible && historyActive && query.trim()
    ? results.slice(0, 10).map(hit => hit.kind === 'phrase' ? searchDeliveryKey(hit) : null)
    : visible.slice(0, 10).map(item => item.phrase ? contentKey(item.phrase) : null));
  const sequenceLoading = sorting || !!(teamId && !teamView) || pendingScope.current !== null || !!(searchVisible && historyActive && query.trim() && searchPending);
  useEffect(() => { void call('sync_sequence_map', { ids: JSON.parse(sequenceIds), loading: sequenceLoading, generation: ++sequenceGeneration.current }).catch(e => setMessage(String(e))); }, [sequenceIds, sequenceLoading]);
  function focusRow(event: React.FocusEvent<HTMLDivElement>) {
    // 鼠标选择由点击和拖动逻辑处理，避免在 Ctrl／Shift 单击前修改多选锚点。
    if (sorting || !event.target.matches(':focus-visible')) return;
    const row = event.target.closest<HTMLElement>('[data-row-index]');
    if (!row) return;
    const index = Number(row.dataset.rowIndex);
    if (event.currentTarget.id === 'search-results') {
      if (!searchPending) setSearchIndex(index);
      return;
    }
    const item = visible[index];
    if (!item) return;
    setSelected(item.id);
    if (item.file && selectedFiles.length < 2) setSelectedFiles([item.id]);
  }
  const openingResource = useRef(false);
  async function showResource(hit: CloudSearchHit) {
    if (openingResource.current || searchGuard.current.pending || !teamStatus.sessionEpoch) return;
    openingResource.current = true;
    const session = searchSession.current;
    try {
      await openCloudResult(hit.kind, hit.id, hit.teamId, teamStatus.sessionEpoch);
      if (session !== undefined) finishSearch(session);
    } catch (e) { setMessage(String(e)); }
    finally { openingResource.current = false; }
  }
  function listKey(event: React.KeyboardEvent<HTMLDivElement>) {
    if (sorting || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || (event.target as Element).closest('.row-send,.group-toggle,.group-edit,.reorder-grip')) return;
    if (kind === 'file' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); setSelectedFiles(visible.map(item => item.id)); return; }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); const categories = kind === 'phrase' ? roots : fileCats; const current = categories.findIndex(c => c.id === (kind === 'phrase' ? root : fileCategory)); const next = categories[Math.max(0, Math.min(categories.length - 1, current + (event.key === 'ArrowRight' ? 1 : -1)))];
      if (next) { chooseCategory(next); setSelected(''); setSelectedFiles([]); listRef.current?.focus(); } return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); const current = visible.findIndex(item => item.id === selected); const nextIndex = Math.max(0, Math.min(visible.length - 1, current < 0 ? event.key === 'ArrowDown' ? 0 : visible.length - 1 : current + (event.key === 'ArrowDown' ? 1 : -1)));
      const next = visible[nextIndex];
      if (next) { setSelected(next.id); if (kind === 'file') setSelectedFiles([next.id]); listRef.current?.focus(); requestAnimationFrame(() => revealSelectedRow(listRef.current, nextIndex)); }
    }
    if (event.key === 'Enter' && enterSubmit()) { event.preventDefault(); const item = visible.find(item => item.id === selected) || visible[0]; if (item) { phraseClicks.cancel(); void deliver(item.id, item.kind, 'insert', 13); } }
  }
  return <section ref={mainRef} className={`client-window main-window${drag.dragging ? ' dragging-order' : ''}`} data-dock-side={panelSide} onFocusCapture={e => {
    setHistoryActive(!!e.target.closest(searchInteractionSelector));
    setSearchSendFocused(e.target.matches('#search-results .row-send'));
  }} onBlurCapture={e => {
    if (e.relatedTarget && !(e.relatedTarget as Element).closest(searchInteractionSelector)) setHistoryActive(false);
  }} onPointerDownCapture={e => setHistoryActive(!!(e.target as Element).closest(searchInteractionSelector))} onClickCapture={e => {
    const target = e.target as Element;
    const picking = (e.ctrlKey || e.shiftKey || e.metaKey) && target.closest('[data-drag-phrase]');
    if (!picking && !target.closest('.reorder-grip,.context-menu,dialog')) drag.clearSelection();
    if (picking || e.altKey || !target.closest('[data-phrase-click]') || target.closest('.row-send')) phraseClicks.cancel();
    if (!target.closest('.content-row,.context-menu,dialog')) setSelected('');
  }} onContextMenuCapture={phraseClicks.cancel} onContextMenu={e => { if (!(e.target as Element).closest('input,textarea')) e.preventDefault(); }}>
    <header className="main-titlebar"><img className="app-symbol" src="/quickphrase.png" alt="" draggable={false} data-tauri-drag-region /><UpdateBadge allowPrompt={!busy && !dialog && !shortcutPhrase && !cloudTarget && !menu} /><span className="titlebar-spacer" data-tauri-drag-region /><div className="titlebar-actions">
      <IconButton className="dock-side-toggle" aria-label={directionLabel} title={directionLabel}
        disabled={settingsSave.busy('dockSide', 'dock')} aria-busy={settingsSave.busy('dockSide')}
        onClick={() => followEnabled ? void settingsSave.change({ dockSide: panelSide === 'left' ? 'right' : 'left' })
          : run(() => call('window_action', { action: leftSide ? 'move-right' : 'move-left' }))}>
        <Icon name={panelSide === 'left' ? 'dock-switch-right' : 'dock-switch-left'} />
      </IconButton>
      <IconButton aria-label="吸附" aria-haspopup="menu" onContextMenu={dockMenu} title={!hasDockTarget ? '已暂停吸附，请在吸附设置中勾选软件' : settings.dock ? '关闭吸附 · ' + (targetStatus || '等待聊天窗口') : '开启聊天窗口吸附 · 右键选择吸附方式'} aria-pressed={hasDockTarget && settings.dock} disabled={!hasDockTarget || settingsSave.busy('dock')} aria-busy={settingsSave.busy('dock')} onClick={() => changeSettings('dock')}><Icon name={settings.dockSide === 'left' ? 'dock-left' : 'dock'} /></IconButton><IconButton aria-label="置顶" title={settings.pinned ? '取消置顶' : '置顶'} aria-pressed={settings.pinned} disabled={settingsSave.busy('pinned')} aria-busy={settingsSave.busy('pinned')} onClick={() => changeSettings('pinned')}><Icon name="pin" /></IconButton><IconButton aria-label="最小化" title="最小化" onClick={() => run(() => call('window_action', { action: 'minimize' }))}><Icon name="minus" /></IconButton></div></header>
    <div ref={workspaceRef} className="main-search-content" data-category-layout={categoryLayout}>
    <div className="scope-bar">
      <MainScopeTabs order={mainTabOrder(settings)} onChange={async order => {
        if (!await settingsSave.change({ mainTabOrder: order })) setMessage('入口排序保存失败，请重试。');
      }} tabs={{
        personal: <Button variant="ghost" className={`scope-name${kind === 'phrase' && !teamId ? ' active' : ''}`} aria-pressed={kind === 'phrase' && !teamId} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" onClick={() => showScope('')}>个人话术</Button>,
        file: <Button variant="ghost" className={`scope-name${kind === 'file' ? ' active' : ''}`} aria-pressed={kind === 'file'} aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" onClick={showFiles}>文件</Button>,
        shared: <TeamSelector status={teamStatus} teamId={teamId} active={kind === 'phrase' && !!teamId} onChange={showScope} onError={setMessage} />,
      }} />
      {kind === 'phrase' && <div className="scope-actions"><IconButton size="compact" className="toggle-groups" aria-label={groupsExpanded ? '全部折叠' : '全部展开'} title={groupsExpanded ? '折叠当前一级分类下的全部二级分类' : '展开当前一级分类下的全部二级分类'} aria-expanded={groupsExpanded} disabled={!currentGroups.length || !!(teamId && !teamView)} onClick={toggleCurrentGroups}><Icon name={groupsExpanded ? 'collapse-all' : 'expand-all'} /></IconButton><IconButton id="top-menu" aria-label="一级分类菜单" onClick={topCategoryMenu}><Icon name="menu" /></IconButton></div>}
    </div>
    <div className="category-wrap">
    <nav key={kind} id="main-categories" ref={categoryBar} aria-label="一级分类"
      className={`category-tabs${kind === 'file' ? ' files-tabs' : ''}${wrapCategories ? ' wrapping' : ''}${wrapCategories && !fixedFiles ? ' auto-wrapping' : ''}`}
      style={categorySize}>
      {(kind === 'phrase' ? roots : fileCats).map(c => {
        const background = paintedColor(c);
        const active = (kind === 'phrase' ? displayRoot : fileCategory) === c.id;
        const editing = renaming?.id === c.id ? renaming : undefined;
        const reorder = dragEnabled && !c.readOnly;
        if (editing) return <span key={c.id} className={`category-rename-tab${active ? ' active' : ''}`} data-category-editing="">
          <Button variant="ghost" tabIndex={-1} aria-hidden="true">{c.name}</Button>{renameInput(c, editing)}
        </span>;
        const tab = {
          variant: 'ghost' as const, className: active ? 'active' : '', style: categoryStyle(background),
          'aria-current': active || undefined, 'data-category-id': c.id, 'data-default-color': !background ? '' : undefined,
          onClick: () => chooseCategory(c), onContextMenu: (e: MouseEvent) => categoryMenu(c, e),
          onKeyDown: (e: ReactKeyboardEvent<HTMLButtonElement>) => {
            if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) categoryMenu(c, e);
            else if (reorder) drag.key('root', c.id, e);
          },
        };
        if (c.readOnly) return <MemberCategoryButton key={c.id} {...tab} category={c} side={categorySide} />;
        return <Button key={c.id} {...tab} title={categoryLabel(c, library.categories)}
          data-drag-root={reorder ? c.id : undefined} data-drop={reorder ? drag.mark('root', c.id) : undefined}
          onPointerDown={reorder ? e => drag.press('root', c.id, e) : undefined}>{c.name}</Button>;
      })}
      {awaitingTeam ? <CategorySkeleton phase={teamPhase} /> : <IconButton className="add-category" aria-label="新增一级分类" disabled={kind === 'phrase' && !scopeCanEdit} onClick={() => categoryDialog()}><Icon name="plus" /></IconButton>}
    </nav>
    {categorySide && <CategorySplitter key={categorySide} side={categorySide} value={settings.categorySidebarWidth}
      save={width => void settingsSave.change({ categorySidebarWidth: width })} />}
    </div>
    <div className={`list-area${searchVisible || settings.showCommon ? ' floating-tools-enabled' : ''}`}>
    {drag.draggingPhrases && displayRoot && <div className="ungrouped-drop-target" data-drop-ungrouped={displayRoot} data-drop={drag.mark('root', displayRoot)}><Icon name="folder" />未分组</div>}
    <div ref={listRef} tabIndex={awaitingTeam ? -1 : 0} className="content-list" data-double-line={kind === 'phrase' && doubleLine || undefined} role={awaitingTeam ? undefined : 'listbox'} aria-label={kind === 'phrase' ? '话术列表' : '文件列表'} aria-multiselectable={awaitingTeam ? undefined : kind === 'file' || dragEnabled} onFocus={focusRow} onKeyDown={awaitingTeam ? undefined : listKey} onContextMenu={awaitingTeam ? undefined : listMenu}>
      {awaitingTeam ? teamError
        ? <LoadingError message={teamError} retry={() => setTeamRetry(value => value + 1)} />
        : <PhraseSkeleton phase={teamPhase} label="正在加载共享话术…" />
        : content.length ? content : <div className="empty-state">
          <img className="empty-illustration" src={`/illustrations/${kind === 'phrase' ? 'phrase' : 'files'}-empty.png`} width="96" height="96" alt="" draggable={false} />
          <span>{!hasCategory ? '还没有一级分类' : kind === 'phrase' ? '这个分类还没有话术' : '还没有关联文件'}</span>
          <Button variant="ghost" disabled={kind === 'phrase' && !canEdit} onPointerEnter={e => { if (kind === 'phrase' && hasCategory && canEdit) warmWindow('editor', e.currentTarget); }} onClick={() => hasCategory ? run(newContent) : categoryDialog()}>{!hasCategory ? '新增一级分类' : kind === 'phrase' ? '新增话术' : '新增关联文件'}</Button>
        </div>}
    </div>
    {searchVisible && historyActive && <div className="search-backdrop" aria-hidden="true" />}
    {showingResults && <section className="search-panel" aria-label="搜索结果"><header><span>搜索结果{!searchPending && !searchFailed && <small className="search-result-count">{results.length}</small>}</span><IconButton aria-label="关闭搜索" onClick={clearSearch}><Icon name="close" /></IconButton></header><div id="search-results" onFocus={focusRow} role="listbox" aria-label="搜索结果" aria-busy={searchPending && !searchFailed}>{results.length ? <SearchResults doubleLine={doubleLine} selectedIndex={searchIndex} results={results} renderRow={(hit, i) => isResource(hit)
        ? <Button key={searchHitKey(hit)} variant="ghost" className={`content-row search-resource${i === searchIndex ? ' selected' : ''}`} role="option" aria-selected={i === searchIndex} id={'search-option-' + i} data-row-index={i} disabled={searchPending} onClick={event => { if (event.detail < 2) void showResource(hit); }}>
          <span className="row-title"><Highlight text={hit.title} query={query} /></span><span className="row-source">{hit.source}</span>
        </Button>
        : row(hit.phrase, hit.file, i, true, hit)} /> : <div className="no-results">{searchFailed ? '搜索失败，请重新输入关键词' : searchPending ? '正在搜索…' : '没有找到匹配的内容'}</div>}</div></section>}
    {(settings.showCommon || searchVisible) && <div ref={floatingToolsRef} className="main-floating-tools">
    {settings.showCommon && !(searchVisible && historyActive) && <CommonPhraseBar submitted={operationRow?.scope === noticeScope && operationRow.state === 'submitted' ? operationRow.key : undefined} key={privateLibrary.libraryId} library={library} scope={noticeScope} busy={busy} onDeliver={(id, mode, triggerKey, target) => deliver(id, 'common', mode, triggerKey, undefined, target)} onError={setMessage} />}
    {searchVisible && historyActive && !query.trim() && <SearchHistoryBar presentation="main" items={history.items} clearing={history.clearing} onSelect={chooseHistory} onClear={() => run(history.confirmClear)} />}
    {searchVisible && <div className="search-bar" id="search-bar"><Icon name="search" /><input ref={searchRef} data-shortcut-search aria-label={searchPlaceholder} aria-controls={historyActive && query.trim() ? 'search-results' : undefined} aria-activedescendant={historyActive && !searchPending && results[searchIndex] ? 'search-option-' + searchIndex : undefined} placeholder={searchPlaceholder} value={query} onChange={e => { setHistoryActive(true); setQuery(e.target.value); setSearchIndex(0); setSearching(!!e.target.value.trim()); }} onCompositionStart={() => { composing.current = true; setSearching(true); }} onCompositionEnd={e => { composing.current = false; setQuery(e.currentTarget.value); endComposition(v => v + 1); }} onKeyDown={e => {
      if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSearchIndex(i => Math.max(0, Math.min(results.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))));  }
      if (e.key === 'Enter' && !e.repeat && !searchPending && historyActive && query.trim() && !sequenceLoading && results[searchIndex] && enterSubmit()) { e.preventDefault(); const item = results[searchIndex]; if (isResource(item)) void showResource(item); else void deliver(searchDeliveryKey(item), item.kind, 'insert', 13, searchUsage()); }
      if (e.key === 'Escape') { e.preventDefault(); if (e.repeat || busy) return; clearSearch(); e.currentTarget.blur(); listRef.current?.focus(); }
    }} />{historyActive && !searchPending && results[searchIndex] && <small className="search-action">{isResource(results[searchIndex]) ? 'Enter 查看' : searchSendFocused ? 'Enter 发送' : 'Enter 插入'}</small>}{query && <IconButton aria-label="清空搜索" onClick={clearSearch}><Icon name="close" /></IconButton>}</div>}
    </div>}
    </div>
    </div>
    <footer className="main-footer"><IconButton aria-label="主菜单" onClick={mainMenu}><Icon name="menu" /></IconButton><IconButton className="display-options-trigger" aria-label="显示选项" title="显示选项" aria-haspopup="menu" aria-expanded={displayOptionsOpen} onClick={displayOptions}><Icon name={settings.showCommon || searchVisible ? 'eye' : 'eye-off'} /></IconButton>
      {activeNotice || showProgress ? <FooterNotice openRequest={showPending && matchingNotice ? openRequest : 0}
        key={showPending ? `pending-${pendingDelivery!.id}` : showDeliveryProblem ? 'delivery-problem' : showProgress ? `progress-${deliveryProgress.waiting!.operation}` : `notice-${notices.current!.id}`}
        message={activeNotice?.message || deliveryProgress.summary} title={activeNotice?.title} kind={activeNotice?.kind || 'progress'}
        persistent={showPending && pendingDelivery?.status === 'interrupted'}
        count={pendingDeliveries.items.length + (currentIssue && !currentIssue.id ? 1 : 0) + notices.count + (pendingDeliveries.problem ? 1 : 0)}
        dismiss={() => {
          if (showPending) {
            const id = pendingDelivery.id;
            if (id) void pendingDeliveries.dismiss(id).catch(e => setMessage(String(e)));
            setIssue(undefined); setOpenRequest(0);
            setOperationRow(row => row?.state === 'interrupted' || row?.state === 'failed' ? undefined : row);
          }
          else if (showDeliveryProblem) pendingDeliveries.dismissProblem();
          else if (showProgress) deliveryProgress.dismissWaiting();
          else if (notices.current) notices.dismiss(notices.current.id);
        }} >{showPending && pendingDelivery.id && 'remaining' in pendingDelivery && !!pendingDelivery.remaining && <RemainingSegments notice={pendingDelivery.id} refresh={pendingDeliveries.refresh} />}</FooterNotice> : <span className="footer-spacer" data-bound={targetStatus === '企微 · 已吸附' || targetStatus === '钉钉 · 已吸附'} data-tauri-drag-region>{targetStatus}</span>}
      {deliveryProgress.cancelOperation && <Button variant="ghost" className="stop-delivery" onClick={() => run(() => call('cancel_delivery', { operationId: deliveryProgress.cancelOperation }))}>停止</Button>}
      <IconButton aria-label="设置" title="设置" className="settings-button" onPointerEnter={e => warmWindow('settings', e.currentTarget)} onClick={() => run(() => openWindow('settings'))}><Icon name="settings" /></IconButton></footer>
    {menu && <div className={`context-menu${menu.primary || menu.phrase ? ' category-context-menu' : ''}`} data-search-menu={menu.search} role="menu" tabIndex={-1} style={menu.bottom === undefined ? { left: menu.x, top: menu.y, maxHeight: Math.max(0, innerHeight - menu.y - 2) } : { left: menu.x, bottom: menu.bottom, maxHeight: Math.max(0, innerHeight - menu.bottom - 2) }} onKeyDown={e => {
      if ((menu.categoryPage?.manage || menu.phrasePage) && (e.key === 'Escape' || e.key === 'ArrowLeft')) { e.preventDefault(); backFromMenuPage(); return; }
      if (e.key === 'ArrowRight' && e.target instanceof HTMLButtonElement && e.target.matches('.category-menu-next')) { e.preventDefault(); e.target.click(); return; }
      if (e.key === 'Tab') { setMenu(null); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
      // 色板内部按行列移动，到达上下边界后直接回到相邻菜单项。
      const grid = document.activeElement?.closest('.category-swatches');
      const edge = grid?.querySelector(e.key === 'ArrowUp' ? 'button:first-child' : 'button:last-child');
      const index = buttons.indexOf((edge ?? document.activeElement) as HTMLButtonElement);
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : e.key === 'ArrowDown' ? (index + 1) % buttons.length : index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }}>{(menu.phrasePage?.title || (menu.categoryPage?.manage && menu.categoryPage.title)) && <Button variant="ghost" role="menuitem" aria-label={`返回，${menu.phrasePage?.title || menu.categoryPage?.title}`} className="category-menu-back" onClick={backFromMenuPage}><span aria-hidden="true">‹</span>{menu.phrasePage?.title || menu.categoryPage?.title}</Button>}
      {menu.items.map((item, i) => item?.setting ? <Button variant="ghost" key={item.setting} role="menuitemcheckbox" aria-checked={!!settings[item.setting]} disabled={settingsSave.busy(item.setting)} aria-busy={settingsSave.busy(item.setting)} onClick={() => changeSettings(item.setting!)}>{item.label}</Button> : item ? <Button variant="ghost" key={i} role={item.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={item.checked} danger={item.danger} className={item.nextPage ? 'category-menu-next' : undefined} disabled={item.enabled === false} onPointerEnter={item.editor && item.enabled !== false ? e => warmWindow('editor', e.currentTarget) : undefined} onClick={() => { if (!item.nextPage) setMenu(null); run(item.action); }}>{item.label}</Button> : <div className="menu-separator" key={i} />)}
      {menu.colors && (!menu.categoryPage || menu.categoryPage.manage) && <div className="category-menu-colors" role="group" aria-label="分类背景色">
        <CategoryColorGrid menu value={displayedColor(menu.colors)} onPreview={setMenuPreview} onChange={color => applyCategoryColor(menu.colors!, color)} />
        <Button variant="ghost" role="menuitemradio" aria-checked={!displayedColor(menu.colors)} onClick={() => applyCategoryColor(menu.colors!, '')}>默认背景</Button>
      </div>}</div>}
    {cloudTarget && <CompanyFilePicker limit={1} confirmLabel="下一步" close={() => { setCloudTarget(null); menuTrigger.current?.focus(); }} onConfirm={(files, epoch) => { const target = cloudTarget; setCloudTarget(null); run(async () => { if (epoch !== target.epoch || !validCloudTarget(target)) throw new Error('账号、分类或编辑权限已变化，请重新选择云文件。'); await openWindow('editor', '', '', `cloud:${epoch}:${files[0].assetId}`, target.categoryId, target.groupId, target.teamId); }); }} />}{dialog && <FormDialog key={dialog.title} spec={dialog} close={() => setDialog(null)} />}{shortcutPhrase && <ShortcutDialog id={shortcutPhrase.id} value={shortcutPhrase.shortcut} onConfirm={async shortcut => { const latest = [...privateLibrary.phrases, ...(members?.phrases || [])].find(p => p.id === shortcutPhrase.id); if (!latest) throw new Error('话术已被删除，无法设置快捷键。'); if (shortcutPhrase.id.startsWith('member:')) await call('save_member_shortcut', { id: shortcutPhrase.id, shortcut, sessionEpoch: shortcutPhrase.shortcutEpoch }); else await call('change_phrase_metadata', { key: contentKey(latest), shortcut }); }} close={() => setShortcutPhrase(null)} />}

  </section>;
}
