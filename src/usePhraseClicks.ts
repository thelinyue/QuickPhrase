import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { call } from './api';
import type { TargetContext } from './types';

const maxClickInterval = 250;

type Mode = 'insert' | 'send';
type Click = {
  id: string;
  timer: number;
  mode?: Mode;
  submitting?: boolean;
  target: Promise<{ value: TargetContext | null } | { error: unknown }>;
};

export function usePhraseClicks(options: {
  scope: string;
  isVisible: (id: string) => boolean;
  deliver: (id: string, mode: Mode, target: TargetContext | null) => Promise<boolean>;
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
  // 只有已交给原生投递的请求才会主动还焦。取目标期间的失焦仍须撤销。
  const blur = useCallback(() => { if (!active.current?.submitting) cancel(); }, [cancel]);
  const stopPending = useCallback((reason?: string) => {
    if (!queue.current.length && (!active.current || active.current.submitting)) return;
    cancel();
    if (reason) latest.current.error(reason);
  }, [cancel]);
  const sessionChanged = useCallback(() => stopPending('会话已变化，待处理的点击未执行。请核对聊天窗口后重新选择。'), [stopPending]);
  useLayoutEffect(() => {
    return cancel;
  }, [options.scope, cancel]);
  useEffect(() => {
    void call<number>('double_click_time').then(value => {
      if (value > 0) interval.current = Math.min(value, maxClickInterval);
    }).catch(() => {});
    const keyDown = (event: KeyboardEvent) => {
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
      // Enter 的新操作交给当前焦点处理，不拦截按键，也不保留之前排队的鼠标动作。
      stopPending(event.key === 'Escape' || event.key === 'Enter' ? undefined : '已收到键盘输入，待处理的点击未执行。');
    };
    window.addEventListener('blur', blur);
    document.addEventListener('keydown', keyDown, true);
    return () => {
      window.removeEventListener('blur', blur);
      document.removeEventListener('keydown', keyDown, true);
    };
  }, [blur, stopPending]);

  async function drain() {
    if (running.current) return;
    running.current = true;
    try {
      // 上一条可能已粘贴部分内容。只有明确提交成功，才可继续下一条，避免连同残留草稿一起发送。
      while (queue.current[0]?.mode) {
        const click = queue.current.shift()!;
        active.current = click;
        const target = await click.target;
        if (active.current !== click) continue;
        let submitted = false;
        if ('error' in target) latest.current.error(String(target.error).replace(/^Error: /, ''));
        else if (!latest.current.isVisible(click.id)) latest.current.error('话术已变化，请重新选择。');
        else {
          click.submitting = true;
          submitted = await latest.current.deliver(click.id, click.mode!, target.value);
        }
        if (active.current !== click) continue;
        if (!submitted) {
          if (queue.current.length) latest.current.error('后续点击未执行，请先核对目标输入框和聊天记录。');
          cancel();
          return;
        }
        active.current = undefined;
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
      target: call<TargetContext | null>('get_target', { forClick: true, ...(missingMaterials ? { prepareId: id } : {}) }).then(value => ({ value }), error => ({ error })),
    };
    queue.current.push(click);
    previous.current = click;
    paint();
    const insert = () => { click.mode = 'insert'; void drain(); };
    if (detail === 0) insert();
    else click.timer = window.setTimeout(insert, interval.current);
  }

  return { press, cancel, blur, sessionChanged, highlighted };
}
