import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { emitTo, listen } from '@tauri-apps/api/event';
import type { Library, Settings, TeamStatus, TeamView } from './types';
import { call, openWindow, warmWindow, useLibrary, useTeamView } from './api';

const windows = vi.hoisted(() => ({ getByLabel: vi.fn(), created: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: windows.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emitTo: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: class {
  static getByLabel = windows.getByLabel;
  constructor(label: string, options: { url: string }) { windows.created(label, options); }
  async once(event: string, callback: () => void) { if (event === 'tauri://created') callback(); }
} }));
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it.each(['deliver_content', 'search_cloud_catalog', 'submit_shortcut_candidate', 'copy_phrase', 'copy_linked_files', 'insert_remaining'])('%s 失败保留界面原因，日志只写命令名称', async command => {
  const reason = '无法读取 C:\\示例\\客户报价.pdf';
  windows.invoke.mockRejectedValueOnce(reason).mockResolvedValueOnce(undefined);
  await expect(call(command)).rejects.toThrow(reason);
  expect(windows.invoke).toHaveBeenLastCalledWith('report_error', { message: `投递命令失败：${command}` });
});

it('入口掠过、提前点击或卸载不预热管理窗口', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.useFakeTimers();
  const button = document.body.appendChild(document.createElement('button'));
  try {
    for (const event of ['pointerleave', 'pointerdown', 'pointercancel']) {
      warmWindow('editor', button);
      button.dispatchEvent(new Event(event));
    }
    warmWindow('settings', button);
    button.remove();
    await vi.advanceTimersByTimeAsync(200);
    expect(windows.invoke).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); button.remove(); }
});

it('设置预热和直接打开共用原生创建入口，待用和新窗口均由页面就绪后显示', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  windows.invoke.mockResolvedValueOnce('opened').mockResolvedValueOnce('reused').mockResolvedValueOnce('opened');
  const trigger = document.body.appendChild(document.createElement('button'));
  vi.useFakeTimers();
  try {
    warmWindow('settings', trigger);
    await vi.advanceTimersByTimeAsync(119);
    expect(windows.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
  } finally { vi.useRealTimers(); trigger.remove(); }
  await openWindow('settings');
  await openWindow('settings', '', '', '界面设置', 'A&B');
  expect(windows.invoke).toHaveBeenNthCalledWith(1, 'open_settings_window', { query: '', standby: true });
  expect(windows.invoke).toHaveBeenCalledTimes(3);
  const [name, args] = windows.invoke.mock.calls[2];
  expect(name).toBe('open_settings_window');
  expect(args.standby).toBe(false);
  expect(Object.fromEntries(new URLSearchParams(args.query))).toMatchObject({ tab: '界面设置', categoryId: 'A&B' });
  expect(windows.getByLabel).not.toHaveBeenCalled();
  expect(windows.created).not.toHaveBeenCalled();
});

it('连续点击设置时等待首帧，不提前展示隐藏窗口', async () => {
  const panel = { isVisible: async () => false, show: vi.fn(), setFocus: vi.fn() };
  windows.invoke.mockResolvedValueOnce('active');
  windows.getByLabel.mockResolvedValueOnce(panel);
  await openWindow('settings');
  expect(panel.show).not.toHaveBeenCalled();
  expect(panel.setFocus).not.toHaveBeenCalled();
});

it('设置已打开时恢复最小化并按入口定位，不另建会话', async () => {
  const panel = { isMinimized: async () => true, unminimize: vi.fn(), show: vi.fn(), setFocus: vi.fn() };
  windows.invoke.mockResolvedValueOnce('active');
  windows.getByLabel.mockResolvedValueOnce(panel);
  await openWindow('settings', '', '', '导出数据', 'abc', '', 'team');
  expect(panel.unminimize).toHaveBeenCalledOnce();
  expect(emitTo).toHaveBeenCalledWith('settings', 'settings-navigation', { tab: '导出数据', categoryId: 'abc', teamId: 'team' });
  expect(panel.setFocus).toHaveBeenCalledOnce();
  expect(windows.created).not.toHaveBeenCalled();
});

it('首次打开指引时重复点击由页面完成首次显示', async () => {
  const guide = { isVisible: async () => false, unminimize: vi.fn(), show: vi.fn(), setFocus: vi.fn() };
  windows.getByLabel.mockResolvedValueOnce(guide);
  await openWindow('usage-guide');
  expect(guide.show).not.toHaveBeenCalled();
  expect(guide.setFocus).not.toHaveBeenCalled();
});

