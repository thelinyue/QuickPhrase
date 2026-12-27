import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { closeWindow } from './api';
import { WindowCloseScope, useCloseGuard, useEditorEscape } from './close';
import { Button, Titlebar } from './ui';
import type { WindowLayout } from './Loading';
import { parts, variableOutput, type Variable } from './variables';

type Values = Record<string, string>;
export interface FormData { fields: Variable[]; values: Values; defaults?: Values; preview: string; action: string }

export function VariableWindow() {
  const [data, setData] = useState<FormData>();
  const [error, setError] = useState('');
  useEffect(() => {
    void Promise.all([invoke<FormData>('variable_form'), invoke<WindowLayout>('get_window_layout')]).then(([form, layout]) => {
      const root = document.documentElement;
      root.dataset.theme = layout.windowsTheme ? 'windows' : layout.theme || 'default';
      root.dataset.appearance = layout.appearance || 'light';
      root.style.setProperty('--phrase-size', String(layout.fontSize || 14) + 'px');
      setData(form);
    }).catch(e => setError(String(e)));
  }, []);
  useEditorEscape(closeWindow);
  return <WindowCloseScope><section className="client-window variable-window"><Titlebar title="填写话术" />
    {error && <p className="validation-error" role="alert">{error}</p>}
    {data && <VariableForm data={data} />}
  </section></WindowCloseScope>;
}

export function FieldInput({ field, value, update }: { field: Variable; value: string; update: (value: string) => void }) {
  const props = { 'aria-label': field.name, value, required: field.required };
  if (field.kind === 'single' && !field.custom) return <select {...props} onChange={e => update(e.target.value)}>
    <option value="">请选择</option>{field.options?.map(item => <option key={item}>{item}</option>)}
  </select>;
  if (field.kind === 'single') return <><input {...props} list={'options-' + field.name} onChange={e => update(e.target.value)} />
    <datalist id={'options-' + field.name}>{field.options?.map(item => <option key={item}>{item}</option>)}</datalist></>;
  if (field.kind === 'multiple') {
    const selected = value.split('、').filter(Boolean);
    const extra = value.split('、').filter(item => !field.options?.includes(item));
    return <div className="variable-list">{field.options?.map(item => <label key={item}>
      <input type="checkbox" checked={selected.includes(item)} onChange={e => update((e.target.checked ? [...selected, item] : selected.filter(v => v !== item)).join('、'))} />{item}
    </label>)}{field.custom && <input aria-label={field.name + '其他内容'} placeholder="其他内容" value={extra.join('、')} onChange={e => update([...selected.filter(item => field.options?.includes(item)), e.target.value].filter(Boolean).join('、'))} />}</div>;
  }
  if (field.kind === 'datetime') return <input {...props} type={field.format === 'datetime' ? 'datetime-local' : field.format} value={value.replace(' ', 'T')} onChange={e => update(e.target.value.replace('T', ' '))} />;
  if (field.multiline || field.kind === 'clipboard' && /[\r\n]/.test(value)) return <textarea {...props} rows={3} onChange={e => update(e.target.value)} />;
  return <input {...props} onChange={e => update(e.target.value)} />;
}

