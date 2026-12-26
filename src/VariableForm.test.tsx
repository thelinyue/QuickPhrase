import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { VariableForm } from './VariableForm';
import { displayText, parts, token, type Variable } from './variables';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./api', () => ({ closeWindow: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('自定义格式和默认内容可包含分隔符，普通括号照原样展示', () => {
  const field: Variable = { kind: 'text', name: '编号', initial: '⟦样例⟧', format: 'custom', pattern: '[^⟧]+' };
  expect(parts(token(field))).toEqual([field]);
  expect(displayText('编号 ' + token(field) + '{{保留}}')).toBe('编号 ⟦编号⟧{{保留}}');
});

it('聚焦第一个缺项，多选与日期变化实时预览，格式错误后可更正并提交', async () => {
  const fields: Variable[] = [
    { name: '编号', kind: 'clipboard', required: true }, { name: '称呼', kind: 'text', required: true },
    { name: '材料', kind: 'multiple', options: ['发票', '原件'] }, { name: '预约', kind: 'datetime', format: 'date' },
  ];
  const values = { 编号: 'A1', 称呼: '', 材料: '', 预约: '2026-02-01' };
  render(<VariableForm data={{ fields, values, action: '插入', preview: fields.map(token).join(' ') }} />);
  const name = screen.getByLabelText('称呼');
  expect(document.activeElement).toBe(name);
  fireEvent.change(name, { target: { value: '李先生' } });
  fireEvent.click(screen.getByLabelText('发票')); fireEvent.click(screen.getByLabelText('原件'));
  fireEvent.change(screen.getByLabelText('预约'), { target: { value: '2026-02-10' } });
  expect(document.querySelector('.variable-preview')?.textContent).toBe('A1 李先生 发票、原件 2026-02-10');
  vi.mocked(invoke).mockRejectedValueOnce('编号格式有误');
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  expect((await screen.findByRole('alert')).textContent).toBe('编号格式有误');
  fireEvent.change(screen.getByLabelText('编号'), { target: { value: '42' } });
  fireEvent.keyDown(name, { key: 'Enter', isComposing: true });
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(name, { key: 'Enter' });
  await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('submit_variables', { values: { 编号: '42', 称呼: '李先生', 材料: '发票、原件', 预约: '2026-02-10' } }));
  expect(values.称呼).toBe('');
});

it('单选支持方向键和单击提交，始终预览时需要确认', () => {
  const field: Variable = { name: '操作', kind: 'single', options: ['回访', '登记'] };
  const data = { fields: [field], values: { 操作: '' }, preview: token(field), action: '发送' };
  const view = render(<VariableForm data={data} />);
  fireEvent.keyDown(screen.getByRole('button', { name: '回访' }), { key: 'ArrowDown' });
  expect(document.activeElement?.textContent).toBe('登记');
  fireEvent.click(screen.getByRole('button', { name: '登记' }));
  expect(invoke).toHaveBeenCalledWith('submit_variables', { values: { 操作: '登记' } });
  view.unmount();
  render(<VariableForm data={{ ...data, fields: [{ ...field, always: true }] }} />);
  fireEvent.change(screen.getByLabelText('操作'), { target: { value: '回访' } });
  expect(invoke).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(invoke).toHaveBeenCalledWith('submit_variables', { values: { 操作: '回访' } });
});
