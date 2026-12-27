import { useEffect, useEffectEvent, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';

/** 输入时立即使旧请求失效，只合并连续关键词。权限和分页变化立即读取，同批云文件通知合并刷新。 */
export function useCatalogRefresh(event: string, epoch: number, query: string, refresh: () => Promise<void>, invalidate: () => void) {
  const previous = useRef(query);
  const timer = useRef<number | undefined>(undefined);
  const cancel = useEffectEvent(invalidate);
  const reload = useEffectEvent(() => {
    clearTimeout(timer.current);
    void refresh();
  });
  useEffect(() => {
    const typing = previous.current !== query && !!query.trim();
    previous.current = query;
    if (typing) timer.current = window.setTimeout(reload, 140);
    else reload();
    return () => { clearTimeout(timer.current); cancel(); };
  }, [query, refresh]);
  useEffect(() => {
    let disposed = false;
    const stop = listen<number>(event, e => {
      if (disposed || e.payload !== epoch) return;
      if (event !== 'company-files-changed') { reload(); return; }
      clearTimeout(timer.current);
      timer.current = window.setTimeout(reload, 150);
    });
    return () => { disposed = true; void stop.then(unlisten => unlisten()); };
  }, [event, epoch]);
}
