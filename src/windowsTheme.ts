import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type BlurIssue = 'transparencyOff' | 'highContrast' | 'unsupported' | 'failed';
let blurIssue: BlurIssue | null = null;
const subscribers = new Set<() => void>();
function subscribe(listener: () => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}
function setBlurIssue(issue: BlurIssue | null) {
  if (issue === blurIssue) return;
  blurIssue = issue;
  subscribers.forEach(listener => listener());
}
export function useBlurIssue() {
  return useSyncExternalStore(subscribe, () => blurIssue);
}

interface WindowsTheme {
  accent: string | null;
  accentInk: string | null;
  acrylic: boolean;
  issue: BlurIssue | null;
}

interface WindowAppearance {
  theme: string;
  windowsTheme?: boolean;
  appearance?: string;
  mainBlur?: number;
  fontSize?: number;
}

interface WindowGlass { level: number; opacity: number }
let currentGlass: WindowGlass | undefined;

// 原生层同时提供滑块值和底色覆盖率。预热、复用和页面切换均沿用窗口级订阅。
function applyGlass({ level, opacity }: WindowGlass) {
  const root = document.documentElement;
  currentGlass = { level, opacity };
  root.style.setProperty('--glass-strength', String(level / 100));
  root.style.setProperty('--glass-opacity', String(opacity));
  root.toggleAttribute('data-blur-off', level === 0);
}

async function preloadAppearance() {
  await listen<WindowGlass>('window-glass', ({ payload }) => applyGlass(payload)).catch(() => {});
  const layout = await invoke<WindowAppearance & { glass: WindowGlass }>('get_window_layout');
  // 订阅后发生的拖动优先于返回较晚的预读结果。
  if (!currentGlass) applyGlass(layout.glass);
  if (!document.documentElement.dataset.theme) applyWindowAppearance(layout);
}

// 预热、常规窗口和轻量浮窗共用首帧设置，避免主题已切换但仍按默认强度绘制。
function applyWindowAppearance(layout: WindowAppearance) {
  const root = document.documentElement;
  if (!currentGlass && layout.mainBlur != null) {
    root.style.setProperty('--glass-strength', String(layout.mainBlur / 100));
    root.toggleAttribute('data-blur-off', layout.mainBlur === 0);
  }
  root.dataset.appearance = layout.appearance || 'light';
  root.dataset.theme = layout.windowsTheme ? 'windows' : layout.theme || 'default';
  root.style.setProperty('--phrase-size', String(layout.fontSize || 14) + 'px');
}

export function useWindowAppearance(layout?: WindowAppearance | null) {
  useLayoutEffect(() => {
    // 复用窗口取数时沿用上一次材质。
    if (layout) applyWindowAppearance(layout);
  }, [layout?.theme, layout?.windowsTheme, layout?.appearance, layout?.mainBlur, layout?.fontSize]);
}

/** 轻量窗口没有 useLibrary，只订阅外观更新。切库后重新读取设备布局。 */
export function useStandaloneAppearance() {
  const [layout, setLayout] = useState<WindowAppearance>();
  const [error, setError] = useState(false);
  useWindowAppearance(layout);
  useEffect(() => {
    let disposed = false, revision = 0;
    const refresh = async () => {
      const request = ++revision;
      try {
        const next = await invoke<WindowAppearance>('get_window_layout');
        if (disposed || request !== revision) return;
        setLayout(next);
        setError(false);
      } catch {
        if (!disposed && request === revision) setError(true);
      }
    };
    const listeners = ['library-changed', 'settings-changed'].map(event => listen(event, refresh));
    void Promise.allSettled(listeners).then(() => { if (!disposed) void refresh(); });
    return () => {
      disposed = true;
      for (const listener of listeners) void listener.then(stop => stop(), () => {});
    };
  }, []);
  return error;
}

let refreshTheme: (force?: boolean) => Promise<void> = async () => {};

/** rAF 发生在绘制前。首次磨砂等到下一帧再交给 DWM，隐藏时 WebView2 可能暂停 rAF。 */
let composed = false;
export async function prepareFirstFrame() {
  await refreshTheme();
  const acrylic = !composed && document.documentElement.hasAttribute('data-native-acrylic');
  await new Promise<void>(resolve => {
    const finish = () => { clearTimeout(fallback); resolve(); };
    let frame = requestAnimationFrame(() => {
      if (acrylic) frame = requestAnimationFrame(finish);
      else finish();
    });
    const fallback = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, acrylic ? 64 : 34);
  });
  if (acrylic) {
    await invoke('finish_window_frame').catch(() => {});
    composed = true;
  }
}

