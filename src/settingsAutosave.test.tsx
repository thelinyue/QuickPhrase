import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SettingInput, SettingsSaveScope, useSettingsPreparation } from './settingsAutosave';
vi.mock('./close', () => ({ useCloseGuard: vi.fn() }));
afterEach(() => { cleanup(); vi.useRealTimers(); });
async function tick(ms = 300) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

it('停输300ms保存，重新输入重置计时，失焦和Enter立即提交', async () => {
  vi.useFakeTimers(); const save = vi.fn(async () => true);
  render(<SettingInput label="数值" value="1" save={save} />); const input = screen.getByLabelText('数值');
  fireEvent.change(input, { target: { value: '12' } }); await tick(250); expect(save).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '123' } }); await tick(299); expect(save).not.toHaveBeenCalled();
  await tick(1); expect(save).toHaveBeenCalledExactlyOnceWith('123');
  fireEvent.change(input, { target: { value: '1234' } }); fireEvent.blur(input); await tick(0); expect(save).toHaveBeenLastCalledWith('1234');
  fireEvent.change(input, { target: { value: '12345' } }); fireEvent.keyDown(input, { key: 'Enter' }); await tick(0); expect(save).toHaveBeenLastCalledWith('12345');
  await tick(); expect(save).toHaveBeenCalledTimes(3);
});
it('中文组字和组字回车不提交，确认组字后开始计时', async () => {
  vi.useFakeTimers(); const save = vi.fn(async () => true);
  render(<SettingInput label="文字" value="" save={save} />); const input = screen.getByLabelText('文字');
  fireEvent.compositionStart(input); fireEvent.change(input, { target: { value: '中文' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true }); await tick(500); expect(save).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input); await tick(); expect(save).toHaveBeenCalledExactlyOnceWith('中文');
});
it('保存期间继续编辑，旧回执与外部快照不会覆盖新草稿', async () => {
  vi.useFakeTimers(); let finish!: (ok: boolean) => void;
  let finishLatest!: (ok: boolean) => void;
  const save = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; })).mockImplementationOnce(() => new Promise<boolean>(resolve => { finishLatest = resolve; }));
  const view = render(<SettingInput label="文字" value="原值" save={save} />); const input = screen.getByLabelText('文字') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '第一次' } }); await tick();
  fireEvent.change(input, { target: { value: '最新值' } }); await tick(); expect(input.disabled).toBe(false);
  view.rerender(<SettingInput label="文字" value="第一次" save={save} />);
  await act(async () => { finish(true); }); expect(input.value).toBe('最新值'); expect(save.mock.calls.map(([value]) => value)).toEqual(['第一次', '最新值']);
  view.rerender(<SettingInput label="文字" value="最新值" save={save} />); await act(async () => { finishLatest(true); }); expect(input.value).toBe('最新值');
});
it('无效或保存失败保留输入，不自动重试，Enter可明确重试', async () => {
  vi.useFakeTimers(); const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  render(<SettingInput label="端口" value="1000" validate={value => Number(value) < 1000 ? '端口太小' : ''} save={save} />);
  const input = screen.getByLabelText('端口') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '1' } }); await tick(); expect(save).not.toHaveBeenCalled(); expect(screen.getByRole('alert').textContent).toBe('端口太小');
  fireEvent.change(input, { target: { value: '2000' } }); await tick(); await tick(1000); expect(save).toHaveBeenCalledTimes(1); expect(input.value).toBe('2000');
  fireEvent.keyDown(input, { key: 'Enter' }); await tick(0); expect(save).toHaveBeenCalledTimes(2); expect(screen.queryByRole('alert')).toBeNull();
});
it('栏目切换准备提交尚未到时间的草稿，无效值阻止切换并聚焦', async () => {
  vi.useFakeTimers(); const save = vi.fn(async () => true), leave = vi.fn();
  function Page() { const prepare = useSettingsPreparation(); return <><SettingInput label="数值" value="1" validate={value => value ? '' : '不能为空'} save={save} /><button onClick={async () => { if (await prepare()) leave(); }}>切换</button></>; }
  render(<SettingsSaveScope><Page /></SettingsSaveScope>); const input = screen.getByLabelText('数值');
  fireEvent.change(input, { target: { value: '' } }); fireEvent.click(screen.getByText('切换')); await tick(0); expect(leave).not.toHaveBeenCalled(); expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: '2' } }); fireEvent.click(screen.getByText('切换')); await tick(0); expect(save).toHaveBeenCalledExactlyOnceWith('2'); expect(leave).toHaveBeenCalledOnce();
});
it('切换等待期间的新输入也要提交，保存完成前不卸载编辑器', async () => {
  vi.useFakeTimers(); let finish!: (ok: boolean) => void;
  const save = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; })).mockResolvedValue(true), leave = vi.fn();
  function Page() { const prepare = useSettingsPreparation(); return <><SettingInput label="文字" value="旧值" save={save} /><button onClick={async () => { if (await prepare()) leave(); }}>切换</button></>; }
  render(<SettingsSaveScope><Page /></SettingsSaveScope>); const input = screen.getByLabelText('文字');
  fireEvent.change(input, { target: { value: '第一次' } }); fireEvent.click(screen.getByText('切换')); await tick(0);
  fireEvent.change(input, { target: { value: '等待中的新值' } });
  await act(async () => { finish(true); });
  expect(save.mock.calls.map(([value]) => value)).toEqual(['第一次', '等待中的新值']); expect(leave).toHaveBeenCalledOnce();
});
