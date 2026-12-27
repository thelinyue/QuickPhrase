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

it('自由填写可直接确认空值，自动留空跳过输入，同名引用在预览中同步', async () => {
  const fields: Variable[] = [
    { name: '姓名', kind: 'text', fill: 'free' },
    { name: '序号', kind: 'text', fill: 'blank', empty: 'name' },
    { name: '电话', kind: 'text', fill: 'free', empty: 'prompt' },
    { name: '备注', kind: 'text', fill: 'free', empty: 'custom', hint: '查看标签' },
  ];
  const values = { 姓名: '', 序号: '', 电话: '', 备注: '' };
  const preview = [...fields, fields[0]].map(token).join('，');
  render(<VariableForm data={{ fields, values, preview, action: '发送' }} />);
  expect(screen.queryByLabelText('序号')).toBeNull();
  expect(document.querySelector('.variable-preview')?.textContent).toBe('，【序号】，【请填写】，【查看标签】，');
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '林' } });
  expect(document.querySelector('.variable-preview')?.textContent).toBe('林，【序号】，【请填写】，【查看标签】，林');
  fireEvent.click(screen.getByRole('button', { name: '清空' }));
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(invoke).toHaveBeenCalledWith('submit_variables', { values });
});

it('自动留空安全降级为文本，重开编辑器仍保留来源', () => {
  const field: Variable = { name: '序号', kind: 'clipboard', fill: 'blank', empty: 'name', trim: true };
  expect(JSON.parse(token(field).slice(5, -1))).toMatchObject({ kind: 'text', initial: '【序号】' });
  expect(parts(token(field))).toEqual([field]);
});

it('提交后同时定位必填和格式错误，更正单项保留其他错误', async () => {
  const fields: Variable[] = [{ name: '电话', kind: 'text', required: true }, { name: '地址', kind: 'text', required: true }];
  render(<VariableForm data={{ fields, values: { 电话: '1', 地址: '' }, preview: fields.map(token).join(' '), action: '复制' }} />);
  vi.mocked(invoke).mockRejectedValueOnce({ fields: { 电话: '电话格式错误', 地址: '请填写地址' } });
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  expect(await screen.findAllByRole('alert')).toHaveLength(2);
  expect(document.activeElement).toBe(screen.getByLabelText('电话'));
  fireEvent.change(screen.getByLabelText('电话'), { target: { value: '13800000000' } });
  expect(screen.getByRole('alert').textContent).toBe('请填写地址');
});
