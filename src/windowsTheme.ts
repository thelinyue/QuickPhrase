import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

interface WindowsTheme {
  accent: string | null;
  accentInk: string | null;
  acrylic: boolean;
}

/** 保留 WebView 的焦点和输入区域，通过窗口背景暴露 DWM 材质。 */
export function startWindowsTheme() {
  const root = document.documentElement;
  const forcedColors = matchMedia('(forced-colors: active)');
  let applied = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout>;
  const update = () => {
    clearTimeout(timer);
    const request = ++revision;
    const enabled = root.dataset.theme === 'windows';
    if (!enabled) root.removeAttribute('data-native-acrylic');
    if (!enabled && !applied) return;
    applied = enabled;
    timer = setTimeout(() => {
      const dark = root.dataset.appearance === 'dark' ||
        (root.dataset.appearance === 'system' && root.hasAttribute('data-system-dark'));
      void invoke<WindowsTheme>('apply_windows_theme', { enabled, dark, allowAcrylic: !forcedColors.matches }).then(theme => {
        if (request !== revision) return;
        if (theme.accent) root.style.setProperty('--windows-accent', theme.accent);
        else root.style.removeProperty('--windows-accent');
        if (theme.accentInk) root.style.setProperty('--windows-accent-ink', theme.accentInk);
        else root.style.removeProperty('--windows-accent-ink');
        root.toggleAttribute('data-native-acrylic', theme.acrylic);
      }).catch(() => {
        if (request === revision) root.removeAttribute('data-native-acrylic');
      });
    }, 60);
  };
  new MutationObserver(update).observe(root, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-appearance', 'data-system-dark'],
  });
  window.addEventListener('focus', update);
  forcedColors.addEventListener('change', update);
  void listen('windows-theme-changed', update).catch(() => {});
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
