import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Icon, IconButton } from './ui';

const symbols: Record<string, string> = { Slash: '/', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backquote: '`' };
export function searchShortcutLabel(value: string) {
  const key = /^[a-z0-9]$/i.test(value) ? `Alt+${value.toUpperCase()}` : value;
  return key.split('+').map(part => symbols[part] || part).join('+');
}
/** 保存键名而不是输出字符，中文标点和 Shift 变体不会改变绑定含义。 */
export function recordedSearchShortcut(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>): string | null {
  const key = symbols[event.code] ? event.code : /^(Key[A-Z]|Digit[0-9])$/.test(event.code) ? event.code.replace(/^(Key|Digit)/, '') : /^F(?:[1-9]|1\d|2[0-4])$/.test(event.key) ? event.key : '';
  if (!key) return null;
  if (!event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey && /^[A-Z0-9]$/.test(key)) return null;
  return [[event.ctrlKey, 'Ctrl'], [event.altKey, 'Alt'], [event.shiftKey, 'Shift'], [event.metaKey, 'Win']].filter(([held]) => held).map(([, name]) => name).concat(key).join('+');
}
export function SearchShortcutInput({ value, disabled, save, label, setting, contextual }: { value: string; disabled: boolean; save: (value: string) => Promise<unknown>; label: string; setting: string; contextual: boolean }) {
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(value); const failed = useRef(false);
  const input = useRef<HTMLInputElement>(null), latestSave = useRef(save); latestSave.current = save;
  function record(key: string) {
    if (key && !contextual && !/Ctrl|Alt|Win/.test(key) && Object.keys(symbols).some(symbol => key.split('+').includes(symbol))) { setError('主窗口搜索请使用 F 键或 Ctrl／Alt／Win 组合键。'); return; }
    setError(''); setDraft(key); failed.current = false;
    void latestSave.current(key).then(ok => { failed.current = ok === false; }).catch(e => { failed.current = true; setError(String(e)); });
  }
  const latestRecord = useRef(record); latestRecord.current = record;
  useEffect(() => {
    let disposed = false, stop: (() => void) | undefined;
    void listen<string>('search-shortcut-recorded', event => { if (document.activeElement === input.current) latestRecord.current(event.payload); }).then(fn => { if (disposed) fn(); else stop = fn; }).catch(e => setError(`按键录入通知无法订阅：${String(e)}`));
    return () => { disposed = true; stop?.(); };
  }, []);
  useEffect(() => { if (!failed.current) setDraft(value); setError(''); }, [value]);
  return <><span className="search-shortcut-control"><input ref={input} aria-label={`${label}快捷键`} data-setting={setting} placeholder="未设置" className="search-shortcut-input" readOnly value={searchShortcutLabel(draft)} disabled={disabled} onKeyDown={event => {
    if (event.key === 'Tab') return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); event.currentTarget.blur(); return; }
    event.preventDefault(); event.stopPropagation();
    if (event.repeat || event.nativeEvent.isComposing || ['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return;
    const key = recordedSearchShortcut(event);
    if (!key) { setError('请按 F 键、标点键或组合键；字母和数字不能单独使用。'); return; }
    record(key);
  }} /><IconButton size="compact" aria-label={`清除${label}快捷键`} title="清除快捷键" disabled={disabled || !draft} onClick={() => record('')}><Icon name="close" /></IconButton></span>{error && <small role="alert" className="validation-error">{error}</small>}</>;
}
