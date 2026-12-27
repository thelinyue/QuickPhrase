import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { call } from './api';
import { useModalClose } from './close';
import { Button, Icon, IconButton } from './ui';
import { formats, variableKinds, variableTitle, type Variable } from './variables';

const quick: Variable[] = [
  { name: '剪贴板', kind: 'clipboard', fill: 'free', trim: true },
  { name: '当前日期', kind: 'datetime', fill: 'free', format: 'date' },
  { name: '当前时间', kind: 'datetime', fill: 'free', format: 'time' },
];

// 快捷项只复用相同来源的变量，避免同名文本字段取代日期或剪贴板。
function quickField(item: Variable, fields: Variable[]) {
  let name = item.name;
  for (let suffix = 2; ; suffix++) {
    const existing = fields.find(field => field.name === name);
    if (!existing) return { ...item, name };
    if (existing.kind === item.kind && (item.kind !== 'datetime' || existing.format === item.format)) return existing;
    name = item.name + suffix;
  }
}

export function VariableMenu({ fields, create, insert }: {
  fields: Variable[]; create: () => void; insert: (field: Variable) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const menu = ref.current!;
    const place = () => {
      const anchor = menu.parentElement!.getBoundingClientRect();
      const below = window.innerHeight - anchor.bottom - 10;
      const above = anchor.top - 10;
      const flip = below < menu.scrollHeight + 2 && above > below;
      menu.style.maxHeight = Math.max(0, flip ? above : below) + 'px';
      menu.style.top = (flip ? anchor.top - menu.offsetHeight - 4 : anchor.bottom + 4) + 'px';
      menu.style.left = Math.max(6, anchor.right - menu.offsetWidth) + 'px';
    };
    place();
    menu.querySelector('button')?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, []);
  return <div ref={ref} className="context-menu variable-menu" role="group" aria-label="插入变量">
    <Button variant="ghost" onClick={create}><Icon name="plus" />新建变量</Button>
    <div className="menu-separator" />
    {quick.map(item => <Button key={item.name} variant="ghost" onClick={() => insert(quickField(item, fields))}>
      <Icon name={item.kind === 'clipboard' ? 'clipboard' : item.format === 'date' ? 'calendar' : 'clock'} />{item.name}
    </Button>)}
    {fields.length > 0 && <>
      <div className="menu-separator" />
      <div className="variable-menu-heading">已有变量</div>
      {fields.map(field => <Button key={field.name} variant="ghost" aria-label={'复用 ' + field.name} title={variableTitle(field)} onClick={() => insert(field)}>
        <Icon name="variable" /><span>{field.name}</span>
      </Button>)}
    </>}
  </div>;
}

