import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentPropsWithRef, type ReactNode, type FormEvent } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, closeWindow } from './api';
import { categoryLabel, type Category, type PhraseColor } from './types';
import type { NoticeKind } from './notices';
import { useModalClose } from './close';
import { createPortal } from 'react-dom';
import { categoryColors, categoryStyle, swatchInk } from './categoryColors';

type ButtonProps = ComponentPropsWithRef<'button'> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'text';
  size?: 'regular' | 'compact';
  danger?: boolean;
  busy?: boolean;
};

/** 只统一外观和原生按钮语义；请求、重试和发送防重仍由调用方负责。
 * React 19 的原生 ref 随其余属性透传，避免迁移后破坏菜单定位和焦点恢复。 */
export function Button({ variant = 'secondary', size = 'regular', danger = false, busy = false, type = 'button', className = '', disabled, 'aria-busy': ariaBusy, ...props }: ButtonProps) {
  return <button {...props} type={type} className={`ui-button ui-button--${variant} ui-button--${size}${danger ? ' ui-button--danger' : ''}${className ? ` ${className}` : ''}`} disabled={disabled || busy} aria-busy={busy || ariaBusy} />;
}

export function IconButton({ className = '', variant = 'ghost', ...props }: ButtonProps & { 'aria-label': string }) {
  return <Button {...props} variant={variant} className={`ui-icon-button${className ? ` ${className}` : ''}`} />;
}

/** 云文件和权限表头可随列宽换行，正文的滚动裁切线要跟随真实高度。 */
export function measureTableHeader(header: HTMLTableSectionElement | null) {
  const table = header?.closest('table');
  if (!header || !table || typeof ResizeObserver === 'undefined') return;
  const measure = () => table.style.setProperty('--heading-height', header.offsetHeight + 'px');
  const observer = new ResizeObserver(measure);
  observer.observe(header);
  measure();
  return () => observer.disconnect();
}

/** 说明进入所属原生弹窗的层级，坐标按客户区测量，避免窄窗裁切。
 * 同一文档只打开一份说明，Esc 在捕获阶段消费，避免连带关闭表单。 */
export function HelpPopover({ name, children, text = false }: { name: string; children: ReactNode; text?: boolean }) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState({ left: 8, top: 8 });
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = trigger.current?.getBoundingClientRect(), box = panel.current?.getBoundingClientRect();
      if (!anchor || !box) return;
      const below = anchor.bottom + 4;
      const left = Math.max(8, Math.min(anchor.left, window.innerWidth - box.width - 8));
      const preferredTop = below + box.height <= window.innerHeight - 8 ? below : anchor.top - box.height - 4;
      const top = Math.max(8, Math.min(preferredTop, window.innerHeight - box.height - 8));
      setPosition({ left, top });
    };
    place(); window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!trigger.current?.contains(event.target as Node) && !panel.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus(); } };
    const scroll = (event: Event) => { if (!panel.current?.contains(event.target as Node)) setOpen(false); };
    const other = (event: Event) => { if ((event as CustomEvent).detail !== id) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape, true);
    document.addEventListener('scroll', scroll, true);
    document.addEventListener('help-popover-open', other);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, true); document.removeEventListener('scroll', scroll, true); document.removeEventListener('help-popover-open', other); };
  }, [open, id]);
  const props = { ref: trigger, 'aria-expanded': open, 'aria-controls': open ? id : undefined, onClick: () => { if (!open) document.dispatchEvent(new CustomEvent('help-popover-open', { detail: id })); setOpen(value => !value); } };
  return <>{text ? <Button {...props} variant="text">{name}</Button> : <IconButton {...props} aria-label={name} className="help-trigger"><Icon name="help" /></IconButton>}{open && createPortal(<div ref={panel} id={id} role="region" aria-label={name} className="help-popover" style={position}>{children}</div>, trigger.current?.closest('dialog') || document.body)}</>;
}

