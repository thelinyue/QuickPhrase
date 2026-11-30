import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { call } from './api';
import { RegistrationControl } from './RegistrationControl';

vi.mock('./api', () => ({ call: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
beforeEach(() => vi.mocked(call).mockResolvedValue({ enabled: false }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('读取失败可重试，保存失败保留原状态且不阻塞后续操作', async () => {
  vi.mocked(call).mockRejectedValueOnce(new Error('网络不可用'));
  render(<RegistrationControl version={0} sessionEpoch={7} />);
  const toggle = screen.getByRole('switch', { name: '允许自助注册' }) as HTMLInputElement;
  expect(toggle.disabled).toBe(true);
  expect(await screen.findByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新读取注册设置' }));
  await waitFor(() => expect(toggle.disabled).toBe(false));
  vi.mocked(call).mockRejectedValueOnce(new Error('写入失败'));
  fireEvent.click(toggle);
  expect(toggle.checked).toBe(false);
  await screen.findByText('Error: 写入失败');
  expect(toggle.disabled).toBe(false); expect(toggle.checked).toBe(false);
  vi.mocked(call).mockResolvedValueOnce({ enabled: true });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(true));
  expect(call).toHaveBeenLastCalledWith('team_admin', { action: 'set-registration', request: { enabled: true }, sessionEpoch: 7 });
});

it('保存时锁定重复操作，授权刷新不能丢弃已提交的结果', async () => {
  const view = render(<RegistrationControl version={0} sessionEpoch={7} />);
  const toggle = screen.getByRole('switch') as HTMLInputElement;
  await waitFor(() => expect(toggle.disabled).toBe(false));
  let finish!: (value: { enabled: boolean }) => void;
  vi.mocked(call).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(toggle); fireEvent.click(toggle);
  expect(toggle.disabled).toBe(true);
  view.rerender(<RegistrationControl version={1} sessionEpoch={7} />);
  await act(async () => finish({ enabled: true }));
  expect(toggle.checked).toBe(true); expect(toggle.disabled).toBe(false);
  expect(vi.mocked(call).mock.calls.filter(([, args]) => args?.action === 'set-registration')).toHaveLength(1);
});

it('切换账号后忽略旧服务器的设置响应', async () => {
  let finish!: (value: { enabled: boolean }) => void;
  vi.mocked(call).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<RegistrationControl key="first" version={0} sessionEpoch={7} />);
  view.rerender(<RegistrationControl key="second" version={0} sessionEpoch={8} />);
  const toggle = screen.getByRole('switch') as HTMLInputElement;
  await waitFor(() => expect(toggle.disabled).toBe(false));
  await act(async () => finish({ enabled: true }));
  expect(toggle.checked).toBe(false);
});
