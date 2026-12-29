import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { emit } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { closeWindow } from './api';
import { WindowCloseScope, useCloseGuard, useEditorEscape } from './close';
import { Button, Icon, IconButton, Titlebar } from './ui';
import { prepareFirstFrame, useStandaloneAppearance } from './windowsTheme';
import type { Variable } from './variables';
import type { Segment } from './types';
import { VariablePreview, type PreviewEdits } from './VariablePreview';

type Values = Record<string, string>;
type Choice = { value: string; context: string; group: number | null };
export interface FormData { fields: Variable[]; values: Values; choices?: Record<string, Choice[]>; defaults?: Values; segments: Segment[]; edits?: PreviewEdits; action: string }

function ClipboardInput({ name, value, options, update }: {
  name: string; value: string; options: Choice[]; update: (value: string, choice?: Choice) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(-1);
  function select(item: Choice) {
    update(item.value, item);
    setIndex(-1);
    setOpen(false);
  }
  useEffect(() => {
    if (!open) return;
    const list = document.getElementById(id);
    if (!list) return;
    // 候选只滚动内部列表，避免把当前输入框一起卷出填写区。
    if (index < 0) {
      list.parentElement?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    const option = list.children[index]?.getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    if (option && option.top < bounds.top) list.scrollTop += option.top - bounds.top;
    else if (option && option.bottom > bounds.bottom) list.scrollTop += option.bottom - bounds.bottom;
  }, [open, index, id]);
  return <div className="clipboard-input">
    <input role="combobox" aria-label={name} aria-expanded={open} aria-controls={open ? id : undefined} required
      aria-activedescendant={open && index >= 0 ? id + index : undefined} placeholder="请选择或输入" value={value}
      onFocus={() => { setOpen(true); setIndex(-1); }} onClick={() => setOpen(true)} onBlur={() => setOpen(false)}
      onChange={e => { update(e.target.value); setOpen(false); setIndex(-1); }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault(); setOpen(true);
          const step = e.key === 'ArrowDown' ? 1 : -1;
          setIndex(current => current < 0 && step < 0 ? options.length - 1 : (current + step + options.length) % options.length);
        } else if (open && e.key === 'Escape') {
          e.preventDefault(); setOpen(false); setIndex(-1);
        } else if (open && e.key === 'Enter' && index >= 0) {
          e.preventDefault(); e.stopPropagation(); select(options[index]);
        }
      }} />
    {open && <div role="listbox" aria-label={name + '候选'} id={id}>
      {options.map((item, i) => <Button role="option" id={id + i} key={item.value} variant="ghost" size="compact"
        tabIndex={-1} title={item.value} aria-selected={index === i} onMouseDown={e => e.preventDefault()} onClick={() => select(item)}>
        <span>{item.value}</span><small>{item.context}</small>
      </Button>)}
    </div>}
  </div>;
}

