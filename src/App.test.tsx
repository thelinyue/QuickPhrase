import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { MainWindow } from './App';
import { listen } from '@tauri-apps/api/event';
import { call, openWindow, useTeams, useTeamView } from './api';
import { useMembers } from './useMembers';
import type { Library, Phrase, SearchHit, TeamStatus, TeamView } from './types';
import { deliverySummary } from './types';

const callbacks = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock('./CompanyPicker', () => ({ CompanyPickerWindow: () => null, CompanyFilePicker: ({ onConfirm, close }: { onConfirm: (files: unknown[], epoch: number) => void; close: () => void }) => <div role="dialog" aria-label="选择云文件"><span>价格表.xlsx</span><input type="checkbox" /><button onClick={close}>取消</button><button onClick={() => onConfirm([{ assetId: 'cloud-file', name: '价格表.xlsx' }], 7)}>下一步</button></div> }));
vi.mock('./api', () => ({ call: vi.fn(), closeWindow: vi.fn(), openWindow: vi.fn(), useLibrary: vi.fn(), useTeams: vi.fn(), useTeamView: vi.fn() }));
vi.mock('./useMembers', () => ({ useMembers: vi.fn(() => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (name: string, callback: (event: {payload: unknown}) => void) => { callbacks.set(name, callback); return () => callbacks.delete(name); }) }));
beforeEach(() => {
  vi.mocked(useMembers).mockReturnValue(null);
  const status = { server: '', username: '', user: null, teams: [], offline: false };
  vi.mocked(useTeams).mockReturnValue({ status, version: 0, loaded: true });
  vi.mocked(useTeamView).mockReturnValue({ view: null, error: '' });
  Element.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
  vi.mocked(call).mockImplementation(async name => name === 'get_target' ? { hwnd: 1, focus: 2, pid: 3 } : name === 'deliver_content' ? { status: 'submitted', completedSegments: 1, completedBlocks: 1, error: null } : name === 'search_scoped_content' ? [] : null);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); callbacks.clear(); });
const phrase = (id: string, groupId: string | null = null, rootId = 'common'): Phrase => ({ id, rootId, groupId, title: id, color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: id }] }] });
const library: Library = {
  categories: [{ id: 'common', name: '常用', kind: 'phrase', parentId: null, position: 0, background: '' }, { id: 'group', name: '分组', kind: 'phrase', parentId: 'common', position: 0, background: '' }, { id: 'after', name: '后组', kind: 'phrase', parentId: 'common', position: 1, background: '' }, { id: 'other', name: '其他', kind: 'phrase', parentId: null, position: 1, background: '' }, { id: 'local-files', name: '文件', kind: 'file', parentId: null, position: 0, background: '' }],
  phrases: [phrase('A'), phrase('B', 'group'), phrase('C', 'after'), phrase('D', null, 'other')], files: [{ id: 'F', name: '文件', categoryId: 'local-files', path: 'missing.txt', position: 0, missing: true }], commonPhrases: [], dataDir: '',
  settings: { showTitle: true, showPreview: true, showNumbers: true, expand: true, showSearch: true, showCommon: false, categoryHeight: 31, fileCategoryHeight: 31 } as Library['settings'],
};
const mapping = () => { const args = vi.mocked(call).mock.calls.filter(([name]) => name === 'sync_sequence_map').at(-1)?.[1]; return args ? { ids: args.ids, loading: args.loading } : undefined; };
const view = () => render(<MainWindow library={library} refresh={vi.fn(async () => {})} />);

it.each(['left', 'right'] as const)('%s 侧一级分类按上下顺序调整，分隔条改宽后文件页沿用同一宽度', async categoryLayout => {
  const settings = { ...library.settings, categoryLayout, categorySidebarWidth: 92 };
  vi.mocked(call).mockImplementation(async (command, args) => command === 'patch_settings'
    ? { settings: { ...settings, ...args?.patch as object }, revision: 1 } : null);
  render(<MainWindow library={{ ...library, settings }} refresh={vi.fn(async () => {})} />);
  const bar = screen.getByRole('navigation', { name: '一级分类' });
  expect(bar.style.minHeight).toBe('');
  fireEvent.keyDown(within(bar).getByText('常用'), { key: 'ArrowDown', altKey: true });
  await waitFor(() => expect(call).toHaveBeenCalledWith('reorder_categories', expect.objectContaining({ ids: ['other', 'common'] })));
  const splitter = screen.getByRole('separator', { name: '调整分类栏宽度' });
  fireEvent.keyDown(splitter, { key: 'ArrowLeft' });
  await waitFor(() => expect(splitter.getAttribute('aria-valuenow')).toBe(categoryLayout === 'right' ? '100' : '84'));
  fireEvent.keyDown(splitter, { key: 'Home' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', expect.objectContaining({ patch: { categorySidebarWidth: 64 } })));
  fireEvent.click(screen.getByRole('button', { name: '文件', pressed: false }));
  expect(await screen.findByRole('listbox', { name: '文件列表' })).toBeTruthy();
  expect(screen.getByRole('separator').getAttribute('aria-valuenow')).toBe('64');
  expect(screen.getByRole('navigation', { name: '一级分类' }).style.height).toBe('');
});

it('一级标签和二级标题原地改名，失焦和 Esc 取消，输入法确认不提交', async () => {
  view();
  fireEvent.contextMenu(screen.getByRole('button', { name: '常用' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }));
  let input = screen.getByRole('textbox', { name: '分类名称' }) as HTMLInputElement;
  expect(input.closest('.category-tabs')).toBeTruthy();
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 2]);
  fireEvent.change(input, { target: { value: '草稿名称' } });
  fireEvent.blur(input);
  expect(screen.queryByRole('textbox', { name: '分类名称' })).toBeNull();
  expect(call).not.toHaveBeenCalledWith('save_category', expect.anything());

  expect(screen.getByRole('button', { name: '分组' }).textContent).toBe('分组');
  fireEvent.click(screen.getByRole('button', { name: '编辑分类 分组' }));
  input = screen.getByRole('textbox', { name: '分类名称' }) as HTMLInputElement;
  expect(input.closest('[data-group-id="group"]')).toBeTruthy();
  fireEvent.change(input, { target: { value: '售前' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });
  expect(call).not.toHaveBeenCalledWith('save_category', expect.anything());
  vi.mocked(call).mockRejectedValueOnce(new Error('名称保存失败'));
  fireEvent.keyDown(input, { key: 'Enter' });
  expect((await screen.findByRole('alert')).textContent).toContain('名称保存失败');
  expect(input.value).toBe('售前');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('textbox', { name: '分类名称' })).toBeNull();
  expect(screen.getByRole('button', { name: '分组' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: '分组' }).textContent).toBe('分组');
});

it('主窗口发送话术由原生层直接解析目标', async () => {
  view();
  fireEvent.click(screen.getByRole('button', { name: '直接发送 A' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_content', { id: 'A', kind: 'phrase', mode: 'send' }));
  expect(vi.mocked(call).mock.calls.some(([name]) => name === 'get_target')).toBe(false);
});

it('投递提示区分识别、遮挡、会话切换和已经提交的操作', () => {
  expect(deliverySummary('未能识别聊天输入框。请点击企微消息输入区后重试。', 'failed')).toBe('未能识别聊天输入框');
  expect(deliverySummary('请完整显示企微聊天窗口。输入位置被其他窗口遮挡。', 'failed')).toBe('请完整显示企微聊天窗口');
  expect(deliverySummary('会话已切换，操作已停止。', 'failed')).toBe('会话已切换，已停止发送');
  expect(deliverySummary('未能确认文字已粘贴，已停止，未提交本段发送键。', 'interrupted')).toBe('请检查输入框内容');
  expect(deliverySummary('发送结果待核对。目标焦点已变化。', 'interrupted')).toBe('请核对消息是否已发送');
});

it('发送前的焦点恢复失败在底栏直接显示原因', async () => {
  vi.mocked(call).mockImplementation(async name => {
    if (name === 'deliver_content') throw new Error('无法恢复输入焦点，请重新点击聊天输入框。');
    return name === 'search_scoped_content' || name === 'pending_delivery_notices' ? [] : null;
  });
  view();
  fireEvent.click(screen.getByRole('button', { name: '直接发送 A' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('请点击聊天输入框后重试');
  fireEvent.click(screen.getByRole('button', { name: '查看投递详情 A' }));
  expect((await screen.findByRole('region', { name: '提示详情' })).textContent).toContain('无法恢复输入焦点');
  expect(alert.textContent).not.toContain('Error:');
});

it('话术菜单首层保留常用操作，键盘从分类整理返回原入口', async () => {
  view();
  fireEvent.contextMenu(document.querySelector('[data-row="A"]')!);
  expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
    '添加到输入区', '直接发送', '复制话术', '编辑话术', '话术设置', '新建话术', '整理话术', '移入回收站',
  ]);
  const organize = screen.getByRole('menuitem', { name: '整理话术' });
  fireEvent.keyDown(organize, { key: 'ArrowRight' });
  expect(screen.getByRole('menuitem', { name: '移动到分类…' })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('menuitem', { name: '返回，整理话术' }), { key: 'Escape' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '整理话术' }));
});

it('在一级标签、分组和话术手柄上用键盘原地排序', async () => {
  const fixtures = { ...library, libraryId: 'personal', phrases: [...library.phrases, phrase('E', 'group')] };
  render(<MainWindow library={fixtures} refresh={vi.fn(async () => {})} />);
  fireEvent.keyDown(screen.getByRole('button', { name: '其他' }), { key: 'ArrowLeft', altKey: true });
  await waitFor(() => expect(call).toHaveBeenCalledWith('reorder_categories', {
    libraryId: 'personal', kind: 'phrase', parentId: null, ids: ['other', 'common'], original: ['common', 'other'],
  }));
  const group = screen.getByRole('button', { name: '拖动分组 分组' });
  await waitFor(() => expect(document.querySelector('.main-window.dragging-order')).toBeNull());
  fireEvent.keyDown(group, { key: 'ArrowDown', altKey: true });
  await waitFor(() => expect(call).toHaveBeenCalledWith('reorder_categories', {
    libraryId: 'personal', kind: 'phrase', parentId: 'common', ids: ['after', 'group'], original: ['group', 'after'],
  }));
  fireEvent.keyDown(screen.getByRole('button', { name: '直接发送 E' }), { key: 'ArrowUp', altKey: true });
  await waitFor(() => expect(call).toHaveBeenCalledWith('reorder_phrases', {
    libraryId: 'personal', rootId: 'common', groupId: 'group', ids: ['E', 'B'], original: ['B', 'E'],
  }));
  expect(openWindow).not.toHaveBeenCalled();
});

it('跨分组选中多条后拖到一级分类只提交一次；Esc 取消拖放', async () => {
  render(<MainWindow library={{ ...library, libraryId: 'personal' }} refresh={vi.fn(async () => {})} />);
  const grip = (id: string) => screen.getByRole('button', { name: `直接发送 ${id}` });
  const root = screen.getByRole('button', { name: '其他' });
  const descriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => root });
  const pointer = (target: Element | Document, type: string, x = 0, options: PointerEventInit = {}) =>
    fireEvent(target, new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', bubbles: true, cancelable: true, clientX: x, ...options }));
  try {
    pointer(grip('B'), 'pointerdown', 0, { ctrlKey: true });
    pointer(document, 'pointerup');
    pointer(grip('A'), 'pointerdown', 0, { ctrlKey: true });
    pointer(document, 'pointermove', 10);
    await waitFor(() => expect(root.dataset.drop).toBe('move'));
    expect(mapping()).toEqual({ ids: [], loading: true });
    pointer(document, 'pointerup', 10);
    await waitFor(() => expect(call).toHaveBeenCalledWith('move_phrases', {
      libraryId: 'personal', request: { sourceRoot: 'common', rootId: 'other', groupId: null, items: [{ id: 'A', groupId: null }, { id: 'B', groupId: 'group' }] },
    }));
    await screen.findByText(/已将 2 条话术移到/);
    expect(document.querySelector('[data-drag-root="common"]')?.classList.contains('active')).toBe(true);
    pointer(grip('B'), 'pointerdown');
    pointer(document, 'pointermove', 10);
    await waitFor(() => expect(root.dataset.drop).toBe('move'));
    fireEvent.keyDown(document, { key: 'Escape' });
    pointer(document, 'pointerup', 10);
    expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'move_phrases')).toHaveLength(1);
    expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content')).toHaveLength(0);
    expect(mapping()).toEqual({ ids: ['A', 'B', 'C'], loading: false });
  } finally {
    if (descriptor) Object.defineProperty(document, 'elementFromPoint', descriptor);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  }
});

