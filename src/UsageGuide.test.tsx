import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UsageGuideWindow } from './UsageGuide';
import { call, closeWindow } from './api';
import type { Settings } from './types';

const native = vi.hoisted(() => ({ isVisible: vi.fn(async () => true), minimize: vi.fn() }));
vi.mock('./api', () => ({ call: vi.fn(async () => null), closeWindow: vi.fn(async () => {}), openWindow: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => native }));
let frame: FrameRequestCallback;
beforeEach(() => {
  native.isVisible.mockResolvedValue(true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it('只有内容完成首帧且原生窗口可见后才保存本机已展示状态', async () => {
  native.isVisible.mockResolvedValueOnce(false); const first = render(<UsageGuideWindow />);
  expect(screen.getByRole('heading', { name: '创建分类' })).toBeTruthy(); expect(screen.getByRole('heading', { name: '添加话术' })).toBeTruthy(); expect(screen.getByRole('heading', { name: '填写正文并保存' })).toBeTruthy();
  expect(call).not.toHaveBeenCalled(); await act(async () => frame(0)); expect(call).not.toHaveBeenCalled();
  first.unmount();
  const guide = render(<UsageGuideWindow presented={false} />);
  expect(native.isVisible).toHaveBeenCalledTimes(1);
  guide.rerender(<UsageGuideWindow presented />);
  await act(async () => frame(0)); expect(call).toHaveBeenCalledWith('mark_usage_guide_shown');
});

it('指引显示当前快捷键及点击设置，查看主题不提交投递或示例数据', () => {
  render(<UsageGuideWindow settings={{ searchHotkey: '8', windowHotkey: '9', commonHotkey: '0', phraseDoubleClick: 'send', commonSingleClick: 'insert' } as Settings} />);
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  expect(screen.getByText(/话术列表单击添加到输入区，双击或点击折翼图标直接发送/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下一步' }));
  expect(screen.getByText('Alt+8')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '常用短语' }));
  expect(screen.getByText(/单击添加到输入区，快速双击或按 Enter 直接发送/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '闪云中心' }));
  expect(screen.getByText(/单文件需为1字节至128MB/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '动态话术' }));
  fireEvent.change(screen.getByLabelText('客户姓名'), { target: { value: '李女士' } });
  fireEvent.click(screen.getByLabelText('使用示例剪贴板'));
  expect(screen.getByText(/您好，李女士.*QP-1001/)).toBeTruthy();
  expect(call).not.toHaveBeenCalled();
});

it('搜索定位到展开的问题，Esc 优先退出搜索，方向键选中后可回车打开', () => {
  render(<UsageGuideWindow />);
  const search = screen.getByLabelText('搜索使用方法');
  fireEvent.change(search, { target: { value: '外网' } });
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(closeWindow).not.toHaveBeenCalled();
  expect((search as HTMLInputElement).value).toBe('');
  fireEvent.change(search, { target: { value: '磨砂' } });
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(document.querySelector('details[open]')?.textContent).toContain('全局磨砂');
  expect(document.activeElement).toBe(document.querySelector('details[open] summary'));
  expect(document.querySelector('details[open] mark')?.textContent).toBe('磨砂');
});

it('关闭按钮和非输入法Esc关闭指引，开始使用交由原生处理关闭与主窗口激活', async () => {
  render(<UsageGuideWindow />); fireEvent.keyDown(document, { key: 'Escape', isComposing: true }); expect(closeWindow).not.toHaveBeenCalled();
  fireEvent.keyDown(document, { key: 'Escape' }); expect(closeWindow).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '关闭窗口' })); expect(closeWindow).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '开始使用' })); await waitFor(() => expect(call).toHaveBeenCalledWith('window_action', { action: 'start-using' }));
});
