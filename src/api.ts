import { invoke } from '@tauri-apps/api/core';
import { emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWindow, currentMonitor } from '@tauri-apps/api/window';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useRef, useState } from 'react';
import { expandPhrase, type CompactPhrase, type Library, type Settings, type TeamStatus, type TeamView } from './types';

// Tauri 2.13 已将该选项透传给 WebView2，JS 2.13.0 的类型声明尚未包含它。
declare module '@tauri-apps/api/webview' {
  interface WebviewOptions { browserAcceleratorKeys?: boolean }
}

let activeLibraryId = '';
let lastSearchId = 0;
const privateWrites = new Set(['save_phrase', 'save_category', 'save_common_phrase', 'reorder_common_phrases', 'delete_category', 'move_copy_category', 'reorder_categories', 'reorder_phrases', 'move_phrases', 'delete_item', 'delete_local_content', 'restore_recycled', 'remove_recycled', 'empty_recycle', 'move_copy_phrase', 'sort_item', 'save_settings', 'patch_settings', 'import_images', 'import_pasted_images']);

// 投递错误可能带文件路径、搜索词或变量名。原文仅交给界面，阶段与失败分类由 Rust 记录。
const deliveryCommands = new Set([
  'get_target', 'set_delivery_buttons', 'deliver_content', 'submit_shortcut_candidate',
  'copy_phrase', 'copy_linked_files', 'preview_remaining', 'insert_remaining', 'cancel_delivery',
  'pending_delivery_notices', 'show_common_delivery_feedback', 'dismiss_delivery_notice',
  'search_scoped_content', 'search_cloud_catalog', 'record_search_history',
]);

export async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (command === 'search_scoped_content' || command === 'search_cloud_catalog') {
    lastSearchId = Math.max(lastSearchId + 1, Math.floor((performance.timeOrigin + performance.now()) * 1000));
    args = { ...args, searchId: lastSearchId };
  }
  if (command === 'save_phrase') {
    const ref = (args?.phrase as { contentRef?: { source: string; libraryId?: string; revision?: number } })?.contentRef;
    if (ref?.source === 'private') args = { ...args, libraryId: ref.libraryId, expectedRevision: args?.expectedRevision ?? ref.revision };
  }
  if (privateWrites.has(command) && !args?.libraryId) {
    const query = new URLSearchParams(location.hash.split('?')[1]); const libraryId = query.get('libraryId') || activeLibraryId;
    if (libraryId) args = { ...args, libraryId };
  }
  try { return await invoke<T>(command, args); }
  catch (error) {
    const message = deliveryCommands.has(command) ? `投递命令失败：${command}` : String(error);
    if (command !== 'report_error') void invoke('report_error', { message }).catch(() => {});
    throw new Error(String(error));
  }
}