it('一键折叠处理混合状态并重建可见序号，再次点击全部展开', async () => {
  view();
  fireEvent.click(screen.getByRole('button', { name: '分组' }));
  expect(mapping()?.ids).toEqual(['A', 'C']);
  fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
  expect(mapping()?.ids).toEqual(['A']);
  expect(document.querySelector('[data-row="B"]')).toBeNull();
  expect(document.querySelector('[data-row="C"]')).toBeNull();
  expect(screen.getByRole('button', { name: '全部展开' }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '全部展开' }));
  expect(mapping()?.ids).toEqual(['A', 'B', 'C']);
  expect(vi.mocked(call).mock.calls.some(([command]) => command === 'save_settings')).toBe(false);
});

it('一键操作仅改变当前一级分类，无分组禁用且文件页隐藏', () => {
  const extra = { ...library, categories: [...library.categories, { id: 'other-group', name: '其他分组', kind: 'phrase' as const, parentId: 'other', position: 0, background: '' }], phrases: [...library.phrases, phrase('E', 'other-group', 'other')] };
  render(<MainWindow library={extra} refresh={vi.fn(async () => {})} />);
  fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
  fireEvent.click(screen.getByRole('button', { name: '其他' }));
  expect(document.querySelector('[data-row="E"]')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
  fireEvent.click(screen.getByRole('button', { name: '常用' }));
  fireEvent.click(screen.getByRole('button', { name: '全部展开' }));
  fireEvent.click(screen.getByRole('button', { name: '其他' }));
  expect(document.querySelector('[data-row="E"]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '文件' }));
  expect(screen.queryByRole('button', { name: '全部展开' })).toBeNull();
});

it('没有二级分类时禁用一键操作', () => {
  view(); fireEvent.click(screen.getByRole('button', { name: '其他' }));
  expect((screen.getByRole('button', { name: '全部展开' }) as HTMLButtonElement).disabled).toBe(true);
});
const teamFixture = () => {
  const status: TeamStatus = { server: 'http://192.168.1.20', username: '001', user: { id: 'employee', username: '001', admin: false, disabled: false, mustChangePassword: false, displayName: '', contact: '', canCreateTeams: false }, teams: [{ teamId: 'A-team', name: '售前小组', version: 1, editable: false, role: 'member', membershipVersion: 1, lifecycleVersion: 1 }, { teamId: 'B-team', name: '售后小组', version: 1, editable: true, role: 'editor', membershipVersion: 1, lifecycleVersion: 1 }], offline: false };
  const views = new Map<string, TeamView>(status.teams.map(t => [t.teamId, { team: t, categories: [{ id: `${t.teamId}-root`, name: `${t.name}分类`, kind: 'phrase', parentId: null, position: 0, background: '' }, { id: `${t.teamId}-child`, name: `${t.name}分组`, kind: 'phrase', parentId: `${t.teamId}-root`, position: 0, background: '' }], phrases: [{ ...phrase(`team:${t.teamId}:shared:1:1`, `${t.teamId}-child`, `${t.teamId}-root`), title: `${t.name}话术`, contentRef: { source: 'team', teamId: t.teamId, id: 'shared', revision: 1, lifecycleVersion: 1 }, ready: true }], offline: false }]));
  vi.mocked(useTeams).mockReturnValue({ status, version: 1, loaded: true });
  vi.mocked(useTeamView).mockImplementation(id => ({ view: views.get(id) || null, error: '' }));
  return status;
};

it('启动等待期间的搜索定位在主窗口接管时只消费一次', async () => {
  const pendingAction = { current: 'search' as string | null };
  render(<MainWindow library={library} refresh={vi.fn()} pendingAction={pendingAction} />);
  await waitFor(() => expect(document.activeElement).toBe(screen.getByPlaceholderText('搜索话术、文件')));
  expect(pendingAction.current).toBeNull();
});

it('切库等待时移除旧话术和新增入口，失败后原位重试，切回个人库立即恢复', async () => {
  teamFixture();
  vi.mocked(useTeamView).mockImplementation((id, _status, _version, _summary, retry) => ({ view: null, error: id === 'B-team' && !retry ? '读取失败' : '' }));
  view();
  fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
  expect(document.querySelector('.empty-state, [data-row], .add-category')).toBeNull();
  await waitFor(() => expect(document.querySelector('.skeleton-rows')).toBeTruthy());
  expect(mapping()).toEqual({ ids: [], loading: true });
  fireEvent.click(screen.getByRole('button', { name: '个人话术' }));
  fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
  expect(document.querySelector('.skeleton')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^售后小组/ }));
  expect(screen.getByRole('alert').textContent).toBe('读取失败');
  expect(document.querySelector('.skeleton')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '个人话术' }));
  expect(document.querySelector('[data-row="A"]')).toBeTruthy();
  expect(document.querySelector('.skeleton')).toBeNull();
});

it('一键折叠支持只读共享话术并分别记忆个人及共享库状态', async () => {
  teamFixture(); view();
  fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
  fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
  await waitFor(() => expect(screen.getByText('售前小组话术')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '全部折叠' }));
  await waitFor(() => expect(mapping()?.ids).toEqual([]));
  fireEvent.click(screen.getByRole('button', { name: '个人话术' }));
  await waitFor(() => expect(mapping()?.ids).toEqual(['A']));
  fireEvent.click(screen.getByRole('button', { name: '全部展开' }));
  fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
  await waitFor(() => expect(mapping()?.ids).toEqual([]));
  expect(screen.getByRole('button', { name: '全部展开' })).toBeTruthy();
});

