import { useLayoutEffect, useRef, useState } from 'react';

const minWidth = 64, defaultWidth = 92;

/** 窄窗临时给话术留出 200px。拖动只更新当前分隔条和 CSS，松手才提交本机偏好。 */
export function CategorySplitter({ side, value = defaultWidth, save }: {
  side: 'left' | 'right';
  value?: number;
  save: (width: number) => void;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; origin: number; start: number } | null>(null);
  const [preview, setPreview] = useState<number>();
  const [maximum, setMaximum] = useState(240);
  const clamp = (width: number) => Math.max(minWidth, Math.min(maximum, Math.round(width)));
  const requested = preview ?? value;
  const width = clamp(requested);
  // 鼠标和方向键都移动分隔条。右栏的左边界向左移动时宽度增加。
  const direction = side === 'right' ? -1 : 1;

  // WebView 恢复时 CSS 可能已经重排，ResizeObserver 的通知仍在等待下一帧。
  function measure() {
    const area = handle.current?.closest<HTMLElement>('.main-search-content');
    if (area?.clientWidth) setMaximum(Math.max(minWidth, Math.min(240, area.clientWidth - 200)));
  }

  useLayoutEffect(() => {
    const area = handle.current!.closest<HTMLElement>('.main-search-content')!;
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(area);
    window.addEventListener('resize', measure);
    measure();
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, []);
  useLayoutEffect(() => {
    const area = handle.current!.closest<HTMLElement>('.main-search-content')!;
    area.style.setProperty('--category-preferred-width', requested + 'px');
    return () => { area.style.removeProperty('--category-preferred-width'); };
  }, [requested]);

  function finish(cancel = false) {
    const active = drag.current;
    if (!active) return;
    drag.current = null;
    setPreview(undefined);
    if (handle.current?.hasPointerCapture(active.id)) handle.current.releasePointerCapture(active.id);
    if (!cancel && width !== active.start) save(width);
  }

  return <div ref={handle} role="separator" className="category-splitter" tabIndex={0}
    aria-label="调整分类栏宽度" aria-controls="main-categories" aria-orientation="vertical"
    aria-valuemin={minWidth} aria-valuemax={maximum} aria-valuenow={width} aria-valuetext={width + ' 像素'}
    title="拖动调整分类栏宽度，双击恢复默认" data-resizing={preview !== undefined || undefined} onFocus={measure}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      event.preventDefault();
      measure();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      const start = event.currentTarget.parentElement!.offsetWidth || width;
      drag.current = { id: event.pointerId, origin: event.clientX, start };
      setPreview(start);
    }}
    onPointerMove={event => {
      const active = drag.current;
      if (active?.id === event.pointerId) setPreview(clamp(active.start + direction * (event.clientX - active.origin)));
    }}
    onPointerUp={event => {
      if (drag.current?.id !== event.pointerId) return;
      finish();
      // WebView2 可能让鼠标触发的程序化聚焦持续匹配 :focus-visible。
      event.currentTarget.blur();
    }}
    onPointerCancel={() => finish(true)} onLostPointerCapture={() => finish()} onBlur={() => finish()}
    onDoubleClick={() => save(defaultWidth)}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const step = direction * (event.shiftKey ? 24 : 8);
      const values: Record<string, number> = { ArrowLeft: width - step, ArrowRight: width + step, Home: minWidth, End: maximum };
      if (event.key !== 'Escape' && !(event.key in values)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        if (drag.current) finish(true);
        else save(defaultWidth);
      } else if (!drag.current) save(clamp(values[event.key]));
    }} />;
}