/** 发送会移走焦点，WebView 可能残留 repeat 标记；用实际松键和失焦控制一次按住只提交一次。 */
export function useEnterSubmit() {
  const held = useRef(false);
  useEffect(() => {
    const release = (event: KeyboardEvent) => { if (event.key === 'Enter') held.current = false; };
    const blur = () => { held.current = false; };
    window.addEventListener('keyup', release); window.addEventListener('blur', blur);
    return () => { window.removeEventListener('keyup', release); window.removeEventListener('blur', blur); };
  }, []);
  return () => { if (held.current) return false; held.current = true; return true; };
}

const paths: Record<string, string> = {
  'collapse-all': 'm5 9 5-4 5 4M5 15l5-4 5 4',
  'expand-all': 'm5 5 5 4 5-4M5 11l5 4 5-4',
  help: 'M10 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16ZM7.5 7a2.5 2.5 0 1 1 4 2c-1 .6-1.5 1-1.5 2M10 14h.01',
  check: 'm4 10 4 4 8-8',
  copy: 'M7 7h10v11H7zM4 14H3V2h10v2',
  warning: 'M10 2 1.5 17h17L10 2ZM10 7v4m0 3h.01',
  up: 'm5 12 5-5 5 5', down: 'm5 8 5 5 5-5',
  plus: 'M4 10h12M10 4v12',
  users: 'M12 17v-2a5 4 0 0 0-10 0v2M10 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M14 4q5 3 0 5M15 12q3 0 3 5',
  spark: 'M10 2Q10 10 18 10Q10 10 10 18Q10 10 2 10Q10 10 10 2Z',
  info: 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0M10 10v4M10 6v1',
  // 话术类型使用独立轮廓，避免调整列表图标时影响编辑器和预览的通用图标。
  'phrase-text': 'M5 2h10a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1ZM7 6h6M7 10h6M7 14h4',
  'phrase-image': 'M3 3h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM2 14l5-5 4 4 3-3 4 4M14.5 6.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  'phrase-file': 'M11 2H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7l-5-5ZM11 2v5h5M11 10v4a2 2 0 0 1-4 0v-3a1 1 0 0 1 2 0v3',
  document: 'M5 2.5h9l2 2v13H5zM8 6h5M8 9h5M8 12h4', file: 'M5 2.5h7l4 4v11H5zM12 2.5v4h4M8 10h5M8 13h4',
  search: 'M14.5 8.5a6 6 0 1 1-12 0 6 6 0 0 1 12 0M13 13l4 4', pencil: 'm4 12 9-9 3 3-9 9-4 1zM11 5l3 3',
  dock: 'M3 4h8a6 6 0 0 1 0 12H3v-3h8a3 3 0 0 0 0-6H3V4Z',
  'dock-left': 'M17 4H9a6 6 0 0 0 0 12h8v-3H9a3 3 0 0 1 0-6h8V4Z',
  'dock-switch-left': 'M3 4v12M17 10H7M11 6l-4 4 4 4',
  'dock-switch-right': 'M17 4v12M3 10h10M9 6l4 4-4 4',
  // 图钉缩小顶帽、延长针尖，空心与实心共用轮廓，切换时不偏移。
  pin: 'm12.5 2.5 5 5-2.5 1-3 3v3L5.5 8h3l3-3 1-2.5ZM8.5 11.5 3 17', minus: 'M4 10h12', close: 'm5 5 10 10M15 5 5 15',
  menu: 'M3 5h14M3 10h14M3 15h14', settings: 'M8 2h4l.5 2 1 .5 2-.5 2 3.5-1.5 1.5v1l1.5 1.5-2 3.5-2-.5-1 .5-.5 2H8l-.5-2-1-.5-2 .5-2-3.5L4 10.5v-1L2.5 8 4.5 4.5l2 .5 1-.5zM12.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  eye: 'M1.5 10S5 4 10 4s8.5 6 8.5 6-3.5 6-8.5 6-8.5-6-8.5-6zM12.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  'eye-off': 'M1.5 10S5 4 10 4s8.5 6 8.5 6-3.5 6-8.5 6-8.5-6-8.5-6zM12.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0M3 17 17 3',
  folder: 'M2 5h6l2 2h8v10H2zM2 5V3h6l2 2', calendar: 'M3 4h14v13H3zM3 8h14M6 2v4M14 2v4M6 11h2M11 11h2M6 14h2',
  image: 'M4 3h12l2 2v10l-2 2H4l-2-2V5zM8 7a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0M3 15l5-5 3 3 3-5 3 7',
  attachment: 'm7 13 7-7a2 2 0 0 0-3-3L3 11a4 4 0 0 0 6 6l8-8a3 3 0 0 0-4-4l-7 7a1 1 0 0 0 2 2l6-6',
  variable: 'M9 4H4a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h5M15 4h1a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-1M10 2h4M12 2v16M10 18h4M5 10h3',
  clipboard: 'M7 4H4v14h12V4h-3M7 2h6v4H7zM7 10h6M7 14h4',
  clock: 'M10 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16ZM10 5v5l3 2',
  segment: 'M2 3h16v4H2zM2 13h16v4H2zM4 10h3M10 10h2M15 10h2',
  keyboard: 'M3 4h14l2 2v8l-2 2H3l-2-2V6zM4 7h1M8 7h1M12 7h1M16 7h1M4 10h1M8 10h1M12 10h1M16 10h1M5 13h10',
  trash: 'M3 5h14M7 5V2h6v3M5 5v12h10V5M8 8v6M12 8v6',
  refresh: 'M16 7a6 6 0 1 0 0 6M16 3v4h-4',
  upload: 'M10 14V3M6 7l4-4 4 4M3 12v5h14v-5',
  download: 'M10 3v11M6 10l4 4 4-4M3 13v4h14v-4',
  back: 'M7 4l-5 5 5 5M2 9h10a5 5 0 0 1 0 10',
  shield: 'M10 2l7 3v5c0 4-4 7-7 8-3-1-7-4-7-8V5zM7 10l2 2 4-4',
  recycle: 'm7 3 3-2 4 6M14 3v4h-4M16 8l3 5-3 5h-5M17 17l-4 1 1-4M8 18H3l-2-5 3-5M2 10l2-3 3 3',
  more: 'M4 10h1M9.5 10h1M15 10h1',
  save: 'M3 2h11l3 3v13H3zM6 2v5h7V2M6 18v-7h8v7',
  restore: 'M5 7H1V3M2 7a8 8 0 1 1 0 6M10 6v5l3 2',
  stop: 'M4 4h12v12H4z',
  grip: 'M7 4h.1M13 4h.1M7 10h.1M13 10h.1M7 16h.1M13 16h.1',
  play: 'M6 3l11 7-11 7z',
};
export function iconPath(name: string) { return paths[name] || paths.document; }
export function Icon({ name }: { name: string }) {
  return <svg viewBox="0 0 20 20" aria-hidden="true"><path d={iconPath(name)} /></svg>;
}
/** 空值和历史橙色均表示默认标题色，由当前主题的 CSS 接管。
 * 单条话术自定义色优先于全局自定义色；只解析显示值，不改写库中的旧记录。 */