it('主窗口显示插入及快捷键投递的占用程序提示', async () => {
  const message = 'example.exe（PID 1234）在检测时可能占用剪贴板，请检查后重试。';
  vi.mocked(call).mockImplementation(async name => name === 'get_target' ? { hwnd: 1, focus: 2, pid: 3 } : name === 'deliver_content' ? { status: 'failed', completedSegments: 0, completedBlocks: 0, error: message } : name === 'search_scoped_content' ? [] : null);
  view();
  fireEvent.click(document.querySelector('[data-row="A"]')!);
  expect((await screen.findByRole('alert')).textContent).toContain(message);
  await waitFor(() => expect(callbacks.has('shortcut-delivery')).toBe(true));
  act(() => callbacks.get('shortcut-delivery')!({ payload: { status: 'failed', error: `${message} 快捷键` } }));
  expect(screen.getByRole('alert').textContent).toContain(message);
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
  expect(screen.getByText('还有 1 条提示')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
  expect(screen.getByRole('alert').textContent).toContain(`${message} 快捷键`);
});

it('直接发送仅图标反馈，在当前调用返回前忽略重复触发并显示具体原因', async () => {
  let finish!: (report: unknown) => void;
  const delivery = new Promise(resolve => { finish = resolve; });
  vi.mocked(call).mockImplementation(async name => {
    if (name === 'get_target') return { hwnd: 1, focus: 2, pid: 3 };
    if (name === 'deliver_content') return delivery;
    return name === 'search_scoped_content' || name === 'pending_delivery_notices' ? [] : null;
  });
  view();
  const button = document.querySelector<HTMLButtonElement>('[data-row="A"] .row-send')!;
  fireEvent.click(button);
  expect(button.hasAttribute('title')).toBe(false);
  expect(button.closest('[data-row]')?.getAttribute('data-action')).toBe('working');
  expect(screen.queryByRole('status')).toBeNull();
  await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_content', expect.objectContaining({ mode: 'send' })));
  act(() => callbacks.get('delivery-busy')!({ payload: false }));
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content')).toHaveLength(1);
  await act(async () => finish({ status: 'interrupted', error: '目标未确认文字粘贴' }));
  expect(screen.getByRole('alert').textContent).toContain('目标未确认文字粘贴');
  expect(button.disabled).toBe(false);
  expect(button.getAttribute('aria-label')).toContain('查看投递详情');
  fireEvent.click(button);
  await screen.findByRole('region', { name: '提示详情' });
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content')).toHaveLength(1);
  act(() => callbacks.get('delivery-session-changed')!({ payload: null }));
  expect(button.getAttribute('aria-label')).toBe('直接发送 A');
  expect(screen.getByRole('alert')).toBeTruthy();
});

it('点击最新一条失败的感叹号只查看本次回执，关闭后仍可核对之前的中断', async () => {
  const rows = [
    { id: 1, recipient: 'main', status: 'interrupted', message: '之前的中断' },
    { id: 2, recipient: 'main', status: 'failed', message: '目标窗口已失效，请重新选择。' },
  ];
  vi.mocked(call).mockImplementation(async name => {
    if (name === 'pending_delivery_notices') return [...rows];
    if (name === 'dismiss_delivery_notice') rows.pop();
    if (name === 'deliver_content') return { status: 'failed', noticeStored: true, noticeId: 2 };
    return name === 'search_scoped_content' ? [] : null;
  });
  view();
  const button = screen.getByRole('button', { name: '直接发送 A' });
  fireEvent.click(button);
  await screen.findByText('请选择聊天窗口');
  fireEvent.click(button);
  await screen.findByText('目标窗口已失效，请重新选择。');
  fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
  await screen.findByText('之前的中断');
  expect(call).toHaveBeenCalledWith('dismiss_delivery_notice', { id: 2 });
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content')).toHaveLength(1);
});

it('未执行的回执不能借用另一条部分执行警告的标题', async () => {
  let rows: unknown[] = [];
  vi.mocked(call).mockImplementation(async name => name === 'pending_delivery_notices' ? rows : name === 'search_scoped_content' ? [] : null);
  view();
  await waitFor(() => expect(callbacks.has('shortcut-delivery') && callbacks.has('delivery-notices-changed')).toBe(true));
  act(() => callbacks.get('shortcut-delivery')!({ payload: { status: 'interrupted', error: '本地部分执行' } }));
  expect(screen.getByRole('alert').textContent).toContain('已中断，请核对聊天窗口');
  rows = [{ id: 12, recipient: 'main', status: 'failed', message: '尚未开始' }];
  act(() => callbacks.get('delivery-notices-changed')!({ payload: null }));
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
  await screen.findByText('还有 1 条提示');
  expect(screen.getByText('本地部分执行')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('尚未开始'));
  expect(screen.getByRole('alert').textContent).not.toContain('已中断，请核对聊天窗口');
});

it('回执已保存但变更事件丢失时，来源窗口仍主动读取结果', async () => {
  let rows: unknown[] = [];
  vi.mocked(call).mockImplementation(async name => {
    if (name === 'get_target') return { hwnd: 1, focus: 2, pid: 3 };
    if (name === 'deliver_content') { rows = [{ id: 23, recipient: 'main', status: 'failed', message: '剪贴板占用' }]; return { status: 'failed', noticeStored: true }; }
    if (name === 'pending_delivery_notices') return rows;
    return name === 'search_scoped_content' ? [] : null;
  });
  view();
  await waitFor(() => expect(callbacks.has('delivery-notices-changed')).toBe(true));
  fireEvent.click(document.querySelector('[data-row="A"]')!);
  expect((await screen.findByRole('alert')).textContent).toContain('剪贴板占用');
});

it('无法读取投递结果时，收起摘要也直接提醒检查目标', async () => {
  vi.mocked(call).mockImplementation(async name => { if (name === 'pending_delivery_notices') throw new Error('读取失败'); return name === 'search_scoped_content' ? [] : null; });
  view();
  expect((await screen.findByRole('alert')).textContent).toContain('请核对聊天窗口');
});

it('快速插入仅显示对勾，剪贴板等待时可停止', async () => {
  view();
  await waitFor(() => expect(callbacks.has('delivery-progress')).toBe(true));
  fireEvent.click(document.querySelector('[data-row="A"]')!);
  await waitFor(() => expect(document.querySelector('[data-row="A"]')?.getAttribute('data-action')).toBe('submitted'));
  expect(screen.queryByRole('status')).toBeNull();
  act(() => callbacks.get('delivery-progress')!({ payload: { operation: 8, sequence: 1, recipient: 'main', phase: 'segment', waiting: false } }));
  expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  act(() => callbacks.get('delivery-progress')!({ payload: { operation: 9, sequence: 1, recipient: 'main', waiting: true } }));
  expect(screen.getByRole('status').textContent).toContain('等待剪贴板释放');
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('cancel_delivery', { operationId: 9 }));
});

describe('文件关联右键入口', () => {
  it.each([false, true])('列表空白及空分类提示打开当前分类，已有文件：%s', populated => {
    render(<MainWindow library={{ ...library, files: populated ? library.files : [] }} refresh={vi.fn(async () => {})} />);
    fireEvent.click(within(document.querySelector('.main-scope-tabs')!).getByRole('button', { name: '文件' }));
    fireEvent.contextMenu(populated ? screen.getByRole('listbox', { name: '文件列表' }) : screen.getByText('还没有关联文件'));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['关联文件', '刷新']);
    fireEvent.click(screen.getByRole('menuitem', { name: '关联文件' }));
    expect(openWindow).toHaveBeenCalledWith('file-editor', '', '', '', 'local-files');
  });
  it.each(['local-files', 'second-files'])('分类标签带入被右键点击的分类：%s', id => {
    render(<MainWindow library={{ ...library, categories: [...library.categories, { ...library.categories.at(-1)!, id: 'second-files', name: '第二文件分类' }] }} refresh={vi.fn(async () => {})} />);
    fireEvent.click(within(document.querySelector('.main-scope-tabs')!).getByRole('button', { name: '文件' }));
    fireEvent.contextMenu(within(screen.getByRole('navigation', { name: '一级分类' })).getByRole('button', { name: id === 'local-files' ? '文件' : '第二文件分类' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['关联文件', '新增分类', '重命名', '删除', '快速排序']);
    fireEvent.click(screen.getByRole('menuitem', { name: '关联文件' }));
    expect(openWindow).toHaveBeenCalledWith('file-editor', '', '', '', id);
  });
  it('菜单打开后分类变化仍使用原分类，无分类时禁用入口', () => {
    const refresh = vi.fn(async () => {}), rendered = render(<MainWindow library={library} refresh={refresh} />);
    fireEvent.click(within(document.querySelector('.main-scope-tabs')!).getByRole('button', { name: '文件' }));
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '文件列表' }));
    const empty = { ...library, categories: library.categories.filter(c => c.kind !== 'file'), files: [] };
    rendered.rerender(<MainWindow library={empty} refresh={refresh} />);
    fireEvent.click(screen.getByRole('menuitem', { name: '关联文件' }));
    expect(openWindow).toHaveBeenCalledWith('file-editor', '', '', '', 'local-files');
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '文件列表' }));
    expect((screen.getByRole('menuitem', { name: '关联文件' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('文件行菜单不被空白菜单覆盖，Esc关闭后焦点回到列表', () => {
    view(); fireEvent.click(within(document.querySelector('.main-scope-tabs')!).getByRole('button', { name: '文件' }));
    fireEvent.contextMenu(document.querySelector('[data-row="F"]')!);
    expect(screen.getByRole('menuitem', { name: '重新关联文件' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: '关联文件' })).toBeNull();
    const list = screen.getByRole('listbox', { name: '文件列表' });
    fireEvent.contextMenu(list); fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull(); expect(document.activeElement).toBe(list);
  });
});

describe('新增话术继承右键所在分类', () => {
  function headingPositions(tops: number[]) {
    document.querySelectorAll('.group-heading').forEach((el, index) => {
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top: tops[index] } as DOMRect);
    });
  }
  it.each([[80, ''], [120, 'group'], [219, 'group'], [220, 'after'], [600, 'after']])('空白坐标 %i 归属 %s，菜单打开后不随布局变化', (y, group) => {
    view(); headingPositions([120, 220]);
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' }), { clientY: y });
    headingPositions([500, 700]);
    fireEvent.click(screen.getByRole('menuitem', { name: '新增话术' }));
    expect(openWindow).toHaveBeenCalledWith('editor', '', '', '', 'common', group, '');
  });
  it('滚动后折叠分类仍按视口坐标归属，切换一级分类不会沿用旧分组', () => {
    view(); fireEvent.click(screen.getByRole('button', { name: '后组' })); headingPositions([-100, 50]);
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' }), { clientY: 300 });
    fireEvent.click(screen.getByRole('menuitem', { name: '新增话术' }));
    expect(openWindow).toHaveBeenLastCalledWith('editor', '', '', '', 'common', 'after', '');
    fireEvent.click(screen.getByRole('button', { name: /^其他$/ }));
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' }), { clientY: 300 });
    fireEvent.click(screen.getByRole('menuitem', { name: '新增话术' }));
    expect(openWindow).toHaveBeenLastCalledWith('editor', '', '', '', 'other', '', '');
  });
  it('右键个人话术行与分类标题均带入二级分类', () => {
    view(); fireEvent.contextMenu(document.querySelector('[data-row="B"]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '新建话术' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '在当前分类新建' }));
    expect(openWindow).toHaveBeenLastCalledWith('editor', '', '', '', 'common', 'group', '');
    fireEvent.contextMenu(document.querySelector('.group-heading')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '新增话术' }));
    expect(openWindow).toHaveBeenLastCalledWith('editor', '', '', '', 'common', 'group', '');
  });
  it('共享库的标题、话术行及折叠后的空白处均带入该库分组', async () => {
    teamFixture(); view(); fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^售后小组/ }));
    await screen.findByText('售后小组话术');
    for (const target of [document.querySelector('[data-row="team:B-team:shared:1:1"]')!, document.querySelector('.group-heading')!]) {
      fireEvent.contextMenu(target);
      if (target.hasAttribute('data-row')) {
        fireEvent.click(screen.getByRole('menuitem', { name: '新建话术' }));
        fireEvent.click(screen.getByRole('menuitem', { name: '在当前分类新建' }));
      } else fireEvent.click(screen.getByRole('menuitem', { name: '新增话术' }));
      expect(openWindow).toHaveBeenLastCalledWith('editor', '', '', '', 'B-team-root', 'B-team-child', 'B-team');
    }
    fireEvent.click(screen.getByRole('button', { name: '售后小组分组' })); headingPositions([100]);
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' }), { clientY: 500 });
    fireEvent.click(screen.getByRole('menuitem', { name: '新增话术' }));
    expect(openWindow).toHaveBeenLastCalledWith('editor', '', '', '', 'B-team-root', 'B-team-child', 'B-team');
  });
});
it('左下菜单按按钮上边缘向上弹出，不使用点击位置', () => {
  view();
  const trigger = screen.getByRole('button', { name: '主菜单' });
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ x: 2, y: 706, left: 2, top: 706, right: 27, bottom: 731, width: 25, height: 25, toJSON: () => ({}) });
  fireEvent.click(trigger, { clientX: 15, clientY: 724, detail: 1 });
  const menu = screen.getByRole('menu');
  expect(menu.style.bottom).toBe(`${innerHeight - 706 + 4}px`);
  expect(menu.style.top).toBe('');
  expect(menu.style.maxHeight).toBe('700px');
  expect(document.activeElement).toBe(menu);
  fireEvent.keyDown(menu, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '设置' }));
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger, { detail: 0 });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: '设置' }));
});

