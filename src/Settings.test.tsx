import { WindowCloseScope } from './close';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react';
import { categoryColors, nextGroupColor, colorModes } from './categoryColors';
import { SettingsWindow } from './Settings';
import { call } from './api';
import { getVersion } from '@tauri-apps/api/app';
import { open, save } from '@tauri-apps/plugin-dialog';
import type { Category, Library, Settings } from './types';

vi.mock('./api', () => ({ call: vi.fn(async () => 0), closeWindow: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn(async () => '0.1.1') }));
const closingWindow = vi.hoisted(() => ({ close: vi.fn(async () => {}), handler: undefined as undefined | ((event: { preventDefault: () => void }) => Promise<void>) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ close: closingWindow.close, onCloseRequested: vi.fn(async callback => { closingWindow.handler = callback; return () => { closingWindow.handler = undefined; }; }) }) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(async () => null), save: vi.fn(async () => null) }));
let savedSettings: Library['settings'];
const render = (element: ReactElement<{ library: Library }>) => { savedSettings = element.props.library.settings; return testingRender(element, { wrapper: WindowCloseScope }); };
beforeEach(() => { vi.mocked(call).mockImplementation(async (command, args) => { if (command === 'patch_settings') { savedSettings = { ...savedSettings, ...args?.patch as object }; return { settings: savedSettings, libraryId: '', revision: 1 }; } return 0; }); vi.mocked(getVersion).mockResolvedValue('0.1.1'); HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; }); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const library: Library = { categories: [], phrases: ['P1', 'P2'].map(id => ({ id, rootId: 'root', groupId: null, title: '话术', color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '正文' }] }] })), commonPhrases: [{ id: 'C1', text: '您好', position: 0 }], files: [], dataDir: '', settings: {} as Library['settings'] };
const deletions = () => vi.mocked(call).mock.calls.filter(([command]) => command === 'delete_local_content');
const submit = () => fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);

it('旧设置默认单行，只显示标题或内容时保留双行偏好', async () => {
  const settings = { ...library.settings, showTitle: true, showPreview: true };
  render(<SettingsWindow library={{ ...library, settings }} initialTab="界面设置" />);
  const single = screen.getByLabelText('单行显示') as HTMLInputElement;
  const double = screen.getByLabelText('双行显示') as HTMLInputElement;
  expect(single.checked).toBe(true);
  fireEvent.click(double);
  await waitFor(() => expect(savedSettings.doubleLinePhrases).toBe(true));
  for (const mode of ['只显示标题', '只显示内容']) {
    fireEvent.click(screen.getByLabelText(mode));
    await waitFor(() => expect(double.disabled).toBe(true));
    expect(single.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('显示标题和内容'));
    await waitFor(() => expect(double.disabled).toBe(false));
    expect(double.checked).toBe(true);
  }
  fireEvent.click(single);
  await waitFor(() => expect(savedSettings.doubleLinePhrases).toBe(false));
});

it('旧设置沿用顶部布局，限行和左右侧模式保留原高度，吸附高度可来回切换', async () => {
  const settings = { ...library.settings, categoryHeight: 87, fileCategoryHeight: 31, freeResize: true };
  render(<SettingsWindow library={{ ...library, settings }} initialTab="界面设置" />);
  const layout = screen.getByLabelText('一级分类布局') as HTMLSelectElement;
  expect(layout.value).toBe('auto');
  for (const value of ['oneRow', 'twoRows', 'left', 'right', 'auto']) {
    fireEvent.change(layout, { target: { value } });
    await waitFor(() => expect(savedSettings.categoryLayout).toBe(value));
    expect(!!screen.queryByLabelText('一级分类区域高度')).toBe(value === 'auto');
  }
  expect((screen.getByLabelText('一级分类区域高度') as HTMLInputElement).value).toBe('87');
  fireEvent.click(screen.getByRole('button', { name: '吸附设置' }));
  const follow = await screen.findByLabelText('跟随聊天窗口') as HTMLInputElement;
  expect(follow.checked).toBe(true);
  fireEvent.click(screen.getByLabelText('自定义高度'));
  await waitFor(() => expect(savedSettings.customDockHeight).toBe(true));
  fireEvent.click(follow);
  await waitFor(() => expect(savedSettings.customDockHeight).toBe(false));
});