export function VariableWindow() {
  const [data, setData] = useState<FormData>();
  useStandaloneAppearance();
  const [error, setError] = useState('');
  useEffect(() => {
    void invoke<FormData>('variable_form').then(setData).catch(e => setError(String(e)));
  }, []);
  useEffect(() => {
    if (!data && !error) return;
    void prepareFirstFrame().then(() => emit('frame-ready-' + getCurrentWindow().label));
  }, [data, error]);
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
  const [previewOpen, setPreviewOpen] = useState(true);
  const [edits, setEdits] = useState<PreviewEdits>(data.edits ?? {});
  const [choices, setChoices] = useState(data.choices ?? {});
  const [reading, setReading] = useState(false);
  const hasEdits = Object.keys(edits).length > 0;
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef(false);
  useCloseGuard({ busy: () => pending.current });
  const [issues, setIssues] = useState<Values>({});
  const [active, setActive] = useState('');
  const defaults = data.defaults || data.values;
  const edited = useRef(new Set(data.defaults ? Object.keys(data.values) : []));
  const linkedBy = useRef(new Map<string, string>());
  function choose(name: string, value: string, choice?: Choice) {
    const next = { ...values, [name]: value };
    const errors = { ...issues, [name]: '' };
    edited.current.add(name);
    linkedBy.current.delete(name);
    // 只联动同组唯一候选，手动填写和重试带回的值优先。
    for (const [other, options] of Object.entries(choices)) {
      if (edited.current.has(other)) continue;
      const matches = options.filter(item => choice?.group != null && item.group === choice.group);
      if (matches.length === 1) {
        next[other] = matches[0].value;
        linkedBy.current.set(other, name);
      } else if (linkedBy.current.get(other) === name) {
        next[other] = '';
        linkedBy.current.delete(other);
      } else continue;
      errors[other] = '';
    }
    setValues(next); setIssues(errors); setError('');
  }
  async function fillClipboard(name: string, index: number) {
    setReading(true);
    try {
      const { value, options } = await invoke<{ value: string; options: Choice[] | null }>('fill_from_clipboard', { name });
      if (options) {
        setChoices(previous => ({ ...previous, [name]: options }));
        invalidRow.current = index;
      } else {
        edited.current.add(name);
        setValues(previous => ({ ...previous, [name]: value }));
      }
      setIssues(previous => ({ ...previous, [name]: '' }));
      setError('');
    } catch (error) { setError(String(error)); }
    finally { setReading(false); }
  }
  const editable = data.fields.filter(field => field.fill !== 'blank');
  const first = editable[0];
  const quick = !hasEdits && data.fields.length === 1 && first && !first.fill && first.kind === 'single' && !first.custom && !first.always;
  useEffect(() => {
    const fields = data.fields.filter(field => field.fill !== 'blank');
    const empty = fields.findIndex(f => f.required && !data.values[f.name]?.trim());
    const missing = fields.findIndex(f => !data.values[f.name]?.trim());
    const target = form.current?.querySelectorAll('.variable-line')[empty >= 0 ? empty : Math.max(0, missing)];
    target?.querySelector<HTMLElement>('input, select, textarea, button')?.focus();
  }, [data]);
  useEffect(() => {
    form.current?.querySelector('.variable-preview .current')?.scrollIntoView?.({ block: 'nearest' });
  }, [active, previewOpen]);
  function change(next: Values) {
    edited.current.clear();
    linkedBy.current.clear();
    setValues(next); setError(''); setIssues({});
  }
  // 等错误说明挂载、提交按钮恢复后再定位，防止修改其他字段时反复抢走焦点。
  const invalidRow = useRef(-1);
  useLayoutEffect(() => {
    if (invalidRow.current < 0) return;
    const row = form.current?.querySelectorAll('.variable-line')[invalidRow.current];
    invalidRow.current = -1;
    row?.querySelector<HTMLElement>('input, select, textarea, button')?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'center' });
  }, [issues, busy]);
  async function submit(answer: Values) {
    if (pending.current || reading) return;
    pending.current = true; setBusy(true);
    try { await invoke('submit_variables', { values: answer, ...(hasEdits ? { edits } : {}) }); }
    catch (e) {
      if (e && typeof e === 'object' && 'fields' in e) {
        const errors = e.fields as Values;
        setIssues(errors);
        invalidRow.current = editable.findIndex(field => Object.hasOwn(errors, field.name));
      } else setError(String(e));
      pending.current = false; setBusy(false);
    }
  }
  return <form noValidate ref={form} className="variable-body" autoComplete="off" onSubmit={e => { e.preventDefault(); void submit(values); }} onKeyDown={e => {
    if (e.nativeEvent.isComposing) return;
    if (e.repeat && e.key === 'Enter') { e.preventDefault(); return; }
    if (quick && !(e.target instanceof HTMLTextAreaElement) && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const index = Math.max(0, Math.min((first.options?.length || 1) - 1, choice + (e.key === 'ArrowUp' ? -1 : 1)));
      form.current?.querySelectorAll<HTMLButtonElement>('.variable-list button')[index]?.focus();
      return;
    }
    if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement || e.target instanceof HTMLSelectElement) && (!(e.target instanceof HTMLTextAreaElement) || e.ctrlKey)) {
      e.preventDefault(); form.current?.requestSubmit();
    }
  }}>
    {editable.length > 0 && <div className="variable-fields">{editable.map((field, index) => <div className="variable-line" role="group" aria-label={field.name + '填写区'} aria-invalid={!!issues[field.name] || undefined} aria-describedby={issues[field.name] ? `variable-error-${index}` : undefined} key={field.name} onFocus={() => setActive(field.name)}>
      <span>{field.name}{field.required && <span className="variable-required"> *</span>}</span>
      {quick ? <div className="variable-list">{field.options?.map((item, index) => <Button key={item} disabled={busy} onFocus={() => { setChoice(index); setValues({ [field.name]: item }); }} onClick={() => void submit({ [field.name]: item })}>{item}</Button>)}</div>
        : Object.hasOwn(choices, field.name)
        ? <ClipboardInput name={field.name} value={values[field.name]} options={choices[field.name]} update={(value, choice) => choose(field.name, value, choice)} />
        : <FieldInput field={field} value={values[field.name]} update={value => {
          setValues({ ...values, [field.name]: value }); setError('');
          setIssues({ ...issues, [field.name]: '' });
        }} />}
      {field.kind === 'clipboard' && !Object.hasOwn(choices, field.name) && <IconButton className="fill-clipboard" size="compact" title="从剪贴板填入"
        aria-label={'从剪贴板填入' + field.name} disabled={busy || reading} onClick={() => void fillClipboard(field.name, index)}>
        <Icon name="clipboard" />
      </IconButton>}
      {Object.hasOwn(issues, field.name) && issues[field.name] && <span id={`variable-error-${index}`} className="validation-error" role="alert">{issues[field.name]}</span>}
    </div>)}</div>}
    <div id="variable-preview" className="variable-preview" hidden={!previewOpen}>
      <VariablePreview segments={data.segments} fields={data.fields} values={values} active={active} edits={edits}
        disabled={busy} update={next => { setEdits(next); setError(''); }} />
    </div>
    {error && <div className="validation-error" role="alert">{error}</div>}
    <footer>
      {!!editable.length && <IconButton size="compact" aria-label={previewOpen ? '收起预览' : '展开预览'} title={previewOpen ? '收起预览' : '展开预览'}
        aria-expanded={previewOpen} aria-controls="variable-preview" onClick={() => setPreviewOpen(!previewOpen)}>
        <Icon name={previewOpen ? 'eye-off' : 'eye'} />
      </IconButton>}
      {hasEdits && <IconButton size="compact" aria-label="恢复原文" title="恢复原文" disabled={busy}
        onClick={() => { setEdits({}); setError(''); setPreviewOpen(true); }}><Icon name="restore" /></IconButton>}
      {!quick && <div className="variable-action">
      {editable.some(f => values[f.name]) && <Button disabled={busy} variant="text" size="compact" onClick={() => change(Object.fromEntries(data.fields.map(f => [f.name, ''])))}>清空</Button>}
      {editable.some(f => defaults[f.name] && defaults[f.name] !== values[f.name]) && <Button disabled={busy} variant="text" size="compact" onClick={() => change(defaults)}>恢复默认</Button>}
    </div>}{quick && <span className="variable-action">选择后{data.action}</span>}<Button disabled={busy} onClick={() => void closeWindow()}>取消</Button>
      {!quick && <Button variant="primary" type="submit" busy={busy} disabled={reading}>{data.action}</Button>}
    </footer>
  </form>;
}