it('主菜单使用指引复用独立帮助窗口', () => {
  view(); fireEvent.click(screen.getByRole('button', { name: '主菜单' })); fireEvent.click(screen.getByRole('menuitem', { name: '使用指引' }));
  expect(openWindow).toHaveBeenCalledWith('usage-guide');
});

it('两个菜单各显示四项，管理页原位返回，Esc 归还焦点', () => {
  cloudFixture(); view();
  fireEvent.click(screen.getByRole('button', { name: '主菜单' }));
  const labels = () => screen.getAllByRole('menuitem').map(button => button.textContent);
  expect(labels()).toEqual(['设置', '闪云中心', '回收站', '使用指引']);
  fireEvent.click(screen.getByRole('menuitem', { name: '设置' }));
  expect(openWindow).toHaveBeenLastCalledWith('settings', '', '', '常用设置', 'common', '', '');
  const top = screen.getByRole('button', { name: '一级分类菜单' });
  fireEvent.click(top);
  const home = ['新增话术', '从云文件新建话术', '新增二级分类', '管理当前分类'];
  expect(labels()).toEqual(home);
  const position = screen.getByRole('menu').style.cssText;
  fireEvent.click(screen.getByRole('menuitem', { name: '管理当前分类' }));
  expect(labels().slice(1)).toEqual(['重命名', '复制到…', '移动到…', '复制到共享话术', '导出本分类话术', '移入回收站']);
  expect(screen.getByRole('menu').style.cssText).toBe(position);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(labels()).toEqual(home);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(top);
});

it('右键直接管理点中的分类，导出预选该分类', () => {
  view();
  fireEvent.contextMenu(screen.getByRole('button', { name: '其他' }));
  expect(screen.getByRole('menuitem', { name: '返回，其他' })).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitem', { name: '导出本分类话术' }));
  expect(openWindow).toHaveBeenCalledWith('settings', '', '', '导出数据', 'other', '', '');
});

it.each(['查看者', '离线编辑者', '编辑者'])('共享分类菜单按%s权限管理，导出始终指向当前库和分类', async role => {
  const status = teamFixture();
  const team = status.teams[role === '查看者' ? 0 : 1];
  if (role === '离线编辑者') status.offline = true;
  view();
  fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(team.name) }));
  fireEvent.contextMenu(await screen.findByRole('button', { name: team.name + '分类' }));
  for (const name of ['导入数据', '重命名', '移入回收站']) expect((screen.getByRole('menuitem', { name }) as HTMLButtonElement).disabled).toBe(role !== '编辑者');
  fireEvent.click(screen.getByRole('menuitem', { name: '导出本分类话术' }));
  expect(openWindow).toHaveBeenCalledWith('settings', '', '', '导出数据', team.teamId + '-root', '', team.teamId);
});

