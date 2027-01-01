import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QuickSearch, QuickSearchHost } from './QuickSearch';
import { listen } from '@tauri-apps/api/event';
import { SearchShortcutInput, recordedSearchShortcut, searchShortcutLabel } from './SearchShortcutInput';
import { call, openCloudResult, useTeams } from './api';
import { useMembers } from './useMembers';
import type { Library, Phrase, SearchHit, TeamStatus } from './types';

vi.mock('./api', () => ({ call: vi.fn(), openCloudResult: vi.fn(), useTeams: vi.fn() }));
vi.mock('./useMembers', () => ({ useMembers: vi.fn(() => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
const library = { libraryId: 'local', phrases: [], categories: [], files: [], commonPhrases: [], settings: { showTitle: true, showPreview: true, searchMode: 'fuzzy' } } as unknown as Library;
const phrase = (id: string): Phrase => ({ id, rootId: 'root', groupId: null, title: id, color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: `正文${id}` }] }] });
const hits = ['A', 'B'].map(id => ({ id, kind: 'phrase', phrase: phrase(id), privateKey: `private:local:phrase:${id}:1` })) as SearchHit[];
beforeEach(() => {
  vi.mocked(useTeams).mockReturnValue({ version: 0, loaded: true, status: { server: '', username: '', user: null, teams: [], offline: false } });
  vi.mocked(useMembers).mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    let height = 0;
    if (!this.closest('[hidden]')) {
      if (this.matches('.quick-search-bar')) height = 45;
      if (this.matches('.quick-search-history')) height = 32;
      if (this.matches('.quick-search-footer')) height = 24;
      if (this.matches('.quick-search-content')) height = this.querySelector('.quick-search-empty') ? 37 : this.querySelectorAll('[role="option"]').length * 27;
    }
    return { height } as DOMRect;
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.mocked(listen).mockImplementation(async () => () => {});
  vi.mocked(call).mockImplementation(async name => name === 'get_quick_search_session' ? { sessionId: 'session', libraryId: 'local', epoch: 1, punctuation: true } : name === 'get_search_history' ? ['历史词'] : name === 'search_scoped_content' ? hits : name === 'deliver_quick_search' ? { status: 'submitted' } : null);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
async function search(source = library) {
  render(<QuickSearch library={source} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: '正文' } });
  await screen.findByRole('option', { name: /正文A/ });
  return input;
}
const resultRows = () => within(screen.getByRole('listbox', { name: '搜索结果', hidden: true })).queryAllByRole('option');
const deliveries = () => vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_quick_search');
const searches = () => vi.mocked(call).mock.calls.filter(([name]) => name === 'search_scoped_content');

it.each(['就绪', '失败'])('大批命中首屏可用，后排话术摘要%s前不能发送，补齐后仍需重新确认', async outcome => {
  const base = vi.mocked(call).getMockImplementation()!;
  const row = (i: number) => [String(i), 'root', null, '标题' + i, '', '', '', i, 1, [{ kind: 'text', text: '正文' + i }], 7, null];
  const results = Array.from({ length: 120 }, (_, i) => i < 64 ? [row(i), null, null, 1] : [String(i), 7, null, 1, null, i, '标题' + i]);
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name === 'search_scoped_content') return results;
    if (name === 'quick_phrase_rows') {
      await loading;
      if (outcome === '失败') throw new Error('话术已更新');
      return (args!.rows as number[][]).map(([index]) => row(index));
    }
    return base(name, args);
  });
  let scroll = 0;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.dataset.rowCount ? new DOMRect(0, -scroll, 300, 120 * 32) : new DOMRect(0, 0, 300, 240);
  });
  render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: '标题' } });
  await screen.findByText('正文0');
  expect(vi.mocked(call).mock.calls.some(([name]) => name === 'quick_phrase_rows')).toBe(false);
  scroll = 119 * 32;
  fireEvent.scroll(screen.getByRole('listbox', { name: '搜索结果' }));
  const button = await screen.findByRole('button', { name: '直接发送 标题119' }) as HTMLButtonElement;
  fireEvent.click(button.closest('[role="option"]')!);
  expect(button.disabled).toBe(true);
  expect(screen.getByText('正在加载所选话术')).toBeTruthy();
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyUp(input, { key: 'Enter' });
  expect(deliveries()).toHaveLength(0);
  await act(async () => release());
  expect(deliveries()).toHaveLength(0);
  if (outcome === '失败') {
    expect(screen.getByRole('alert').textContent).toContain('重新搜索');
    expect(screen.queryByText(/Enter 发送/)).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(deliveries()).toHaveLength(0);
    return;
  }
  await screen.findByText('正文119');
  expect(screen.getByText(/Enter 发送/)).toBeTruthy();
  const request = vi.mocked(call).mock.calls.find(([name]) => name === 'quick_phrase_rows')![1]!;
  expect(request.libraryId).toBe('local');
  expect(request.rows).toContainEqual([119, '119', 7]);
  fireEvent.click(screen.getByRole('button', { name: '直接发送 标题119' }));
  expect(deliveries()[0][1]?.id).toBe('private:local:phrase:119:7');
});