export interface SettingsSnapshot { libraryId: string; settings: Settings; revision: number }
type LibraryEdit = { route: 'phrase-row' | 'phrase-added' | 'categories'; libraryId: string; id: string };
function withReference(library: Library, phrase: Library['phrases'][number]) {
  return { ...phrase, contentRef: { source: 'private' as const, libraryId: library.libraryId!, id: phrase.id,
    revision: library.privateRevisions?.['phrase:' + phrase.id] || 0 }, ready: library.privateReady?.[phrase.id] };
}
export function useLibrary(route = '') {
  const full = !route;
  const files = !route || route === 'file-editor' || route === 'file-sort';
  const [library, setLibrary] = useState<Library | null>(null);
  const [error, setError] = useState('');
  const sequence = useRef(0); const settingsSnapshots = useRef(new Map<string, SettingsSnapshot>());
  const snapshot = useRef<Library | null>(null);
  const loading = useRef(false);
  const linkedRequest = useRef(0);
  const queued = useRef<{ timer: number; edit?: LibraryEdit } | null>(null);
  const refresh = async (edit?: LibraryEdit): Promise<void> => {
    if (queued.current) {
      clearTimeout(queued.current.timer);
      queued.current = null;
    }
    const base = snapshot.current;
    const partial = full && !loading.current && base && edit?.libraryId && edit.libraryId === base.libraryId &&
      (edit.route === 'phrase-row' || edit.route === 'phrase-added' || edit.route === 'categories');
    if (!partial) ++linkedRequest.current;
    loading.current = true;
    const request = ++sequence.current;
    setError('');
    try {
      const params = new URLSearchParams(location.hash.split('?')[1]);
      if (partial) {
        const patch = await call<Library>('get_window_library', { route: edit.route === 'categories' ? 'categories' : 'phrase-row', id: edit.id, afterId: '', teamId: '' });
        if (request !== sequence.current) return;
        if (patch.libraryId !== base.libraryId) return refresh();
        let changes: Partial<Library>;
        if (edit.route === 'categories') {
          changes = { categories: patch.categories, categoryColorSources: patch.categoryColorSources };
        } else {
          const index = base.phrases.findIndex(p => p.id === edit.id);
          const old = base.phrases[index], row = patch.phrases[0];
          if (!row || row.id !== edit.id) return refresh();
          const phrases = base.phrases.slice();
          const updated = withReference(patch, row);
          if (edit.route === 'phrase-added' && !old) {
            // 普通新增行在同位置旧记录之后；中间插入会改变兄弟修订，由后端通知整库刷新。
            const before = phrases.findIndex(p => p.position > row.position);
            phrases.splice(before < 0 ? phrases.length : before, 0, updated);
          } else {
            if (!old || row.position !== old.position || row.rootId !== old.rootId || row.groupId !== old.groupId) return refresh();
            phrases[index] = updated;
          }
          changes = { phrases };
        }
        snapshot.current = { ...base, ...changes };
        setLibrary(current => current && { ...current, ...changes });
        return;
      }
      const next: Library & { privateRows?: CompactPhrase[] } = full ? await call('get_library', { cached: true, summary: true, compact: true }) : await call('get_window_library', {
        route, id: params.get('id') || '', afterId: params.get('afterId') || '', teamId: params.get('teamId') || '',
      });
      if (request !== sequence.current) return;
      const origin = params.get('libraryId');
      if (origin && ['editor', 'common-editor'].includes(route) && origin !== next.libraryId) {
        throw new Error('个人库已切换，请关闭窗口后重新打开。');
      }
      activeLibraryId = next.libraryId || '';
      const latest = settingsSnapshots.current.get(next.libraryId || '');
      if (latest && latest.revision > (next.settingsRevision ?? 0)) { next.settings = latest.settings; next.settingsRevision = latest.revision; }
      else settingsSnapshots.current.set(next.libraryId || '', { libraryId: next.libraryId || '', settings: next.settings, revision: next.settingsRevision ?? 0 });
      if (next.privateRows && next.libraryId) {
        next.phrases = next.privateRows.map(row => expandPhrase(row, next.libraryId!));
        delete next.privateRows;
      } else if (next.libraryId) next.phrases = next.phrases.map(p => withReference(next, p));
      snapshot.current = next;
      setLibrary(next); setError('');
      // 云目录独立刷新，旧请求不能覆盖新账号或下一次打开的数据。
      if (files && next.files?.some(file => file.cloud)) {
        loading.current = false;
        const token = linkedRequest.current;
        const current = await call<Library['files']>('refresh_linked_files');
        if (token === linkedRequest.current) setLibrary(old => old && { ...old, files: current });
      }
    } catch (e) {
      if (request !== sequence.current) return;
      if (partial) return refresh();
      setError(String(e));
    } finally { if (request === sequence.current) loading.current = false; }
  };
  useEffect(() => {
    let disposed = false; const stops: (() => void)[] = [];
    // 写命令会先广播再返回。合并同一轮的广播和主动刷新，不让晚到的旧响应覆盖后续修改。
    const schedule = (edit?: LibraryEdit) => {
      if (disposed) return;
      const previous = queued.current;
      if (previous) {
        if (previous.edit?.libraryId !== edit?.libraryId || previous.edit?.route !== edit?.route ||
            (edit?.route !== 'categories' && previous.edit?.id !== edit?.id)) previous.edit = undefined;
        return;
      }
      queued.current = { edit, timer: window.setTimeout(() => {
        const change = queued.current?.edit;
        queued.current = null;
        if (!disposed) void refresh(change);
      }, 4) };
    };
    const on = async <T>(name: string, handler: (payload: T) => void) => {
      const stop = await listen<T>(name, event => { if (!disposed) handler(event.payload); });
      if (disposed) stop(); else stops.push(stop);
    };
    const subscribe = async () => {
      await Promise.all([
        files && on('company-files-changed', () => schedule()),
        on<LibraryEdit>('library-changed', schedule),
        on<SettingsSnapshot>('settings-changed', value => {
          const old = settingsSnapshots.current.get(value.libraryId);
          if (old && old.revision >= value.revision) return;
          settingsSnapshots.current.set(value.libraryId, value);
          setLibrary(current => current?.libraryId === value.libraryId ? { ...current, settings: value.settings, settingsRevision: value.revision } : current);
        }),
      ]);
      if (!disposed) await refresh();
    };
    void subscribe().catch(e => { if (!disposed) setError(String(e)); });
    return () => {
      disposed = true; ++sequence.current; ++linkedRequest.current;
      if (queued.current) clearTimeout(queued.current.timer);
      queued.current = null;
      stops.forEach(stop => stop());
    };
  }, [route]);
  return { library, error, refresh: () => refresh() };
}

