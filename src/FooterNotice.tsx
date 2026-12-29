import { useEffect, useId, useRef, useState } from 'react';
import { noticeAutoDismissMs, type NoticeKind } from './notices';
import { Button } from './ui';

interface Props {
  persistent?: boolean;
  openRequest?: number;
  children?: React.ReactNode;
  message: string;
  title?: string;
  kind: NoticeKind;
  count: number;
  dismiss: () => void;
}

/** 成功提示 3.5 秒、错误与警告提示 6 秒在窗口可见且未悬停、聚焦或展开时自动消失；
 * 进度提示不自动消失。收起详情只改变显示，仍可展开或手动关闭提前移除。 */
export function FooterNotice({ children, openRequest, persistent, message, title, kind, count, dismiss }: Props) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { if (openRequest) setExpanded(true); }, [openRequest]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(() => document.hidden);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const detailId = useId();
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const important = kind === 'error' || kind === 'warning';

  useEffect(() => {
    const syncVisibility = () => setHidden(document.hidden);
    const windowBlur = () => {
      // Windows WebView2 切回目标窗口时控件可能不触发 DOM blur，需在窗口失焦时收起并重置交互态。
      setFocused(false);
      setHovered(false);
      setExpanded(false);
    };
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('blur', windowBlur);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('blur', windowBlur);
    };
  }, []);

  useEffect(() => {
    const duration = persistent ? 0 : noticeAutoDismissMs(kind);
    if (!duration || hidden || hovered || focused || expanded) return;
    const timer = window.setTimeout(() => dismissRef.current(), duration);
    return () => window.clearTimeout(timer);
  }, [persistent, message, title, kind, hidden, hovered, focused, expanded]);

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
      {children}
      <div className="footer-notice-actions">
        {count > 1 && <small>还有 {count - 1} 条提示</small>}
        <Button variant="text" size="compact" onClick={() => { trigger.current?.focus(); setExpanded(false); dismiss(); }}>关闭提示</Button>
      </div>
    </section>}
  </div>;
}