it('快捷搜索按结果数量伸缩，改词等待时高度稳定，清空后恢复历史行', async () => {
  vi.useFakeTimers();
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => name === 'search_scoped_content' && (args as { query: string }).query === '无结果' ? Promise.resolve([]) : base(name, args));
  render(<QuickSearch library={library} sessionId="session" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  fireEvent.change(input, { target: { value: '正' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  const resizes = () => vi.mocked(call).mock.calls.filter(([name]) => name === 'resize_quick_search');
  expect(resizes().at(-1)).toEqual(['resize_quick_search', { sessionId: 'session', height: 125 }]);
  expect(input.parentElement?.querySelectorAll('svg')).toHaveLength(1);
  for (const query of ['正文', '正文A', '无结果', '再次搜索']) {
    const count = resizes().length;
    fireEvent.change(input, { target: { value: query } });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(resizes()).toHaveLength(count);
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    if (query === '无结果') {
      expect(screen.getByText('没有匹配的话术')).toBeTruthy();
      expect(document.querySelector('footer')?.hidden).toBe(true);
    }
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(resizes().at(-1)?.[1]).toEqual({ sessionId: 'session', height: query === '无结果' ? 84 : 125 });
  }
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(resizes().at(-1)).toEqual(['resize_quick_search', { sessionId: 'session', height: 79 }]);
});

it('结果悬停复用全文预览，改词和键盘选择撤销迟到请求，发送前隐藏预览', async () => {
  const input = await search();
  const row = screen.getByRole('option', { name: /正文A/ }).querySelector('[data-preview-text]')!;
  fireEvent.mouseEnter(row);
  await waitFor(() => expect(call).toHaveBeenCalledWith('show_phrase_preview', expect.objectContaining({ id: 'A' })));
  const count = vi.mocked(call).mock.calls.filter(([name]) => name === 'show_phrase_preview').length;
  fireEvent.mouseLeave(row); fireEvent.mouseEnter(row);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'show_phrase_preview')).toHaveLength(count);
  fireEvent.mouseLeave(row); fireEvent.mouseEnter(row);
  fireEvent.change(input, { target: { value: '新词' } });
  await screen.findByRole('option', { name: /正文B/ });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'show_phrase_preview')).toHaveLength(count);
  expect(document.activeElement).toBe(input);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(deliveries()).toHaveLength(1));
  const calls = vi.mocked(call).mock.calls.map(([name]) => name);
  expect(calls.lastIndexOf('hide_phrase_preview')).toBeLessThan(calls.lastIndexOf('deliver_quick_search'));
});

it('主窗口设置为左侧吸附时，快捷搜索仍保持默认左向发送箭头且无主窗作用域标记', async () => {
  const leftLibrary = { ...library, settings: { ...library.settings, dockSide: 'left' as const } };
  render(<QuickSearch library={leftLibrary} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: '正文' } });
  const row = await screen.findByRole('option', { name: /正文A/ });
  expect(row.closest('.main-window')).toBeNull();
  expect(row.querySelector('.send-arrow')?.getAttribute('data-direction')).toBe('left');
});

