import { displayText } from './variables';
import { useRef, useState } from 'react';
import { call } from './api';
import type { DeliveryReport, Segment } from './types';
import { Button } from './ui';

/** 勾选只表达用户意图，原生层在持有投递锁时重新确认回执和原始修订。 */
export function RemainingSegments({ notice, refresh }: { notice: number; refresh: () => Promise<void> }) {
  const [segments, setSegments] = useState<[number, Segment][]>();
  const [selected, setSelected] = useState<number[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  async function handle() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setMessage('');
    try {
      if (!segments) {
        setSegments(await call<[number, Segment][]>('preview_remaining', { notice }));
      } else {
        const indices = [...selected].sort((a, b) => a - b);
        const report = await call<DeliveryReport>('insert_remaining', { notice, indices });
        setSegments(undefined);
        setSelected([]);
        setMessage(report.error || '已提交插入');
        await refresh();
      }
    } catch (error) {
      setSegments(undefined);
      setSelected([]);
      setMessage(String(error));
      await refresh();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return <div className="remaining-segments">
    {segments?.map(([index, segment]) => <label key={index}>
      <input type="checkbox" checked={selected.includes(index)} disabled={busy} onChange={e => setSelected(e.target.checked ? [...selected, index] : selected.filter(i => i !== index))} />
      <span>第 {index + 1} 段　{segment.blocks.map(block => block.kind === 'text' ? displayText(block.text) : '【' + block.name + '】').join('')}</span>
    </label>)}
    {message && <div role="status">{message}</div>}
    <Button size="compact" busy={busy} disabled={!!segments && !selected.length} onClick={() => void handle()}>{segments ? '插入选中段落' : '查看剩余内容'}</Button>
  </div>;
}
