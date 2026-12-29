import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UpdateBadge, UpdateSettings, UpdateWindow, type UpdateStatus } from './Updater';
import { call, closeWindow, openWindow } from './api';

const updates = new Set<(event: { payload: UpdateStatus }) => void>();
const unlisten = vi.fn();
vi.mock('./api', () => ({ call: vi.fn(), openWindow: vi.fn(async () => {}), closeWindow: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async (_name, callback) => { updates.add(callback); return () => { updates.delete(callback); unlisten(); }; }) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '0.2.6') }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    isVisible: async () => true, isFocused: async () => true,
    onFocusChanged: async () => () => {},
  }),
}));
const initial: UpdateStatus = { config: { automatic: true, route: 'default', customProxy: '' }, phase: 'idle', release: null, downloaded: 0, total: null, message: '', lastCheck: 0, revision: 1 };
beforeEach(() => {
  vi.mocked(call).mockResolvedValue(initial);
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
async function mount(status = initial) {
  vi.mocked(call).mockResolvedValue(status);
  render(<UpdateSettings />);
  fireEvent.click(await screen.findByRole('button', { name: '更新设置' }));
  await screen.findByRole('combobox', { name: status.config.channel === 'beta' ? '更新通道' : '下载线路' });
}
function publish(patch: Partial<UpdateStatus>) { act(() => updates.forEach(update => update({ payload: { ...initial, revision: 2, ...patch } }))); }

it('跨栏目搜索下载线路，异步配置加载后展开并聚焦线路', async () => {
  render(<UpdateSettings location={{ target: 'updateRoute' }} />);
  const route = await screen.findByRole('combobox', { name: '下载线路' });
  await waitFor(() => expect(document.activeElement).toBe(route));
  expect(call).not.toHaveBeenCalledWith('save_update_config', expect.anything());
});

it('四种线路可选，自定义地址完整后自动保存，保存不触发检查或下载', async () => {
  await mount();
  vi.mocked(call).mockImplementation(async (name, args) => name === 'save_update_config' ? { ...initial, config: args?.config, revision: 2 } : initial);
  expect(screen.getByLabelText('下载线路').querySelectorAll('option')).toHaveLength(4);
  fireEvent.change(screen.getByLabelText('下载线路'), { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('代理地址'), { target: { value: 'https://example.com/proxy/' } });
  fireEvent.click(screen.getByRole('checkbox'));
  await waitFor(() => expect(call).toHaveBeenCalledWith('save_update_config', { config: { automatic: false, route: 'custom', customProxy: 'https://example.com/proxy/' } }));
  expect(call).not.toHaveBeenCalledWith('check_update'); expect(call).not.toHaveBeenCalledWith('download_update');
  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('check_update'));
  expect(vi.mocked(call).mock.calls.findIndex(([c]) => c === 'save_update_config')).toBeLessThan(vi.mocked(call).mock.calls.findIndex(([c]) => c === 'check_update'));
});

it('代理地址即时提交，编辑中不回填后端补齐的斜杠', async () => {
  await mount({ ...initial, config: { ...initial.config, route: 'custom', customProxy: 'https://old/' } });
  vi.mocked(call).mockImplementation(async (_, args) => {
    const config = args?.config as UpdateStatus['config'];
    return { ...initial, revision: 2, config: { ...config, customProxy: config.customProxy + '/' } };
  });
  const input = screen.getByLabelText('代理地址');
  input.focus();
  await act(async () => { fireEvent.change(input, { target: { value: 'https://new' } }); });
  expect(call).toHaveBeenCalledWith('save_update_config', { config: expect.objectContaining({ customProxy: 'https://new' }) });
  expect(input).toHaveProperty('value', 'https://new');
  await act(async () => { input.blur(); });
  expect(input).toHaveProperty('value', 'https://new/');
});

it('检查失败显示错误，允许切换线路，重复点击不重复提交', async () => {
  await mount(); let fail!: (reason: Error) => void;
  vi.mocked(call).mockImplementation(async command => command === 'check_update' ? new Promise((_resolve, reject) => { fail = reject; }) : initial);
  const button = screen.getByRole('button', { name: '检查更新' }); fireEvent.click(button); fireEvent.click(button);
  await waitFor(() => expect(vi.mocked(call).mock.calls.filter(([c]) => c === 'check_update')).toHaveLength(1));
  await act(async () => fail(new Error('网络连接失败')));
  expect(screen.getByRole('alert').textContent).toContain('网络连接失败');
  expect((screen.getByLabelText('下载线路') as HTMLSelectElement).closest('fieldset')?.disabled).toBe(false);
});
it('自定义线路缺地址不提交，恢复默认立即保存且不触发检查', async () => {
  await mount();
  vi.mocked(call).mockImplementation(async (_name, args) => ({ ...initial, config: args?.config ?? initial.config, revision: 2 }));
  fireEvent.change(screen.getByLabelText('下载线路'), { target: { value: 'custom' } });
  await screen.findByText('请填写自定义代理地址。'); expect(call).not.toHaveBeenCalledWith('save_update_config', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '恢复默认线路' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('save_update_config', { config: { ...initial.config, route: 'default', customProxy: '' } }));
  expect(call).not.toHaveBeenCalledWith('check_update'); expect(screen.queryByRole('alert')).toBeNull();
});

it('下载中禁止改线路，设置页可以打开更新窗口', async () => {
  await mount();
  publish({ phase: 'downloading', release: { version: '1.0.0', notes: '' }, downloaded: 40, total: 100 });
  expect((screen.getByLabelText('下载线路') as HTMLSelectElement).closest('fieldset')?.disabled).toBe(true);
  expect(screen.queryByLabelText('更新下载进度')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看更新' }));
  await waitFor(() => expect(openWindow).toHaveBeenCalledWith('update'));
});

it('独立窗口显示下载进度和取消操作，忽略迟到的状态', async () => {
  render(<UpdateWindow />);
  await screen.findByText('软件更新');
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_update_status'));
  publish({ phase: 'downloading', downloaded: 40, total: 100 });
  expect((screen.getByLabelText('更新下载进度') as HTMLProgressElement).value).toBe(40);
  publish({ revision: 1, phase: 'idle' });
  expect(screen.getByLabelText('更新下载进度')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('cancel_update'));
});

it('关闭更新窗让下载继续，重开从后台恢复同一任务的进度', async () => {
  vi.mocked(call).mockResolvedValue({ ...initial, phase: 'downloading', downloaded: 80, total: 100 });
  render(<UpdateWindow />);
  expect((await screen.findByLabelText('更新下载进度') as HTMLProgressElement).value).toBe(80);
  fireEvent.click(screen.getByRole('button', { name: '后台下载' }));
  expect(closeWindow).toHaveBeenCalledTimes(1);
  expect(call).not.toHaveBeenCalledWith('cancel_update');
  cleanup(); expect(unlisten).toHaveBeenCalledTimes(1);
  vi.mocked(call).mockResolvedValue({ ...initial, phase: 'downloading', downloaded: 90, total: 100 });
  render(<UpdateWindow />);
  expect((await screen.findByLabelText('更新下载进度') as HTMLProgressElement).value).toBe(90);
  expect(call).not.toHaveBeenCalledWith('download_update');
});

it('已有安装包时点击一次即可请求更新，无需二次确认', async () => {
  vi.mocked(call).mockResolvedValue({ ...initial, phase: 'ready', release: { version: '1.0.0', notes: '<script>不作为HTML执行</script>' }, message: '已下载' });
  render(<UpdateWindow />);
  await screen.findByText('<script>不作为HTML执行</script>');
  expect(document.querySelector('.update-notes script')).toBeNull();
  expect(call).not.toHaveBeenCalledWith('download_update');
  fireEvent.click(screen.getByRole('button', { name: '立即更新' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('download_update'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('手动检查到新版从关于页打开同一个独立更新窗口', async () => {
  vi.mocked(call).mockResolvedValue({ ...initial, phase: 'available', release: {
    version: '1.0.0', notes: '# 闪语\n\n## 修复\n- 修复发送状态\n\n## 新增\n- 切换吸附方向\n\n## 优化',
  } });
  render(<UpdateSettings />);
  const check = await screen.findByRole('button', { name: '检查更新' });
  expect(screen.queryByRole('combobox', { name: '下载线路' })).toBeNull();
  expect(screen.getByRole('button', { name: '更新设置' }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(check);
  await waitFor(() => expect(openWindow).toHaveBeenCalledWith('update'));
  cleanup();
  render(<UpdateWindow />);
  await screen.findByText('闪语 v1.0.0');
  expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['切换吸附方向', '修复发送状态']);
  expect(screen.queryByText('优化')).toBeNull();
});

it('手动检查遇到网络错误时保留已验证版本供查看，并显示错误', async () => {
  const saved = { ...initial, phase: 'available' as const, release: { version: '1.0.0', notes: '' } };
  vi.mocked(call).mockImplementation(async command => command === 'check_update'
    ? { ...saved, revision: 2, checkError: '检查超时' } : saved);
  render(<UpdateSettings />);
  fireEvent.click(await screen.findByRole('button', { name: '检查更新' }));
  await screen.findByText('检查超时');
  expect(openWindow).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '查看更新' })).toBeTruthy();
});

it('体验版保留手动检查入口，恢复已有更新状态时不自动弹窗或显示角标', async () => {
  const saved: UpdateStatus = { ...initial, manualOnly: true, phase: 'ready', promptDue: true, release: { version: '1.0.0', notes: '' } };
  render(<UpdateBadge allowPrompt />);
  await mount(saved);
  publish({ ...saved, revision: 2 });
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /当前版本/ })).toBeNull();
  expect(call).not.toHaveBeenCalledWith('get_usage_guide_state');
  expect(openWindow).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '检查正式版' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('check_update'));
  await waitFor(() => expect(openWindow).toHaveBeenCalledWith('update'));
});

it('校验、安装准备与重试都在独立窗口内，校验期间不显示下载进度', async () => {
  const release = { version: '1.0.0', notes: '' };
  vi.mocked(call).mockResolvedValue({ ...initial, phase: 'verifying', release, message: '正在校验安装包。' });
  render(<UpdateWindow />);
  await screen.findByText('正在校验安装包。');
  expect(screen.queryByLabelText('更新下载进度')).toBeNull();
  publish({ phase: 'installing', release, message: '正在启动安装，完成后将重新打开闪语。' });
  screen.getByText('正在启动安装，完成后将重新打开闪语。');
  publish({ revision: 3, phase: 'ready', release, manualInstallAvailable: true, message: '无法启动安装器。' });
  expect(screen.getByRole('alert').textContent).toContain('无法启动安装器');
  fireEvent.click(screen.getByRole('button', { name: '重试安装' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('download_update'));
  expect(openWindow).not.toHaveBeenCalled();
});

it('无新版或检查失败时标题栏显示品牌和版本，验证通过后可进入更新页', async () => {
  render(<UpdateBadge />);
  await waitFor(() => expect(call).toHaveBeenCalledWith('get_update_status'));
  publish({ phase: 'error', message: '网络连接失败' });
  expect(screen.queryByRole('button')).toBeNull(); expect(screen.getByText('闪语')).toBeTruthy();
  expect(await screen.findByText('v0.2.6')).toBeTruthy();
  publish({ revision: 3, phase: 'available', release: { version: '0.2.7', notes: '' } });
  const badge = await screen.findByRole('button', { name: /当前版本 v0\.2\.6\s+最新版本 v0\.2\.7/ });
  expect(badge.title).toContain('点击查看并升级');
  fireEvent.click(badge); expect(openWindow).toHaveBeenCalledWith('update');
  expect(call).not.toHaveBeenCalledWith('download_update'); expect(call).not.toHaveBeenCalledWith('install_update');
  publish({ revision: 4, phase: 'current', release: null });
  expect(screen.queryByRole('button')).toBeNull();
});

it('下载和稍后安装期间持续显示标题栏角标', async () => {
  vi.mocked(call).mockResolvedValue({ ...initial, phase: 'available', release: { version: '0.2.7', notes: '' } });
  render(<UpdateBadge />);
  await screen.findByRole('button', { name: /最新版本 v0.2.7/ });
  expect(screen.queryByText('发现新版本 v0.2.7，查看更新')).toBeNull();
  for (const [index, phase] of (['downloading', 'ready', 'error'] as const).entries()) {
    publish({ revision: index + 2, phase, release: { version: '0.2.7', notes: '' } });
    expect(screen.getByRole('button', { name: /最新版本 v0.2.7/ })).toBeTruthy();
  }
  publish({ revision: 1, phase: 'idle' });
  expect(screen.getByRole('button', { name: /最新版本 v0.2.7/ })).toBeTruthy();
});

it('提醒等待弹窗关闭，同一版本去重且更高版本可再次提醒', async () => {
  const release = { version: '0.2.7', notes: '## 修复\n- 修复发送状态' };
  const available: UpdateStatus = { ...initial, promptDue: true, phase: 'available', release };
  vi.mocked(call).mockImplementation(async name => name === 'get_usage_guide_state' ? { pending: false }
    : name === 'download_update' ? { ...available, phase: 'downloading', revision: 2 } : available);
  const existing = document.createElement('dialog');
  existing.open = true;
  document.body.append(existing);
  try {
    render(<UpdateBadge allowPrompt />);
    await screen.findByRole('button', { name: /最新版本 v0.2.7/ });
    expect(screen.queryByText('发现新版本')).toBeNull();
    existing.remove();
    await waitFor(() => expect(openWindow).toHaveBeenCalledWith('update', release.version));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(call).not.toHaveBeenCalledWith('download_update');
    publish({ revision: 3, phase: 'available', promptDue: true, release });
    expect(openWindow).toHaveBeenCalledTimes(1);
    publish({ revision: 4, phase: 'available', promptDue: false, release });
    publish({ revision: 5, phase: 'available', promptDue: true, release: { ...release, version: '0.2.8' } });
    await waitFor(() => expect(openWindow).toHaveBeenLastCalledWith('update', '0.2.8'));
    expect(openWindow).toHaveBeenCalledTimes(2);
  } finally { existing.remove(); }
});

it('仅外网访问时先保存再检测，拒绝明文外网地址', async () => {
  await mount({ ...initial, config: { ...initial.config, channel: 'beta', storeUrl: '' } });
  vi.mocked(call).mockImplementation(async (name, args) => name === 'probe_update_store' ? '工具商店 · 外网' : { ...initial, config: args?.config, revision: 2 });
  const address = screen.getByLabelText('外网地址');
  fireEvent.change(address, { target: { value: 'http://store.test' } });
  fireEvent.click(screen.getByText('检测连接'));
  await screen.findByText(/外网地址请使用/);
  expect(call).not.toHaveBeenCalledWith('probe_update_store');
  fireEvent.change(address, { target: { value: 'https://store.test' } });
  fireEvent.click(screen.getByText('检测连接'));
  await screen.findByText('工具商店 · 外网');
  expect(call).toHaveBeenCalledWith('save_update_config', { config: expect.objectContaining({ externalStoreUrl: 'https://store.test' }) });
});

it('Beta 通道只显示商店地址，清空地址不能提交检查', async () => {
  await mount({ ...initial, config: { ...initial.config, storeUrl: 'https://store.example/' } });
  vi.mocked(call).mockImplementation(async (name, args) => name === 'save_update_config' ? { ...initial, config: args?.config, revision: 2 } : initial);
  fireEvent.change(screen.getByLabelText('下载线路'), { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('更新通道'), { target: { value: 'beta' } });
  await waitFor(() => expect(call).toHaveBeenCalledWith('save_update_config', { config: expect.objectContaining({ channel: 'beta' }) }));
  expect(screen.queryByLabelText('下载线路')).toBeNull();
  fireEvent.change(screen.getByLabelText('局域网地址'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '检查 Beta 版' }));
  await screen.findByText('Beta 更新仅来自工具商店，请先填写商店地址。');
  expect(call).not.toHaveBeenCalledWith('check_update');
});
