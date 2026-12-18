import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FooterNotice } from './FooterNotice';

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, 'hidden');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

describe('主窗口底栏提示', () => {
  it.each([
    ['error' as const, 6000],
    ['warning' as const, 6000],
    ['success' as const, 3500],
  ])('%s 提示在 %dms 后自动消失', (kind, duration) => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    render(<FooterNotice message="无法核对目标的文字输入光标，已停止发送。" title="请先检查目标" kind={kind} count={1} dismiss={dismiss} />);
    act(() => vi.advanceTimersByTime(duration - 1));
    expect(dismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it('进度提示不会自动消失', () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    render(<FooterNotice message="等待剪贴板释放" kind="progress" count={1} dismiss={dismiss} />);
    act(() => vi.advanceTimersByTime(10000));
    expect(dismiss).not.toHaveBeenCalled();
  });

  it('悬停、聚焦和展开详情期间暂停计时，收起或切窗失焦后重新计时，也可手动提前关闭', () => {
    vi.useFakeTimers();
    const dismiss = vi.fn();
    render(<FooterNotice message="无法核对目标的文字输入光标，已停止发送。" title="请先检查目标" kind="error" count={2} dismiss={dismiss} />);
    const line = screen.getByRole('alert');
    const trigger = within(line).getByRole('button');

    fireEvent.mouseEnter(line);
    act(() => vi.advanceTimersByTime(10000));
    expect(dismiss).not.toHaveBeenCalled();
    fireEvent.mouseLeave(line);

    fireEvent.focus(trigger);
    act(() => vi.advanceTimersByTime(10000));
    expect(dismiss).not.toHaveBeenCalled();

    fireEvent.click(trigger);
    expect(screen.getByRole('region', { name: '提示详情' })).toBeTruthy();
    expect(screen.getByText('还有 1 条提示')).toBeTruthy();
    act(() => vi.advanceTimersByTime(10000));
    expect(dismiss).not.toHaveBeenCalled();

    // 切回其他窗口时由 window blur 收起详情并重新开始计时。
    fireEvent.mouseEnter(line);
    fireEvent(window, new Event('blur'));
    expect(screen.queryByRole('region', { name: '提示详情' })).toBeNull();
    act(() => vi.advanceTimersByTime(5999));
    expect(dismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(dismiss).toHaveBeenCalledTimes(1);

    // 展开后点击关闭提示仍立即移除。
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    expect(dismiss).toHaveBeenCalledTimes(2);
  });

  it('窗口不可见期间暂停倒计时，恢复可见后重新完整计时', () => {
    vi.useFakeTimers();
    setDocumentHidden(true);
    const dismiss = vi.fn();
    render(<FooterNotice message="发送已停止" kind="warning" count={1} dismiss={dismiss} />);

    act(() => vi.advanceTimersByTime(10000));
    expect(dismiss).not.toHaveBeenCalled();

    setDocumentHidden(false);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    act(() => vi.advanceTimersByTime(5999));
    expect(dismiss).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(dismiss).toHaveBeenCalledOnce();
  });
});
