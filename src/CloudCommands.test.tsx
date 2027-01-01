import { WindowCloseScope } from './close';
import { act, cleanup, fireEvent, render as testingRender, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { call, useTeams } from './api';
import { CloudCenter } from './CloudCenter';
import TeamKnowledge from './TeamKnowledge';
import type { CloudCommand, CloudCommandsView, TeamStatus, TeamUser } from './types';
const render = (element: import('react').ReactNode) => testingRender(element, { wrapper: WindowCloseScope });

const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
const windows = vi.hoisted(() => ({ close: vi.fn(), onCloseRequested: vi.fn(async () => () => {}), onDragDropEvent: vi.fn(async () => () => {}) }));
vi.mock('./api', () => ({ call: vi.fn(), useTeams: vi.fn(), useTeamView: () => ({ view: null }) }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (name, handler) => { events.set(name, handler); return () => events.delete(name); }) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => windows }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ confirm: vi.fn(async () => true) }));
const raw = '  curl -fsSL "https://example.test/install?a=1&b=2" | sh \\\n  --path="$HOME"\n';
const command: CloudCommand = { id: 'one', name: '安装工具', category: 'Linux', description: '先核对来源\n然后运行', body: raw, revision: 3, updatedAt: 20, maintainedBy: 'maintainer', maintainerName: '维护人甲', deletedAt: null };
const viewer: TeamUser = { id: 'viewer', username: 'worker', displayName: '', contact: '', admin: false, disabled: false, mustChangePassword: false, canCreateTeams: false, cloudCommandPermissions: { canUse: true, canManage: false, version: 1 } };
let status: TeamStatus;
function api(commandName: string, args?: Record<string, unknown>): unknown {
  if (commandName === 'get_company_files') return { files: [], uploads: [], version: 1 };
  if (commandName === 'get_company_transfers') return [];
  if (commandName === 'get_cloud_commands') return { commands: [command], categories: ['','Linux'], total: 1 } satisfies CloudCommandsView;
  if (commandName === 'get_cloud_command') return command;
  if (commandName === 'team_admin' && args?.action === 'users') return [viewer];
  return null;
}
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open',''); };
  status = { sessionEpoch: 1, server: 'server', username: 'worker', user: { ...viewer }, teams: [], offline: false, cloudCommands: true, companyFiles: true, companyFilePermissions: true };
  vi.mocked(useTeams).mockImplementation(() => ({ status, version: 1, loaded: true }));
  vi.mocked(call).mockImplementation(async (name,args) => api(name,args));
});
afterEach(() => { cleanup(); events.clear(); vi.clearAllMocks(); });
async function openCommands() { fireEvent.click(screen.getByRole('tab', { name: '云命令' })); await screen.findByRole('button', { name: /安装工具.*Linux/ }); await screen.findByRole('button', { name: '复制命令' }); }
function maintainer() { status = { ...status, user: { ...viewer, cloudCommandPermissions: { canUse: true, canManage: true, version: 1 } } }; }

it('只请求连续输入的最终关键词，同一修订的命令正文直接复用', async () => {
  render(<CloudCenter />); await openCommands();
  const input = screen.getByRole('textbox', { name: '搜索云命令' });
  for (const value of ['安', '安装', '安装工具']) fireEvent.change(input, { target: { value } });
  expect(screen.queryByRole('button', { name: '复制命令' })).toBeNull();
  await screen.findByRole('button', { name: '复制命令' });
  const requests = vi.mocked(call).mock.calls.filter(([name]) => name === 'get_cloud_commands');
  expect(requests.map(([, args]) => (args?.query as { q: string }).q)).toEqual(['', '安装工具']);
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'get_cloud_command')).toHaveLength(1);
});

it('目录和搜索慢加载时按列表占位，返回空结果再显示空态', async () => {
  let resolve!: (view: CloudCommandsView) => void;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_cloud_commands' ? new Promise<CloudCommandsView>(done => { resolve = done; }) : api(name, args));
  render(<CloudCenter />); fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
  expect((await screen.findByRole('status')).textContent).toBe('正在加载命令…');
  expect(screen.getByRole('status').closest('[aria-busy="true"]')).toBeNull();
  await act(async () => resolve({ commands: [], categories: [], total: 0 }));
  expect(screen.getByText('暂无云命令')).toBeTruthy(); expect(screen.queryByRole('status')).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: '搜索云命令' }), { target: { value: '未找到' } });
  expect(screen.queryByText('没有匹配的命令')).toBeNull();
  expect(await screen.findByText('正在加载命令…')).toBeTruthy();
  await act(async () => resolve({ commands: [], categories: [], total: 0 })); expect(screen.getByText('没有匹配的命令')).toBeTruthy();
});