/** 独立编辑窗口不会清空或覆盖主窗口记录的外部目标。一个用途保持一个窗口。 */
type WindowRoute = 'editor' | 'file-editor' | 'settings' | 'update' | 'user-management' | 'team-management' | 'company-files' | 'usage-guide' | 'common-editor' | 'common-sort' | 'category-sort' | 'file-sort' | 'recycle-bin' | 'delete-confirm';
const reusableWindows = new Set<WindowRoute>(['editor', 'common-editor', 'settings', 'company-files']);

// 主窗口、底栏和管理页都能打开编辑器，按标签在同源 WebView 间串行创建、关闭和回收。
export function withWindowLock<T>(route: string, action: () => Promise<T>): Promise<T> {
  return navigator.locks ? navigator.locks.request(`window:${route}`, action) : action();
}

export function openWindow(route: WindowRoute, id = '', afterId = '', tab = '', categoryId = '', groupId = '', teamId = '') {
  if (route === 'update') return withWindowLock(route, () => call<void>('open_update_window', { automaticVersion: id || null }));
  // 查询现有窗口会异步让出执行；固定入口的个人库，避免切号后混用新库与旧分类。
  const libraryId = activeLibraryId;
  const query = new URLSearchParams({ id, afterId, tab, categoryId, groupId, teamId, libraryId });
  return withWindowLock(route, () => showWindow(route, query));
}

export function openCloudResult(tab: 'knowledge' | 'command', id: string, teamId: string, epoch: number) {
  // 复用闪云窗口时只传定位标识，正文由目标窗口按当前权限重新读取。
  const query = new URLSearchParams({ tab, id, teamId, sessionEpoch: String(epoch) });
  return withWindowLock('company-files', () => showWindow('company-files', query));
}

// 只有指针确实停留才预热。直接点击走正常打开路径，不排在尚未开始的预热后面。
export function warmWindow(route: 'settings' | 'editor', trigger: HTMLElement) {
  if (!('__TAURI_INTERNALS__' in window)) return;
  const events = new AbortController();
  const timer = setTimeout(() => {
    events.abort();
    if (!trigger.isConnected || document.hidden) return;
    void withWindowLock(route, () => showWindow(route, new URLSearchParams(), true)).catch(() => {});
  }, 120);
  const cancel = () => { clearTimeout(timer); events.abort(); };
  for (const event of ['pointerleave', 'pointerdown', 'pointercancel']) {
    trigger.addEventListener(event, cancel, { signal: events.signal });
  }
}