describe('共享话术入口、独立状态和撤权', () => {
  it('调整入口顺序保持当前共享话术、选中话术和编号', async () => {
    teamFixture(); const rendered = view();
    fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
    await waitFor(() => expect(mapping()?.ids).toEqual(['team:A-team:shared:1:1']));
    const row = document.querySelector('[data-row="team:A-team:shared:1:1"]')!;
    fireEvent.click(row);
    const before = mapping();
    rendered.rerender(<MainWindow library={{ ...library, settings: { ...library.settings, teamsFirst: true } }} refresh={vi.fn(async () => {})} />);
    expect(Array.from(document.querySelectorAll('.main-scope-tabs .scope-name')).map(el => el.getAttribute('aria-label') || el.textContent)).toEqual(['共享话术：售前小组', '个人话术', '文件']);
    expect(screen.getByText('售前小组话术')).toBeTruthy();
    expect(row.classList.contains('selected')).toBe(true);
    expect(mapping()).toEqual(before);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('快捷键移动入口后保存顺序，保持文件列表和焦点', async () => {
    vi.mocked(call).mockImplementation(async (name, args) => {
      if (name === 'patch_settings') return { settings: { ...library.settings, ...args?.patch as object }, revision: 1 };
      return null;
    });
    view();
    const nav = within(screen.getByRole('navigation', { name: '内容入口' }));
    const files = nav.getByRole('button', { name: '文件' });
    fireEvent.click(files);
    files.focus();
    fireEvent.keyDown(files, { key: 'ArrowLeft', altKey: true });
    await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', expect.objectContaining({ patch: { mainTabOrder: ['file', 'personal', 'shared'] } })));
    expect(nav.getAllByRole('button')[0]).toBe(files);
    expect(document.activeElement).toBe(files);
    expect(screen.getByRole('listbox', { name: '文件列表' })).toBeTruthy();
    fireEvent.click(nav.getByRole('button', { name: '个人话术' }));
    expect(screen.getByRole('listbox', { name: '话术列表' })).toBeTruthy();
  });
  it('私人入口旁始终保留共享话术入口，在主窗口按组显示；查看者无法维护', async () => {
    teamFixture(); view();
    expect(screen.getByRole('button', { name: '个人话术' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
    await waitFor(() => expect(screen.getByText('售前小组话术')).toBeTruthy());
    expect(document.querySelector('[data-row="A"]')).toBeNull(); expect(openWindow).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: '新增一级分类' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '售前小组分组' }));
    await waitFor(() => expect(mapping()?.ids).toEqual([]));
    fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售后小组/ }));
    await waitFor(() => expect(screen.getByText('售后小组话术')).toBeTruthy());
    expect((screen.getByRole('button', { name: '新增一级分类' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
    await waitFor(() => expect(screen.queryByText('售前小组话术')).toBeNull());
    expect(screen.getByRole('button', { name: '售前小组分组' }).getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '个人话术' })); await waitFor(() => expect(document.querySelector('[data-row="A"]')).toBeTruthy());
  });
  it('切组清空搜索、选中和旧编号，撤权立即撤下入口及内容', async () => {
    const status = teamFixture(); const rendered = view();
    fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
    await waitFor(() => expect(mapping()?.ids).toEqual(['team:A-team:shared:1:1']));
    const input = screen.getByRole('textbox', { name: '搜索话术、文件、知识' }); fireEvent.change(input, { target: { value: '欢迎' } });
    await waitFor(() => expect(call).toHaveBeenCalledWith('search_scoped_content', { query: '欢迎', scope: 'all' }));
    fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售后小组/ }));
    expect((input as HTMLInputElement).value).toBe(''); await waitFor(() => expect(mapping()?.ids).toEqual(['team:B-team:shared:1:1']));
    vi.mocked(useTeams).mockReturnValue({ status: { ...status, teams: [status.teams[0]] }, version: 2, loaded: true });
    vi.mocked(useTeamView).mockReturnValue({ view: null, error: '' });
    rendered.rerender(<MainWindow library={library} refresh={vi.fn(async () => {})} />);
    await waitFor(() => expect(document.querySelector('[data-row="team:B-team:shared:1:1"]')).toBeNull());
    expect(screen.queryByRole('button', { name: '共享话术：售后小组' })).toBeNull(); expect(mapping()?.ids).not.toContain('team:B-team:shared:1:1');
  });
});
describe('用户自行创建分类与空库', () => {
  it('空库只引导创建一级分类，话术和文件均不会打开无归属的编辑器', async () => {
    render(<MainWindow library={{ ...library, categories: [], phrases: [], files: [] }} refresh={vi.fn(async () => {})} />);
    expect(screen.getByText('还没有一级分类')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新增话术' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '主菜单' }));
    expect(screen.queryByRole('menuitem', { name: '新增话术' })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: '新增二级分类' })).toBeNull();
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.querySelector('.category-tabs .add-category')!);
    fireEvent.change(screen.getByRole('textbox', { name: '分类名称' }), { target: { value: '自己创建' } });
    fireEvent.submit(document.querySelector('dialog form')!);
    await waitFor(() => expect(call).toHaveBeenCalledWith('save_category', { category: { id: '', name: '自己创建', kind: 'phrase', parentId: null, position: 0, background: '' } }));
    await waitFor(() => expect(document.querySelector('dialog')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '文件' }));
    expect(screen.getByText('还没有一级分类')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '新增关联文件' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '主菜单' }));
    expect(screen.queryByRole('menuitem', { name: '新增关联文件' })).toBeNull();
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '文件列表' }));
    expect((screen.getByRole('menuitem', { name: '关联文件' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('menuitem', { name: '新增一级分类' })).toBeNull();
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.querySelector('.category-tabs .add-category')!);
    fireEvent.change(screen.getByRole('textbox', { name: '分类名称' }), { target: { value: '我的文件' } });
    fireEvent.submit(document.querySelector('dialog form')!);
    await waitFor(() => expect(call).toHaveBeenCalledWith('save_category', { category: { id: '', name: '我的文件', kind: 'file', parentId: null, position: 0, background: '' } }));
    expect(openWindow).not.toHaveBeenCalled();
  });
  it('最后一个一级分类可删除，保留话术删除仍需要其他目标', () => {
    render(<MainWindow library={{ ...library, categories: library.categories.filter(c => c.id !== 'other') }} refresh={vi.fn(async () => {})} />);
    fireEvent.click(screen.getByRole('button', { name: '一级分类菜单' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '管理当前分类' }));
    expect((screen.getByRole('menuitem', { name: '移入回收站' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('menuitem', { name: '移入回收站' }));
    expect(openWindow).toHaveBeenCalledWith('delete-confirm', 'common', '', 'category');
    fireEvent.click(screen.getByRole('button', { name: '主菜单' }));
    for (const name of ['新增话术', '新增一级分类', '新增二级分类', '删除一级分类但保留话术', '退出闪语']) expect(screen.queryByRole('menuitem', { name })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '文件' }));
    fireEvent.contextMenu(within(screen.getByRole('navigation', { name: '一级分类' })).getByRole('button', { name: '文件' }));
    expect((screen.getByRole('menuitem', { name: '删除' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
describe('主窗口实际编号、搜索映射与列表导航', () => {
  it('折叠后连续编号，切换分类重建映射，文件槽位为空', async () => {
    const rendered = view(); await waitFor(() => expect(mapping()).toEqual({ ids: ['A','B','C'], loading: false }));
    fireEvent.click(screen.getByRole('button', { name: '分组' }));
    await waitFor(() => expect(mapping()).toEqual({ ids: ['A','C'], loading: false }));
    expect(rendered.container.querySelector('[data-row="C"] .row-index')?.textContent).toBe('2');
    fireEvent.click(screen.getByRole('button', { name: '其他' })); await waitFor(() => expect(mapping()?.ids).toEqual(['D']));
    fireEvent.click(screen.getByRole('button', { name: '文件' })); await waitFor(() => expect(mapping()?.ids).toEqual([null]));
  });
  it('当前库搜索和组合输入暂停序号，Esc恢复列表', async () => {
    let resolve!: (value: SearchHit[]) => void;
    vi.mocked(call).mockImplementation(async name => name === 'search_scoped_content' ? new Promise<SearchHit[]>(done => { resolve = done; }) : null);
    view(); const input = screen.getByRole('textbox', { name: '搜索话术、文件' });
    fireEvent.change(input, { target: { value: '匹配' } });
    await waitFor(() => expect(mapping()?.loading).toBe(true));
    await waitFor(() => expect(resolve).toBeTypeOf('function'));
    expect(call).toHaveBeenCalledWith('search_scoped_content', { query: '匹配', scope: 'all' });
    await act(async () => resolve([{ id: 'C', kind: 'phrase', phrase: library.phrases[2], file: null }, { id: 'A', kind: 'phrase', phrase: library.phrases[0], file: null }]));
    await waitFor(() => expect(mapping()).toEqual({ ids: ['C','A'], loading: false }));
    fireEvent.compositionStart(input); await waitFor(() => expect(mapping()?.loading).toBe(true));fireEvent.change(input, { target: { value: '匹配中' } });
    fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(mapping()).toEqual({ ids: ['A','B','C'], loading: false }));
    expect(document.activeElement).toBe(screen.getByRole('listbox', { name: '话术列表' }));
  });
  it('主窗搜索从输入框移到文件行时，高亮与回车插入对象一致', async () => {
    const hits: SearchHit[] = [
      { id: 'A', kind: 'phrase', phrase: library.phrases[0], file: null },
      { id: 'F', kind: 'file', phrase: null, file: { ...library.files[0], missing: false } },
    ];
    const previous = vi.mocked(call).getMockImplementation()!;
    vi.mocked(call).mockImplementation(async (name, args) => name === 'search_scoped_content' ? hits : previous(name, args));
    view();
    const search = screen.getByLabelText('搜索话术、文件');
    fireEvent.change(search, { target: { value: '匹配' } });
    const results = await screen.findByRole('listbox', { name: '搜索结果' });
    const file = (await within(results).findByRole('button', { name: '直接发送 文件' })).closest<HTMLElement>('[data-row]')!;
    act(() => file.querySelector('button')!.focus());
    expect(screen.getByText('Enter 发送')).toBeTruthy();
    act(() => file.focus());
    expect(screen.getByText('Enter 插入')).toBeTruthy();
    expect(search.getAttribute('aria-activedescendant')).toBe(file.id);
    expect(file.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(file, { key: 'Enter' });
    await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_content', expect.objectContaining({ id: 'F', mode: 'insert' })));
  });
  it('话术行及其发送按钮获得键盘焦点时同步当前项', () => {
    view();
    const list = screen.getByLabelText('话术列表');
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    const send = screen.getByLabelText('直接发送 A');
    act(() => send.focus());
    expect(list.querySelector('[aria-selected="true"]')).toBe(send.closest('[data-row]'));
    const next = screen.getByLabelText('直接发送 C').closest<HTMLElement>('[data-row]')!;
    act(() => next.focus());
    expect(list.querySelector('[aria-selected="true"]')).toBe(next);
  });
  it('显示侧栏聚焦列表，左右切分类、上下选择、Enter只插入一次', async () => {
    view(); await act(async () => callbacks.get('ui-action')?.({ payload: 'show' }));
    const list = screen.getByRole('listbox', { name: '话术列表' }); expect(document.activeElement).toBe(list);
    const first = document.querySelector<HTMLElement>('[data-row="A"]')!;
    act(() => first.focus());
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(list);
    expect(document.querySelector('[data-row="B"]')?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(list, { key: 'Enter' }); fireEvent.keyDown(list, { key: 'Enter', repeat: true });
    await waitFor(() => expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content')).toHaveLength(1));
    expect(call).toHaveBeenCalledWith('deliver_content', { id:'B', kind:'phrase', mode:'insert', target:{hwnd:1,focus:2,pid:3}, triggerKey:13 });
    fireEvent.keyDown(list, { key: 'ArrowRight' }); await waitFor(() => expect(mapping()?.ids).toEqual(['D']));
  });
});

const cloudFile = { assetId: 'cloud-file', name: '价格表.xlsx', size: 12, uploaderName: '管理员', createdAt: 1, deletedAt: null, cached: false };
function cloudFixture() {
  const status = teamFixture(); status.companyFiles = true; status.sessionEpoch = 7;
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const previous = vi.mocked(call).getMockImplementation()!;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_company_files' ? { version: 1, files: [cloudFile], uploads: [] } : previous(name, args));
  return status;
}
async function nextCloud() {
  await screen.findByText(cloudFile.name); fireEvent.click(screen.getByRole('checkbox')); fireEvent.click(screen.getByRole('button', { name: '下一步' }));
}
describe('右键从云文件新建话术话术', () => {
  it.each(['话术行', '分组前空白', '分组后空白', '一级分类'])('%s带入正确分类，选择只打开编辑器不执行保存或投递', async source => {
    cloudFixture(); view();
    if (source === '话术行') {
      fireEvent.contextMenu(document.querySelector('[data-row="B"]')!);
      fireEvent.click(screen.getByRole('menuitem', { name: '新建话术' }));
    }
    else if (source.includes('空白')) {
      document.querySelectorAll('.group-heading').forEach((el, index) => vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ top: 100 + index * 100 } as DOMRect));
      fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' }), { clientY: source === '分组前空白' ? 80 : 400 });
    }
    else { fireEvent.contextMenu(screen.getByRole('button', { name: '其他' })); fireEvent.click(screen.getByRole('menuitem', { name: '返回，其他' })); }
    fireEvent.click(screen.getByRole('menuitem', { name: '从云文件新建话术' })); await nextCloud();
    await waitFor(() => expect(openWindow).toHaveBeenCalledWith('editor', '', '', 'cloud:7:cloud-file', source === '一级分类' ? 'other' : 'common', source === '话术行' ? 'group' : source === '分组后空白' ? 'after' : '', ''));
    expect(vi.mocked(call).mock.calls.some(([name]) => ['save_phrase', 'save_company_private_phrase', 'download_company_file', 'deliver_content'].includes(name))).toBe(false);
  });
  it('二级分类菜单带入被右键的分组', async () => {
    cloudFixture(); view(); fireEvent.contextMenu(document.querySelector('.group-heading')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '从云文件新建话术' })); await nextCloud();
    await waitFor(() => expect(openWindow).toHaveBeenCalledWith('editor', '', '', 'cloud:7:cloud-file', 'common', 'group', ''));
  });
  it('共享话术文件引用不要求上传权限，仍使用当前共享库及分组', async () => {
    cloudFixture(); view(); fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售后小组/ }));
    await screen.findByText('售后小组话术'); fireEvent.contextMenu(document.querySelector('[data-row="team:B-team:shared:1:1"]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '新建话术' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '从云文件新建话术' })); await nextCloud();
    await waitFor(() => expect(openWindow).toHaveBeenCalledWith('editor', '', '', 'cloud:7:cloud-file', 'B-team-root', 'B-team-child', 'B-team'));
  });
  it('取消选择不创建窗口；已有编辑草稿时展示现有窗口保护提示', async () => {
    cloudFixture(); view(); const list = screen.getByRole('listbox', { name: '话术列表' });
    fireEvent.contextMenu(list); fireEvent.click(screen.getByRole('menuitem', { name: '从云文件新建话术' })); await screen.findByText(cloudFile.name); fireEvent.click(screen.getByRole('button', { name: '取消' })); expect(openWindow).not.toHaveBeenCalled();
    vi.mocked(openWindow).mockRejectedValueOnce(new Error('请先完成或关闭当前话术编辑窗口，再生成新话术。'));
    fireEvent.contextMenu(list); fireEvent.click(screen.getByRole('menuitem', { name: '从云文件新建话术' })); await nextCloud(); await screen.findByText(/请先完成或关闭当前话术编辑窗口/);
  });
  it.each(['账号', '个人库', '分类'])('选择期间%s变化取消旧目标，不打开编辑器', async change => {
    const status = cloudFixture(); const rendered = view(); fireEvent.contextMenu(document.querySelector('[data-row="B"]')!);
    fireEvent.click(screen.getByRole('menuitem', { name: '新建话术' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '从云文件新建话术' })); await screen.findByText(cloudFile.name);
    if (change === '账号') { status.sessionEpoch = 8; vi.mocked(useTeams).mockReturnValue({ status: { ...status }, version: 2, loaded: true }); }
    const next = change === '个人库' ? { ...library, libraryId: 'new-library' } : change === '分类' ? { ...library, categories: library.categories.filter(c => c.id !== 'group') } : library;
    rendered.rerender(<MainWindow library={next} refresh={vi.fn(async () => {})} />);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '选择云文件' })).toBeNull()); expect(openWindow).not.toHaveBeenCalled();
  });
  it.each(['离线', '初始密码', '无分类', '只读共享库'])('%s时禁用入口，不支持云文件时隐藏', async condition => {
    const status = cloudFixture(); if (condition === '离线') status.offline = true; if (condition === '初始密码') status.user!.mustChangePassword = true;
    render(<MainWindow library={condition === '无分类' ? { ...library, categories: [] } : library} refresh={vi.fn(async () => {})} />);
    if (condition === '只读共享库') { fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ })); await screen.findByText('售前小组话术'); }
    fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' })); expect((screen.getByRole('menuitem', { name: '从云文件新建话术' }) as HTMLButtonElement).disabled).toBe(true);
    cleanup(); vi.mocked(useTeams).mockReturnValue({ status: { ...status, companyFiles: false }, version: 2, loaded: true }); view(); fireEvent.contextMenu(screen.getByRole('listbox', { name: '话术列表' })); expect(screen.queryByRole('menuitem', { name: '从云文件新建话术' })).toBeNull();
  });
});


