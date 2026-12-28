import { createContext, useContext, useEffect, useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { useCloseGuard } from './close';

type Commit = { flush: () => Promise<boolean>; queue: boolean };
const SaveContext = createContext<{ register: (commit: Commit) => () => void; edited: () => void; flush: () => Promise<boolean> } | null>(null);

/** 栏目切换与窗口关闭共用提交顺序：先提交输入草稿，再等待各业务保存队列。 */
export function SettingsSaveScope({ children }: { children: ReactNode }) {
  const commits = useRef(new Set<Commit>()), flushing = useRef<Promise<boolean> | null>(null);
  const revision = useRef(0);
  const context = useMemo(() => ({
    register(commit: Commit) { commits.current.add(commit); return () => { commits.current.delete(commit); }; },
    edited() { ++revision.current; },
    flush() {
      if (flushing.current) return flushing.current;
      flushing.current = (async () => {
        let current, ok;
        do {
          current = revision.current; ok = true;
          for (const queue of [false, true]) for (const commit of [...commits.current]) {
            if (commit.queue === queue && !await commit.flush()) ok = false;
          }
          // 等待保存期间仍可编辑；离开前把等待中新产生的草稿也提交。
        } while (current !== revision.current);
        return ok;
      })().finally(() => { flushing.current = null; });
      return flushing.current;
    },
  }), []);
  useCloseGuard({ beforeClose: context.flush });
  return <SaveContext.Provider value={context}>{children}</SaveContext.Provider>;
}
export function useSettingsCommit(flush: () => Promise<boolean>, queue = false) {
  const context = useContext(SaveContext), latest = useRef(flush); latest.current = flush;
  useEffect(() => context?.register({ flush: () => latest.current(), queue }), [context, queue]);
}
export function useSettingsPreparation() { return useContext(SaveContext)?.flush ?? (async () => true); }

/** 编辑草稿独立于已生效快照；串行保存期间可继续输入，旧回执不覆盖新文字。 */
export function SettingInput({ value, save, label, validate, onEdit, ...props }: {
  value: string; save: (value: string) => Promise<boolean>; label: string; validate?: (value: string) => string; onEdit?: (value: string) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onBlur'>) {
  const [draft, setDraft] = useState(value), [error, setError] = useState('');
  const [settled, setSettled] = useState(0);
  const context = useContext(SaveContext);
  const input = useRef<HTMLInputElement>(null), text = useRef(value), dirty = useRef(false), composing = useRef(false);
  const version = useRef(0), failed = useRef(-1);
  const queue = useRef(Promise.resolve(true)), alive = useRef(true), latest = useRef({ save, validate }); latest.current = { save, validate };
  useEffect(() => {
    // 服务端会规范化网址尾部的斜杠，输入中回填会改变后续字符的插入位置。
    if (dirty.current || (props.type === 'url' && document.activeElement === input.current)) return;
    text.current = value; setDraft(value);
  }, [value, settled, props.type]);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  function commit(retry = false): Promise<boolean> {
    if (composing.current) return Promise.resolve(false);
    const attempt = version.current;
    queue.current = queue.current.then(async () => {
      if (!alive.current || composing.current) return false;
      if (attempt !== version.current) return true;
      if (!dirty.current) return true;
      const message = latest.current.validate?.(text.current) || '';
      if (message) { setError(message); return false; }
      if (!retry && failed.current === attempt) return false;
      const submitted = text.current;
      let ok = false;
      try { ok = await latest.current.save(submitted); }
      catch (e) { if (alive.current && attempt === version.current) setError(String(e)); }
      if (alive.current && attempt === version.current) {
        failed.current = ok ? -1 : attempt;
        if (ok) { dirty.current = false; setError(''); setSettled(current => current + 1); }
        else setError(current => current || '保存失败，请修改后重试。');
      }
      return ok;
    });
    return queue.current;
  }
  useSettingsCommit(async () => { const ok = await commit(); if (!ok) input.current?.focus(); return ok; });
  function edit(next: string) {
    text.current = next;
    ++version.current;
    context?.edited();
    dirty.current = true;
    failed.current = -1;
    setDraft(next); setError('');
    // 组字中的地址不能进入更新配置，否则并行切换线路可能提交拼音草稿。
    if (!composing.current) { onEdit?.(next); void commit(); }
  }
  return <><input {...props} ref={input} aria-label={label} aria-invalid={!!error || undefined} value={draft}
    onChange={e => edit(e.currentTarget.value)}
    onCompositionStart={e => { composing.current = true; props.onCompositionStart?.(e); }}
    onCompositionEnd={e => { composing.current = false; edit(e.currentTarget.value); props.onCompositionEnd?.(e); }}
    onBlur={() => { if (props.type === 'url') setSettled(current => current + 1); void commit(); }} onKeyDown={e => { props.onKeyDown?.(e); if (e.key === 'Enter' && !e.nativeEvent.isComposing && !composing.current) { e.preventDefault(); void commit(true); } }} />
    {error && <small role="alert" className="validation-error setting-input-error">{error}</small>}</>;
}
