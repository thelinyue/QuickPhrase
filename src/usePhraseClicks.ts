import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { call } from './api';
import type { TargetContext } from './types';

const maxClickInterval = 250;

type Mode = 'insert' | 'send';
type Click = {
  id: string;
  timer: number;
  mode?: Mode;
  target: Promise<{ value: TargetContext | null } | { error: unknown }>;
};

export function usePhraseClicks(options: {
  scope: string;
  isVisible: (id: string) => boolean;
  deliver: (id: string, mode: Mode, target: TargetContext | null) => Promise<void>;
  error: (message: string) => void;
}) {
  const latest = useRef(options);
  latest.current = options;
  const interval = useRef(maxClickInterval);
  const queue = useRef<Click[]>([]);
  const previous = useRef<Click | undefined>(undefined);
  const running = useRef(false);
  const active = useRef<Click | undefined>(undefined);
  const [highlighted, setHighlighted] = useState<string[]>([]);

  const paint = () => setHighlighted([...queue.current, active.current].flatMap(click => click ? [click.id] : []));
  const cancel = useCallback(() => {
    for (const click of queue.current) window.clearTimeout(click.timer);
    queue.current = [];
    active.current = undefined;
    setHighlighted([]);
  }, []);
  const blur = useCallback(() => { if (!running.current) cancel(); }, [cancel]);
  useLayoutEffect(() => {
    return cancel;
  }, [options.scope, cancel]);
  useEffect(() => {
    void call<number>('double_click_time').then(value => {
      if (value > 0) interval.current = Math.min(value, maxClickInterval);
    }).catch(() => {});
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel(); };
    window.addEventListener('blur', blur);
    document.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('blur', blur);
      document.removeEventListener('keydown', escape, true);
    };
  }, [blur, cancel]);

  async function drain() {
    if (running.current) return;
    running.current = true;
    try {
      // 两个不同行的单击按点击顺序投递，前一条完成后才提交后一条。
      while (queue.current[0]?.mode) {
        const click = queue.current.shift()!;
        active.current = click;
        const target = await click.target;
        if (active.current === click && latest.current.isVisible(click.id)) {
          if ('error' in target) latest.current.error(String(target.error));
          else await latest.current.deliver(click.id, click.mode!, target.value);
        }
        if (active.current === click) active.current = undefined;
        paint();
      }
    } finally {
      running.current = false;
    }
  }

  function press(id: string, detail: number, missingMaterials = false) {
    const last = previous.current;
    if (detail > 1 && last?.id === id) {
      // 系统仍可能把超过应用判定时间的第二下识别为双击。只提升仍在等待的单击，避免补发或重复插入。
      if (detail === 2 && !last.mode && queue.current.includes(last)) {
        window.clearTimeout(last.timer);
        last.mode = 'send';
        void drain();
      }
      return;
    }
    // 第一次点击时固定目标，等待连击期间切换聊天也不会改用新目标。
    const click: Click = {
      id, timer: 0,
      target: call<TargetContext | null>('get_target', missingMaterials ? { prepareId: id } : undefined).then(value => ({ value }), error => ({ error })),
    };
    queue.current.push(click);
    previous.current = click;
    paint();
    const insert = () => { click.mode = 'insert'; void drain(); };
    if (detail === 0) insert();
    else click.timer = window.setTimeout(insert, interval.current);
  }

  return { press, cancel, blur, highlighted };
}