describe('主窗口四个设置开关独立保存', () => {
  const names = ['吸附', '置顶', '常用短语', '搜索框'];
  const keys = ['dock', 'pinned', 'showCommon', 'showSearch'] as const;
  function setup() {
    let saved: Library = { ...library, libraryId: 'private-a', settings: { ...library.settings, dock: false, pinned: false } };
    let release!: () => void; let fail = false;
    const held = new Promise<void>(resolve => { release = resolve; });
    let writes = 0;
    vi.mocked(call).mockImplementation(async (name, args) => {
      if (name === 'get_library') return { ...saved, settings: { ...saved.settings } };
      if (name === 'patch_settings') {
        if (++writes === 1) { await held; if (fail) throw new Error('模拟写入失败'); }
        saved = { ...saved, settings: { ...saved.settings, ...args!.patch as object } };
        return { libraryId: args!.libraryId, settings: saved.settings, revision: writes };
      }
      return null;
    });
    // 不发送 library-changed，验证主动刷新足以更新成功后的图标。
    const refresh = vi.fn(async () => { rendered.rerender(<MainWindow library={{ ...saved }} refresh={refresh} />); });
    const rendered = render(<MainWindow library={saved} refresh={refresh} />);
    return { release, refresh, rendered, saved: () => saved, fail: () => { fail = true; }, switchLibrary: () => { saved = { ...saved, libraryId: 'private-b' }; rendered.rerender(<MainWindow library={saved} refresh={refresh} />); } };
  }
  const button = (name: string) => {
    if (['常用短语', '搜索框'].includes(name)) {
      const options = screen.getByRole('button', { name: '显示选项' });
      if (options.getAttribute('aria-expanded') !== 'true') fireEvent.click(options);
      return screen.getByRole('menuitemcheckbox', { name }) as HTMLButtonElement;
    }
    return screen.getByRole('button', { name }) as HTMLButtonElement;
  };
  const writes = () => vi.mocked(call).mock.calls.filter(([name]) => name === 'patch_settings');

  it.each(names)('点击%s只禁用自身，重复点击不重复写入', async name => {
    const state = setup(); const clicked = button(name); fireEvent.click(clicked); fireEvent.click(clicked);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(clicked.disabled).toBe(true); expect(clicked.getAttribute('aria-busy')).toBe('true');
    for (const other of names.filter(n => n !== name)) { expect(button(other).disabled).toBe(false); expect(button(other).getAttribute('aria-busy')).toBe('false'); }
    await act(async () => state.release());
    await waitFor(() => expect(clicked.disabled).toBe(false));
    expect(clicked.getAttribute(clicked.getAttribute('role') === 'menuitemcheckbox' ? 'aria-checked' : 'aria-pressed')).toBe(name === '搜索框' ? 'false' : 'true');
    expect(writes()).toHaveLength(1);
  });

  it('连续点击四个按钮依次合并最新设置，事件延迟不覆盖前一次修改', async () => {
    const state = setup(); for (const name of names) fireEvent.click(button(name));
    await waitFor(() => expect(writes()).toHaveLength(1));
    await act(async () => state.release());
    await waitFor(() => expect(writes()).toHaveLength(4));
    expect(keys.map(key => state.saved().settings[key])).toEqual([true, true, true, false]);
    expect(writes().map(([, args]) => args!.libraryId)).toEqual(Array(4).fill('private-a'));
    expect(state.refresh).not.toHaveBeenCalled();
    expect(vi.mocked(call).mock.calls.some(([name]) => name === 'get_library')).toBe(false);
    fireEvent.click(button('吸附'));
    await waitFor(() => expect(button('吸附').getAttribute('aria-pressed')).toBe('false'));
    expect(state.saved().settings.pinned).toBe(true);
  });

  it('某个按钮失败只恢复自身，后续按钮继续保存并保留失败项旧值', async () => {
    const state = setup(); state.fail(); fireEvent.click(button('吸附')); fireEvent.click(button('置顶'));
    await waitFor(() => expect(writes()).toHaveLength(1)); await act(async () => state.release());
    await waitFor(() => expect(button('置顶').getAttribute('aria-pressed')).toBe('true'));
    expect(button('吸附').disabled).toBe(false); expect(button('吸附').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('alert').textContent).toContain('设置保存失败');
  });

  it('切库取消尚未执行的旧库操作，新库按钮不沿用等待状态', async () => {
    const state = setup(); fireEvent.click(button('吸附')); fireEvent.click(button('置顶'));
    await waitFor(() => expect(writes()).toHaveLength(1)); state.switchLibrary();
    expect(button('置顶').disabled).toBe(false);
    await act(async () => state.release()); expect(writes()).toHaveLength(1); expect(state.refresh).not.toHaveBeenCalled();
    fireEvent.click(button('置顶')); await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1][1]!.libraryId).toBe('private-b');
  });

  it('保存期间切库，迟到回执不会改变新库的选项', async () => {
    const state = setup(); fireEvent.click(button('吸附'));
    await waitFor(() => expect(writes()).toHaveLength(1)); state.switchLibrary();
    await act(async () => state.release());
    expect(button('吸附').getAttribute('aria-pressed')).toBe('false');
    expect(state.refresh).not.toHaveBeenCalled();
  });

  it('快捷键展开隐藏搜索和常用短语仍走独立保存，成功后恢复焦点', async () => {
    const state = setup(); fireEvent.click(button('搜索框')); await waitFor(() => expect(writes()).toHaveLength(1)); await act(async () => state.release());
    await waitFor(() => expect(button('搜索框').disabled).toBe(false));
    await act(async () => callbacks.get('ui-action')?.({ payload: 'search' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('textbox', { name: '搜索话术、文件' })));
    await act(async () => callbacks.get('ui-action')?.({ payload: 'common' }));
    await waitFor(() => expect(state.saved().settings.showCommon).toBe(true));
    expect(document.activeElement?.classList.contains('add-common')).toBe(true);
  });
});


describe('成员分类混合显示且整类只读', () => {
  function setupMember() {
    const status=teamFixture(); status.memberPhraseSync=true; status.sessionEpoch=7;
    const followedRoot='member-category:grant:common', followedGroup='member-category:grant:group';
    const key='member:grant:2:3:generation:source:5';
    const memberPhrase: Phrase={...phrase(key,followedGroup,followedRoot),title:'来源话术',contentRef:{source:'member',grantId:'grant',grantVersion:2,subscriptionVersion:3,generation:'generation',id:'source',revision:5}};
    vi.mocked(useMembers).mockReturnValue({categories:[{...library.categories[0],id:followedRoot,readOnly:true,sourceLabel:'成员002'},{...library.categories[1],id:followedGroup,parentId:followedRoot,readOnly:true,sourceLabel:'成员002'}],phrases:[memberPhrase],subscription:{grantId:'grant',version:3},ownerLabel:'成员002',state:'已同步',message:'',lastSuccessfulSyncAt:123});
    return {key,followedRoot};
  }
  it('本人分类在前；同名来源有标记，分类菜单不能修改但仍可创建本人一级分类', async () => {
    setupMember();view();
    const categories=[...document.querySelectorAll('.category-tabs button:not(.add-category)')];
    expect(categories.map(c=>c.textContent)).toEqual(['常用','其他','常用']);
    const followed=screen.getByRole('button',{name:'常用 · 来自成员002 · 只读'});
    expect(categories[0].querySelector('svg')).toBeNull();
    expect(followed.querySelector('svg')).toBeTruthy();
    expect(followed.hasAttribute('title')).toBe(false);
    fireEvent.click(followed);
    expect(screen.getByRole('button',{name:'分组'})).toBeTruthy();
    expect(screen.queryByRole('button',{name:'编辑分类 分组'})).toBeNull();
    fireEvent.contextMenu(followed);
    expect(screen.queryByRole('menuitem',{name:'重命名'})).toBeNull();
    expect(screen.queryByRole('menuitem',{name:'复制到共享话术'})).toBeNull();
    fireEvent.click(screen.getByRole('menuitem',{name:'新增本人一级分类'}));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('新增一级分类')).toBeTruthy();
  });
  it('成员分类停留 300ms 显示来源，移开或滚动撤下，话术预览带完整路径', () => {
    vi.useFakeTimers();
    try {
      const { key } = setupMember(); view();
      const tab = screen.getByRole('button', { name: '常用 · 来自成员002 · 只读' });
      const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
      fireEvent.mouseEnter(tab, { clientX: 42, clientY: 80 }); tick(200);
      fireEvent.mouseMove(tab, { clientX: 62, clientY: 85 }); tick(99);
      expect(screen.queryByRole('tooltip')).toBeNull();
      tick(1);
      const tip = screen.getByRole('tooltip');
      expect(tip.textContent).toBe('来自成员002 · 只读');
      expect([tip.style.left, tip.style.top]).toEqual(['70px', '99px']);
      fireEvent.mouseMove(tab, { clientX: 66, clientY: 84 });
      expect([tip.style.left, tip.style.top]).toEqual(['70px', '99px']);
      fireEvent.mouseLeave(tab);
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.mouseEnter(tab); fireEvent.scroll(tab.parentElement!); tick(300);
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.click(tab);
      fireEvent.mouseEnter(document.querySelector('[data-row="' + key + '"] [data-preview-text]')!); tick(240);
      expect(call).toHaveBeenCalledWith('show_phrase_preview', expect.objectContaining({ id: key, source: '成员002 / 常用 / 分组' }));
    } finally { vi.useRealTimers(); }
  });
  it('话术继承分类只读；仍可投递与下载，序号使用含授权版本的来源引用', async () => {
    const {key}=setupMember();view();
    fireEvent.click(screen.getByRole('button',{name:'常用 · 来自成员002 · 只读'}));
    expect(mapping()?.ids).toEqual([key]);
    const row=document.querySelector(`[data-row="${key}"]`)!;
    fireEvent.contextMenu(row);
    for (const name of ['编辑话术','话术设置','新建话术','整理话术','移入回收站']) expect(screen.queryByRole('menuitem',{name})).toBeNull();
    fireEvent.click(screen.getByRole('menuitem',{name:'下载全部素材'}));
    await waitFor(()=>expect(call).toHaveBeenCalledWith('download_member_materials',{ids:[key],attachments:true}));
    fireEvent.click(row);
    await waitFor(()=>expect(call).toHaveBeenCalledWith('deliver_content',expect.objectContaining({id:key,kind:'phrase'})));
  });
  it.each([false, true])('成员话术可设置或清除自己的快捷键，正文仍只读（清除=%s）', async remove => {
    const { key } = setupMember(); view();
    vi.mocked(call).mockImplementation(async (name, args) => name === 'validate_phrase_shortcut' ? args?.shortcut : null);
    fireEvent.click(screen.getByRole('button', { name: '常用 · 来自成员002 · 只读' }));
    fireEvent.contextMenu(document.querySelector(`[data-row="${key}"]`)!);
    fireEvent.click(screen.getByRole('menuitem', { name: '自定义快捷键' }));
    expect(screen.getByText('仅保存在本机当前账号，不影响来源成员的话术。')).toBeTruthy();
    await waitFor(() => expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(false));
    if (remove) fireEvent.click(screen.getByRole('button', { name: '删除话术快捷键' }));
    else fireEvent.keyDown(screen.getByRole('textbox', { name: '第一个按键' }), { key: 'k', code: 'KeyK', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('save_member_shortcut', { id: key, shortcut: remove ? '' : 'Ctrl+K', sessionEpoch: 7 }));
    expect(vi.mocked(call).mock.calls.some(([name]) => name === 'save_phrase')).toBe(false);
  });
  it('本人移动选择器排除只读分类；右键本人分类不受当前跟随分类影响', async () => {
    setupMember();view();
    fireEvent.contextMenu(document.querySelector('[data-row="A"]')!);
    fireEvent.click(screen.getByRole('menuitem',{name:'整理话术'}));
    fireEvent.click(screen.getByRole('menuitem',{name:'移动到分类…'}));
    expect(screen.getAllByRole('option').map(c=>c.textContent).some(s=>s?.includes('成员002'))).toBe(false);
    expect(document.querySelector('select[name="root"]')?.querySelector('option[value^="member-category:"]')).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'取消'}));
    fireEvent.click(screen.getByRole('button',{name:'常用 · 来自成员002 · 只读'}));
    fireEvent.contextMenu(screen.getByRole('button',{name:/^其他$/}));
    fireEvent.click(screen.getByRole('menuitem',{name:'返回，其他'}));
    fireEvent.click(screen.getByRole('menuitem',{name:'新增话术'}));
    await waitFor(()=>expect(openWindow).toHaveBeenCalledWith('editor','','','','other','',''));
  });
});