it('首次读取失败撤下骨架，重试继续等待；断网及旧会话回执不能恢复骨架或正文', async () => {
  let reject!: (error: Error) => void, resolve!: (view: CloudCommandsView) => void;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_cloud_commands' ? new Promise<CloudCommandsView>((done, fail) => { resolve = done; reject = fail; }) : api(name, args));
  const view = render(<CloudCenter />); fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
  await act(async () => reject(new Error('连接超时，请重试')));
  expect(screen.getByText('加载失败，请刷新重试')).toBeTruthy(); expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '刷新' })); await screen.findByRole('status');
  const old = resolve;
  status = { ...status, offline: true }; view.rerender(<CloudCenter />); expect(screen.queryByRole('status')).toBeNull();
  await act(async () => old({ commands: [command], categories: [], total: 1 })); expect(screen.queryByText(command.name)).toBeNull();
  status = { ...status, sessionEpoch: 2, offline: false }; view.rerender(<CloudCenter />);
  fireEvent.click(screen.getByRole('tab', { name: '云命令' })); expect((await screen.findByRole('status')).textContent).toBe('正在加载命令…');
  await act(async () => resolve({ commands: [command], categories: [], total: 1 })); await screen.findByRole('button', { name: '复制命令' });
  expect(screen.queryByRole('status')).toBeNull();
});

it('命令详情读取独立于列表，慢请求不误报未选择，同版本刷新保留正文', async () => {
  let finish!: (detail: CloudCommand) => void;
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_cloud_command'
    ? new Promise<CloudCommand>(resolve => { finish = resolve; }) : api(name, args));
  render(<CloudCenter />);
  fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
  await screen.findByText('正在读取命令详情…');
  expect(screen.queryByText('选择命令，阅读详情后复制')).toBeNull();
  expect(screen.queryByRole('button', { name: '复制命令' })).toBeNull();
  await act(async () => finish(command));
  const code = document.querySelector('.command-code code');
  expect(code?.textContent).toBe(raw);
  await act(async () => events.get('cloud-commands-changed')?.({ payload: 1 }));
  expect(document.querySelector('.command-code code')).toBe(code);
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'get_cloud_command')).toHaveLength(1);
});

it('连续选择命令时，先前的详情迟到不会覆盖当前正文和说明', async () => {
  let finish!: (detail: CloudCommand) => void;
  const second = { ...command, id: 'two', name: '查看版本', description: '查看工具版本', body: 'tool --version' };
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name === 'get_cloud_commands') return { commands: [command, second], categories: [], total: 2 };
    if (name === 'get_cloud_command') return args?.id === second.id ? second : new Promise<CloudCommand>(resolve => { finish = resolve; });
    return api(name, args);
  });
  render(<CloudCenter />);
  fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
  fireEvent.click(await screen.findByRole('button', { name: /查看版本/ }));
  await screen.findByText(second.body);
  await act(async () => finish(command));
  expect(document.querySelector('.command-code code')?.textContent).toBe(second.body);
  expect(document.querySelector('.command-description')?.textContent).toBe(second.description);
  expect(screen.queryByRole('button', { name: '复制说明' })).toBeNull();
});

it('读取详情失败保留目录和返回入口，重试恢复当前命令', async () => {
  let failed = false;
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (!failed && name === 'get_cloud_command') { failed = true; throw new Error('详情暂不可用'); }
    return api(name, args);
  });
  render(<CloudCenter />);
  fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
  await screen.findByText(/详情暂不可用/);
  expect(document.querySelector('.command-list-row')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: '复制命令' });
  expect(screen.queryByText(/详情暂不可用/)).toBeNull();
});