it('展开尺寸仍在提交时清空，等待旧请求完成后收起且不并发提交尺寸', async () => {
  vi.useFakeTimers();
  let finish!: () => void, inFlight = 0, maximum = 0;
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => {
    if (name === 'get_search_history') return Promise.resolve([]);
    if (name === 'resize_quick_search') {
      inFlight++; maximum = Math.max(maximum, inFlight);
      return new Promise(resolve => { finish = () => { inFlight--; resolve(null); }; });
    }
    return base(name, args);
  });
  render(<QuickSearch library={library} sessionId="session" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  fireEvent.change(input, { target: { value: '正' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(32); });
  expect(inFlight).toBe(1);
  fireEvent.change(input, { target: { value: '' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(inFlight).toBe(1);
  await act(async () => { finish(); await vi.advanceTimersByTimeAsync(200); });
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'resize_quick_search').at(-1)).toEqual(['resize_quick_search', { sessionId: 'session', height: 48 }]);
  expect(maximum).toBe(1);
  await act(async () => { finish(); });
});

it('重复后台通知及同步时间变化不重搜，不丢失选择或滚动', async () => {
  const view = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(input, { target: { value: '正文' } });
  await screen.findByRole('option', { name: /正文B/ });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const selected = resultRows()[1], scroll = vi.fn();
  selected.scrollIntoView = scroll;
  for (let version = 1; version <= 20; version++) {
    vi.mocked(useTeams).mockReturnValue({ version, loaded: true, status: { server: '', username: '', user: null, teams: [], offline: !!(version % 2), teamSyncTimes: { team: version } } });
    view.rerender(<QuickSearch library={library} sessionId="session" />);
  }
  expect(searches()).toHaveLength(1);
  expect(screen.queryByText('正在搜索…')).toBeNull();
  expect(resultRows()[1]).toBe(selected);
  expect(selected.getAttribute('aria-selected')).toBe('true');
  expect(scroll).not.toHaveBeenCalled();
});

it('同词刷新保持列表及期间选择，返回后按身份保留选择并使用新修订发送', async () => {
  const view = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(input, { target: { value: '正文' } });
  await screen.findByRole('option', { name: /正文A/ });
  let finish!: (value: SearchHit[]) => void;
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => name === 'search_scoped_content' ? new Promise(resolve => { finish = resolve; }) : base(name, args));
  view.rerender(<QuickSearch library={{ ...library, phrases: [phrase('新内容')] }} sessionId="session" />);
  expect(screen.queryByText('正在搜索…')).toBeNull();
  expect(resultRows()).toHaveLength(2);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await act(async () => finish([{ ...hits[1], privateKey: 'private:local:phrase:B:2' }, hits[0]]));
  expect(resultRows()[0].getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_quick_search', { sessionId: 'session', id: 'private:local:phrase:B:2', query: '正文', triggerKey: 13 }));
});

it('中文组字不清空同词结果，确认候选不发送或重复搜索', async () => {
  const input = await search();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.compositionStart(input);
  expect(resultRows()).toHaveLength(2);
  expect(screen.queryByText('正在搜索…')).toBeNull();
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(deliveries()).toHaveLength(0);
  fireEvent.compositionEnd(input);
  expect(resultRows()[1].getAttribute('aria-selected')).toBe('true');
  expect(searches()).toHaveLength(1);
});

it('后台刷新失败保留列表和选择，禁止旧结果发送并允许改词重试', async () => {
  const view = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(input, { target: { value: '正文' } }); await screen.findByRole('option', { name: /正文B/ });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => name === 'search_scoped_content' ? Promise.reject(new Error('缓存读取失败')) : base(name, args));
  view.rerender(<QuickSearch library={{ ...library, phrases: [phrase('更新')] }} sessionId="session" />);
  await screen.findByText(/搜索失败：.*缓存读取失败/);
  expect(resultRows()[1].getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
  vi.mocked(call).mockImplementation(base);
  fireEvent.change(input, { target: { value: '重试' } });
  await waitFor(() => expect(screen.getByRole('button', { name: '直接发送 A' })).toHaveProperty('disabled', false));
});

it('共享缓存真正就绪会刷新，同步提示不刷新，撤权后立即隐藏旧结果', async () => {
  const status: TeamStatus = { server: 'server', username: 'user', user: null, offline: false, teams: [{ teamId: 'team', name: '共享', version: 2, membershipVersion: 1, lifecycleVersion: 1, editable: false, role: 'member' }], teamContentVersions: { team: 1 } };
  vi.mocked(useTeams).mockReturnValue({ status, version: 0, loaded: true });
  const view = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(input, { target: { value: '正文' } }); await screen.findByRole('option', { name: /正文A/ });
  vi.mocked(useTeams).mockReturnValue({ status: { ...status, teamContentVersions: { team: 2 } }, version: 1, loaded: true });
  view.rerender(<QuickSearch library={library} sessionId="session" />);
  await waitFor(() => expect(searches()).toHaveLength(2));
  await waitFor(() => expect(screen.getByRole('listbox', { name: '搜索结果' }).getAttribute('aria-busy')).toBe('false'));
  vi.mocked(useTeams).mockReturnValue({ status: { ...status, teams: [] }, version: 2, loaded: true });
  view.rerender(<QuickSearch library={library} sessionId="session" />);
  expect(resultRows()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
});

it.each([['来自小林（售后）（lin01）', '小林（售后）'], ['来自lin01', 'lin01']])('成员搜索行精简来源 %s，悬停保留完整路径', async (sourceLabel, name) => {
  const base = vi.mocked(call).getMockImplementation()!;
  const id = 'member:g:1:1:v:A:1';
  const member: Phrase = { ...phrase('A'), id, contentRef: { source: 'member', grantId: 'g', grantVersion: 1, subscriptionVersion: 1, generation: 'v', id: 'A', revision: 1 } };
  const previewSource = sourceLabel + ' / 售后 / 退款';
  vi.mocked(call).mockImplementation(async (command, args) => command === 'search_scoped_content'
    ? [{ id, kind: 'phrase', phrase: member, file: null, sourceLabel, previewSource }]
    : base(command, args));
  await search();
  const origin = screen.getByTitle(sourceLabel);
  expect(origin.textContent).toBe(name);
  expect(origin.querySelector('svg')).toBeTruthy();
  fireEvent.mouseEnter(screen.getByRole('option', { name: /正文A/ }).querySelector('[data-preview-text]')!);
  await waitFor(() => expect(call).toHaveBeenCalledWith('show_phrase_preview', expect.objectContaining({ id, source: previewSource })));
});

it('成员话术内容变化会刷新，状态提示变化不重搜', async () => {
  const member = { phrases: [phrase('成员')], categories: [], subscription: { grantId: 'grant', version: 1 }, state: '已同步', message: '', ownerLabel: '成员', lastSuccessfulSyncAt: 1 };
  vi.mocked(useMembers).mockReturnValue(member);
  const view = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(input, { target: { value: '正文' } }); await screen.findByRole('option', { name: /正文A/ });
  vi.mocked(useMembers).mockReturnValue({ ...member, state: '同步中', lastSuccessfulSyncAt: 2 });
  view.rerender(<QuickSearch library={library} sessionId="session" />);
  expect(searches()).toHaveLength(1);
  vi.mocked(useMembers).mockReturnValue({ ...member, phrases: [phrase('成员更新')] });
  view.rerender(<QuickSearch library={library} sessionId="session" />);
  await waitFor(() => expect(searches()).toHaveLength(2));
});

it('空搜索回退只撤回本次触发，关键词、组字及长按不误删企微草稿', async () => {
  const input = await search();
  fireEvent.keyDown(input, { key: 'Backspace' });
  expect(call).not.toHaveBeenCalledWith('close_quick_search', expect.anything());
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.compositionStart(input); fireEvent.keyDown(input, { key: 'Backspace', isComposing: true }); fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: 'Backspace', repeat: true });
  expect(call).not.toHaveBeenCalledWith('close_quick_search', expect.anything());
  fireEvent.keyDown(input, { key: 'Backspace' }); fireEvent.keyDown(input, { key: 'Backspace' });
  await waitFor(() => expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'close_quick_search')).toEqual([['close_quick_search', { sessionId: 'session', removeTrigger: true }]]));
  expect(deliveries()).toHaveLength(0);
});