export function VariableForm({ data }: { data: FormData }) {
  const [values, setValues] = useState(data.values);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef(false);
  useCloseGuard({ busy: () => pending.current });
  const [issues, setIssues] = useState<Values>({});
  const [active, setActive] = useState('');
  const defaults = data.defaults || data.values;
  const editable = data.fields.filter(field => field.fill !== 'blank');
  const first = editable[0];
  const quick = data.fields.length === 1 && first && !first.fill && first.kind === 'single' && !first.custom && !first.always;
  useEffect(() => {
    const fields = data.fields.filter(field => field.fill !== 'blank');
    const empty = fields.findIndex(f => f.required && !data.values[f.name]?.trim());
    const missing = fields.findIndex(f => !data.values[f.name]?.trim());
    const target = form.current?.querySelectorAll('.variable-line')[empty >= 0 ? empty : Math.max(0, missing)];
    target?.querySelector<HTMLElement>('input, select, textarea, button')?.focus();
  }, [data]);
  useEffect(() => {
    form.current?.querySelector('.variable-preview .current')?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);
  function change(next: Values) {
    setValues(next); setError(''); setIssues({});
  }
  async function submit(answer: Values) {
    if (pending.current) return;
    pending.current = true; setBusy(true);
    try { await invoke('submit_variables', { values: answer }); }
    catch (e) {
      if (e && typeof e === 'object' && 'fields' in e) {
        const errors = e.fields as Values;
        setIssues(errors);
        const index = editable.findIndex(field => Object.hasOwn(errors, field.name));
        const row = form.current?.querySelectorAll('.variable-line')[index];
        row?.querySelector<HTMLElement>('input, select, textarea')?.focus();
        row?.scrollIntoView?.({ block: 'nearest' });
      } else setError(String(e));
      pending.current = false; setBusy(false);
    }
  }
  return <form noValidate ref={form} className="variable-body" autoComplete="off" onSubmit={e => { e.preventDefault(); void submit(values); }} onKeyDown={e => {
    if (e.nativeEvent.isComposing) return;
    if (e.repeat && e.key === 'Enter') { e.preventDefault(); return; }
    if (quick && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const index = Math.max(0, Math.min((first.options?.length || 1) - 1, choice + (e.key === 'ArrowUp' ? -1 : 1)));
      form.current?.querySelectorAll<HTMLButtonElement>('.variable-list button')[index]?.focus();
      return;
    }
    if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLSelectElement) && (!(e.target instanceof HTMLTextAreaElement) || e.ctrlKey)) {
      e.preventDefault(); form.current?.requestSubmit();
    }
  }}>
    {editable.length > 0 && <div className="variable-fields">{editable.map(field => <div className="variable-line" key={field.name} onFocus={() => setActive(field.name)}>
      <span>{field.name}{field.required && <span className="variable-required"> *</span>}</span>
      {quick ? <div className="variable-list">{field.options?.map((item, index) => <Button key={item} disabled={busy} onFocus={() => { setChoice(index); setValues({ [field.name]: item }); }} onClick={() => void submit({ [field.name]: item })}>{item}</Button>)}</div>
        : <FieldInput field={field} value={values[field.name]} update={value => {
          setValues({ ...values, [field.name]: value }); setError('');
          setIssues({ ...issues, [field.name]: '' });
        }} />}
      {Object.hasOwn(issues, field.name) && issues[field.name] && <span className="validation-error" role="alert">{issues[field.name]}</span>}
    </div>)}</div>}
    <div className="variable-preview">{parts(data.preview).map((item, i) => {
      if (typeof item === 'string') return item;
      const text = variableOutput(item, values[item.name] || '');
      return <span className={item.name === active ? 'variable-chip current' : 'variable-chip'} key={i}>{text}</span>;
    })}</div>
    {error && <div className="validation-error" role="alert">{error}</div>}
    <footer>{!quick && <div className="variable-action">
      {editable.some(f => values[f.name]) && <Button disabled={busy} variant="text" size="compact" onClick={() => change(Object.fromEntries(data.fields.map(f => [f.name, ''])))}>清空</Button>}
      {editable.some(f => defaults[f.name] && defaults[f.name] !== values[f.name]) && <Button disabled={busy} variant="text" size="compact" onClick={() => change(defaults)}>恢复默认</Button>}
    </div>}{quick && <span className="variable-action">选择后{data.action}</span>}<Button disabled={busy} onClick={() => void closeWindow()}>取消</Button>
      {!quick && <Button variant="primary" type="submit" busy={busy}>{data.action}</Button>}
    </footer>
  </form>;
}
