import React from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import type { WindowLayout } from './Loading';
import { MinimizedFloat } from './MinimizedFloat';
import './styles.css';
import { applyWindowAppearance, startWindowsTheme } from './windowsTheme';

// 独立窗口共用此入口。系统切换时只更新外观，避免重载页面打断编辑或投递。
const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
function updateSystemAppearance() {
  document.documentElement.toggleAttribute('data-system-dark', systemDark.matches);
}
updateSystemAppearance();
systemDark.addEventListener('change', updateSystemAppearance);
// 云目录和详情可能同时等待。由窗口统一暂停动画，避免其中一处卸载时误恢复另一处。
function updateLoadingVisibility() {
  document.documentElement.toggleAttribute('data-loading-hidden', document.hidden);
}
updateLoadingVisibility();
document.addEventListener('visibilitychange', updateLoadingVisibility);
startWindowsTheme();

// 与窗口模块并行预读本机外观，避免慢速取库或动态导入先画出默认浅色背景。
if (location.hash.startsWith('#settings?') || location.hash === '#standby?route=settings') {
  void import('./Settings').catch(() => {});
}
void invoke<WindowLayout>('get_window_layout').then(layout => {
  if (!document.documentElement.dataset.theme) applyWindowAppearance(layout);
}).catch(() => {});

// 小条使用独立入口，避免静态导入 App 将话术、账号与编辑器一起加载到这个 WebView。
const root = createRoot(document.getElementById('root')!);
if (location.hash.split('?')[0] === '#minimized-float') root.render(<React.StrictMode><MinimizedFloat /></React.StrictMode>);
else if (location.hash === '#variables') void import('./VariableForm').then(({ VariableWindow }) => root.render(<VariableWindow />));
else if (location.hash.split('?')[0] === '#common-menu') void import('./CommonMenu').then(({ CommonMenuWindow }) => root.render(<React.StrictMode><CommonMenuWindow /></React.StrictMode>));
else void import('./WindowHost').then(({ App }) => root.render(<React.StrictMode><App /></React.StrictMode>));