/** 同一窗口的复用、聚焦和重复属性写入共享已有材质。系统配置变更才强制刷新。 */
export function startWindowsTheme() {
  void preloadAppearance().catch(() => {});
  const root = document.documentElement;
  // 由 WebView 解析主题色和深色模式的 color-mix，原生边条直接使用同一份 sRGB。
  if (!location.hash) {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let lastColor = '';
    const updateColor = () => {
      if (!context) return;
      const color = getComputedStyle(root).getPropertyValue('--theme-accent').trim();
      if (!color || color === lastColor) return;
      lastColor = color;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const rgb = Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
      void invoke('set_edge_color', { rgb }).catch(() => {});
    };
    new MutationObserver(updateColor).observe(root, {
      attributes: true, attributeFilter: ['data-theme', 'data-appearance', 'data-system-dark', 'style'],
    });
    updateColor();
  }
  const forcedColors = matchMedia('(forced-colors: active)');
  let key = '';
  let revision = 0;
  let pending = Promise.resolve();
  refreshTheme = (force = false) => {
    const enabled = root.dataset.theme === 'windows';
    const dark = root.dataset.appearance === 'dark' ||
      (root.dataset.appearance === 'system' && root.hasAttribute('data-system-dark'));
    const requested = enabled && !root.hasAttribute('data-blur-off');
    const allowAcrylic = requested && !forcedColors.matches;
    const next = enabled ? [dark, requested, allowAcrylic].join('/') : '';
    if (key === next && (!force || !enabled)) return pending;
    key = next;
    const request = ++revision;
    if (!allowAcrylic) root.removeAttribute('data-native-acrylic');
    if (!requested) setBlurIssue(null);
    const apply = (theme?: WindowsTheme) => {
      if (request !== revision) return;
      if (theme?.accent) root.style.setProperty('--windows-accent', theme.accent);
      else root.style.removeProperty('--windows-accent');
      if (theme?.accentInk) root.style.setProperty('--windows-accent-ink', theme.accentInk);
      else root.style.removeProperty('--windows-accent-ink');
      root.toggleAttribute('data-native-acrylic', !!theme?.acrylic && allowAcrylic);
      const fallback = forcedColors.matches ? 'highContrast' : 'failed';
      setBlurIssue(requested && !theme?.acrylic ? theme?.issue ?? fallback : null);
    };
    // IPC 异常时先显示对应明暗的实色界面；迟到回执只允许更新同一代主题。
    pending = new Promise<void>(resolve => {
      const timeout = setTimeout(() => { apply(); resolve(); }, 500);
      void invoke<WindowsTheme>('apply_windows_theme', { enabled, dark, allowAcrylic })
        .then(apply, () => apply()).finally(() => { clearTimeout(timeout); resolve(); });
    });
    return pending;
  };
  const update = () => { void refreshTheme(); };
  new MutationObserver(update).observe(root, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-appearance', 'data-system-dark', 'data-blur-off'],
  });
  window.addEventListener('focus', () => { void refreshTheme(blurIssue !== null); });
  forcedColors.addEventListener('change', update);
  let timer: ReturnType<typeof setTimeout>;
  void listen('windows-theme-changed', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { void refreshTheme(true); }, 50);
  }).catch(() => {});
  update();

  // HTML dialog 位于 top layer。只挖空窗口内的底层内容，保留原弹窗的焦点、键盘与关闭语义。
  const app = document.getElementById('root');
  if (!app) return;
  let current: HTMLDialogElement | null = null;
  const layout = () => {
    if (!current) {
      app.style.removeProperty('--windows-dialog-cutout');
      return;
    }
    const { left, top, right, bottom } = current.getBoundingClientRect();
    app.style.setProperty('--windows-dialog-cutout',
      `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${left}px 0, ${left}px ${top}px, ${right}px ${top}px, ${right}px ${bottom}px, ${left}px ${bottom}px, ${left}px 0)`);
  };
  const size = new ResizeObserver(layout);
  new MutationObserver(() => {
    const dialog = app.querySelector<HTMLDialogElement>('.shortcut-dialog[open]');
    if (current === dialog) return;
    size.disconnect();
    current = dialog;
    if (dialog) size.observe(dialog);
    layout();
  }).observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] });
  window.addEventListener('resize', layout);
}