type Props = { original?: Variable; selected: string; fields: Variable[]; confirm: (field: Variable) => void; close: () => void };
export function VariableDialog({ original, selected, fields, confirm, close }: Props) {
  const [field, setField] = useState<Variable>(() => original || { name: selected.trim().slice(0, 40), kind: 'text', fill: 'free' });
  const [options, setOptions] = useState(field.options || ['']);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dragging = useRef<number | null>(null);
  const modal = useModalClose({ close, busy: () => busy });
  const choice = field.kind === 'single' || field.kind === 'multiple';
  const patch = (values: Partial<Variable>) => { setField({ ...field, ...values }); setError(''); };
  const existing = (name: string) => fields.find(item => item.name === name);
  const defaults = field.initial?.split('、') || [];
  function moveOption(from: number, to: number) {
    if (to < 0 || to >= options.length || from === to) return;
    const next = [...options];
    next.splice(to, 0, ...next.splice(from, 1));
    setOptions(next);
    requestAnimationFrame(() => modal.ref.current?.querySelectorAll<HTMLInputElement>('.variable-option input[required]')[to]?.focus());
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    const name = field.name.trim();
    if (!name) return setError('请输入变量名称。');
    if (name !== original?.name && existing(name)) return setError('变量名称已存在，请直接复用或修改名称。');
    const next = { ...field, name };
    if (next.kind === 'clipboard') next.labels = next.labels?.trim() || undefined;
    if (next.empty === 'custom') {
      next.hint = next.hint?.trim();
      if (!next.hint) return setError('请填写自定义提示。');
    }
    if (choice) {
      next.options = options.map(v => v.trim());
      if (next.options.some(v => !v || v.includes('、')) || new Set(next.options).size !== options.length) return setError('选项需填写完整，不能重复或包含顿号。');
      next.initial = next.options.filter(v => defaults.includes(v)).join('、');
    }
    setBusy(true);
    try { await call('check_variable', { field: next }); confirm(next); }
    catch (e) { setError(String(e)); setBusy(false); }
  }
  return <dialog ref={modal.ref} className="variable-dialog" aria-labelledby="variable-title" onCancel={modal.onCancel} onKeyDown={modal.onKeyDown}>
    <form onSubmit={submit}>
      <header className="standard-titlebar"><span id="variable-title">{original ? '编辑变量' : '插入变量'}</span><span className="titlebar-spacer" />
        <IconButton data-dialog-close aria-label="关闭弹窗" onClick={() => void modal.requestClose()}><Icon name="close" /></IconButton></header>
      <div className="variable-body">
        <label className="variable-line">变量名称<input required maxLength={40} value={field.name} onFocus={e => e.target.select()} onChange={e => patch({ name: e.target.value })} /></label>
        <label className="variable-line">变量类型<select value={field.kind} onChange={e => {
          const kind = e.target.value as Variable['kind'];
          setField({ name: field.name, required: field.required, fill: field.fill, empty: field.empty, hint: field.hint, always: field.always, kind, trim: kind === 'clipboard', format: kind === 'datetime' ? 'date' : 'any' });
          setError('');
        }}>{Object.entries(variableKinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        {field.kind === 'clipboard' && field.fill !== 'blank' && <label className="variable-line">识别字段<input placeholder="默认用变量名，多个用逗号分隔" value={field.labels || ''} onChange={e => patch({ labels: e.target.value })} /></label>}
        {choice ? <>
          <div className="variable-list">选项 · 勾选默认值<Button variant="text" size="compact" onClick={() => setOptions([...options, ''])}>＋ 添加选项</Button></div>
          {options.map((option, index) => <div className="variable-option" key={index} onDragOver={e => e.preventDefault()} onDrop={e => {
            e.preventDefault(); const from = dragging.current; if (from === null) return;
            moveOption(from, index);
          }}>
            <span draggable onDragStart={e => { dragging.current = index; e.dataTransfer.setData('text/plain', option); }} onDragEnd={() => { dragging.current = null; }}>⠿</span>
            <input type="checkbox" aria-label={'默认选项 ' + (index + 1)} disabled={!option.trim()} checked={defaults.includes(option.trim())} onChange={e => {
              const values = field.kind === 'single' ? [] : defaults.filter(item => item !== option.trim());
              if (e.target.checked) values.push(option.trim()); patch({ initial: values.join('、') });
            }} />
            <input required title="Alt + ↑ / ↓ 移动选项" onKeyDown={e => {
              if (!e.altKey || e.nativeEvent.isComposing || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
              e.preventDefault(); moveOption(index, index + (e.key === 'ArrowUp' ? -1 : 1));
            }} aria-label={'选项 ' + (index + 1)} value={option} onChange={e => {
              const value = e.target.value; setOptions(options.map((v, i) => i === index ? value : v));
              patch({ initial: defaults.map(v => v === option.trim() ? value.trim() : v).join('、') });
            }} />
            <IconButton aria-label={'删除选项 ' + (index + 1)} disabled={options.length === 1} onClick={() => setOptions(options.filter((_, i) => i !== index))}><Icon name="close" /></IconButton>
          </div>)}
        </> : field.kind === 'datetime' ? <label className="variable-line">内容格式<select value={field.format} onChange={e => patch({ format: e.target.value })}><option value="date">当前日期</option><option value="time">当前时间</option><option value="datetime">当前日期和时间</option></select></label> : <>
          {field.fill !== 'blank' && <label className="variable-line">默认内容{field.multiline ? <textarea value={field.initial || ''} onChange={e => patch({ initial: e.target.value })} /> : <input value={field.initial || ''} onChange={e => patch({ initial: e.target.value })} />}</label>}
        </>}
        <details className="variable-advanced">
          <summary>高级设置</summary>
          <label className="variable-line">填写方式<select value={field.required ? 'required' : field.fill || 'free'} onChange={e => {
            const required = e.target.value === 'required';
            patch({ required, fill: required ? undefined : e.target.value === 'blank' ? 'blank' : 'free',
              ...(required ? { empty: undefined, hint: undefined } : {}) });
          }}><option value="free">自由填写</option><option value="required">必须填写</option><option value="blank">自动留空</option></select></label>
          {!field.required && <label className="variable-line">未填写时<select value={field.empty || ''} onChange={e => patch({
            fill: field.fill || 'free', empty: (e.target.value || undefined) as Variable['empty'], hint: undefined,
          })}><option value="">留空</option><option value="name">保留变量名</option><option value="prompt">填写提示</option><option value="custom">自定义提示</option></select></label>}
          {!field.required && field.empty === 'custom' && <label className="variable-line">自定义提示<input required placeholder="请查看设备底部标签" value={field.hint || ''} onChange={e => patch({ hint: e.target.value })} /></label>}
          {field.fill !== 'blank' && <>
          {!choice && field.kind !== 'datetime' && <>
          <label className="variable-line">内容格式<select value={field.format || 'any'} onChange={e => patch({ format: e.target.value, pattern: undefined })}>{Object.entries(formats).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          {field.kind === 'clipboard' && <div className="clipboard-hint">{field.format === 'digits' ? '提取连续数字，保留开头的零。' : '优先按字段名提取。'}多个结果可选择或手动填写。</div>}
          {field.format === 'custom' && <label className="variable-line">正则表达式<input required placeholder={field.kind === 'clipboard' ? '提取匹配内容，例如 SF[0-9]+' : '完整匹配，例如 [A-Z]{3}'} value={field.pattern || ''} onChange={e => patch({ pattern: e.target.value })} /></label>}
          </>}
          <div className="variable-list">
          {choice && <label><input type="checkbox" checked={!!field.custom} onChange={e => patch({ custom: e.target.checked })} />允许自定义输入</label>}
          {field.kind === 'text' && <label><input type="checkbox" checked={!!field.multiline} onChange={e => patch({ multiline: e.target.checked })} />多行输入</label>}
          {field.kind === 'clipboard' && <label><input type="checkbox" checked={!!field.trim} onChange={e => patch({ trim: e.target.checked })} />去除首尾空格</label>}
          </div>
          </>}
        </details>
        {error && <div className="validation-error" role="alert">{error}</div>}
        <footer><Button disabled={busy} onClick={() => void modal.requestClose()}>取消</Button><Button type="submit" busy={busy} variant="primary">{original ? '应用到全部引用' : '插入'}</Button></footer>
      </div>
    </form>
  </dialog>;
}
