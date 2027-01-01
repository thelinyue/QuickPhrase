import { parts, variableOutput } from './variables';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { call } from './api';
import { Icon, phraseTitleStyle } from './ui';
import { contentKey, type Phrase } from './types';

interface PreviewPayload { source?: string; sizes?: Record<string, number>; phrase: Phrase; fontSize: number; titleColor: string; theme: string; appearance?: import('./types').Appearance; maxHeight: number }
type HoverState = { timer?: ReturnType<typeof setTimeout>; warm?: ReturnType<typeof setTimeout>; triggered: boolean };
function cancelHover(state: HoverState) {
  clearTimeout(state.timer);
  clearTimeout(state.warm);
  state.timer = state.warm = undefined;
}
let activeHover: HoverState | undefined;
let lastPreview: { key: string; left: number } | undefined;
/** 源窗口点击、滚动或Esc会同时取消延时请求，避免刚关闭后又被旧计时器打开。 */
export function dismissPhrasePreview() {
  lastPreview = undefined;
  if (activeHover) { cancelHover(activeHover); activeHover.triggered = true; }
  void call('hide_phrase_preview').catch(() => {});
}

/** 首次停留后才允许快速换行；掠过、发送和主动关闭不会开启连续预览。 */
export function usePhraseHover(phrase: Phrase | undefined, busy: boolean, source?: string) {
  const hover = useRef<HoverState>({ triggered: false });
  const cancel = () => cancelHover(hover.current);
  const hide = () => { if (phrase) void call('hide_phrase_preview', { id: phrase.id }).catch(() => {}); };
  useEffect(() => {
    if (busy) { lastPreview = undefined; cancel(); if (hover.current.triggered) hide(); }
    return () => { cancel(); if (hover.current.triggered) hide(); hover.current.triggered = false; if (activeHover === hover.current) activeHover = undefined; };
  }, [phrase && contentKey(phrase), busy, source]);
  const leave = () => {
    if (hover.current.triggered && phrase && lastPreview?.key === contentKey(phrase)) lastPreview.left = performance.now();
    cancel(); hover.current.triggered = false;
    if (activeHover === hover.current) activeHover = undefined;
  };
  const enter = (e: MouseEvent<HTMLDivElement>) => {
    if (!phrase || busy) return;
    const text = (e.target as Element).closest<HTMLElement>('[data-preview-text]');
    if (!text) { leave(); return; }
    if (hover.current.timer || hover.current.triggered || e.buttons) return;
    if (activeHover && activeHover !== hover.current) cancelHover(activeHover);
    activeHover = hover.current;
    const key = contentKey(phrase);
    const switching = lastPreview && lastPreview.key !== key && performance.now() - lastPreview.left < 180;
    // 利用原有停留时间提前创建空窗口。掠过时取消预热，切行复用刚刚打开的预览。
    if (!switching) hover.current.warm = setTimeout(() => {
      if (text.isConnected) void call('warm_phrase_preview').catch(() => {});
    }, 60);
    hover.current.timer = setTimeout(() => {
      hover.current.timer = undefined;
      if (!text.parentElement) return;
      hover.current.triggered = true;
      lastPreview = { key, left: -Infinity };
      // 行内文字可能被省略号裁切，浮窗停留范围也要限制在可见文字内。
      const rect = text.getBoundingClientRect();
      const clip = text.parentElement.getBoundingClientRect();
      const anchor = {
        left: Math.max(rect.left, clip.left), top: Math.max(rect.top, clip.top),
        right: Math.min(rect.right, clip.right), bottom: Math.min(rect.bottom, clip.bottom),
      };
      void call('show_phrase_preview', { id: key, ...(source ? { source } : {}), anchor }).catch(() => {});
    }, switching ? 100 : 240);
  };
  return { onMouseEnter: enter, onMouseMove: enter, onMouseLeave: leave,
    onMouseDown: () => { lastPreview = undefined; cancel(); hover.current.triggered = true; hide(); } };
}

function PreviewImage({ path, name }: { path: string; name: string }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  if (!path) return <span className="phrase-preview-file">{name} · 未缓存</span>;
  return failed ? <span className="phrase-preview-file">图片无法预览：{name}</span> : <img className={loaded ? undefined : 'preview-loading'} decoding="async" src={convertFileSrc(path)} alt={name} onLoad={e => { setLoaded(true); const image = e.currentTarget; image.title = name + ' · ' + image.naturalWidth + ' × ' + image.naturalHeight; }} onError={() => setFailed(true)} />;
}