export function phraseTitleColor(color?: string, defaultColor?: string) {
  return [color, defaultColor].find(value => value && value.toLowerCase() !== '#ff5100');
}
/** 自定义标签背景为浅色时使用深色文字，避免白底白字；默认标签由当前主题接管。 */
export function categoryTextColor(background: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  return (r * 299 + g * 587 + b * 114) / 1000 > 160 ? '#171717' : '#ffffff';
}
const phraseBackgroundColors = [
  { name: '朱红', color: '#ce3540', ink: '#fff' }, { name: '亮橙', color: '#f18138', ink: '#101010' },
  { name: '金黄', color: '#f7c843', ink: '#101010' }, { name: '翠绿', color: '#00805f', ink: '#fff' },
  { name: '湖蓝', color: '#22acb7', ink: '#101010' }, { name: '宝蓝', color: '#296bd1', ink: '#fff' },
  { name: '亮紫', color: '#7549c5', ink: '#fff' }, { name: '玫红', color: '#b9347e', ink: '#fff' },
];

export function nextPhraseBackground(
  phrases: readonly PhraseColor[], rootId: string, groupId: string | null, afterId: string,
) {
  const palette = phraseBackgroundColors.filter(({ name }) => name !== '朱红' && name !== '玫红');
  const siblings = phrases.filter(p => p.rootId === rootId && p.groupId === groupId)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const after = siblings.findIndex(p => p.id === afterId);
  const index = after < 0 ? siblings.length : after + 1;
  const neighbors = [siblings[index - 1], siblings[index]].map(p => p?.background.toLowerCase());
  const counts = new Map<string, number>();
  for (const sibling of siblings) {
    const color = sibling.background.toLowerCase();
    counts.set(color, (counts.get(color) || 0) + 1);
  }
  // 先用未出现的颜色，再避开插入位置两侧的色块，最后按使用次数选择。
  return palette.filter(p => !neighbors.includes(p.color))
    .reduce((best, item) => (counts.get(item.color) || 0) < (counts.get(best.color) || 0) ? item : best).color;
}
function luminance(hex: string) {
  const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}

