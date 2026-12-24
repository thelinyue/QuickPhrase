import { useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';

export interface DeliveryProgress {
  operation: number; sequence: number; recipient: 'main' | 'common-dock'; waiting: boolean;
  phase?: 'target' | 'authorization' | 'download' | 'assets' | 'image' | 'focus' | 'segment' | 'interval' | 'finished';
  current?: number; total?: number; mode?: 'send' | 'insert';
}

function status(event: DeliveryProgress, dock: boolean) {
  if (event.waiting) return dock ? '正在等待剪贴板释放…' : '等待剪贴板释放';
  switch (event.phase) {
    case 'authorization': return '正在核验授权…';
    case 'download': {
      if (!event.current) return '正在下载素材…';
      const mb = (bytes: number) => (bytes / 1048576).toFixed(1);
      return '下载 ' + mb(event.current) + (event.total ? ' / ' + mb(event.total) : '') + ' MB';
    }
    case 'assets': return '正在检查素材…';
    case 'image': return `准备图片 ${event.current}/${event.total}`;
    case 'focus': return '正在恢复输入焦点…';
    case 'interval': return `第 ${event.current}/${event.total} 段已提交，等待下一段`;
    case 'segment': if ((event.total ?? 0) > 1) return `${event.mode === 'insert' ? '插入' : '发送'}第 ${event.current}/${event.total} 段`;
  }
  return event.mode === 'insert' ? '正在插入…' : '正在发送话术…';
}

/** 只接受新操作或该操作更新的序号；迟到的等待事件不能让旧提示重新出现。 */
export function useDeliveryProgress(window: 'main' | 'common-dock') {
  const latest = useRef({ operation: 0, sequence: 0 });
  const [waiting, setWaiting] = useState<DeliveryProgress | null>(null);
  const [operation, setOperation] = useState<number | null>(null);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!operation) return;
    const timer = setTimeout(() => setSlow(true), 2000);
    return () => { clearTimeout(timer); setSlow(false); };
  }, [operation]);
  useEffect(() => {
    let disposed = false; let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, detail: DeliveryProgress | null = null;
    let visible = false;
    void listen<DeliveryProgress>('delivery-progress', event => {
      const next = event.payload, previous = latest.current;
      if (disposed || next.operation < previous.operation || (next.operation === previous.operation && next.sequence <= previous.sequence)) return;
      latest.current = { operation: next.operation, sequence: next.sequence };
      const ended = next.phase === 'finished' || (!next.phase && !next.waiting);
      setOperation(ended || next.recipient !== window ? null : next.operation);
      if (ended || next.operation !== previous.operation || next.recipient !== window) {
        clearTimeout(timer); timer = undefined; visible = false; setWaiting(null);
      }
      if (ended || next.recipient !== window) return;
      detail = next;
      const show = () => { visible = true; setWaiting(detail); };
      // 从触发算起，阶段更新不重置延迟。剪贴板占用事件自身已经过 500ms 等待。
      if (visible || next.waiting) { clearTimeout(timer); show(); }
      else if (!timer) timer = setTimeout(show, 500);
    }).then(fn => { if (disposed) fn(); else stop = fn; }).catch(() => {});
    return () => { disposed = true; clearTimeout(timer); stop?.(); };
  }, [window]);
  return { operation, waiting, summary: waiting ? status(waiting, window === 'common-dock') + (slow && !waiting.current ? ' · 可停止' : '') : '', dismissWaiting: () => setWaiting(null) };
}
