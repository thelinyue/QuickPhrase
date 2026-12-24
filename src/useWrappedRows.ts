import { useLayoutEffect, useRef, useState } from 'react';

/** 按实际换行位置收起。先用完整宽度判断溢出，避免“更多”按钮反过来挤出新行。 */
export function useWrappedRows<T extends HTMLElement>(limit: number, temporary = false) {
  const ref = useRef<T>(null);
  const [overflow, setOverflow] = useState(false);
  const [preferred, setExpanded] = useState(false);
  const expanded = preferred || temporary;
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar || !limit || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      bar.style.removeProperty('padding-right');
      const buttons = Array.from(bar.querySelectorAll<HTMLElement>(':scope > button:not(.wrap-toggle), :scope > [data-category-editing]'));
      if (!buttons.length) { setOverflow(false); return; }
      if (!bar.clientWidth) return;
      const first = buttons[0];
      const clipped = buttons.some(button => button.offsetTop + button.offsetHeight - first.offsetTop > limit);
      if (clipped) bar.style.paddingRight = '52px';
      setOverflow(clipped);
      // 折叠时将选中分类所在行滚入视野，隐藏行不能接受 Tab 或原生投递点击。
      const active = bar.querySelector<HTMLElement>('.active');
      if (!expanded) bar.scrollTop = active ? active.offsetTop - first.offsetTop : 0;
      for (const button of buttons) {
        const top = button.offsetTop - first.offsetTop - bar.scrollTop;
        button.style.visibility = clipped && !expanded && (top < 0 || top + button.offsetHeight > limit) ? 'hidden' : '';
      }
    };
    const resize = new ResizeObserver(measure);
    resize.observe(bar);
    const changes = new MutationObserver(measure);
    changes.observe(bar, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    measure();
    return () => { resize.disconnect(); changes.disconnect(); };
  }, [expanded, limit]);
  return { ref, overflow, expanded, toggle: () => setExpanded(!expanded) };
}