/** 只校正显示色，保留库中的原色和旧色块。深浅表面为悬停留余量，与原生候选一致。 */
function titleInk(ink: string, dark: boolean, surface?: number) {
  const channels = [1, 3, 5].map(i => parseInt(ink.slice(i, i + 2), 16));
  const target = dark ? 255 : 0;
  for (let step = 0; step <= 10; step++) {
    const color = '#' + channels.map(value => Math.round((value * (10 - step) + target * step) / 10).toString(16).padStart(2, '0')).join('');
    const light = luminance(color);
    if (surface !== undefined) {
      if ((Math.max(light, surface) + .05) / (Math.min(light, surface) + .05) >= 4.5) return color;
    } else if (dark ? light >= .4 : light <= .13) return color;
  }
  return dark ? '#ffffff' : '#000000';
}

export function phraseTitleStyle(color?: string, defaultColor?: string, background?: string) {
  const ink = phraseTitleColor(color, defaultColor);
  if (background) {
    const preset = phraseBackgroundColors.find(item => item.color === background.toLowerCase());
    const surface = luminance(background);
    return { color: preset?.ink || titleInk(ink || categoryTextColor(background), surface < .179, surface), background };
  }
  return { color: ink ? `light-dark(${titleInk(ink, false)}, ${titleInk(ink, true)})` : undefined };
}

const titleInks = [
  ['#ff8842', '橙色'], ['#1685ff', '蓝色'], ['#ff76ed', '粉色'], ['#ae61ff', '紫色'], ['#35bb25', '绿色'],
  ['#f47b93', '浅红色'], ['#00afb0', '青色'], ['#ca9663', '棕色'], ['#5c6770', '灰色'],
];
const settingsInks = [
  ['#ff6600', '橙色'], ['#0000ff', '蓝色'], ['#ff00ff', '粉色'], ['#32ad21', '绿色'],
  ['#ff0000', '红色'], ['#ca9663', '棕色'], ['#00caca', '青色'], ['#000000', '黑色'],
];
const titleBackgrounds = phraseBackgroundColors.map(({ color, name, ink }) => [color, name, ink]);

