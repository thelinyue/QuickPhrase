import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import type { Library, Settings, TeamStatus, TeamView } from './types';
import { openWindow, useLibrary, useTeamView } from './api';

const windows = vi.hoisted(() => ({ getByLabel: vi.fn(), created: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: windows.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emitTo: vi.fn() }));
vi.mock('@tauri-apps/api/webviewWindow', () => ({ WebviewWindow: class {
  static getByLabel = windows.getByLabel;
  constructor(label: string, options: { url: string }) { windows.created(label, options); }
  async once(event: string, callback: () => void) { if (event === 'tauri://created') callback(); }
} }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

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
