import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { VariableForm } from './VariableForm';
import { displayText, parts, token, type Variable } from './variables';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./api', () => ({ closeWindow: vi.fn() }));
const segments = (text: string) => [{ blocks: [{ kind: 'text' as const, text }] }];
const previewText = () => (screen.getByLabelText('预览正文') as HTMLTextAreaElement).value;
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('临时编辑只断开改过的引用，保留其他联动，恢复原文使用当前值', () => {
  const field: Variable = { name: '姓名', kind: 'text' };
  const preview = '您好' + token(field) + '，' + token(field);
  render(<VariableForm data={{ fields: [field], values: { 姓名: '小林' }, segments: segments(preview), action: '发送' }} />);
  const body = screen.getByRole('textbox', { name: '预览正文' }) as HTMLTextAreaElement;
  fireEvent.change(body, { target: { value: '你好小张，小林' } });
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '小王' } });
  expect(body.value).toBe('你好小张，小王');
  fireEvent.click(screen.getByRole('button', { name: '恢复原文' }));
  expect(body.value).toBe('您好小王，小王');
  fireEvent.change(body, { target: { value: '临时正文' } });
  fireEvent.keyDown(body, { key: 'Enter' });
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.keyDown(body, { key: 'Enter', ctrlKey: true });
  expect(invoke).toHaveBeenCalledWith('submit_variables', { values: { 姓名: '小王' }, edits: { '0:0': ['临时正文'] } });
});


it('主动填入失败保留原值，多个候选可在当前字段选择', async () => {
  const field: Variable = { name: '型号', kind: 'clipboard' };
  render(<VariableForm data={{ fields: [field], values: { 型号: '手填' }, segments: segments(token(field)), action: '复制' }} />);
  const fill = screen.getByRole('button', { name: '从剪贴板填入型号' });
  vi.mocked(invoke).mockRejectedValueOnce('剪贴板中没有匹配的内容，请手动填写。');
  fireEvent.click(fill);
  expect((await screen.findByRole('alert')).textContent).toContain('没有匹配');
  expect(previewText()).toBe('手填');
  vi.mocked(invoke).mockResolvedValueOnce({ value: '', options: [{ value: 'A01', group: 0, context: '设备型号' }] });
  fireEvent.click(fill);
  fireEvent.click(await screen.findByRole('option', { name: /A01/ }));
  expect(previewText()).toBe('A01');
  expect(invoke).toHaveBeenCalledWith('fill_from_clipboard', { name: '型号' });
});

it('剪贴板识别字段随模板保存，方向键选中同组设备，手动修改优先', () => {
  const fields: Variable[] = [
    { name: '型号', kind: 'clipboard', labels: '产品型号，Model' },
    { name: '编码', kind: 'clipboard', labels: '设备SN号,SN' },
  ];
  expect(parts(token(fields[1]))).toEqual([fields[1]]);
  const choices = {
    型号: ['DXP4800', 'DXP6800'].map((value, group) => ({ value, group, context: '设备型号' })),
    编码: ['EC671JJ212507FC5', 'AB892KK312608DE6'].map((value, group) => ({ value, group, context: 'SN' })),
  };
  render(<VariableForm data={{ fields, choices, values: { 型号: '', 编码: '' }, segments: segments(fields.map(token).join(' ')), action: '发送' }} />);
  const model = screen.getByLabelText('型号');
  const sn = screen.getByLabelText('编码') as HTMLInputElement;
  fireEvent.keyDown(model, { key: 'ArrowDown' });
  fireEvent.keyDown(model, { key: 'Enter' });
  expect(invoke).not.toHaveBeenCalled();
  expect(sn.value).toBe('EC671JJ212507FC5');
  fireEvent.click(model);
  fireEvent.keyDown(model, { key: 'ArrowUp' });
  fireEvent.keyDown(model, { key: 'Enter' });
  expect(sn.value).toBe('AB892KK312608DE6');
  fireEvent.change(sn, { target: { value: 'MY123' } });
  fireEvent.click(model);
  fireEvent.click(screen.getByRole('option', { name: /DXP4800/ }));
  expect(sn.value).toBe('MY123');
  fireEvent.click(screen.getByRole('button', { name: '发送' }));
  expect(invoke).toHaveBeenCalledWith('submit_variables', { values: { 型号: 'DXP4800', 编码: 'MY123' } });
});