function ColorGrid({ kind, value, disabled, onChange }: ColorActions & { kind: 'background' | 'ink' | 'font' }) {
  const options = kind === 'background' ? titleBackgrounds : kind === 'ink' ? titleInks : settingsInks;
  const label = { background: '标题背景色', ink: '标题文字颜色', font: '标题字体色色板' }[kind];
  return <div className="category-color-grid" data-kind={kind} role="group" aria-label={label} onKeyDown={moveSwatch}>
    {options.map(([color, name, ink]) => {
      const checked = value.toLowerCase() === color;
      return <Button variant="ghost" key={color} disabled={disabled} title={name} aria-label={name}
        aria-pressed={checked} style={{ background: color, color: ink || swatchInk(color) }}
        onClick={() => onChange(color)}>{checked && <Icon name="check" />}</Button>;
    })}
  </div>;
}

export function PhraseBackgroundField({ initial }: { initial: string }) {
  const [value, setValue] = useState(initial);
  return <div className="phrase-background-palette">
    <input type="hidden" name="background" value={value} />
    <ColorGrid kind="background" value={value} onChange={setValue} />
    <Button variant="text" size="compact" disabled={!value} onClick={() => setValue('')}>无背景</Button>
  </div>;
}

type ColorActions = {
  value: string; disabled?: boolean; onChange: (color: string) => void;
  onPreview?: (color: string | null) => void;
};

function moveSwatch(e: React.KeyboardEvent<HTMLDivElement>) {
  const columns = getComputedStyle(e.currentTarget).gridTemplateColumns.split(' ').length;
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
  if (!step) return;
  const buttons = [...e.currentTarget.querySelectorAll('button')];
  const next = buttons[buttons.indexOf(e.target as HTMLButtonElement) + step];
  if (next) { e.preventDefault(); e.stopPropagation(); next.focus(); }
}

export function CategoryColorGrid({ value, disabled, onChange, onPreview, menu = false }: ColorActions & { menu?: boolean }) {
  const preview = useRef(onPreview);
  preview.current = onPreview;
  useEffect(() => {
    // Esc、切页和窗口失焦都可能绕过鼠标离开事件。
    const cancel = () => preview.current?.(null);
    window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('blur', cancel); cancel(); };
  }, []);
  return <div className="category-color-grid category-swatches" role="group" aria-label="分类背景色色板" onKeyDown={moveSwatch}>
    {categoryColors.map(({ light, name }) => {
      const checked = value?.toLowerCase() === light;
      return <Button key={light} variant="ghost" disabled={disabled} title={name} aria-label={name}
        {...(menu ? { role: 'menuitemradio', 'aria-checked': checked } : { 'aria-pressed': checked })}
        style={categoryStyle(light)} onPointerEnter={() => onPreview?.(light)} onPointerLeave={() => onPreview?.(null)}
        onClick={() => onChange(light)}>{checked && <Icon name="check" />}</Button>;
    })}
  </div>;
}