async function showWindow(route: WindowRoute, query: URLSearchParams, standby = false) {
  const { id, tab, categoryId, teamId } = Object.fromEntries(query);
  // 旧用户名入口兼容映射，两个窗口分别复用，不互相覆盖成员草稿。
  if (route === 'team-management' && tab === 'users') route = 'user-management';
  const reusable = reusableWindows.has(route);
  // 回收可能恰好发生在两次 IPC 之间，以 Rust 接收会话时的实际状态为准。
  let session: 'create' | 'active' | 'reused' | 'skip' | 'opened' | undefined;
  if (route === 'settings') {
    session = await call('open_settings_window', { query: query.toString(), standby });
  } else if (reusable) {
    session = await call('begin_window_session', { route, query: query.toString(), ...(standby ? { standby } : {}) });
  } else {
    await call('ensure_update_idle');
  }
  if (session === 'opened' || session === 'reused' || session === 'skip') return;
  const existing = session === 'create' ? null : await WebviewWindow.getByLabel(route);
  if (existing) {
    // 双击可能赶在设置页首帧之前；隐藏的活动页由自身完成显示，避免提前弹出空窗。
    if (route === 'settings' && !tab && !await existing.isVisible()) return;
    if (reusable && await existing.isMinimized?.()) await existing.unminimize();
    if (route === 'usage-guide' && await existing.isMinimized?.()) await existing.unminimize();
    if (route === 'editor' && (tab.startsWith('cloud:') || tab === 'local-file')) { await existing.show(); await existing.setFocus(); throw new Error('请先完成或关闭当前话术编辑窗口，再生成新话术。'); }
    // 设置页复用现有窗口时也更新入口上下文，尤其是同名分类必须按所点击的ID预选。
    if (route === 'company-files' && id) await emitTo(route, 'cloud-navigation', query.toString());
    if (route === 'settings') await emitTo(route, 'settings-navigation', { tab, categoryId, teamId });
    if (route === 'team-management') await emitTo(route, 'team-management-navigation', { tab, teamId });
    if (route === 'recycle-bin') await emitTo(route, 'recycle-navigation', { teamId });
    if (route === 'delete-confirm') await emitTo(route, 'deletion-navigation', { id, kind: tab });
    // 快速连点时窗口可能仍在绘制首帧。导航事件已送达，由创建方统一负责首次显示。
    if (existing.isVisible && !await existing.isVisible()) return;
    await existing.show(); await existing.setFocus(); return;
  }
  if (route === 'settings') throw new Error('设置窗口已关闭，请重新打开。');
  const sort = route === 'common-sort' || route === 'category-sort' || route === 'file-sort';
  const deleting = route === 'delete-confirm', recycling = route === 'recycle-bin', managing = route === 'team-management' || route === 'user-management';
  const monitor = route === 'file-editor' ? await currentMonitor() : null;
  const available = monitor ? { width: monitor.workArea.size.width / monitor.scaleFactor, height: monitor.workArea.size.height / monitor.scaleFactor } : { width: 900, height: 600 };
  const window = new WebviewWindow(route, {
    url: standby ? `index.html#standby?route=${route}` : `index.html#${route}?${query}${reusable ? '&reusable=1' : '&present=1'}`,
    visible: false, focus: false, transparent: true, noRedirectionBitmap: true, backgroundColor: [0, 0, 0, 0],
    title: managing ? `${route === 'user-management' ? '账号管理' : '共享话术管理'} · 闪语` : deleting ? '删除确认 · 闪语' : recycling ? '回收站 · 闪语' : route === 'file-sort' ? '文件快速排序 · 闪语' : route === 'editor' ? '话术编辑 · 闪语' : route === 'common-editor' ? '常用短语 · 闪语' : route === 'category-sort' ? '分类排序 · 闪语' : route === 'common-sort' ? '常用短语排序 · 闪语' : '文件关联 · 闪语',
    width: route === 'user-management' ? 620 : managing ? 680 : deleting ? 384 : recycling ? 830 : route === 'file-editor' ? 510 : route === 'common-editor' ? 380 : sort ? 550 : 594, height: route === 'user-management' ? 620 : managing ? 600 : deleting ? 256 : recycling ? 500 : route === 'file-editor' ? 250 : route === 'common-editor' ? 160 : sort ? 580 : 620,
    minWidth: route === 'user-management' ? 480 : managing ? 560 : deleting ? 384 : recycling ? 640 : route === 'file-editor' ? 450 : route === 'common-editor' ? 360 : sort ? 380 : 480, minHeight: managing ? 440 : deleting ? 256 : recycling ? 400 : route === 'file-editor' ? 230 : route === 'common-editor' ? 160 : sort ? 350 : 480,
    decorations: false, resizable: route !== 'common-editor' && !deleting, center: true,
    // 在 WebView2 层关闭所有动态窗口的“保存的信息”建议，autocomplete="off" 不能可靠禁止它。
    generalAutofillEnabled: false,
    // 避免 F5、Ctrl+R 等浏览器操作刷新窗口并丢失未保存的草稿。
    browserAcceleratorKeys: false,
    ...(route === 'file-editor' ? { width: Math.min(900, available.width), height: Math.min(600, available.height), minWidth: Math.min(760, available.width), minHeight: Math.min(480, available.height) } : {}),
    ...(route === 'company-files' ? { title: '闪云中心 · 闪语', width: 1000, height: 650, minWidth: 760, minHeight: 480 } : {}),
    ...(route === 'usage-guide' ? { title: '使用指引 · 闪语', width: 860, height: 640, minWidth: 620, minHeight: 440 } : {}),
  });
  await new Promise<void>((resolve, reject) => {
    void window.once('tauri://created', () => resolve());
    void window.once('tauri://error', e => reject(new Error(`窗口无法打开：${String(e.payload)}`)));
  });
}
export const closeWindow = () => getCurrentWindow().close();

