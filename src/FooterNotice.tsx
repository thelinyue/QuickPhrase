import { useEffect, useId, useRef, useState } from 'react';
import type { NoticeKind } from './notices';
import { Button } from './ui';

interface Props {
  message: string;
  title?: string;
  kind: NoticeKind;
  count: number;
  dismiss: () => void;
}

/** 每条回执单独计时。收起详情只改变显示，明确关闭才从原队列移除。 */
export function FooterNotice({ message, title, kind, count, dismiss }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const important = kind === 'error' || kind === 'warning';

  useEffect(() => {
    if (kind !== 'success' || hovered || focused || expanded) return;
    const timer = window.setTimeout(() => dismissRef.current(), 3500);
    return () => window.clearTimeout(timer);
  }, [kind, hovered, focused, expanded]);

  useEffect(() => {
    if (!expanded) return;
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setExpanded(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault(); event.stopPropagation();
      setExpanded(false); trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape, true);
    };
  }, [expanded]);

  return <div className="footer-notice" ref={container} data-tauri-drag-region
    onFocusCapture={() => setFocused(true)} onBlurCapture={event => {
      if (!container.current?.contains(event.relatedTarget)) { setFocused(false); setExpanded(false); }
    }}>
    <div className="footer-notice-line" role={important ? 'alert' : 'status'}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
      <Button variant="ghost" ref={trigger} aria-expanded={expanded} aria-controls={expanded ? detailId : undefined}
        onClick={() => setExpanded(value => !value)}>
        {important && <span aria-hidden="true" className="footer-notice-mark">⚠</span>}
        <span className="footer-notice-summary">{title || message}</span>
      </Button>
    </div>
    {expanded && <section id={detailId} className="footer-notice-detail" aria-label="提示详情">
      <div className="footer-notice-message" tabIndex={0}>{message}</div>
      <div className="footer-notice-actions">
        {count > 1 && <small>还有 {count - 1} 条提示</small>}
        <Button variant="text" size="compact" onClick={() => { trigger.current?.focus(); setExpanded(false); dismiss(); }}>关闭提示</Button>
      </div>
    </section>}
  </div>;
}