it('默认云文件，未授权普通账号不显示命令入口，旧服务端仅向管理员提示升级', async () => {
  status = { ...status, user: { ...viewer, cloudCommandPermissions: undefined } };
  const view = render(<CloudCenter />); expect(screen.getByText('闪云中心')).toBeTruthy(); expect(screen.queryByRole('tab', { name: '云命令' })).toBeNull();
  expect(screen.getByRole('tab', { name: '云文件' }).getAttribute('aria-selected')).toBe('true');
  expect(call).not.toHaveBeenCalledWith('get_cloud_commands',expect.anything());
  status = { ...status, cloudCommands: false, user: { ...viewer, admin: true } }; view.rerender(<CloudCenter />);
  expect(screen.getByText(/升级服务端后可用；云文件不受影响/)).toBeTruthy();
});

it('使用者直接阅读原样正文，复制只传所见修订号，不显示维护操作', async () => {
  render(<CloudCenter />); await openCommands();
  const code = document.querySelector('.command-code code'); expect(code?.textContent).toBe(raw);
  expect(screen.getByText(/维护人：维护人甲/)).toBeTruthy(); expect(screen.queryByRole('button', { name: '新建命令' })).toBeNull(); expect(screen.queryByRole('button', { name: '编辑' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '复制命令' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('copy_cloud_command',{ sessionEpoch: 1,id: 'one',expectedRevision: 3 }));
  expect(await screen.findByText('命令已原样复制，尚未执行。')).toBeTruthy();
  expect(vi.mocked(call).mock.calls.some(([name]) => /deliver|send|execute/.test(name))).toBe(false);
});

it('搜索、单层分类和分页使用服务端条件，切换模块不卸载文件监听', async () => {
  vi.mocked(call).mockImplementation(async (name,args) => name === 'get_cloud_commands' ? { commands: [command], categories: ['','Linux'], total: 23 } : api(name,args));
  render(<CloudCenter />); await openCommands();
  fireEvent.change(screen.getByRole('textbox',{ name: '搜索云命令' }),{ target: { value: '工具' } });
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_cloud_commands',{ sessionEpoch: 1,query: { q: '工具',category: null,recycled: false,offset: 0,limit: 10 } }));
  fireEvent.change(screen.getByRole('combobox',{ name: '命令分类' }),{ target: { value: '=Linux' } });
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_cloud_commands',expect.objectContaining({ query: expect.objectContaining({ category: 'Linux' }) })));
  fireEvent.click(await screen.findByRole('button',{ name: '命令下一页' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_cloud_commands',expect.objectContaining({ query: expect.objectContaining({ offset: 10 }) })));
  const listener = events.get('company-transfer');
  fireEvent.click(screen.getByRole('tab',{ name: '云文件' })); fireEvent.click(screen.getByRole('tab',{ name: '云命令' })); expect(events.get('company-transfer')).toBe(listener);
  expect((screen.getByRole('textbox',{ name: '搜索云命令' }) as HTMLInputElement).value).toBe('工具');
});

it('分类星号及未分类均按字面值筛选，不与全部分类混淆', async () => {
  vi.mocked(call).mockImplementation(async (name,args) => name === 'get_cloud_commands' ? { commands: [command],categories: ['*',''],total: 1 } : api(name,args));
  render(<CloudCenter />); await openCommands();
  fireEvent.change(screen.getByRole('combobox',{ name: '命令分类' }),{ target: { value: '=*' } });
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_cloud_commands',expect.objectContaining({ query: expect.objectContaining({ category: '*' }) })));
  await screen.findByRole('button',{ name: '复制命令' });
  fireEvent.change(screen.getByRole('combobox',{ name: '命令分类' }),{ target: { value: '=' } });
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_cloud_commands',expect.objectContaining({ query: expect.objectContaining({ category: '' }) })));
});

it('维护者表单冲突保留草稿及原修订，不自动重试保存', async () => {
  maintainer(); vi.mocked(call).mockImplementation(async (name,args) => { if (name === 'save_cloud_command') throw new Error('409: 内容已更新，草稿已保留'); return api(name,args); });
  render(<CloudCenter />); await openCommands(); fireEvent.click(screen.getByRole('button',{ name: '编辑' }));
  fireEvent.change(screen.getByRole('textbox',{ name: '名称' }),{ target: { value: '我的草稿' } });
  fireEvent.click(screen.getByRole('button',{ name: '保存命令' }));
  expect(await screen.findByText(/409: 内容已更新/)).toBeTruthy(); expect((screen.getByRole('textbox',{ name: '名称' }) as HTMLInputElement).value).toBe('我的草稿');
  expect(call).toHaveBeenCalledWith('save_cloud_command',{ sessionEpoch: 1,id: 'one',request: { name: '我的草稿',category: 'Linux',description: command.description,body: raw,expectedRevision: 3 } });
  expect(vi.mocked(call).mock.calls.filter(([name]) => name === 'save_cloud_command')).toHaveLength(1);
});

it('断网可读已同步目录与正文，编辑草稿仅留内存且禁止保存，刷新允许重连', async () => {
  maintainer(); const view = render(<CloudCenter />); await openCommands(); fireEvent.click(screen.getByRole('button',{ name: '编辑' }));
  fireEvent.change(screen.getByRole('textbox',{ name: '名称' }),{ target: { value: '内存草稿' } });
  status = { ...status, offline: true }; view.rerender(<CloudCenter />);
  expect(document.querySelector('.command-code code')).not.toBeNull(); expect(document.querySelectorAll('.command-list-row').length).toBeGreaterThan(0);
  expect((screen.getByRole('textbox',{ name: '名称' }) as HTMLInputElement).value).toBe('内存草稿'); expect(screen.getByRole('button',{ name: '保存命令' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button',{ name: '取消' })); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(screen.getByRole('button',{ name: '刷新' })); await waitFor(() => expect(call).toHaveBeenCalledWith('team_refresh'));
  status = { ...status, offline: false }; view.rerender(<CloudCenter />); await screen.findByRole('button',{ name: '复制命令' });
});

it('撤权和切号卸载命令状态，旧账号迟到响应不能恢复正文', async () => {
  let resolve!: (value: CloudCommand) => void;
  vi.mocked(call).mockImplementation(async (name,args) => name === 'get_cloud_command' ? new Promise<CloudCommand>(done => { resolve = done; }) : api(name,args));
  const view = render(<CloudCenter />); fireEvent.click(screen.getByRole('tab',{ name: '云命令' })); await waitFor(() => expect(resolve).toBeTruthy());
  status = { ...status,sessionEpoch: 2,user: { ...viewer,id: 'other',cloudCommandPermissions: { canUse: false,canManage: false,version: 2 } } }; view.rerender(<CloudCenter />);
  await act(async () => { resolve(command); });
  expect(screen.queryByRole('tab',{ name: '云命令' })).toBeNull(); expect(screen.queryByText(command.name)).toBeNull(); expect(document.querySelector('.command-code')).toBeNull();
});

it('在途复制遇到授权版本变化不会锁死界面，也不接受旧成功回执', async () => {
  let resolve!: () => void;
  vi.mocked(call).mockImplementation(async (name,args) => name === 'copy_cloud_command' ? new Promise<void>(done => { resolve = done; }) : api(name,args));
  const view = render(<CloudCenter />); await openCommands(); fireEvent.click(screen.getByRole('button',{ name: '复制命令' }));
  await waitFor(() => expect(resolve).toBeTruthy());
  status = { ...status,user: { ...viewer,cloudCommandPermissions: { canUse: true,canManage: false,version: 3 } } }; view.rerender(<CloudCenter />);
  await act(async () => { resolve(); });
  await waitFor(() => expect(screen.getByRole('button',{ name: '复制命令' }).hasAttribute('disabled')).toBe(false));
  expect(screen.queryByText('命令已原样复制，尚未执行。')).toBeNull();
});

it('旧筛选目录晚到不会覆盖新搜索，服务端复制冲突要求刷新而不复制新版', async () => {
  let resolve!: (value: CloudCommandsView) => void;
  vi.mocked(call).mockImplementation(async (name,args) => { if (name === 'get_cloud_commands' && (args?.query as { q: string }).q === 'old') return new Promise<CloudCommandsView>(done => { resolve = done; }); if (name === 'copy_cloud_command') throw new Error('409: 命令已更新，请刷新后核对；未复制任何内容。'); return api(name,args); });
  render(<CloudCenter />); await openCommands(); fireEvent.change(screen.getByRole('textbox',{ name: '搜索云命令' }),{ target: { value: 'old' } }); await waitFor(() => expect(resolve).toBeTruthy());
  fireEvent.change(screen.getByRole('textbox',{ name: '搜索云命令' }),{ target: { value: 'new' } }); await screen.findByRole('button',{ name: '复制命令' });
  await act(async () => { resolve({ commands: [{ ...command,name: '过期目录' }],total: 1,categories: [] }); }); expect(screen.queryByText('过期目录')).toBeNull();
  fireEvent.click(screen.getByRole('button',{ name: '复制命令' })); expect(await screen.findByText(/未复制任何内容/)).toBeTruthy(); expect(screen.queryByText('命令已原样复制，尚未执行。')).toBeNull();
});

it('维护者回收站可恢复但不能永久删除，服务管理员拥有永久删除入口', async () => {
  maintainer(); vi.mocked(call).mockImplementation(async (name,args) => name === 'get_cloud_command' ? { ...command,deletedAt: 30 } : api(name,args));
  const view = render(<CloudCenter />); fireEvent.click(screen.getByRole('tab',{ name: '云命令' }));
  fireEvent.click(screen.getByLabelText('云命令更多操作')); fireEvent.click(screen.getByRole('button',{ name: '命令回收站' }));
  await screen.findByRole('button',{ name: '复制命令' }); fireEvent.click(screen.getByLabelText('命令管理操作'));
  expect(screen.getByRole('button',{ name: '恢复命令' })).toBeTruthy(); expect(screen.queryByRole('button',{ name: '永久删除' })).toBeNull();
  status = { ...status,user: { ...status.user!,admin: true } }; view.rerender(<CloudCenter />);
  await waitFor(() => expect(screen.getByRole('button',{ name: '复制命令' }).hasAttribute('disabled')).toBe(true));
  fireEvent.click(screen.getByLabelText('命令管理操作')); expect(screen.getByRole('button',{ name: '永久删除' })).toBeTruthy();
});

it('权限管理独立授权，维护自动包含使用，取消使用同步取消维护', async () => {
  status = { ...status, user: { ...viewer, admin: true } };
  let version = 0;
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name === 'team_admin' && args?.action === 'update-user') return ++version;
    if (name === 'team_admin' && args?.action === 'users') {
      return [{ ...viewer, cloudCommandPermissions: { canUse: version === 1, canManage: version === 1, version } }];
    }
    return api(name, args);
  });
  render(<CloudCenter />);
  fireEvent.click(screen.getByRole('button', { name: '权限管理' }));
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.click(dialog.getByRole('tab', { name: '云命令' }));
  const manage = await dialog.findByLabelText('worker的维护命令权限') as HTMLInputElement;
  const use = dialog.getByLabelText('worker的使用命令权限') as HTMLInputElement;
  fireEvent.click(manage);
  expect(use.checked).toBe(true);
  await waitFor(() => expect(use.disabled).toBe(false));
  fireEvent.click(use);
  expect(manage.checked).toBe(false);
  await waitFor(() => expect(manage.disabled).toBe(false));
  expect(vi.mocked(call).mock.calls.filter(([, args]) => args?.action === 'update-user')).toEqual([
    ['team_admin', { action: 'update-user', id: 'viewer', sessionEpoch: 1, request: { cloudCommandPermissions: { canUse: true, canManage: true, expectedVersion: 0 } } }],
    ['team_admin', { action: 'update-user', id: 'viewer', sessionEpoch: 1, request: { cloudCommandPermissions: { canUse: false, canManage: false, expectedVersion: 1 } } }],
  ]);
});


it('首次打开命令才请求目录，支持搜索聚焦、收藏与正文换行', async () => {
  render(<CloudCenter />);
  expect(call).not.toHaveBeenCalledWith('get_cloud_commands', expect.anything());
  await openCommands();
  fireEvent.keyDown(document, { key: 'f', ctrlKey: true });
  expect(document.activeElement).toBe(screen.getByLabelText('搜索云命令'));
  fireEvent.click(screen.getByRole('button', { name: '换行' }));
  expect(document.querySelector('.command-code pre.wrapped')?.textContent).toBe(raw);
  fireEvent.click(screen.getByRole('button', { name: '收藏' }));
  fireEvent.click(screen.getByRole('button', { name: '仅收藏' }));
  await screen.findByRole('button', { name: '已收藏' });
  fireEvent.change(screen.getByLabelText('搜索云命令'), {target: {value: '安装'}});
  await waitFor(() => expect(document.querySelector('.command-list-row mark')?.textContent).toBe('安装'));
  fireEvent.click(screen.getByRole('button', { name: '已收藏' }));
  await screen.findByText('没有匹配的命令');
});

it('窄窗进入命令详情后聚焦返回按钮，返回时恢复选中行及列表位置', async () => {
  const width = window.innerWidth;
  try {
    window.innerWidth = 760;
    render(<CloudCenter />);
    fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
    const row = await screen.findByRole('button', { name: new RegExp(command.name) });
    const list = row.closest('.commands-list')!;
    list.scrollTop = 91;
    fireEvent.click(row);
    const back = screen.getByRole('button', { name: '返回列表' });
    expect(document.activeElement).toBe(back);
    list.scrollTop = 0;
    fireEvent.click(back);
    expect(document.activeElement).toBe(row);
    expect(list.scrollTop).toBe(91);
  } finally { window.innerWidth = width; }
});

it('闪云跨过单栏断点只移交被隐藏的焦点', async () => {
  const width = window.innerWidth;
  try {
    window.innerWidth = 1050;
    render(<CloudCenter />);
    fireEvent.click(screen.getByRole('tab', { name: '云命令' }));
    const row = await screen.findByRole('button', { name: new RegExp(command.name) });
    row.focus();
    fireEvent.click(row);
    window.innerWidth = 760;
    fireEvent.resize(window);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '返回列表' }));
    window.innerWidth = 900;
    fireEvent.resize(window);
    expect(document.activeElement).toBe(row);
    const tab = screen.getByRole('tab', { name: '云命令' });
    tab.focus();
    window.innerWidth = 899;
    fireEvent.resize(window);
    expect(document.activeElement).toBe(tab);
  } finally { window.innerWidth = width; }
});

it('知识库打开相关文章后，焦点跟随新文章', async () => {
  const rows = ['第一篇', '第二篇'].map(title => ({ id: title, title, folder: '手册', revision: 1 }));
  vi.mocked(call).mockImplementation(async (name, args) => {
    if (name !== 'get_team_knowledge') return api(name, args);
    const row = rows.find(item => item.id === args?.article);
    return row ? { ...row, files: [], doc: { ...row, body: '正文', phraseIds: [] }, links: { articles: [rows[1]], commands: [] } } : rows;
  });
  render(<TeamKnowledge status={status} active version={1} publicKnowledge />);
  const link = await screen.findByRole('button', { name: '第二篇' });
  link.focus();
  fireEvent.click(link);
  await screen.findByRole('heading', { name: '第二篇' });
  expect(document.activeElement).toBe(screen.getByLabelText('知识详情'));
});

it('知识目录只收录实际标题，重复标题可精确定位，窄窗返回当前文章', async () => {
  const row = { id: 'guide', title: '操作说明', folder: '手册', revision: 1 };
  const body = '## 开始\n\n~~~\n# 代码注释\n~~~\n\n## 使用 **说明**\n\n## 开始';
  vi.mocked(call).mockImplementation(async (name, args) => name === 'get_team_knowledge'
    ? args?.article ? { ...row, files: [], doc: { ...row, body, note: '', phraseIds: [] } } : [row]
    : api(name, args));
  const width = window.innerWidth;
  const scroll = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  try {
    window.innerWidth = 760;
    render(<TeamKnowledge status={status} active version={1} publicKnowledge />);
    const item = await screen.findByRole('button', { name: /操作说明/ });
    fireEvent.click(item);
    const back = screen.getByRole('button', { name: '返回列表' });
    expect(document.activeElement).toBe(back);
    const outline = await screen.findByLabelText('文章目录');
    expect(within(outline).getAllByRole('option').map(option => option.textContent)).toEqual(['文章目录', '开始', '使用 说明', '开始']);
    fireEvent.change(outline, { target: { value: '2' } });
    expect(document.activeElement).toBe(screen.getAllByRole('heading', { name: '开始' })[1]);
    fireEvent.click(back);
    expect(document.activeElement).toBe(item);
  } finally {
    window.innerWidth = width;
    Element.prototype.scrollIntoView = scroll;
  }
});