it('预加载窗口复用时重置搜索会话，关闭事件不被迟到快照覆盖', async () => {
  let publish!: (value: unknown) => void, resolveInitial!: (value: unknown) => void;
  vi.mocked(listen).mockImplementation(async (name, callback) => {
    if (name === 'quick-search-session') publish = value => callback({ payload: value } as never);
    return () => {};
  });
  const original = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => name === 'get_quick_search_session' && !args ? new Promise(resolve => { resolveInitial = resolve; }) : original(name, args));
  render(<QuickSearchHost library={library} />);
  await waitFor(() => expect(publish).toBeTypeOf('function'));
  await act(async () => publish({ sessionId: 'first', libraryId: 'local', epoch: 1, punctuation: true }));
  const input = await screen.findByRole('textbox', { name: '搜索话术' });
  fireEvent.change(input, { target: { value: '旧关键词' } });
  await act(async () => publish(null));
  await act(async () => resolveInitial({ sessionId: 'stale', libraryId: 'local', epoch: 1, punctuation: true }));
  expect(screen.queryByRole('textbox')).toBeNull();
  await act(async () => publish({ sessionId: 'second', libraryId: 'local', epoch: 1, punctuation: true }));
  expect((await screen.findByRole('textbox', { name: '搜索话术' }) as HTMLInputElement).value).toBe('');
});