/** 与编辑器使用同一份有序分段，完整呈现文字、图片与文件名，不拼接成丢失换行的摘要。 */
export function PhrasePreviewContent({ phrase, sizes, values }: { values?: Record<string, string>; phrase: Phrase; sizes?: Record<string, number> }) {
  return <>{phrase.segments.map((segment, index) => <div className="phrase-preview-segment" key={index}>
    {phrase.segments.length > 1 && <small>第 {index + 1} 段</small>}
    <div>{segment.blocks.map((block, i) => block.kind === 'text' ? <span key={i}>{parts(block.text).map((p, index) => typeof p === 'string' ? p : values ? variableOutput(p, Object.hasOwn(values, p.name) ? values[p.name] : '') : <span key={index} className="variable-chip">{p.name}</span>)}</span> : block.kind === 'image' ? <PreviewImage key={`${i}-${block.path}`} path={block.path} name={block.name} /> : <span className="phrase-preview-file" key={i}><Icon name="attachment" />{block.name}{!block.path ? ' · 未缓存' : sizes?.[block.path] !== undefined ? ' · ' + Math.ceil(sizes[block.path] / 1024) + ' KB' : ''}</span>)}</div>
  </div>)}</>;
}

/** 话术旁的轻量提示按内容收紧宽高，长文仅滚动正文；不激活窗口，移开鼠标或Esc收起。 */
export function PhrasePreviewWindow() {
  const [preview, setPreview] = useState<PreviewPayload | null>(null);
  const root = useRef<HTMLElement>(null);
  useEffect(() => {
    let disposed = false, received = false; let unlisten: (() => void) | undefined;
    void listen<PreviewPayload | null>('phrase-preview', e => { received = true; setPreview(e.payload); }).then(async fn => {
      if (disposed) { fn(); return; } unlisten = fn;
      const current = await call<PreviewPayload | null>('get_phrase_preview');
      if (!disposed && !received) setPreview(current);
    }).catch(() => {});
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useLayoutEffect(() => {
    if (!preview || !root.current) return;
    const element = root.current;
    const header = element.querySelector('header');
    element.querySelector('.phrase-preview-body')!.scrollTop = 0;
    const measure = () => {
      const content = element.querySelector<HTMLElement>('.phrase-preview-content')!;
      // 脱离上一次预览的窗口宽度测量，避免短文越测越宽。图片加载后再按自然宽度排版。
      element.dataset.measuring = '';
      const width = Math.ceil(element.getBoundingClientRect().width);
      const height = Math.ceil(Math.max(content.scrollHeight, content.getBoundingClientRect().height) + (header?.getBoundingClientRect().height ?? 0) + 2);
      delete element.dataset.measuring;
      void call('resize_phrase_preview', { id: preview.phrase.id, width, height: Math.min(height, preview.maxHeight) }).catch(() => {});
    };
    const observer = new ResizeObserver(measure); observer.observe(element.querySelector('.phrase-preview-content')!); if (header) observer.observe(header); measure();
    element.addEventListener('load', measure, true);
    return () => { observer.disconnect(); element.removeEventListener('load', measure, true); };
  }, [preview]);
  if (!preview) return null;
  const phrase = preview.phrase;
  // 原生预览传回的是本地话术，不带列表中的 contentRef，成员引用保留在 id 中。
  const member = phrase.id.startsWith('member:');
  // 正文摘要只用于列表识别，预览没有真实标题时不能重复正文。
  const title = phrase.title.trim() ? phrase.title : '';
  return <section className="phrase-preview-window" ref={root} role="region" aria-label="话术正文预览">
    {(title || phrase.shortcut) && <header>{title && <strong data-colored={phrase.background || undefined} style={phraseTitleStyle(phrase.color, preview.titleColor, phrase?.background)}>{title}</strong>}
      {phrase.shortcut && <span className="row-shortcut">{phrase.shortcut.replaceAll('+', ',')}</span>}
    </header>}
    <div className="phrase-preview-body"><div className="phrase-preview-content">
      {!member && preview.source && <small>{preview.source}</small>}
      <PhrasePreviewContent phrase={phrase} sizes={preview.sizes} />
      {member && preview.source && <small className="member-preview-source"><Icon name="users" />{preview.source}</small>}
    </div></div>
  </section>;
}