/** 只锁定预设背景的配套字色，旧的自定义组合仍可编辑。 */
export function ColorPicker({ label, value, defaultColor, disabled, kind = 'category', background, onChange, onPreview }: ColorActions & {
  label: string; defaultColor?: string; kind?: 'category' | 'font' | 'ink' | 'background'; background?: string;
}) {
  const automatic = kind === 'ink' && phraseBackgroundColors.find(p => p.color === background?.toLowerCase());
  const name = kind === 'category' ? `设置 ${label} 背景色` : kind === 'font' ? '设置 话术标题 字体颜色' : label;
  const swatch = kind === 'category' ? categoryStyle(value || defaultColor) : { backgroundColor: automatic ? automatic.ink : value || defaultColor };
  const [open, setOpen] = useState(false); const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); setOpen(false); ref.current?.querySelector<HTMLButtonElement>('.category-color-trigger')?.focus(); } };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape, true); };
  }, [open]);
  useLayoutEffect(() => {
    const popup = ref.current?.querySelector<HTMLElement>('.category-color-popover');
    if (!open || !popup || !ref.current) return;
    const trigger = ref.current;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const above = rect.bottom + popup.offsetHeight + 8 > innerHeight && rect.top > popup.offsetHeight + 8;
      popup.style.left = Math.max(8, Math.min(rect.left, innerWidth - popup.offsetWidth - 12)) + 'px';
      popup.style.top = Math.max(8, Math.min(above ? rect.top - popup.offsetHeight - 4 : rect.bottom + 4, innerHeight - popup.offsetHeight - 8)) + 'px';
    };
    place();
    const selected = popup.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    (selected || popup.querySelector('button'))?.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [open]);
  const choose = (color: string) => {
    onChange(color); setOpen(false);
    ref.current?.querySelector<HTMLButtonElement>('.category-color-trigger')?.focus();
  };
  return <div className="category-color-picker" ref={ref} onBlur={e => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  }}>
    <Button className="category-color-trigger" aria-label={name} aria-expanded={open} disabled={disabled}
      aria-disabled={!!automatic} title={automatic ? '文字颜色由背景自动适配，选择无背景后可修改' : label}
      onClick={() => { if (!automatic) setOpen(v => !v); }}>
      <i data-ink={kind === 'ink' || kind === 'font' || undefined} data-category={kind === 'category' || undefined} className={kind === 'background' ? 'editor-background-swatch' : undefined} style={swatch} aria-hidden="true" />
      <span style={kind === 'font' ? { color: value || defaultColor } : undefined}>{kind === 'font' ? '标题色' : label}</span>
      <Icon name="down" />
    </Button>
    {open && !automatic && <div className="category-color-popover">
      {kind === 'category' ? <CategoryColorGrid value={value} disabled={disabled} onChange={choose} onPreview={onPreview} />
        : <ColorGrid kind={kind} value={value} disabled={disabled} onChange={choose} />}
      <Button variant="text" size="compact" className="restore-category-color" disabled={disabled} onClick={() => choose('')}>
        {kind === 'background' ? '无背景' : kind === 'ink' ? '恢复默认' : '恢复默认颜色'}
      </Button>
    </div>}
  </div>;
}
export function Titlebar({ title, minimize = false, maximize = false }: { title: string; minimize?: boolean; maximize?: boolean }) { return <header className="standard-titlebar"><img className="app-symbol" src="/quickphrase.png" alt="" draggable={false} /><span data-tauri-drag-region>{title}</span><span className="titlebar-spacer" data-tauri-drag-region />{minimize && <IconButton aria-label="最小化窗口" onClick={() => void getCurrentWindow().minimize()}><Icon name="minus" /></IconButton>}{maximize && <IconButton aria-label="最大化或还原窗口" onClick={() => void getCurrentWindow().toggleMaximize()}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5h10v10H5z" /></svg></IconButton>}<IconButton aria-label="关闭窗口" onClick={() => void closeWindow()}><Icon name="close" /></IconButton></header>; }
export function Feedback({ message, clear, kind = 'error', title, count = 1, stop }: { message: string; clear: () => void; kind?: NoticeKind; title?: string; count?: number; stop?: () => void }) {
  const clearRef = useRef(clear); clearRef.current = clear;
  const [hovered, setHovered] = useState(false); const [focused, setFocused] = useState(false);
  const [expanded, setExpanded] = useState(false); const [truncated, setTruncated] = useState(false);
  const messageRef = useRef<HTMLSpanElement>(null); const messageId = useId();
  useLayoutEffect(() => { setExpanded(false); }, [message, title, kind]);
  useLayoutEffect(() => { if (expanded && messageRef.current) messageRef.current.scrollTop = 0; }, [expanded, message]);
  useLayoutEffect(() => {
    const element = messageRef.current;
    if (!message || !element) { setTruncated(false); return; }
    if (expanded) return;
    // 由实际排版判断是否截断，窗口变窄或字体缩放时仍能展开完整信息。
    const measure = () => setTruncated(element.scrollHeight > element.clientHeight + 1 || element.scrollWidth > element.clientWidth + 1);
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element); window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [message, title, kind, count, expanded, !!stop]);
  useEffect(() => {
    if (!message || kind !== 'success' || hovered || focused || expanded) return;
    const id = window.setTimeout(() => clearRef.current(), 3500);
    return () => clearTimeout(id);
  }, [message, kind, hovered, focused, expanded]);
  return message ? <div className={`feedback feedback-${kind}${title ? ' feedback-with-title' : ''}${expanded ? ' feedback-expanded' : ''}`} role={kind === 'error' || kind === 'warning' ? 'alert' : 'status'} onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)} onFocusCapture={() => setFocused(true)} onBlurCapture={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}>
    <span className="feedback-mark" aria-hidden="true">{kind === 'success' ? '✓' : kind === 'progress' ? '·' : '!'}</span>
    <div className="feedback-content">{title && <strong>{title}</strong>}<span className="feedback-message" id={messageId} ref={messageRef} tabIndex={expanded ? 0 : undefined}>{message}</span>{count > 1 && <small>还有 {count - 1} 条提示</small>}</div>
    <div className="feedback-actions">
      {(truncated || expanded) && <Button variant="ghost" type="button" className="feedback-more" aria-label={expanded ? '收起详情' : '查看详情'} aria-expanded={expanded} aria-controls={messageId} onClick={() => setExpanded(value => !value)}>{expanded ? '收起' : '详情'}</Button>}
      {stop && <Button variant="ghost" type="button" className="feedback-stop" onClick={stop}>停止</Button>}
      <IconButton className="feedback-close" aria-label="关闭提示" title="关闭提示" onClick={() => { setExpanded(false); clear(); }}>×</IconButton>
    </div>
  </div> : null;
}
export function Highlight({ text, query = '', suffixStart }: { text: string; query?: string; suffixStart?: number }) {
  const terms = query.trim().split(/\s+/).filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = terms.length ? text.split(new RegExp(`(${terms.join('|')})`, 'ig')) : [text];
  const render = (part: string, i: number) => i % 2 ? <mark key={i}>{part}</mark> : part;
  if (suffixStart === undefined) return <>{parts.map(render)}</>;
  const head: ReactNode[] = [], suffix: ReactNode[] = [];
  let offset = 0;
  // 用完整文件名匹配，再拆分渲染，跨扩展名的关键词仍能完整高亮。
  for (const [i, part] of parts.entries()) {
    const boundary = Math.max(0, suffixStart - offset);
    if (boundary > 0) head.push(render(part.slice(0, boundary), i));
    if (boundary < part.length) suffix.push(render(part.slice(boundary), i));
    offset += part.length;
  }
  return <><span className="file-name-stem">{head}</span><span className="file-name-extension">{suffix}</span></>;
}
export function FileIcon({ path }: { path: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => { let disposed = false; void call<string>('get_file_icon', { path }).then(path => { if (!disposed) setUrl(convertFileSrc(path)); }).catch(() => {}); return () => { disposed = true; }; }, [path]);
  return url ? <img className="row-system-icon" src={url} alt="" /> : <Icon name="file" />;
}
export interface DialogSpec { title: string; fields: ReactNode; submit?: string; submitDisabled?: boolean; className?: string; danger?: boolean; hasDraft?: boolean; onSubmit: (data: FormData) => Promise<void> }
export function DialogHeader({ title, id, busy, close }: { title: string; id: string; busy: boolean; close: () => void }) {
  return <header className="dialog-header"><h2 id={id}>{title}</h2><IconButton data-dialog-close aria-label="关闭弹窗" disabled={busy} onClick={close}><Icon name="close" /></IconButton></header>;
}
/** 原生模态使宿主标题栏 inert；只在独立窗口内代理原位置的 ×，不能与弹窗自身 × 混用。 */
export function DialogWindowClose({ busy, blocked = () => busy }: { busy: boolean; blocked?: () => boolean }) {
  return <IconButton data-dialog-close className="dialog-window-close" aria-label="关闭窗口" disabled={busy} onClick={() => { if (!blocked()) void closeWindow(); }}><Icon name="close" /></IconButton>;
}
function formValues(dialog: HTMLDialogElement | null) {
  return JSON.stringify([...dialog?.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input,select,textarea') || []].map(input => input instanceof HTMLInputElement && ['checkbox', 'radio'].includes(input.type) ? input.checked : input instanceof HTMLSelectElement && input.multiple ? [...input.selectedOptions].map(option => option.value) : input.value));
}
export function FormDialog({ spec, close, windowClose }: { spec: DialogSpec; close: () => void; windowClose?: boolean }) {
  const busyRef = useRef(false); const [error, setError] = useState(''); const [busy, setBusy] = useState(false), initial = useRef('');
  const modal = useModalClose({ close, busy: () => busyRef.current, dirty: () => spec.hasDraft !== false && formValues(modal.ref.current) !== initial.current });
  const titleId = useId();
  useEffect(() => { initial.current = formValues(modal.ref.current); }, []);
  // 同步锁覆盖同一事件批次内的重复提交；执行期间 Escape 也不能提前关闭确认窗口。
  async function submit(e: FormEvent<HTMLFormElement>) { e.preventDefault(); if (busyRef.current || modal.isClosing() || spec.submitDisabled) return; busyRef.current = true; setBusy(true); try { await spec.onSubmit(new FormData(e.currentTarget)); close(); } catch (e) { setError(String(e)); } finally { busyRef.current = false; setBusy(false); } }
  // 默认代理被原生模态阻断的宿主 ×；预览可显式关闭代理，仅保留返回页面的关闭入口。
  const failure = error || modal.error;
  useEffect(() => {
    if (failure) modal.ref.current?.querySelector('.validation-error[role="alert"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [failure]);
  return <dialog ref={modal.ref} className={`small-dialog ${spec.className || ''}`} aria-labelledby={titleId} onCancel={modal.onCancel} onKeyDown={modal.onKeyDown}>
    {(windowClose ?? modal.windowClose) && <DialogWindowClose busy={busy} blocked={() => busyRef.current || modal.isClosing()} />}
    <form onSubmit={submit}>
      <DialogHeader title={spec.title} id={titleId} busy={busy} close={() => void modal.requestClose()} />
      <div className="dialog-fields-scroll">
        <fieldset className="dialog-fields" disabled={busy}>
          {spec.fields}
          {failure && <p className="validation-error" role="alert">{failure}</p>}
        </fieldset>
      </div>
      <div className="dialog-actions">
        <Button onClick={() => void modal.requestClose()} disabled={busy}>取消</Button>
        <Button type="submit" variant="primary" danger={spec.danger} disabled={spec.submitDisabled} busy={busy}>{busy ? '提交中…' : spec.submit || '确定'}</Button>
      </div>
    </form>
  </dialog>;
}
export function CategoryPicker({ categories, rootId, groupId = null }: { categories: Category[]; rootId: string; groupId?: string | null }) {
  const [root, setRoot] = useState(rootId);
  return <><label>一级分类<select name="root" value={root} onChange={e => setRoot(e.target.value)}>{categories.filter(c => c.kind === 'phrase' && !c.parentId).map(c => <option key={c.id} value={c.id}>{categoryLabel(c, categories)}</option>)}</select></label><label>二级分类<select name="group" key={root} defaultValue={root === rootId ? groupId || '' : ''}><option value="">不选二级分类</option>{categories.filter(c => c.parentId === root).map(c => <option key={c.id} value={c.id}>{categoryLabel(c, categories)}</option>)}</select></label></>;
}