it('普通窗口先隐藏创建，由页面在主题就绪后显示', async () => {
  windows.getByLabel.mockResolvedValueOnce(null);
  await openWindow('usage-guide');
  expect(windows.created).toHaveBeenCalledWith('usage-guide', expect.objectContaining({
    visible: false, focus: false, transparent: true, noRedirectionBitmap: true, browserAcceleratorKeys: false,
    url: expect.stringContaining('&present=1'),
  }));
});

it('空闲编辑器接受新会话后等页面就绪再显示，不提前展示旧内容', async () => {
  const editor = { show: vi.fn(), setFocus: vi.fn() };
  windows.getByLabel.mockResolvedValue(editor);
  windows.invoke.mockImplementation(async name => name === 'begin_window_session' ? 'reused' : undefined);
  await openWindow('editor', 'p2', '', 'cloud:1:asset', 'root', 'group');
  const session = windows.invoke.mock.calls.find(([name]) => name === 'begin_window_session')?.[1];
  expect(new URLSearchParams(session.query).get('id')).toBe('p2');
  expect(windows.created).not.toHaveBeenCalled();
  expect(editor.show).not.toHaveBeenCalled();
  expect(editor.setFocus).not.toHaveBeenCalled();
  windows.invoke.mockReset();
});

it('有效共享视图在后台刷新时保留，换会话后旧回执和错误不能覆盖新库', async () => {
  const team = { teamId: 'one', version: 1, membershipVersion: 1, lifecycleVersion: 1 } as TeamView['team'];
  const status: TeamStatus = { server: 'server', teams: [team], user: null, username: '', offline: false };
  let fail!: (reason: Error) => void;
  windows.invoke.mockResolvedValueOnce({ team, phrases: [], categories: [] })
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockRejectedValueOnce('新会话读取失败')
    .mockResolvedValueOnce(undefined) // report_error
    .mockResolvedValueOnce({ team, phrases: [], categories: [] });
  const hook = renderHook(({ epoch, version, retry }) => useTeamView('one', { ...status, sessionEpoch: epoch }, version, true, retry),
    { initialProps: { epoch: 1, version: 1, retry: 0 } });
  await waitFor(() => expect(hook.result.current.view).toBeTruthy());
  hook.rerender({ epoch: 1, version: 2, retry: 0 });
  expect(hook.result.current.view).toBeTruthy();
  hook.rerender({ epoch: 2, version: 2, retry: 0 });
  expect(hook.result.current.view).toBeNull();
  await waitFor(() => expect(hook.result.current.error).toContain('新会话读取失败'));
  hook.rerender({ epoch: 2, version: 2, retry: 1 });
  expect(hook.result.current.error).toBe('');
  await waitFor(() => expect(hook.result.current.view).toBeTruthy());
  await act(async () => fail(new Error('旧会话读取失败')));
  expect(hook.result.current.error).toBe('');
});

it('云目录未返回时主窗口已可用，过期目录不会覆盖后续刷新', async () => {
  let finish!: (files: unknown[]) => void;
  const first = { libraryId: 'a', phrases: [], files: [{ id: 'cached', cloud: {} }] };
  windows.invoke.mockImplementation(async name => name === 'refresh_linked_files'
    ? new Promise(resolve => { finish = resolve; }) : first);
  const hook = renderHook(() => useLibrary());
  await waitFor(() => expect(hook.result.current.library?.files[0].id).toBe('cached'));
  windows.invoke.mockResolvedValue({ libraryId: 'b', phrases: [], files: [] });
  await act(() => hook.result.current.refresh());
  await act(async () => finish([{ id: 'stale' }]));
  expect(hook.result.current.library?.files).toEqual([]);
  expect(hook.result.current.library?.libraryId).toBe('b');
});

it('从云文件新建话术遇到已有编辑器只聚焦，拒绝替换已有草稿', async () => {
  const editor = { show: vi.fn(async () => {}), setFocus: vi.fn(async () => {}) }; windows.getByLabel.mockResolvedValue(editor);
  await expect(openWindow('editor', '', '', 'cloud:1:asset', 'root', 'group')).rejects.toThrow('请先完成或关闭当前话术编辑窗口');
  expect(editor.show).toHaveBeenCalledOnce(); expect(editor.setFocus).toHaveBeenCalledOnce(); expect(windows.created).not.toHaveBeenCalled();
});

