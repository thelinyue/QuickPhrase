import { useLayoutEffect, useRef, useState, type ComponentProps, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Button, Icon } from './ui';
import type { Category } from './types';

type Props = ComponentProps<typeof Button> & { category: Category; side?: 'left' | 'right' };

export function MemberCategoryButton({ category, side, ...props }: Props) {
  const label = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const [state, setState] = useState<'hidden' | 'waiting' | 'source' | 'full'>('hidden');
  const hover = state !== 'hidden';
  const visible = state === 'source' || state === 'full';
  const source = '来自' + category.sourceLabel + ' · 只读';
  const hide = () => { pointer.current = null; setState('hidden'); };
  const track = (event: MouseEvent) => {
    if (!visible && !event.buttons) pointer.current = { x: event.clientX, y: event.clientY };
  };

  useLayoutEffect(() => {
    if (!hover) return;
    const timer = window.setTimeout(() => {
      const text = label.current;
      if (text) setState(text.scrollWidth > text.clientWidth ? 'full' : 'source');
    }, 300);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('blur', hide);
    window.addEventListener('keydown', hide);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('blur', hide);
      window.removeEventListener('keydown', hide);
    };
  }, [hover]);

  // 延迟期间记录最后一个鼠标位置，展开后固定。键盘聚焦时改用按钮边缘。
  useLayoutEffect(() => {
    const button = label.current?.parentElement, panel = tip.current;
    if (!button || !panel) return;
    const rect = button.getBoundingClientRect();
    const point = pointer.current;
    let x = rect.left;
    let y = side ? rect.top : rect.bottom + 4;
    panel.style.maxWidth = '';
    if (point) {
      x = point.x + 8;
      y = point.y + 14;
      if (x + panel.offsetWidth > innerWidth - 8 && point.x >= panel.offsetWidth + 16) x = point.x - panel.offsetWidth - 8;
      if (y + panel.offsetHeight > innerHeight - 8) y = point.y - panel.offsetHeight - 8;
    } else if (side) {
      const space = side === 'left' ? innerWidth - rect.right : rect.left;
      panel.style.maxWidth = Math.min(320, space - 12) + 'px';
      x = side === 'left' ? rect.right + 4 : rect.left - panel.offsetWidth - 4;
    } else if (y + panel.offsetHeight > innerHeight - 8) {
      y = rect.top - panel.offsetHeight - 4;
    }
    x = Math.max(8, Math.min(x, innerWidth - panel.offsetWidth - 8));
    y = Math.max(8, Math.min(y, innerHeight - panel.offsetHeight - 8));
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    if (point) panel.style.transformOrigin = (point.x - x) + 'px ' + (point.y - y) + 'px';
  }, [visible, side, category.name, source]);

  return <Button {...props} aria-label={category.name + ' · ' + source} data-member-category=""
    onMouseEnter={event => { track(event); if (!hover && !event.buttons) setState('waiting'); }}
    onMouseMove={track} onMouseLeave={hide}
    onPointerDown={hide} onBlur={hide} onFocus={event => { if (!hover && event.currentTarget.matches(':focus-visible')) setState('waiting'); }}>
    <span ref={label}>{category.name}</span><Icon name="users" />
    {visible && createPortal(<div className="help-popover member-category-tip" role="tooltip" ref={tip}>
      {state === 'full' && <strong>{category.name}</strong>}{source}
    </div>, document.body)}
  </Button>;
}
