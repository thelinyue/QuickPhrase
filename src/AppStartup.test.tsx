import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { emit } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Library } from './types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from './WindowHost';
import { call, openWindow, useLibrary } from './api';

const callbacks = vi.hoisted(() => new Map<string, (event: { payload: string }) => void>());
vi.mock('./api', () => ({ call: vi.fn(), openWindow: vi.fn(), useLibrary: vi.fn(), closeWindow: vi.fn() }));
vi.mock('./UsageGuide', () => ({ UsageGuideWindow: () => <div>本机使用指引</div> }));
vi.mock('@tauri-apps/api/event', () => ({ emit: vi.fn(), listen: vi.fn(async (name, callback) => { callbacks.set(name, callback); return () => callbacks.delete(name); }) }));
vi.mock('@tauri-apps/api/window', () => {
  const current = { show: vi.fn(), setFocus: vi.fn(), onCloseRequested: vi.fn(async () => () => {}) };
  return { getCurrentWindow: () => current };
});
vi.mock(import('./windowsTheme'), async original => ({ ...await original(), prepareFirstFrame: vi.fn(async () => {}) }));
vi.mock('./App', () => ({ MainWindow: () => <div>本地内容</div> }));
vi.mock('./QuickSearch', () => ({ QuickSearchHost: () => <input aria-label="搜索话术" /> }));
vi.mock('./Settings', () => ({ SettingsWindow: ({ initialTab }: { initialTab: string }) => <div>已打开{initialTab}</div> }));
const layout = { theme: 'green', appearance: 'dark', fontSize: 16, categoryHeight: 31, showSearch: true };
const loaded = { library: { settings: layout } as Library, error: '', refresh: vi.fn(async () => {}) };
beforeEach(() => {
  location.hash = '';
  vi.mocked(useLibrary).mockReturnValue({ library: null, error: '', refresh: vi.fn(async () => {}) });
  vi.mocked(call).mockImplementation(async name => name === 'get_usage_guide_state' ? { pending: true, autoOpen: false } : null);
});
afterEach(() => { cleanup(); callbacks.clear(); vi.clearAllMocks(); vi.useRealTimers(); location.hash = ''; });

it('主窗慢加载先使用已保存的外观显示一次，数据到达立即撤下骨架', async () => {
  vi.useFakeTimers();
  vi.mocked(call).mockImplementation(async name => name === 'get_window_layout' ? layout : {});
  const page = render(<App />);
  await act(() => vi.advanceTimersByTimeAsync(149));
  expect(document.querySelector('.skeleton')).toBeNull();
  expect(emit).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(document.documentElement.dataset.theme).toBe('green');
  expect(document.documentElement.dataset.appearance).toBe('dark');
  expect(document.querySelector('.skeleton-rows')?.getAttribute('data-phase')).toBe('static');
  expect(emit).toHaveBeenCalledWith('frame-ready-main');
  vi.mocked(useLibrary).mockReturnValue(loaded);
  page.rerender(<App />);
  vi.useRealTimers();
  await page.findByText('本地内容');
  expect(document.querySelector('.skeleton')).toBeNull();
  expect(emit).toHaveBeenCalledTimes(1);
});

it('快速主窗直接显示业务内容，跳过外观预读和骨架', async () => {
  vi.mocked(useLibrary).mockReturnValue(loaded);
  const page = render(<App />);
  await page.findByText('本地内容');
  expect(call).not.toHaveBeenCalledWith('get_window_layout');
  expect(document.querySelector('.skeleton')).toBeNull();
});

it('快捷搜索预热后首次刷新话术库不重挂当前搜索窗口', async () => {
  location.hash = '#search-preload';
  vi.mocked(useLibrary).mockReturnValue(loaded);
  const page = render(<App />);
  const input = await page.findByRole('textbox');
  history.replaceState(null, '', '#quick-search?sessionId=first');
  fireEvent.change(input, { target: { value: '正文' } });
  vi.mocked(useLibrary).mockReturnValue({ ...loaded, library: { ...loaded.library, phrases: [] } });
  await act(async () => page.rerender(<App />));
  expect(page.getByRole('textbox')).toBe(input);
  expect((input as HTMLInputElement).value).toBe('正文');
});

it('等待设置时可切换栏目，读库完成后沿用选择且只展示一次窗口', async () => {
  location.hash = '#settings?present=1&tab=账号';
  vi.mocked(call).mockResolvedValue(layout);
  const page = render(<App />);
  const account = await page.findByRole('button', { name: '账号与团队' });
  expect(account.classList.contains('active')).toBe(true);
  fireEvent.click(page.getByRole('button', { name: '界面设置' }));
  vi.mocked(useLibrary).mockReturnValue(loaded);
  page.rerender(<App />);
  await page.findByText('已打开界面设置');
  expect(getCurrentWindow().show).toHaveBeenCalledTimes(1);
});

it('页面订阅晚于原生显示时，读取本机快照仍能打开首次指引', async () => {
  vi.mocked(call).mockImplementation(async name => name === 'get_usage_guide_state' ? { pending: true, autoOpen: true } : null);
  render(<App />); await waitFor(() => expect(openWindow).toHaveBeenCalledWith('usage-guide'));
});

it('自启不打开指引，读取状态期间的手动唤起补读状态而不丢请求', async () => {
  let resolve!: (state: unknown) => void, reads = 0;
  vi.mocked(call).mockImplementation(async name => name !== 'get_usage_guide_state' ? null : ++reads === 1 ? new Promise(done => { resolve = done; }) : { pending: true, autoOpen: true });
  render(<App />); await waitFor(() => expect(reads).toBe(1)); expect(openWindow).not.toHaveBeenCalled();
  await act(async () => callbacks.get('ui-action')?.({ payload: 'launch' }));
  await act(async () => resolve({ pending: true, autoOpen: false }));
  await waitFor(() => expect(openWindow).toHaveBeenCalledWith('usage-guide')); expect(reads).toBe(2);
});

it('已展示及已有用户不自动打开，卸载后的迟到状态不再开窗', async () => {
  let resolve!: (state: unknown) => void;
  vi.mocked(call).mockImplementation(async name => name === 'get_usage_guide_state' ? { pending: false, autoOpen: false } : null);
  const first = render(<App />); await waitFor(() => expect(call).toHaveBeenCalledWith('get_usage_guide_state'));
  await act(async () => callbacks.get('ui-action')?.({ payload: 'show' })); expect(openWindow).not.toHaveBeenCalled(); first.unmount();
  vi.mocked(call).mockImplementation(async name => name === 'get_usage_guide_state' ? new Promise(done => { resolve = done; }) : null);
  const second = render(<App />); await waitFor(() => expect(resolve).toBeTypeOf('function')); second.unmount();
  await act(async () => resolve({ pending: true, autoOpen: true })); expect(openWindow).not.toHaveBeenCalled();
});

it('独立指引不依赖账号库加载，也不触发主窗口首次展示检查', async () => {
  location.hash = '#usage-guide'; const rendered = render(<App />);
  expect(rendered.getByText('本机使用指引')).toBeTruthy(); expect(call).not.toHaveBeenCalledWith('get_usage_guide_state');
});
