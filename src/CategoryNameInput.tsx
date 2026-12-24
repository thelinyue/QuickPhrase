import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';

export function CategoryNameInput({ name, save, close, error }: {
  name: string;
  save: (name: string) => Promise<void>;
  close: (restoreFocus: boolean) => void;
  error: (message: string) => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const initialName = useRef(name);
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  useLayoutEffect(() => { field.current?.focus(); field.current?.select(); }, []);

  async function key(event: KeyboardEvent<HTMLInputElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    if (saving.current) return;
    if (event.key === 'Escape') { close(true); return; }
    const value = event.currentTarget.value.trim();
    if (!value) { setInvalid(true); error('请输入分类名称。'); return; }
    if (value === initialName.current) { close(true); return; }
    saving.current = true;
    setBusy(true);
    try {
      await save(value);
      close(document.activeElement === field.current);
    } catch (failure) {
      if (field.current) { setInvalid(true); error(String(failure)); }
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return <input ref={field} className="category-name-input" aria-label="分类名称"
    aria-invalid={invalid || undefined} aria-busy={busy || undefined} readOnly={busy}
    defaultValue={name} maxLength={40} onChange={() => setInvalid(false)}
    onKeyDown={event => void key(event)} onBlur={() => { if (!saving.current) close(false); }} />;
}