it('设置只在页内导航，回收站不再出现在侧栏和设置搜索中', () => {
  render(<SettingsWindow library={library} initialTab="常用设置" />);
  expect(screen.queryByRole('button', { name: '回收站' })).toBeNull();
  const input = screen.getByLabelText('搜索设置');
  fireEvent.change(input, { target: { value: '回收站' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(screen.getByText('没有匹配的设置')).toBeTruthy();
});

it('四种自动配色按同级用量轮换，手选中性色不参与自动分配', () => {
  for (const mode of Object.keys(colorModes) as NonNullable<Settings['groupColorMode']>[]) {
    const siblings: Category[] = [];
    const count = mode === 'mixed' ? 24 : 8;
    for (let i = 0; i < count; i++) {
      const background = nextGroupColor(siblings, 'root', mode);
      expect(siblings.some(c => c.background === background)).toBe(false);
      const index = categoryColors.findIndex(c => c.light === background);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(24);
      if (mode !== 'mixed') expect(categoryColors[index].name.startsWith(colorModes[mode])).toBe(true);
      siblings.push({ id: String(i), name: String(i), kind: 'phrase', position: i, parentId: 'root', background });
    }
    expect(nextGroupColor(siblings, 'root', mode)).not.toBe(siblings.at(-1)?.background);
    expect(nextGroupColor(siblings, 'other', mode)).toBe(siblings[0].background);
  }
});

it('可识别的旧配色自动跟随默认，并可直接还原原色', async () => {
  const file = { id: 'file', name: '文件', kind: 'file' as const, parentId: null, position: 0, background: '#dbe9f7' };
  render(<SettingsWindow library={{ ...library, categories: [file], categoryColorSources: { file: 'default' } }} initialTab="界面设置" />);
  expect(screen.queryByText('整理分类配色')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '还原旧色' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('review_category_colors', { libraryId: library.libraryId, kind: 'file', items: [{ ...file, source: 'default', reset: false }] }));
});

describe('最小化悬浮窗设置', () => {
  it.each([false, true])('独立于托盘开关保存（tray=%s）', async tray => {
    const settings = { ...library.settings, tray, showFloatingOnMinimize: true };
    render(<SettingsWindow library={{ ...library, settings }} initialTab="常用设置" />);
    fireEvent.click(screen.getByRole('checkbox', { name: '最小化显示悬浮窗' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', { patch: { showFloatingOnMinimize: false }, libraryId: undefined }));
    expect((screen.getByRole('checkbox', { name: '最小化到托盘' }) as HTMLInputElement).checked).toBe(tray);
    fireEvent.click(screen.getByRole('checkbox', { name: '最小化显示悬浮窗' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', { patch: { showFloatingOnMinimize: true }, libraryId: undefined }));
  });
  it('保存失败保留原值', async () => {
    render(<SettingsWindow library={{ ...library, settings: { ...library.settings, showFloatingOnMinimize: true } }} initialTab="常用设置" />);
    vi.mocked(call).mockRejectedValueOnce(new Error('保存失败'));
    fireEvent.click(screen.getByRole('checkbox', { name: '最小化显示悬浮窗' }));
    await screen.findByText('Error: 保存失败');
    expect((screen.getByRole('checkbox', { name: '最小化显示悬浮窗' }) as HTMLInputElement).checked).toBe(true);
  });
});

describe('常用设置贴边隐藏与发送间隔', () => {
  const settings = { ...library.settings, edgeAutoHide: true, edgeRevealDelay: 500 as const, interval: 500 };
  it('切换栏目先提交有效输入，无效输入则留页并聚焦；原生关闭也不能绕过校验', async () => {
    render(<SettingsWindow library={{ ...library, settings }} initialTab="界面设置" />);
    const input = screen.getByRole('spinbutton', { name: '一级分类区域高度' });
    fireEvent.change(input, { target: { value: '-1' } }); fireEvent.click(screen.getByRole('button', { name: '快捷键' }));
    await screen.findByText('一级分类区域高度应为31—200的整数。'); expect(document.activeElement).toBe(input);
    await act(async () => closingWindow.handler!({ preventDefault: vi.fn() })); expect(closingWindow.close).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '111' } }); fireEvent.click(screen.getByRole('button', { name: '快捷键' }));
    await screen.findByLabelText('主窗口搜索快捷键'); expect(savedSettings.categoryHeight).toBe(111);
  });
  it('贴边说明紧邻标签，默认开启互斥等待选项，关闭后保留等待值', async () => {
    render(<SettingsWindow library={{ ...library, settings }} initialTab="常用设置" />);
    const help = screen.getByRole('button', { name: '贴边隐藏说明' });
    expect(help.closest('.settings-label')?.textContent).toBe('贴边隐藏');
    expect(help.getAttribute('aria-expanded')).toBe('false');
    expect((screen.getByRole('checkbox', { name: '悬浮时贴边自动隐藏' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: '等0.5秒' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '等1秒' }));
    await waitFor(() => expect((screen.getByRole('radio', { name: '等1秒' }) as HTMLInputElement).checked).toBe(true));
    expect((screen.getByRole('radio', { name: '等0.5秒' }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: '悬浮时贴边自动隐藏' }));
    await waitFor(() => expect(screen.queryByRole('radio', { name: '等1秒' })).toBeNull());
    fireEvent.click(screen.getByRole('checkbox', { name: '悬浮时贴边自动隐藏' }));
    await waitFor(() => expect((screen.getByRole('radio', { name: '等1秒' }) as HTMLInputElement).checked).toBe(true));
    expect(call).toHaveBeenLastCalledWith('patch_settings', { patch: { edgeAutoHide: true }, libraryId: undefined });
  });
  it('发送按键说明按需查看，仅在直接发送时显示草稿风险', async () => {
    render(<SettingsWindow library={{ ...library, settings: { ...settings, phraseDoubleClick: 'insert' } }} initialTab="搜索与发送" />);
    expect(screen.getByRole('button', { name: '发送按键说明' }).closest('.settings-label')?.textContent).toBe('发送按键');
    expect(screen.queryByText('需与目标软件的发送按键一致。')).toBeNull();
    expect(screen.queryByText('发送图文时会一并提交已有草稿。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '发送按键说明' }));
    expect(screen.getByRole('region').textContent).toContain('需与目标软件的发送按键一致');
    expect(screen.getByRole('region').textContent).toContain('企业微信和钉钉会一并发送已有草稿。钉钉 9 只发附件时会保留草稿。');
    expect(screen.queryByText('输入框有内容')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '直接发送' }));
    expect(await screen.findByText('发送图文时会一并提交已有草稿。')).toBeTruthy();
  });
  it('保存失败保留原开关与选项，后续仍能保存发送间隔', async () => {
    render(<SettingsWindow library={{ ...library, settings }} initialTab="常用设置" />);
    vi.mocked(call).mockRejectedValueOnce(new Error('保存失败'));
    fireEvent.click(screen.getByRole('checkbox', { name: '悬浮时贴边自动隐藏' }));
    await screen.findByText('Error: 保存失败');
    expect((screen.getByRole('checkbox', { name: '悬浮时贴边自动隐藏' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '搜索与发送' }));
    await screen.findByText('部分设置未保存，请检查提示后重试。');
    fireEvent.click(screen.getByRole('checkbox', { name: '悬浮时贴边自动隐藏' }));
    await waitFor(() => expect(savedSettings.edgeAutoHide).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '搜索与发送' }));
    fireEvent.click(await screen.findByRole('radio', { name: '100 毫秒' }));
    await waitFor(() => expect(call).toHaveBeenLastCalledWith('patch_settings', { patch: { interval: 100 }, libraryId: undefined }));
    expect(screen.queryByRole('spinbutton', { name: '自定义分段间隔' })).toBeNull();
  });
  it('旧间隔沿用原值，切换预设后才覆盖', async () => {
    render(<SettingsWindow library={{ ...library, settings: { ...settings, interval: 650 } }} initialTab="搜索与发送" />);
    expect(screen.getByText('当前间隔 650 毫秒')).toBeTruthy();
    expect(savedSettings.interval).toBe(650);
    fireEvent.click(screen.getByRole('radio', { name: '1000 毫秒' }));
    await waitFor(() => expect(savedSettings.interval).toBe(1000));
    expect(screen.queryByText('当前间隔 650 毫秒')).toBeNull();
  });
});

it('旧配色由用户勾选，自动色默认勾选，手选色不参与整理', async () => {
  const categories = ['旧分类', '自动分组', '手选分类'].map((name, i) => ({ name, id: String(i), kind: 'phrase' as const, parentId: i === 1 ? '0' : null, position: i, background: '#dbe9f7' }));
  render(<SettingsWindow library={{ ...library, libraryId: 'local', categories, categoryColorSources: { '0': 'legacy', '1': 'auto' } }} initialTab="界面设置" />);
  fireEvent.click(screen.getByRole('button', { name: '个人话术' }));
  const old = screen.getByRole('checkbox', { name: /^旧分类\s*旧版$/ });
  expect(old).toHaveProperty('checked', false);
  expect(screen.getByRole('checkbox', { name: /自动分组/ })).toHaveProperty('checked', true);
  expect(screen.queryByRole('checkbox', { name: '手选分类' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '全不选' }));
  expect(screen.getByRole('button', { name: '保留全部' })).toBeTruthy();
  fireEvent.click(old);
  expect(screen.getByRole('button', { name: '恢复所选默认色' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '全选' })); submit();
  await waitFor(() => expect(call).toHaveBeenCalledWith('review_category_colors', { libraryId: 'local', kind: 'phrase', items: [
    { ...categories[0], source: 'legacy', reset: true }, { ...categories[1], source: 'auto', reset: true },
  ] }));
});

describe('雾蓝灰默认主题', () => {
  it('旧设置默认浅色，单独更改外观不改写主题色', async () => {
    render(<SettingsWindow library={{ ...library, settings: { ...library.settings, theme: 'green' } }} initialTab="界面设置" />);
    expect((screen.getByRole('radio', { name: '浅色' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '深色' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', { libraryId: undefined, patch: { appearance: 'dark' } }));
  });
  const settings = { ...library.settings, theme: 'default' as const, fontSize: 14, titleColor: '#ff5100', phraseCategoryColor: '', fileCategoryColor: '' };
  const title = () => screen.getByRole('button', { name: '设置 话术标题 字体颜色' }).querySelector('span') as HTMLElement;
  it('默认色板展示主题标题，切换主题不改写颜色设置', async () => {
    render(<SettingsWindow library={{ ...library, settings }} initialTab="界面设置" />);
    const theme = screen.getByRole('combobox', { name: '主题风格' }) as HTMLSelectElement;
    expect(theme.options.length).toBe(8);
    expect(theme.options[0].textContent).toBe('Windows 系统（默认）');
    expect(theme.selectedOptions[0].textContent).toBe('雾蓝灰');
    expect(title().style.color).toBe('var(--phrase-title-color)');
    fireEvent.change(theme, { target: { value: 'green' } });
    await waitFor(() => expect(call).toHaveBeenCalled());
    expect(title().style.color).toBe('var(--phrase-title-color)');
    expect(call).toHaveBeenCalledWith('patch_settings', { patch: { theme: 'green' }, libraryId: undefined });
    expect(settings.titleColor).toBe('#ff5100');
  });
  it('自定义标题色在切换主题后保留，恢复默认继续保存历史标记', async () => {
    const custom = { ...settings, titleColor: '#0000ff', phraseCategoryColor: '#ff9800' };
    render(<SettingsWindow library={{ ...library, settings: custom }} initialTab="界面设置" />);
    expect(title().style.color).toBe('rgb(0, 0, 255)');
    fireEvent.change(screen.getByRole('combobox', { name: '主题风格' }), { target: { value: 'blue' } });
    await waitFor(() => expect(call).toHaveBeenCalledWith('patch_settings', { patch: { theme: 'blue' }, libraryId: undefined }));
    expect(title().style.color).toBe('rgb(0, 0, 255)');
    fireEvent.click(screen.getByRole('button', { name: '设置 话术标题 字体颜色' }));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认颜色' }));
    await waitFor(() => expect(title().style.color).toBe('var(--phrase-title-color)'));
    expect(call).toHaveBeenCalledWith('patch_settings', { patch: { titleColor: '#ff5100' }, libraryId: undefined });
  });
});

describe('更换本地数据目录', () => {
  beforeEach(() => {
    vi.mocked(open).mockResolvedValue(null);
    vi.mocked(save).mockResolvedValue(null);
    vi.mocked(call).mockImplementation(async command => command === 'get_data_directory' ? { path: 'D:\\闪语数据', message: '' } : 0);
  });
  async function dataManagement() {
    render(<SettingsWindow library={{ ...library, dataDir: 'D:\\闪语数据\\private\\account' }} initialTab="数据管理" />);
    await screen.findByText('D:\\闪语数据');
  }
  it('显示数据根目录并打开根文件夹，选择取消不提交迁移', async () => {
    await dataManagement();
    expect(screen.queryByText('D:\\闪语数据\\private\\account')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '打开数据文件夹' }));
    expect(call).toHaveBeenCalledWith('open_directory', { kind: 'data' });
    fireEvent.click(screen.getByRole('button', { name: '更换目录' }));
    await waitFor(() => expect(open).toHaveBeenCalledWith({ directory: true, multiple: false, title: '选择空数据文件夹', defaultPath: 'D:\\闪语数据' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '更换目录' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(call).not.toHaveBeenCalledWith('change_data_directory', expect.anything());
  });
  it('确认前展示新旧目录和清理说明，取消保留原目录', async () => {
    vi.mocked(open).mockResolvedValue('E:\\新目录');
    await dataManagement();
    fireEvent.click(screen.getByRole('button', { name: '更换目录' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('D:\\闪语数据');
    expect(dialog.textContent).toContain('E:\\新目录');
    expect(dialog.textContent).toContain('清理原数据');
    expect(dialog.textContent).toContain('保留外部源文件');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(call).not.toHaveBeenCalledWith('change_data_directory', expect.anything());
    expect(screen.getByText('D:\\闪语数据')).toBeTruthy();
  });
  it('选择和迁移提交防止重复点击，成功后提示重启', async () => {
    let selected!: (value: string) => void; let complete!: (value: number) => void;
    vi.mocked(open).mockImplementation(async () => new Promise<string>(resolve => { selected = resolve; }));
    vi.mocked(call).mockImplementation(async command => command === 'get_data_directory' ? { path: 'D:\\闪语数据', message: '' } : command === 'change_data_directory' ? new Promise<number>(resolve => { complete = resolve; }) : 0);
    await dataManagement();
    const choose = screen.getByRole('button', { name: '更换目录' });
    fireEvent.click(choose); fireEvent.click(choose);
    expect(open).toHaveBeenCalledTimes(1);
    selected('E:\\新目录'); await screen.findByRole('dialog');
    submit(); submit();
    expect(vi.mocked(call).mock.calls.filter(([command]) => command === 'change_data_directory')).toEqual([['change_data_directory', { path: 'E:\\新目录' }]]);
    complete(0); await screen.findByText('正在重启并迁移…');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('后端拒绝时确认框保留错误，不显示成功或新路径', async () => {
    vi.mocked(open).mockResolvedValue('E:\\新目录');
    vi.mocked(call).mockImplementation(async command => {
      if (command === 'change_data_directory') throw new Error('请选择空文件夹');
      return command === 'get_data_directory' ? { path: 'D:\\闪语数据', message: '' } : 0;
    });
    await dataManagement();
    fireEvent.click(screen.getByRole('button', { name: '更换目录' }));
    await screen.findByRole('dialog'); submit();
    expect((await screen.findByRole('alert')).textContent).toContain('请选择空文件夹');
    expect(screen.queryByText('正在重启并迁移…')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
  it('显示启动阶段的迁移或清理结果，目录查询失败时禁止更换', async () => {
    vi.mocked(call).mockResolvedValue({ path: 'E:\\新目录', message: '原目录仍有应用数据未清理' });
    const view = render(<SettingsWindow library={library} initialTab="数据管理" />);
    expect((await screen.findByRole('status')).textContent).toContain('未清理');
    expect(screen.getByText('E:\\新目录')).toBeTruthy();
    view.unmount();
    vi.mocked(call).mockImplementation(async command => { if (command === 'get_data_directory') throw new Error('定位配置无法读取'); return 0; });
    render(<SettingsWindow library={library} initialTab="数据管理" />);
    await screen.findByText('Error: 定位配置无法读取');
    expect((screen.getByRole('button', { name: '更换目录' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('支持一键导出诊断日志，取消不调用后端，失败给出提示', async () => {
    await dataManagement();
    fireEvent.click(screen.getByRole('button', { name: '导出日志' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({
      title: '导出诊断日志',
      defaultPath: expect.stringMatching(/^quickphrase-log-\d{8}-\d{6}\.log$/),
      filters: [{ name: '日志文件', extensions: ['log'] }],
    })));
    expect(call).not.toHaveBeenCalledWith('export_logs', expect.anything());

    vi.mocked(save).mockResolvedValueOnce('D:\\logs\\diag.log');
    fireEvent.click(screen.getByRole('button', { name: '导出日志' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('export_logs', { path: 'D:\\logs\\diag.log' }));
    expect(await screen.findByText('诊断日志已导出')).toBeTruthy();

    vi.mocked(save).mockResolvedValueOnce('D:\\logs\\bad.log');
    vi.mocked(call).mockImplementationOnce(async () => { throw new Error('无法创建导出日志文件'); });
    fireEvent.click(screen.getByRole('button', { name: '导出日志' }));
    expect((await screen.findByRole('alert')).textContent).toContain('无法创建导出日志文件');
  });
});

it('入口点击不保存，选择另一项才移动该入口', async () => {
  render(<SettingsWindow library={{ ...library, settings: { ...library.settings, filesFirst: false, fontSize: 12 } }} initialTab="界面设置" />);
  const entries = [1, 2, 3].map(index => screen.getByRole('combobox', { name: `内容入口第${index}位` }) as HTMLSelectElement);
  const [first, , last] = entries;
  fireEvent.click(first); fireEvent.change(first, { target: { value: 'personal' } });
  expect(call).not.toHaveBeenCalledWith('patch_settings', expect.anything());
  expect(Array.from(first.options).map(o => o.textContent)).toEqual(['个人话术', '文件', '共享话术']);
  fireEvent.change(first, { target: { value: 'shared' } });
  await waitFor(() => expect(entries.map(s => s.value)).toEqual(['shared', 'personal', 'file']));
  expect(call).toHaveBeenCalledWith('patch_settings', expect.objectContaining({ patch: { mainTabOrder: ['shared', 'personal', 'file'] } }));
  fireEvent.change(last, { target: { value: 'shared' } });
  await waitFor(() => expect(entries.map(s => s.value)).toEqual(['personal', 'file', 'shared']));
});

it('排序保存失败保留原顺序和焦点', async () => {
  render(<SettingsWindow library={{ ...library, settings: { ...library.settings, filesFirst: false, fontSize: 12 } }} initialTab="界面设置" />);
  const first = screen.getByRole('combobox', { name: '内容入口第1位' }) as HTMLSelectElement;
  first.focus();
  vi.mocked(call).mockRejectedValueOnce(new Error('保存失败'));
  fireEvent.change(first, { target: { value: 'file' } });
  await screen.findByText(/保存失败/);
  expect(first.value).toBe('personal');
  expect(document.activeElement).toBe(first);
});

describe('应用版本', () => {
  it('关于页面与侧栏显示实际 RC 版本，侧栏不附带工具说明', async () => {
    vi.mocked(getVersion).mockResolvedValue('0.1.1-rc.2');
    const { container } = render(<SettingsWindow library={library} initialTab="关于" />);
    expect(screen.getByRole('heading', { name: '闪语 QuickPhrase' })).toBeTruthy();
    expect(await screen.findByText('v0.1.1-rc.2')).toBeTruthy();
    const brand = container.querySelector('.settings-brand')!;
    expect(brand.textContent).toBe('闪语0.1.1-rc.2');
    expect(brand.querySelector('small')?.textContent).toBe('0.1.1-rc.2');
  });
  it('拖选项目地址不打开浏览器，单击打开主页，复制成功后短暂显示对勾', async () => {
    render(<SettingsWindow library={library} initialTab="关于" />);
    const link = screen.getByRole('link', { name: 'github.com/thelinyue/QuickPhrase' });
    expect(link.title).toBe('https://github.com/thelinyue/QuickPhrase');
    const selection = window.getSelection()!;
    selection.selectAllChildren(link);
    fireEvent.click(link, { detail: 1 });
    expect(call).not.toHaveBeenCalledWith('open_project_homepage');
    fireEvent.pointerDown(link, { button: 0 });
    expect(selection.isCollapsed).toBe(true);
    fireEvent.click(link, { detail: 1 });
    expect(call).toHaveBeenCalledWith('open_project_homepage');
    const copy = screen.getByRole('button', { name: '复制项目地址' });
    vi.useFakeTimers();
    try {
      await act(async () => { fireEvent.click(copy); });
      expect(call).toHaveBeenCalledWith('copy_project_address');
      expect(copy.title).toBe('项目地址已复制');
      act(() => vi.advanceTimersByTime(2000));
      expect(copy.title).toBe('复制项目地址');
    } finally { vi.useRealTimers(); }
  });
  it('打开或复制项目地址失败时给出提示，复制按钮仍可重试', async () => {
    render(<SettingsWindow library={library} initialTab="关于" />);
    await screen.findByText('v0.1.1');
    vi.mocked(call).mockRejectedValueOnce(new Error('无法打开项目主页，请复制地址后在浏览器中打开。'));
    fireEvent.click(screen.getByRole('link'));
    expect((await screen.findByRole('alert')).textContent).toContain('无法打开项目主页');
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    vi.mocked(call).mockRejectedValueOnce(new Error('剪贴板被占用'));
    const copy = screen.getByRole('button', { name: '复制项目地址' });
    fireEvent.click(copy);
    expect((await screen.findByRole('alert')).textContent).toContain('剪贴板被占用');
    expect(copy.title).toBe('复制项目地址');
  });
  it('读取版本失败时保留应用名和项目地址，不显示硬编码版本或空版本行', async () => {
    vi.mocked(getVersion).mockRejectedValue(new Error('版本服务不可用'));
    const { container } = render(<SettingsWindow library={library} initialTab="关于" />);
    expect((await screen.findByRole('alert')).textContent).toContain('无法读取应用版本');
    expect(screen.getByRole('link', { name: 'github.com/thelinyue/QuickPhrase' })).toBeTruthy();
    expect(screen.queryByText(/v0\.1\.1| · 0\.1\.1/)).toBeNull();
    const brand = container.querySelector('.settings-brand')!;
    expect(brand.textContent).toBe('闪语');
    expect(brand.querySelector('small')).toBeNull();
  });
});

describe('十项序号与快捷键设置', () => {
  const shortcuts = () => ({ ...library, settings: { ...library.settings, searchHotkey: 'Q', windowHotkey: 'W', commonHotkey: 'E', sequenceHotkeys: false, sequenceDirectSend: false, sequenceBindings: Array.from({ length: 10 }, (_, i) => `Ctrl+${(i+1)%10}`), customHotkeys: true, globalPhraseHotkeys: false } });
  it('快捷键输入立即生效，保持焦点关闭不重复提交', async () => {
    render(<SettingsWindow library={shortcuts()} initialTab="快捷键" />);
    const input = screen.getByLabelText('显示／隐藏侧栏快捷键'); input.focus(); fireEvent.change(input, { target: { value: 'R' } });
    await waitFor(() => expect(savedSettings.windowHotkey).toBe('R'));
    expect(document.activeElement).toBe(input);
    await act(async () => closingWindow.handler!({ preventDefault: vi.fn() }));
    expect(vi.mocked(call).mock.calls.filter(([command]) => command === 'patch_settings')).toHaveLength(1);
    expect(savedSettings.windowHotkey).toBe('R'); expect(closingWindow.close).toHaveBeenCalledOnce();
  });
  it.each([false, true])('连续修改后关闭会等待全部保存，失败留窗（失败=%s）', async fail => {
    let finish!: () => void;
    const base = vi.mocked(call).getMockImplementation()!;
    vi.mocked(call).mockImplementation(async (command, args) => {
      if (command === 'patch_settings' && args?.patch && 'sequenceHotkeys' in (args.patch as object)) {
        await new Promise<void>(resolve => { finish = resolve; });
        if (fail) throw new Error('设置写入失败');
      }
      return base(command, args);
    });
    render(<SettingsWindow library={shortcuts()} initialTab="快捷键" />);
    fireEvent.click(screen.getByRole('checkbox', { name: '开启序号快捷键' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '全局生效' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const event = { preventDefault: vi.fn() }; let closed!: Promise<void>;
    act(() => { closed = closingWindow.handler!(event); });
    expect(event.preventDefault).toHaveBeenCalled(); expect(closingWindow.close).not.toHaveBeenCalled();
    await act(async () => { finish(); await closed; });
    expect(savedSettings.globalPhraseHotkeys).toBe(true);
    expect(savedSettings.sequenceHotkeys).toBe(!fail);
    expect(closingWindow.close).toHaveBeenCalledTimes(fail ? 0 : 1);
    if (fail) expect(screen.getAllByRole('alert').some(item => item.textContent?.includes('部分设置未保存'))).toBe(true);
  });
  it('默认关闭，十项单组合键录入、单项关闭和重新录入恢复', async () => {
    render(<SettingsWindow library={shortcuts()} initialTab="快捷键" />);
    expect((screen.getByRole('checkbox', { name: '开启序号快捷键' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('textbox', { name: '发送序号1' })).toBeNull();
    const toggle = screen.getByRole('button', { name: '展开序号绑定' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '收起序号绑定' }));
    expect(screen.queryByRole('textbox', { name: '发送序号1' })).toBeNull();
    fireEvent.click(toggle);
    for (let i=0;i<10;i++) expect((screen.getByLabelText(`发送序号${i+1}`) as HTMLInputElement).value).toBe(`Ctrl+${(i+1)%10}`);
    fireEvent.click(screen.getByRole('button',{name:'清除序号10快捷键'}));
    await waitFor(()=>expect((screen.getByLabelText('发送序号10') as HTMLInputElement).value).toBe(''));
    fireEvent.keyDown(screen.getByLabelText('发送序号10'),{key:'F10',code:'F10',ctrlKey:true,shiftKey:true});
    await waitFor(()=>expect((screen.getByLabelText('发送序号10') as HTMLInputElement).value).toBe('Ctrl+Shift+F10'));
    fireEvent.click(screen.getByRole('checkbox',{name:'直接发送'}));
    await waitFor(()=>expect((screen.getByRole('checkbox',{name:'直接发送'}) as HTMLInputElement).checked).toBe(true));
  });
  it('冲突保留输入草稿与原开关，可继续修改后保存', async () => {
    vi.mocked(call).mockRejectedValue(new Error('与已有快捷键冲突，请更换。'));
    render(<SettingsWindow library={shortcuts()} initialTab="快捷键" />);
    fireEvent.click(screen.getByRole('button', { name: /序号绑定/ }));
    fireEvent.keyDown(screen.getByLabelText('发送序号1'),{key:'2',code:'Digit2',ctrlKey:true});
    await screen.findByRole('alert'); await waitFor(()=>expect((screen.getByLabelText('发送序号1') as HTMLInputElement).value).toBe('Ctrl+2'));
    fireEvent.click(screen.getByRole('checkbox',{name:'开启序号快捷键'})); await waitFor(()=>expect((screen.getByRole('checkbox',{name:'开启序号快捷键'}) as HTMLInputElement).disabled).toBe(false));
    expect((screen.getByRole('checkbox',{name:'开启序号快捷键'}) as HTMLInputElement).checked).toBe(false);
    const alt=screen.getByLabelText('主窗口搜索快捷键'); fireEvent.keyDown(alt,{key:'w',code:'KeyW',altKey:true});
    await waitFor(()=>expect((alt as HTMLInputElement).value).toBe('Alt+W'));
  });
  it('拒绝裸键，生效范围保留全局开关且不提供视频入口', async () => {
    render(<SettingsWindow library={shortcuts()} initialTab="快捷键" />);
    fireEvent.click(screen.getByRole('button', { name: /序号绑定/ }));
    fireEvent.keyDown(screen.getByLabelText('发送序号1'),{key:'a',code:'KeyA'});
    expect(screen.getByRole('alert').textContent).toContain('单个组合键');
    expect(vi.mocked(call).mock.calls.filter(([name])=>name==='patch_settings')).toHaveLength(0);
    expect(screen.queryByRole('button',{name:'使用教程'})).toBeNull();
    expect(screen.getByText('生效范围')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox',{name:'全局生效'}));
    await waitFor(()=>expect((screen.getByRole('checkbox',{name:'全局生效'}) as HTMLInputElement).checked).toBe(true));
    expect(call).toHaveBeenCalledWith('patch_settings', { patch: expect.objectContaining({ globalPhraseHotkeys: true }), libraryId: undefined });
  });
});

describe('本地数据管理', () => {
  it('只有分类时仍能清理，确认包含空分组并固定分类与个人库', async () => {
    const categories: Library['categories'] = [
      { id: 'R', name: '空分类', kind: 'phrase', parentId: null, position: 0, background: '' },
      { id: 'G', name: '空分组', kind: 'phrase', parentId: 'R', position: 0, background: '' },
      { id: 'F', name: '文件', kind: 'file', parentId: null, position: 0, background: '' },
    ];
    render(<SettingsWindow library={{ ...library, libraryId: 'personal-a', phrases: [], categories }} initialTab="数据管理" />);
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' }));
    expect(screen.getByText('同时删除 1 个一级分类、1 个二级分类。')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '话术和分类移入回收站（可以还原）' })).toBeTruthy();
    submit(); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deletions()[0][1]).toEqual({ kind: 'phrase', ids: [], categoryIds: ['R', 'G'], libraryId: 'personal-a', recycle: true });
    expect(screen.getByRole('status').textContent).toContain('已删除 0 条个人话术、1 个一级分类、1 个二级分类');
  });
  it('确认后切换个人库时拒绝旧删除请求', async () => {
    const view = render(<SettingsWindow library={{ ...library, libraryId: 'a' }} initialTab="数据管理" />);
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' }));
    view.rerender(<SettingsWindow library={{ ...library, libraryId: 'b' }} initialTab="数据管理" />);
    submit();
    expect(await screen.findByText(/个人库已切换，请关闭确认窗口后重新操作/)).toBeTruthy();
    expect(deletions()).toHaveLength(0);
  });
  it('缓存操作只影响个人库；个人话术默认回收，取消不删除', async () => {
    render(<SettingsWindow library={library} initialTab="数据管理" />);
    expect(screen.queryByText(/云端|公司话术/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' }));
    expect(screen.getByText(/全部 2 条个人话术/)).toBeTruthy();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(deletions()).toHaveLength(0); expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' })); submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deletions()).toEqual([['delete_local_content', { kind: 'phrase', ids: ['P1', 'P2'], categoryIds: [], libraryId: undefined, recycle: true }]]);
  });
  it('明确取消回收选项才能永久删除话术', async () => {
    render(<SettingsWindow library={library} initialTab="数据管理" />);
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' }));
    fireEvent.click(screen.getByRole('checkbox')); submit();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deletions()).toEqual([['delete_local_content', { kind: 'phrase', ids: ['P1', 'P2'], categoryIds: [], libraryId: undefined, recycle: false }]]);
  });
  it('常用短语告知不可恢复，重复提交与执行中的Escape只提交一次', async () => {
    let complete!: (value: number) => void;
    vi.mocked(call).mockImplementation(async command => command === 'delete_local_content' ? await new Promise<number>(resolve => { complete = resolve; }) : 0);
    render(<SettingsWindow library={library} initialTab="数据管理" />);
    fireEvent.click(screen.getByRole('button', { name: '删除常用短语' }));
    expect(screen.getByText(/不进入回收站，删除后无法恢复/)).toBeTruthy();
    submit(); submit();
    const dialog = screen.getByRole('dialog'); const cancel = new Event('cancel', { cancelable: true }); fireEvent(dialog, cancel);
    expect(cancel.defaultPrevented).toBe(true); expect(deletions()).toHaveLength(1);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(true);
    complete(1); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deletions()[0][1]).toEqual({ kind: 'common', ids: ['C1'], libraryId: undefined, recycle: false });
  });
  it('其他窗口改变列表时保留确认范围，错误留在窗口内，不报告成功', async () => {
    vi.mocked(call).mockImplementation(async command => { if (command === 'delete_local_content') throw new Error('内容列表已变化，请关闭确认窗口后重新操作。'); return 0; });
    const { rerender } = render(<SettingsWindow library={library} initialTab="数据管理" />);
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' }));
    rerender(<SettingsWindow library={{ ...library, phrases: [...library.phrases, { ...library.phrases[0], id: 'P3' }] }} initialTab="数据管理" />); submit();
    await screen.findByRole('alert'); expect(screen.queryByRole('status')).toBeNull();
    expect(deletions()[0][1]?.ids).toEqual(['P1', 'P2']);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    fireEvent.click(screen.getByRole('button', { name: '删除个人话术' }));
    expect(screen.getByText(/全部 3 条个人话术/)).toBeTruthy();
  });
  it('空库禁用内容删除，缓存清理只调用对应缓存类型并更新统计', async () => {
    vi.mocked(call).mockImplementation(async command => command === 'cache_info' ? 1048576 : 0);
    render(<SettingsWindow library={{ ...library, phrases: [], commonPhrases: [] }} initialTab="数据管理" />);
    for (const name of ['删除个人话术', '删除常用短语']) expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(true);
    await screen.findByText('1.00 MB');
    for (const [name, kind] of [['清理缩略图', 'thumbnails'], ['清理临时文件', 'temp']]) {
      fireEvent.click(screen.getByRole('button', { name }));
      await waitFor(() => expect(call).toHaveBeenCalledWith('clear_cache', { kind }));
    }
    expect(deletions()).toHaveLength(0);
  });
});

it('切换个人库清除上个库的失败输入草稿', async () => {
  const initial = { ...library, libraryId: 'a', settings: { ...library.settings, searchHotkey: 'Q' } };
  const view = render(<SettingsWindow library={initial} initialTab="快捷键" />);
  vi.mocked(call).mockRejectedValue(new Error('保存失败，请修改后重试。'));
  const input = screen.getByLabelText('主窗口搜索快捷键');
  fireEvent.keyDown(input, { key: 'w', code: 'KeyW', altKey: true });
  await screen.findByRole('alert'); expect((input as HTMLInputElement).value).toBe('Alt+W');
  view.rerender(<SettingsWindow library={{ ...initial, libraryId: 'b', settings: { ...initial.settings, searchHotkey: 'E' } }} initialTab="快捷键" />);
  await waitFor(() => expect((screen.getByLabelText('主窗口搜索快捷键') as HTMLInputElement).value).toBe('Alt+E'));
});

it.each([['钉钉', true], ['企业微信', false]] as const)('允许取消最后一项%s并恢复吸附', async (name, ding) => {
  const settings = { ...library.settings, dock: true, dockCommon: true, dockWecom: !ding, dockDingTalk: ding };
  render(<SettingsWindow library={{ ...library, settings }} initialTab="吸附设置" />);
  const target = screen.getByRole('checkbox', { name });
  fireEvent.click(target);
  await screen.findByText('已暂停吸附，勾选软件后恢复。');
  expect(savedSettings).toMatchObject({ dock: true, dockCommon: true, dockWecom: false, dockDingTalk: false });
  fireEvent.click(target);
  await waitFor(() => expect(savedSettings).toEqual(settings));
});

it('双软件吸附沿用常用设置的发送按键，只保存本次修改的吸附软件', async () => {
  const settings = { ...library.settings, enter: 'ctrl-enter' as const, dock: true, dockWecom: true, dockDingTalk: false };
  render(<SettingsWindow library={{ ...library, settings }} initialTab="吸附设置" />);
  fireEvent.click(screen.getByRole('checkbox', { name: '钉钉' }));
  await waitFor(() => expect(savedSettings.dockDingTalk).toBe(true));
  expect(savedSettings.enter).toBe('ctrl-enter');
  expect(screen.queryByText(/发送按键/)).toBeNull();
  expect(savedSettings.dockWecom).toBe(true);
});

it('全局磨砂拖动只预览，松手保存失败时撤销预览并恢复原值', async () => {
  const settings = { ...library.settings, windowsTheme: true, mainBlur: 60 };
  vi.mocked(call).mockImplementation(async command => {
    if (command === 'patch_settings') throw new Error('保存设置失败');
    return null;
  });
  render(<SettingsWindow library={{ ...library, settings }} initialTab="界面设置" />);
  const slider = screen.getByRole('slider', { name: '全局磨砂' }) as HTMLInputElement;
  fireEvent.change(slider, { target: { value: '30' } });
  await waitFor(() => expect(call).toHaveBeenCalledWith('preview_window_blur', { level: 30 }));
  expect(vi.mocked(call).mock.calls.some(([command]) => command === 'patch_settings')).toBe(false);
  fireEvent.lostPointerCapture(slider);
  await waitFor(() => expect(call).toHaveBeenCalledWith('preview_window_blur', { level: null }));
  expect(vi.mocked(call).mock.calls.filter(([command]) => command === 'patch_settings')).toHaveLength(1);
  expect(slider.value).toBe('60');
  expect(await screen.findByText(/保存设置失败/)).toBeTruthy();
});

it('设置搜索支持同义词、定位高亮，返回时恢复原滚动位置', async () => {
  const { container } = render(<SettingsWindow library={{ ...library, settings: { ...library.settings, windowsTheme: true } }} initialTab="常用设置" />);
  container.querySelector('.settings-content')!.scrollTop = 78;
  const input = screen.getByLabelText('搜索设置');
  fireEvent.change(input, { target: { value: '透明度' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  const slider = await screen.findByRole('slider', { name: '全局磨砂' });
  expect(slider.closest('.setting-found')).toBeTruthy();
  expect(document.activeElement).toBe(slider);
  expect(screen.getByRole('combobox', { name: '主题风格' }).children).toHaveLength(8);
  expect(screen.queryByRole('group', { name: '主题预览' })).toBeNull();
  expect(screen.queryByText('售后回访')).toBeNull();
  fireEvent.keyDown(input, { key: 'Escape' });
  fireEvent.click(screen.getByRole('button', { name: '常用设置' }));
  await screen.findByText('应用与窗口');
  expect(container.querySelector('.settings-content')?.scrollTop).toBe(78);
});

it.each([false, true])('序号绑定搜索定位到展开按钮或首项，启用状态为 %s', async enabled => {
  render(<SettingsWindow library={{ ...library, settings: { ...library.settings, sequenceHotkeys: enabled } }} initialTab="常用设置" />);
  const input = screen.getByLabelText('搜索设置');
  fireEvent.change(input, { target: { value: '序号绑定' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  const target = await screen.findByLabelText(enabled ? '发送序号1' : '展开序号绑定');
  await waitFor(() => expect(document.activeElement).toBe(target));
  expect(savedSettings.sequenceHotkeys).toBe(enabled);
});

it('设置搜索匹配完整标签，方向键切换同名命中后回车', async () => {
  render(<SettingsWindow library={library} initialTab="常用设置" />);
  const input = screen.getByLabelText('搜索设置');
  for (const value of ['显示话术序号', '只显示标题', '只显示内容', '显示标题和内容', '精确匹配', '导入选项', '更换目录', '打开数据文件夹', '导出日志', '诊断日志', '检查更新', '自动检查更新', '下载线路']) {
    fireEvent.change(input, { target: { value } });
    expect(document.querySelector('.settings-match.active'), value).toBeTruthy();
  }
  fireEvent.change(input, { target: { value: '主窗口搜索' } });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(document.activeElement?.getAttribute('data-setting')).toBe('searchHotkey'));
});

it('设置搜索将面板、分类、短语和快捷键命中定位到具体行', async () => {
  const { container } = render(<SettingsWindow library={library} initialTab="常用设置" />);
  const search = screen.getByLabelText('搜索设置');
  for (const [query, key] of [['主窗口短语行数', 'commonHeight'], ['窗口自由拉宽拉窄', 'freeResize'], ['记住主窗口吸附状态', 'rememberDock'], ['二级分类', 'autoGroupColor'], ['显示／隐藏侧栏', 'windowHotkey'], ['全局生效', 'globalPhraseHotkeys']]) {
    fireEvent.change(search, { target: { value: query } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(document.activeElement?.getAttribute('data-setting')).toBe(key));
    await waitFor(() => expect(container.querySelector(`.setting-found [data-setting="${key}"]`)).toBeTruthy());
  }
});