it('同组多个序列号留给用户选择，独立候选互不覆盖', () => {
  const fields: Variable[] = [{ name: '型号', kind: 'clipboard' }, { name: 'SN', kind: 'clipboard' }];
  const choices = {
    型号: [{ value: 'A', group: 0, context: '型号' }, { value: 'B', group: null, context: '型号' }],
    SN: ['SN1', 'SN2'].map(value => ({ value, group: 0, context: '序列号' })),
  };
  render(<VariableForm data={{ fields, choices, values: { 型号: '', SN: '' }, segments: segments(''), action: '复制' }} />);
  fireEvent.click(screen.getByRole('option', { name: /A/ }));
  const sn = screen.getByLabelText('SN') as HTMLInputElement;
  expect(sn.value).toBe('');
  fireEvent.click(sn);
  fireEvent.click(screen.getByRole('option', { name: /SN2/ }));
  fireEvent.click(screen.getByLabelText('型号'));
  fireEvent.click(screen.getByRole('option', { name: /B/ }));
  expect(sn.value).toBe('SN2');
});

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
  render(<VariableForm data={{ fields, values, action: '插入', segments: segments(fields.map(token).join(' ')) }} />);
  const name = screen.getByLabelText('称呼');
  expect(document.activeElement).toBe(name);
  fireEvent.change(name, { target: { value: '李先生' } });
  fireEvent.click(screen.getByLabelText('发票')); fireEvent.click(screen.getByLabelText('原件'));
  fireEvent.change(screen.getByLabelText('预约'), { target: { value: '2026-02-10' } });
  expect(previewText()).toBe('A1 李先生 发票、原件 2026-02-10');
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
  const data = { fields: [field], values: { 操作: '' }, segments: segments(token(field)), action: '发送' };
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
  render(<VariableForm data={{ fields, values, segments: segments(preview), action: '发送' }} />);
  expect(screen.queryByLabelText('序号')).toBeNull();
  expect(previewText()).toBe('，【序号】，【请填写】，【查看标签】，');
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '林' } });
  expect(previewText()).toBe('林，【序号】，【请填写】，【查看标签】，林');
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
  render(<VariableForm data={{ fields, values: { 电话: '1', 地址: '' }, segments: segments(fields.map(token).join(' ')), action: '复制' }} />);
  vi.mocked(invoke).mockRejectedValueOnce({ fields: { 电话: '电话格式错误', 地址: '请填写地址' } });
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  expect(await screen.findAllByRole('alert')).toHaveLength(2);
  expect(document.activeElement).toBe(screen.getByLabelText('电话'));
  fireEvent.change(screen.getByLabelText('电话'), { target: { value: '13800000000' } });
  expect(screen.getByRole('alert').textContent).toBe('请填写地址');
});

it('校验返回后滚动到首个错误字段并关联说明，修改时移除错误', async () => {
  const fields: Variable[] = [{ name: '称呼', kind: 'text' }, { name: '编号', required: true, kind: 'text' }];
  render(<VariableForm data={{ fields, values: { 称呼: '', 编号: 'a' }, action: '插入', segments: segments(fields.map(token).join(' ')) }} />);
  vi.mocked(invoke).mockRejectedValueOnce({ fields: { 编号: '请输入数字' } });
  fireEvent.click(screen.getByRole('button', { name: '插入' }));
  const error = await screen.findByRole('alert');
  const field = screen.getByLabelText('编号');
  expect(document.activeElement).toBe(field);
  expect(field.closest('[aria-invalid]')?.getAttribute('aria-describedby')).toBe(error.id);
  fireEvent.change(field, { target: { value: '123' } });
  expect(field.closest('[aria-invalid]')).toBeNull();
});