it('异步查询窗口期间切换个人库，编辑窗口仍携带入口原库和分类', async () => {
  windows.invoke.mockResolvedValue({ libraryId: 'original', phrases: [] });
  const hook = renderHook(() => useLibrary()); await waitFor(() => expect(hook.result.current.library?.libraryId).toBe('original'));
  let resolve!: (value: string) => void;
  windows.invoke.mockImplementation(async name => name === 'begin_window_session'
    ? new Promise<string>(done => { resolve = done; }) : { libraryId: 'changed', phrases: [] });
  const opening = openWindow('editor', '', '', 'cloud:1:asset', 'root', 'group');
  await waitFor(() => expect(resolve).toBeDefined());
  await act(() => hook.result.current.refresh());
  resolve('create'); await opening;
  const query = new URLSearchParams(windows.created.mock.calls[0][1].url.split('?')[1]);
  expect(query.get('libraryId')).toBe('original'); expect(query.get('categoryId')).toBe('root'); expect(query.get('groupId')).toBe('group');
});

it('紧凑列表保留修订和段数，单条通知合并刷新且迟到响应不能覆盖切库', async () => {
  const events = new Map<string, (event: { payload: unknown }) => void>();
  vi.mocked(listen).mockImplementation(async (name, handler) => { events.set(String(name), handler as (event: { payload: unknown }) => void); return () => {}; });
  const row = ['one', 'root', null, '标题', '', '', '', 1, 3, [{ kind: 'text', text: '摘要' }], 3, false];
  windows.invoke.mockResolvedValueOnce({ libraryId: 'a', phrases: [], privateRows: [row], files: [] });
  const hook = renderHook(() => useLibrary());
  await waitFor(() => expect(hook.result.current.library?.phrases[0].segments.length).toBe(3));
  const initial = hook.result.current.library!.phrases[0];
  expect(initial.ready).toBe(false);
  expect(initial.contentRef?.revision).toBe(3);
  const edit = () => events.get('library-changed')!({ payload: { libraryId: 'a', route: 'phrase-row', id: 'one' } });
  const patch = { libraryId: 'a', phrases: [{ ...initial, title: '新版' }], privateReady: { one: true }, privateRevisions: { 'phrase:one': 4 } };
  windows.invoke.mockResolvedValueOnce(patch);
  act(() => { edit(); edit(); });
  await waitFor(() => expect(hook.result.current.library?.phrases[0].contentRef?.revision).toBe(4));
  expect(hook.result.current.library?.phrases[0].ready).toBe(true);
  expect(windows.invoke.mock.calls.map(([name]) => name)).toEqual(['get_library', 'get_window_library']);
  let finish!: (result: unknown) => void;
  windows.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  act(edit); await waitFor(() => expect(finish).toBeDefined());
  windows.invoke.mockResolvedValueOnce({ libraryId: 'b', phrases: [], files: [] });
  await act(() => hook.result.current.refresh());
  await act(async () => finish(patch));
  expect(hook.result.current.library?.libraryId).toBe('b');
  expect(hook.result.current.library?.phrases).toEqual([]);
});

it('设置通知不读取整库，迟到整库响应不覆盖新设置，旧账号通知不改变当前库', async () => {
  const handlers = new Map<string, (event: { payload: unknown }) => void>();
  vi.mocked(listen).mockImplementation(async (name, handler) => { handlers.set(String(name), handler as (event: { payload: unknown }) => void); return () => {}; });
  const initial = { libraryId: 'settings-A', settingsRevision: 1, settings: { theme: 'default' }, phrases: [], categories: [{ id: 'root' }], files: [] } as unknown as Library;
  windows.invoke.mockResolvedValue(initial);
  const hook = renderHook(() => useLibrary()); await waitFor(() => expect(hook.result.current.library?.libraryId).toBe('settings-A'));
  const content = hook.result.current.library!.categories;
  let resolve!: (value: Library) => void; windows.invoke.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const pending = hook.result.current.refresh(); const calls = windows.invoke.mock.calls.length;
  act(() => handlers.get('settings-changed')!({ payload: { libraryId: 'settings-A', revision: 3, settings: { theme: 'blue' } as Settings } }));
  expect(windows.invoke.mock.calls).toHaveLength(calls); expect(hook.result.current.library!.categories).toBe(content);
  await act(async () => { resolve({ ...initial, settingsRevision: 2 }); await pending; });
  expect(hook.result.current.library!.settings.theme).toBe('blue');
  act(() => handlers.get('settings-changed')!({ payload: { libraryId: 'old-account', revision: 9, settings: { theme: 'green' } } }));
  expect(hook.result.current.library!.settings.theme).toBe('blue');
});