it('共享A界面全局搜索同ID的个人与共享B结果，编辑按结果来源且筛选不改变浏览库', async () => {
  const status = teamFixture();
  const shared = { ...phrase('team:B-team:shared:1:1', null, 'B-team-root'), title: '共享B结果', contentRef: { source: 'team' as const, teamId: 'B-team', id: 'shared', revision: 1, lifecycleVersion: 1 } };
  const personal = { ...phrase('shared'), title: '个人同ID结果', contentRef: { source: 'private' as const, libraryId: 'personal', id: 'shared', revision: 2 } };
  const hits: SearchHit[] = [personal, shared].map(p => ({ id: 'shared', kind: 'phrase', phrase: p, file: null }));
  vi.mocked(call).mockImplementation(async name => name === 'search_scoped_content' ? hits : name === 'get_team_view' ? { team: status.teams[1], categories: [], phrases: [shared], offline: false } : null);
  view(); fireEvent.click(screen.getByRole('button', { name: /^共享话术(?:：.+)?$/ })); fireEvent.click(screen.getByRole('menuitem', { name: /^售前小组/ }));
  await screen.findByText('售前小组话术');
  fireEvent.change(screen.getByRole('textbox', { name: '搜索话术、文件、知识' }), { target: { value: '结果' } });
  await screen.findByRole('button', { name: '直接发送 共享B结果' }); await screen.findByRole('button', { name: '直接发送 个人同ID结果' });
  expect(mapping()?.ids).toEqual(['private:personal:phrase:shared:2', 'team:B-team:shared:1:1']);
  const rows = document.querySelectorAll('#search-results [data-row]'); expect(rows).toHaveLength(2); expect(rows[0].getAttribute('data-row')).not.toBe(rows[1].getAttribute('data-row'));
  fireEvent.contextMenu(rows[1]); const sharedEdit = await screen.findByRole('menuitem', { name: '编辑话术' }); await act(async () => { fireEvent.click(sharedEdit); });
  expect(openWindow).toHaveBeenLastCalledWith('editor', shared.id, '', '', '', '', 'B-team');
  fireEvent.focus(screen.getByRole('textbox', { name: '搜索话术、文件、知识' }));
  fireEvent.contextMenu(document.querySelectorAll('#search-results [data-row]')[0]); const privateEdit = await screen.findByRole('menuitem', { name: '编辑话术' }); await act(async () => { fireEvent.click(privateEdit); });
  expect(openWindow).toHaveBeenLastCalledWith('editor', personal.id);
  fireEvent.keyDown(screen.getByRole('textbox', { name: '搜索话术、文件、知识' }), { key: 'Escape' });
  await screen.findByText('售前小组话术'); expect(screen.queryByText('共享B结果')).toBeNull();
});

it('首击只为缺失素材预取对应修订，取消待提交单击时没有投递', async () => {
  const item: Phrase = { ...phrase('A'), ready: false, contentRef: { source: 'private', libraryId: 'scope', id: 'A', revision: 8 } };
  render(<MainWindow library={{ ...library, libraryId: 'scope', phrases: [item] }} refresh={vi.fn(async () => {})} />);
  fireEvent.click(document.querySelector('[data-row="A"]')!, { detail: 1 });
  expect(call).toHaveBeenCalledWith('get_target', { forClick: true, prepareId: 'private:scope:phrase:A:8' });
  fireEvent.keyDown(document, { key: 'Escape' });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 280)); });
  expect(call).not.toHaveBeenCalledWith('deliver_content', expect.anything());
});

it('话术单击插入，固定首次点击的目标和剪贴板序号，完成后清除高亮', async () => {
  let target = { hwnd: 1, focus: 2, pid: 3, clipboardSequence: 10, inputEpoch: 100 };
  vi.mocked(call).mockImplementation(async name => name === 'get_target' ? target : name === 'double_click_time' ? 100 : name === 'deliver_content' ? { status: 'submitted', completedSegments: 1 } : null);
  view();
  await act(async () => {});
  const group = screen.getByRole('button', { name: '后组' });
  fireEvent.click(group);
  expect(group.getAttribute('aria-expanded')).toBe('false');
  const row = document.querySelector('[data-row="B"]')!;
  fireEvent.click(row, { detail: 1 });
  expect(row.getAttribute('aria-selected')).toBe('true');
  expect(call).not.toHaveBeenCalledWith('deliver_content', expect.anything());
  expect(call).toHaveBeenCalledWith('get_target', { forClick: true });
  target = { hwnd: 10, focus: 20, pid: 30, clipboardSequence: 11, inputEpoch: 101 };
  await waitFor(() => expect(call).toHaveBeenCalledWith('deliver_content', { id: 'B', kind: 'phrase', mode: 'insert', target: { hwnd: 1, focus: 2, pid: 3, clipboardSequence: 10, inputEpoch: 100 } }));
  await waitFor(() => expect(row.getAttribute('aria-selected')).toBe('false'));
  expect(group.getAttribute('aria-expanded')).toBe('false');
});