/** Rust 负责网络合并；此钩子只读 IPC，并让切换账号/共享话术前发出的旧视图请求失效。 */
export function useTeams() {
  const [status, setStatus] = useState<TeamStatus>({ server: '', username: '', user: null, teams: [], offline: false });
  const [version, setVersion] = useState(0); const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let disposed = false, notified = false; let unlisten: (() => void) | undefined;
    void listen<TeamStatus>('teams-changed', e => { notified = true; if (!disposed) { setStatus(e.payload); setLoaded(true); setVersion(v => v + 1); } }).then(fn => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    void call<TeamStatus>('get_team_status').then(s => { if (!disposed && !notified) setStatus(s); }).catch(() => {}).finally(() => { if (!disposed) setLoaded(true); });
    return () => { disposed = true; unlisten?.(); };
  }, []);
  return { status, version, loaded };
}

export function useTeamView(teamId: string, status: TeamStatus, version: number, summary = false, retry = 0) {
  const [loaded, setLoaded] = useState<{ scope: string; view: TeamView } | null>(null);
  const [failure, setFailure] = useState<{ request: string; message: string }>();
  const info = status.teams.find(t => t.teamId === teamId);
  // 同一授权下的后台刷新可以沿用有效视图，切库、换号和权限变化必须立即撤掉旧行。
  const scope = JSON.stringify([status.server, status.sessionEpoch, status.user?.id, teamId, info?.lifecycleVersion, info?.membershipVersion]);
  const request = JSON.stringify([scope, version, retry, summary]);
  useEffect(() => {
    let active = true;
    setFailure(undefined);
    if (!teamId || !info) { setLoaded(null); return; }
    void call<TeamView>('get_team_view', { teamId, summary }).then(view => {
      if (!active) return;
      if (view.team.lifecycleVersion !== info.lifecycleVersion || view.team.version < info.version) {
        throw new Error('共享话术版本已变化，请重试。');
      }
      setLoaded({ scope, view });
    }).catch(e => { if (active) setFailure({ request, message: String(e) }); });
    return () => { active = false; };
  }, [request, info?.version]);
  const view = info && loaded?.scope === scope && loaded.view.team.version >= info.version
    ? { ...loaded.view, team: { ...info, version: loaded.view.team.version } } : null;
  return { view, error: failure?.request === request ? failure.message : '' };
}