it('符号按实际键名录入，Shift 变体与旧 Alt 配置显示完整且拒绝字母单键', async () => {
  const save = vi.fn(async () => true);
  render(<SearchShortcutInput label="快捷搜索" setting="quickSearchHotkey" contextual value="Q" disabled={false} save={save} />);
  const input = screen.getByRole('textbox');
  expect((input as HTMLInputElement).value).toBe('Alt+Q');
  for (const [key, code, shiftKey, expected] of [['/', 'Slash', false, 'Slash'], ['?', 'Slash', true, 'Shift+Slash'], ['+', 'Equal', true, 'Shift+Equal'], ['F2', 'F2', false, 'F2']] as const) {
    fireEvent.keyDown(input, { key, code, shiftKey }); expect(save).toHaveBeenLastCalledWith(expected);
  }
  fireEvent.keyDown(input, { key: 'q', code: 'KeyQ' }); expect(save).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('alert').textContent).toContain('字母和数字');
  expect(searchShortcutLabel('Ctrl+Shift+Slash')).toBe('Ctrl+Shift+/');
  expect(recordedSearchShortcut({ key: '／', code: 'Slash', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false })).toBe('Slash');
});
it('单击和双击只选择，上下选择后 Enter 通过会话提交带修订的发送', async () => {
  const input = await search();
  fireEvent.click(resultRows()[0]); fireEvent.doubleClick(resultRows()[0]);
  expect(deliveries()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'ArrowDown' }); fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_quick_search', { sessionId: 'session', id: 'private:local:phrase:B:1', query: '正文', triggerKey: 13 }));
});
it('中文组字、旧查询结果和长按 Enter 均不能造成误发或重复发送', async () => {
  const input = await search();
  fireEvent.compositionStart(input); fireEvent.keyDown(input, { key: 'Enter', isComposing: true }); expect(deliveries()).toHaveLength(0);
  fireEvent.compositionEnd(input, { data: '正文' });
  await screen.findByRole('option', { name: /正文A/ });
  fireEvent.keyDown(resultRows()[0], { key: 'Enter', keyCode: 229 });
  fireEvent.keyDown(screen.getAllByRole('button', { name: /直接发送/ })[0], { key: 'Enter', keyCode: 229 });
  expect(deliveries()).toHaveLength(0);
  fireEvent.change(input, { target: { value: '新词' } }); fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
  await screen.findByRole('option', { name: /正文A/ });
  fireEvent.keyDown(input, { key: 'Enter', repeat: true }); expect(deliveries()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(deliveries()).toHaveLength(1));
});
it('Enter 尊重实际聚焦的发送或关闭按钮，不发送其他选中项', async () => {
  await search();
  fireEvent.keyDown(screen.getByRole('button', { name: '关闭搜索' }), { key: 'Enter' });
  expect(deliveries()).toHaveLength(0);
  fireEvent.keyDown(screen.getByRole('button', { name: '直接发送 B' }), { key: 'Enter' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_quick_search', { sessionId: 'session', id: 'private:local:phrase:B:1', query: '正文', triggerKey: 13 }));
});
it('发送失败保留关键词，Esc 调用原生关闭会话', async () => {
  const input = await search();
  vi.mocked(call).mockImplementation(async name => name === 'deliver_quick_search' ? { status: 'interrupted', error: '目标已变化' } : null);
  fireEvent.click(screen.getAllByRole('button', { name: /直接发送/ })[0]);
  await screen.findByText('目标已变化'); expect((input as HTMLInputElement).value).toBe('正文');
  fireEvent.keyDown(input, { key: 'Escape' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('close_quick_search', { sessionId: 'session' }));
});
it('切换个人库立即隐藏旧结果并禁止发送', async () => {
  const view = render(<QuickSearch library={library} sessionId="session" />);
  await screen.findByText('历史词');
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  fireEvent.change(input, { target: { value: '正文' } }); await screen.findByRole('option', { name: /正文A/ });
  await act(async () => view.rerender(<QuickSearch library={{ ...library, libraryId: 'other' }} sessionId="session" />));
  expect(resultRows()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
});
it('迟到的旧搜索响应不能覆盖新查询的无结果状态', async () => {
  let resolveOld!: (value: SearchHit[]) => void;
  const original = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => name === 'search_scoped_content' ? (args as { query: string }).query === '旧词' ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve([]) : original(name, args));
  render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.change(input, { target: { value: '旧词' } });
  await waitFor(() => expect(resolveOld).toBeTypeOf('function'));
  fireEvent.change(input, { target: { value: '新词' } }); await screen.findByText('没有匹配的话术');
  await act(async () => resolveOld(hits));
  expect(resultRows()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
});
it('发送等待期间拒绝重复操作，但 Esc 仍能使会话失效', async () => {
  const input = await search(); let finish!: (value: unknown) => void;
  const original = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation((name, args) => name === 'deliver_quick_search' ? new Promise(resolve => { finish = resolve; }) : original(name, args));
  fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.keyDown(input, { key: 'Enter' });
  expect(deliveries()).toHaveLength(1);
  fireEvent.keyDown(input, { key: 'Escape' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('close_quick_search', { sessionId: 'session' }));
  await act(async () => finish({ status: 'interrupted' }));
});

it('主窗口录入拒绝标点单键，两个入口独立保存且清除不会作为按键录入', async () => {
  const main = vi.fn(async () => true), quick = vi.fn(async () => true);
  render(<><SearchShortcutInput label="主窗口搜索" setting="searchHotkey" contextual={false} value="Q" disabled={false} save={main} /><SearchShortcutInput label="快捷搜索" setting="quickSearchHotkey" contextual value="Slash" disabled={false} save={quick} /></>);
  const input = screen.getByRole('textbox', { name: '主窗口搜索快捷键' });
  fireEvent.keyDown(input, { key: '/', code: 'Slash' }); expect(main).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('主窗口搜索');
  fireEvent.keyDown(input, { key: 'F3', code: 'F3' }); expect(main).toHaveBeenLastCalledWith('F3');
  fireEvent.click(screen.getByRole('button', { name: '清除快捷搜索快捷键' })); expect(quick).toHaveBeenLastCalledWith('');
  act(() => input.focus()); fireEvent.keyDown(input, { key: 'Escape' }); expect(document.activeElement).not.toBe(input);
  expect(main).toHaveBeenCalledTimes(1);
});

it('无历史时初始和清空只显示输入框，输入后展开结果', async () => {
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_search_history' ? [] : base(name, args));
  render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  expect(screen.queryByRole('listbox')).toBeNull(); expect(screen.queryByText('历史词')).toBeNull();
  expect(screen.queryByText('↑↓ 选择 · Enter 发送')?.closest('footer')?.hidden).toBe(true);
  fireEvent.change(input, { target: { value: '正文' } }); await screen.findByRole('option', { name: /正文A/ });
  expect(screen.getByRole('listbox')).toBeTruthy();
  fireEvent.change(input, { target: { value: '' } }); expect(screen.queryByRole('listbox')).toBeNull();
  fireEvent.keyDown(input, { key: 'Enter' }); expect(deliveries()).toHaveLength(0);
});

it('空搜索方向键循环选择单行历史，Enter先搜索且不投递，查询期间旧历史不能误发', async () => {
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_search_history' ? ['第一词', '第二词', '第三词'] : base(name, args));
  render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' }); await screen.findByText('第一词');
  fireEvent.keyDown(input, { key: 'ArrowDown' }); expect(screen.getByRole('option', { name: '第一词' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(input, { key: 'ArrowRight' }); expect(screen.getByRole('option', { name: '第二词' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(input, { key: 'ArrowLeft' }); fireEvent.keyDown(input, { key: 'ArrowUp' });
  expect(screen.getByRole('option', { name: '第三词' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(input, { key: 'Enter' }); expect(input).toHaveProperty('value', '第三词'); expect(deliveries()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Enter', repeat: true }); expect(deliveries()).toHaveLength(0);
  await screen.findByRole('option', { name: /正文A/ }); expect(screen.queryByRole('listbox', { name: '历史搜索' })).toBeNull();
});

it('默认只查本机话术，明确选择跨库后文件定位、知识和命令打开详情，均不触发发送', async () => {
  const status = { server: 'server', sessionEpoch: 3, user: { id: 'a', admin: true }, teams: [], offline: false } as unknown as TeamStatus;
  vi.mocked(useTeams).mockReturnValue({ version: 0, loaded: true, status });
  const original = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name === 'search_cloud_catalog') return [
      { kind: 'knowledge', id: 'doc', teamId: 'public', title: '帮助', source: '全员知识' },
      { kind: 'command', id: 'cmd', teamId: 'team', title: '检测', source: '售后' },
    ];
    if (name === 'search_scoped_content' && args?.scope === 'quick-all') return [...hits, { id: 'asset', kind: 'file', file: { name: '明细' } }];
    return original(name, args);
  });
  const input = await search({ ...library, settings: { ...library.settings, doubleLinePhrases: true } });
  expect(vi.mocked(call).mock.calls.some(([name]) => name === 'search_cloud_catalog')).toBe(false);
  fireEvent.change(screen.getByLabelText('搜索范围'), {target: {value: 'all'}});
  await screen.findByText('帮助');
  expect(resultRows()).toHaveLength(5);
  expect(resultRows().map(row => !!row.closest('[data-double-line]'))).toEqual([true, true, false, false, false]);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(screen.getByText(/Enter 定位文件/)).toBeTruthy();
  const keyboard = userEvent.setup();
  await keyboard.tab();
  await keyboard.tab();
  expect(document.activeElement).toBe(resultRows()[0]);
  expect(screen.getByText(/Enter 发送/)).toBeTruthy();
  expect(resultRows().map(row => row.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false', 'false']);
  fireEvent.click(screen.getByText('明细'));
  await waitFor(() => expect(call).toHaveBeenCalledWith('open_linked_file', { id: 'asset', reveal: true }));
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(screen.getByText('帮助'));
  await waitFor(() => expect(openCloudResult).toHaveBeenCalledWith('knowledge', 'doc', 'public', 3));
  await waitFor(() => expect((input as HTMLInputElement).disabled).toBe(false));
  fireEvent.click(screen.getByText('检测'));
  await waitFor(() => expect(openCloudResult).toHaveBeenCalledWith('command', 'cmd', 'team', 3));
  expect(deliveries()).toHaveLength(0);
});

it('命令撤权时移除旧结果，迟到响应和回车不会落到同名话术', async () => {
  const base = vi.mocked(call).getMockImplementation()!;
  let finish!: (rows: unknown[]) => void;
  vi.mocked(call).mockImplementation((name, args) => name === 'search_cloud_catalog'
    ? new Promise(resolve => { finish = resolve; }) : base(name, args));
  function update(canUse: boolean) {
    const status = {server: 'server', sessionEpoch: 3, user: {id: 'a', cloudCommandPermissions: {canUse}}, teams: [], offline: false} as unknown as TeamStatus;
    vi.mocked(useTeams).mockReturnValue({ version: 0, loaded: true, status });
  }
  update(true);
  const panel = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox');
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(screen.getByLabelText('搜索范围'), { target: { value: 'command' } });
  fireEvent.change(input, { target: { value: '正文' } });
  await waitFor(() => expect(finish).toBeDefined());
  update(false);
  panel.rerender(<QuickSearch library={library} sessionId="session" />);
  await act(async () => finish([{kind:'command',id:'x',teamId:'',title:'正文',source:'公共资源'}]));
  await screen.findByText(/命令权限已变化/);
  fireEvent.keyDown(input, {key:'Enter'});
  expect(resultRows()).toHaveLength(0);
  expect(deliveries()).toHaveLength(0);
  expect(openCloudResult).not.toHaveBeenCalled();
});

it('全部范围本机可先选，云端失败重试后追加且不抢选中行', async () => {
  const status = { server: 'server', sessionEpoch: 3, user: { id: 'a', admin: true }, teams: [], offline: false } as unknown as TeamStatus;
  vi.mocked(useTeams).mockReturnValue({ version: 0, loaded: true, status });
  const base = vi.mocked(call).getMockImplementation()!;
  let fail!: (error: Error) => void;
  vi.mocked(call).mockImplementation((name, args) => name === 'search_cloud_catalog'
    ? new Promise((_, reject) => { fail = reject; }) : base(name, args));
  const input = await search();
  fireEvent.change(screen.getByLabelText('搜索范围'), { target: { value: 'all' } });
  await waitFor(() => expect(fail).toBeDefined());
  await waitFor(() => expect(resultRows()).toHaveLength(2));
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const row = resultRows()[1];
  expect(row.getAttribute('aria-selected')).toBe('true');
  await act(async () => fail(new Error('断网')));
  vi.mocked(call).mockImplementation(async (name, args) => name === 'search_cloud_catalog'
    ? [{ kind: 'knowledge', id: 'doc', teamId: 'public', title: '帮助', source: '全员知识' }] : base(name, args));
  fireEvent.click(await screen.findByRole('button', { name: '重试闪云搜索' }));
  await screen.findByText('帮助');
  expect(resultRows()[1]).toBe(row);
  expect(input.getAttribute('aria-activedescendant')).toBe(row.id);
  expect(row.getAttribute('aria-selected')).toBe('true');
});

it('同词刷新删除原选中项后，必须重新选择才能回车发送', async () => {
  const view = render(<QuickSearch library={library} sessionId="session" />);
  const input = screen.getByRole('textbox', { name: '搜索话术' });
  await waitFor(() => expect(input).toHaveProperty('disabled', false));
  fireEvent.change(input, { target: { value: '正文' } });
  await screen.findByRole('option', { name: /正文A/ });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const base = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'search_scoped_content' ? [hits[0]] : base(name, args));
  view.rerender(<QuickSearch library={{ ...library, phrases: [phrase('新内容')] }} sessionId="session" />);
  await waitFor(() => expect(resultRows()).toHaveLength(1));
  expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(deliveries()).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(deliveries()).toHaveLength(1));
});

it('键盘聚焦话术行或发送按钮时同步选中对象和回车动作', async () => {
  const input = await search();
  const [first, second] = resultRows();
  act(() => second.focus());
  expect(second.getAttribute('aria-selected')).toBe('true');
  expect(input.getAttribute('aria-activedescendant')).toBe(second.id);
  act(() => first.querySelector('button')!.focus());
  expect(first.getAttribute('aria-selected')).toBe('true');
  fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
  await waitFor(() => expect(deliveries()[0][1]?.id).toBe(hits[0].privateKey));
});