it('系统双击间隔较长时等待最多 250 毫秒，超时后的第二下不再投递', async () => {
  vi.useFakeTimers();
  try {
    const defaultCall = vi.mocked(call).getMockImplementation()!;
    vi.mocked(call).mockImplementation((name, args) => name === 'double_click_time' ? Promise.resolve(500) : defaultCall(name, args));
    view();
    await act(async () => {});
    const row = document.querySelector('[data-row="A"]')!;
    const actions = () => vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content').map(([, args]) => args?.mode);

    fireEvent.click(row, { detail: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(actions()).toEqual([]);
    fireEvent.click(row, { detail: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(actions()).toEqual(['send']);

    fireEvent.click(row, { detail: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(actions()).toEqual(['send', 'insert']);
    act(() => callbacks.get('tauri://blur')!({ payload: null }));
    fireEvent.click(row, { detail: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(actions()).toEqual(['send', 'insert']);
  } finally {
    vi.useRealTimers();
  }
});

it('话术双击只发送一次，快速点击不同行各插入一次', async () => {
  view();
  const a = document.querySelector('[data-row="A"]')!, b = document.querySelector('[data-row="B"]')!;
  const actions = () => vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content').map(([, args]) => [args?.id, args?.mode]);
  fireEvent.click(a, { detail: 1 });
  fireEvent.click(a, { detail: 2 });
  fireEvent.doubleClick(a, { detail: 2 });
  fireEvent.click(a, { detail: 3 });
  await waitFor(() => expect(a.getAttribute('aria-selected')).toBe('false'));
  expect(actions()).toEqual([['A', 'send']]);
  fireEvent.click(a, { detail: 1 });
  fireEvent.click(b, { detail: 2 });
  await waitFor(() => expect(b.getAttribute('aria-selected')).toBe('false'));
  expect(actions()).toEqual([['A', 'send'], ['A', 'insert'], ['B', 'insert']]);
});

it.each(['interrupted', 'failed', 'reject', 'get_target'])('首条点击遇到 %s，保留原因并停止后续双击直发', async status => {
  vi.useFakeTimers();
  try {
    const base = vi.mocked(call).getMockImplementation()!;
    let firstTarget = true;
    vi.mocked(call).mockImplementation(async (name, args) => {
      if (name === 'get_target' && firstTarget) {
        firstTarget = false;
        if (status === 'get_target') throw new Error('无法取得原目标');
      }
      if (name !== 'deliver_content' || args?.id !== 'A') return base(name, args);
      callbacks.get('tauri://blur')!({ payload: null });
      if (status === 'reject') throw new Error('准备中止');
      return { status, error: '原目标变化', completedBlocks: status === 'failed' ? 0 : 1, completedSegments: 0 };
    });
    view();
    await act(async () => {});
    const a = document.querySelector('[data-row="A"]')!, b = document.querySelector('[data-row="B"]')!;
    fireEvent.click(a, { detail: 1 });
    fireEvent.click(b, { detail: 1 });
    fireEvent.click(b, { detail: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content').map(([, args]) => args?.id)).toEqual(status === 'get_target' ? [] : ['A']);
    act(() => callbacks.get('delivery-session-changed')!({ payload: null }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(status === 'get_target' ? '无法取得原目标' : status === 'reject' ? '准备中止' : '原目标变化');
    fireEvent.click(within(alert).getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(screen.getByRole('alert').textContent).toContain('后续点击未执行');
    expect(b.getAttribute('aria-selected')).toBe('false');
  } finally { vi.useRealTimers(); }
});

it('首条已提交但原生解除忙碌通知迟到，已受理的单击仍按序各投递一次', async () => {
  vi.useFakeTimers();
  try {
    const base = vi.mocked(call).getMockImplementation()!;
    vi.mocked(call).mockImplementation(async (name, args) => {
      if (name === 'deliver_content' && args?.id === 'A') {
        callbacks.get('delivery-busy')!({ payload: true });
        callbacks.get('tauri://blur')!({ payload: null });
      }
      return base(name, args);
    });
    view();
    await act(async () => {});
    for (const id of ['A', 'B']) fireEvent.click(document.querySelector(`[data-row="${id}"]`)!, { detail: 1 });
    await act(async () => { await vi.advanceTimersByTimeAsync(270); });
    fireEvent.click(document.querySelector('[data-row="C"]')!, { detail: 1 });
    act(() => callbacks.get('delivery-busy')!({ payload: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'deliver_content').map(([, args]) => [args?.id, args?.mode])).toEqual([['A', 'insert'], ['B', 'insert']]);
  } finally { vi.useRealTimers(); }
});

it('原生发送按钮已移动或点击已被拦截，显示原因且不重放', async () => {
  vi.stubGlobal('__TAURI_INTERNALS__', {});
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  try {
    view();
    await act(async () => {});
    for (const event of ['delivery-click', 'delivery-click-error']) {
      expect(listen).toHaveBeenCalledWith(event, expect.any(Function), { target: 'main' });
    }
    act(() => callbacks.get('delivery-click')!({ payload: { version: -1, index: 0, ticket: 8 } }));
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('按钮');
    fireEvent.click(within(alert).getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    act(() => callbacks.get('delivery-click-error')!({ payload: '剪贴板已变化' }));
    expect(screen.getByRole('alert').textContent).toContain('剪贴板已变化');
    expect(call).not.toHaveBeenCalledWith('deliver_content', expect.anything());
  } finally { vi.unstubAllGlobals(); }
});

it('等待单击时键盘接管清除原队列，下次明确按 Enter 仍正常插入', async () => {
  vi.useFakeTimers();
  try {
    view();
    await act(async () => {});
    const a = document.querySelector('[data-row="A"]')!, b = document.querySelector('[data-row="B"]')!;
    fireEvent.click(a, { detail: 1 });
    fireEvent.keyDown(a, { key: 'ArrowDown' });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(call).not.toHaveBeenCalledWith('deliver_content', expect.anything());
    fireEvent.keyDown(b, { key: 'Enter' });
    await act(async () => {});
    expect(call).toHaveBeenCalledWith('deliver_content', expect.objectContaining({ id: 'B', mode: 'insert', triggerKey: 13 }));
  } finally { vi.useRealTimers(); }
});

it('两次点击之间会话变化，即使原窗口与焦点句柄不变也不发送', async () => {
  vi.useFakeTimers();
  try {
    view();
    await act(async () => {});
    const a = document.querySelector('[data-row="A"]')!;
    fireEvent.click(a, { detail: 1 });
    act(() => callbacks.get('delivery-session-changed')!({ payload: null }));
    fireEvent.click(a, { detail: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(call).not.toHaveBeenCalledWith('deliver_content', expect.anything());
    expect(screen.getByRole('alert').textContent).toContain('会话');
  } finally { vi.useRealTimers(); }
});

it('话术失败保留回执并清除高亮，窗口失焦取消待提交单击', async () => {
  view();
  const row = document.querySelector('[data-row="A"]')!;
  vi.mocked(call).mockImplementation(async name => name === 'get_target' ? { hwnd: 1, focus: 2, pid: 3 } : name === 'deliver_content' ? { status: 'failed', completedSegments: 0, completedBlocks: 0, error: '目标变化' } : name === 'search_scoped_content' ? [] : null);
  fireEvent.click(row);
  await screen.findByRole('alert');
  expect(row.getAttribute('aria-selected')).toBe('false');
  fireEvent.click(row, { detail: 1 });
  expect(row.getAttribute('aria-selected')).toBe('true');
  await waitFor(() => expect(callbacks.has('tauri://blur')).toBe(true));
  act(() => callbacks.get('tauri://blur')!({ payload: null }));
  expect(row.getAttribute('aria-selected')).toBe('false');
});

it('左侧吸附配置更新主窗口方向标记、发送箭头与吸附图标方向，不影响右侧默认', async () => {
  const leftLibrary: Library = { ...library, settings: { ...library.settings, dockSide: 'left', dock: true } };
  const rightLibrary: Library = { ...library, settings: { ...library.settings, dockSide: 'right', dock: false } };
  vi.mocked(call).mockImplementation(async name => name === 'search_scoped_content' ? [{ id: 'A', kind: 'phrase', phrase: library.phrases[0], file: null }] : null);
  const { rerender } = render(<MainWindow library={leftLibrary} refresh={vi.fn(async () => {})} />);
  const main = document.querySelector('.main-window')!;
  expect(main.getAttribute('data-dock-side')).toBe('left');
  expect(document.querySelector('[data-row="A"] .send-arrow')?.getAttribute('data-direction')).toBe('right');
  expect(screen.getByRole('button', { name: '吸附' }).querySelector('path')?.getAttribute('d')).toBe('M17 4H9a6 6 0 0 0 0 12h8v-3H9a3 3 0 0 1 0-6h8V4Z');
  const search = screen.getByRole('textbox', { name: '搜索话术、文件' });
  fireEvent.focus(search);
  fireEvent.change(search, { target: { value: 'A' } });
  await waitFor(() => expect(document.querySelector('#search-results [data-row="A"] .send-arrow')?.getAttribute('data-direction')).toBe('right'));
  rerender(<MainWindow library={rightLibrary} refresh={vi.fn(async () => {})} />);
  expect(main.getAttribute('data-dock-side')).toBe('right');
  expect(document.querySelector('[data-row="A"] .send-arrow')?.getAttribute('data-direction')).toBe('left');
  const dock = screen.getByRole('button', { name: '吸附' });
  expect(dock.getAttribute('aria-pressed')).toBe('false');
  expect(dock.querySelector('mask')).toBeNull();
  expect(dock.querySelector('path')?.getAttribute('d')).toBe('M3 4h8a6 6 0 0 1 0 12H3v-3h8a3 3 0 0 0 0-6H3V4Z');
  rerender(<MainWindow library={{ ...leftLibrary, settings: { ...leftLibrary.settings, dock: false } }} refresh={vi.fn(async () => {})} />);
  expect(screen.getByRole('button', { name: '吸附' }).querySelector('path')?.getAttribute('d')).toBe('M17 4H9a6 6 0 0 0 0 12h8v-3H9a3 3 0 0 1 0-6h8V4Z');
});

it('标题栏开启吸附时切换方向，防连点并在保存失败时回滚', async () => {
  let saved: Library = { ...library, libraryId: 'private-dock', settingsRevision: 1, settings: { ...library.settings, dock: true, dockSide: 'right' } };
  let release: (() => void) | undefined; let fail = false;
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name !== 'patch_settings') return null;
    await new Promise<void>(resolve => { release = resolve; });
    if (fail) throw new Error('写入失败');
    saved = { ...saved, settingsRevision: (saved.settingsRevision ?? 0) + 1, settings: { ...saved.settings, ...(args as { patch: Partial<Library['settings']> }).patch } };
    return { settings: saved.settings, revision: saved.settingsRevision };
  });
  const { rerender } = render(<MainWindow library={saved} refresh={vi.fn(async () => {})} />);
  const toLeft = screen.getByRole('button', { name: '切换到左侧吸附' }) as HTMLButtonElement;
  expect(toLeft.disabled).toBe(false);
  expect(toLeft.querySelector('path')?.getAttribute('d')).toBe('M3 4v12M17 10H7M11 6l-4 4 4 4');
  fireEvent.click(toLeft); fireEvent.click(toLeft);
  await waitFor(() => expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'patch_settings')).toHaveLength(1));
  expect(toLeft.disabled).toBe(true);
  await act(async () => release?.());
  await waitFor(() => expect(screen.getByRole('button', { name: '切换到右侧吸附' }).querySelector('path')?.getAttribute('d')).toBe('M17 4v12M3 10h10M9 6l4 4-4 4'));
  expect(document.querySelector('.main-window')?.getAttribute('data-dock-side')).toBe('left');
  rerender(<MainWindow library={saved} refresh={vi.fn(async () => {})} />);
  fail = true;
  fireEvent.click(screen.getByRole('button', { name: '切换到右侧吸附' }));
  await waitFor(() => expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'patch_settings')).toHaveLength(2));
  await act(async () => release?.());
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('写入失败'));
  expect(document.querySelector('.main-window')?.getAttribute('data-dock-side')).toBe('left');
  expect((screen.getByRole('button', { name: '切换到右侧吸附' }) as HTMLButtonElement).disabled).toBe(false);
});

it('独立窗口移动到屏幕另一侧，右键磁铁一次保存两个吸附开关', async () => {
  const settings = { ...library.settings, dock: false, dockCommon: true, dockSide: 'right' as const };
  render(<MainWindow library={{ ...library, settings }} refresh={vi.fn(async () => {})} />);
  fireEvent.click(screen.getByRole('button', { name: '移到屏幕左侧' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('window_action', { action: 'move-left' }));
  expect(call).not.toHaveBeenCalledWith('patch_settings', expect.anything());
  fireEvent.contextMenu(screen.getByRole('button', { name: '吸附' }));
  expect(screen.getByRole('menuitemradio', { name: '仅底栏吸附' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('menuitemradio', { name: '完全独立' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', expect.objectContaining({ patch: { dock: false, dockCommon: false } })));
});

it('独立窗口无目标时主动复制，只触发复制操作', async () => {
  vi.mocked(call).mockImplementation(async name => name === 'delivery_target_status' ? '请先点击输入框' : null);
  view();
  const copy = (await screen.findAllByRole('button', { name: /^复制话术 / }))[0];
  fireEvent.click(copy); fireEvent.doubleClick(copy);
  await waitFor(() => expect(call).toHaveBeenCalledWith('copy_phrase', expect.anything()));
  expect(call).not.toHaveBeenCalledWith('deliver_content', expect.anything());
});

it('临时搜索失败后保留结果，重试成功才收回当前窗口', async () => {
  const previous = vi.mocked(call).getMockImplementation()!;
  let failed = true;
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name === 'search_scoped_content') return [{ id: 'A', kind: 'phrase', phrase: library.phrases[0], file: null }];
    if (name === 'deliver_content' && failed) return { status: 'failed', error: '输入目标已失效' };
    return previous(name, args);
  });
  view();
  await act(async () => callbacks.get('ui-action')?.({ payload: 'search:51' }));
  const input = screen.getByLabelText('搜索话术、文件');
  fireEvent.change(input, { target: { value: 'A' } });
  await screen.findByText('Enter 插入');
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyUp(input, { key: 'Enter' });
  await screen.findByText(/输入目标已失效/);
  expect(screen.getByRole('listbox', { name: '搜索结果' })).toBeTruthy();
  expect(call).not.toHaveBeenCalledWith('window_action', expect.objectContaining({ action: 'finish-search' }));
  failed = false;
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(call).toHaveBeenCalledWith('window_action', { action: 'finish-search', searchId: 51 }));
});
