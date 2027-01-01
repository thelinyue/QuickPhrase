import React from 'react';
import { createRoot } from 'react-dom/client';
import { MinimizedFloat } from './MinimizedFloat';
import './styles/tokens.css';
import './styles/base.css';
import './styles/controls.css';
import { startWindowsTheme, useStandaloneAppearance } from './windowsTheme';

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

if (location.hash.startsWith('#settings?') || location.hash === '#standby?route=settings') {
  void import('./Settings').catch(() => {});
}

// 预览只监听外观与当前话术，不为每次库变化重新读库。样式就绪后再进行首次尺寸测量。
function Preview({ Window }: { Window: React.ComponentType }) {
  useStandaloneAppearance();
  return <Window />;
}

const root = createRoot(document.getElementById('root')!);
const route = location.hash.split('?')[0];
if (route === '#phrase-preview') {
  void Promise.all([import('./PhrasePreview'), import('./styles/floating.css'), import('./styles/windows-theme.css')])
    .then(([{ PhrasePreviewWindow }]) => root.render(<React.StrictMode><Preview Window={PhrasePreviewWindow} /></React.StrictMode>));
} else if (route === '#common-dock') {
  void Promise.all([import('./CommonDock'), import('./styles/main.css'), import('./styles/floating.css'), import('./styles/windows-theme.css')])
    .then(([{ CommonDock }]) => root.render(<React.StrictMode><CommonDock /></React.StrictMode>));
} else {
  const styles = import('./styles.css');
  if (route === '#minimized-float') void styles.then(() => root.render(<React.StrictMode><MinimizedFloat /></React.StrictMode>));
  else if (route === '#variables') void Promise.all([import('./VariableForm'), styles]).then(([{ VariableWindow }]) => root.render(<VariableWindow />));
  else if (route === '#common-menu') void Promise.all([import('./CommonMenu'), styles]).then(([{ CommonMenuWindow }]) => root.render(<React.StrictMode><CommonMenuWindow /></React.StrictMode>));
  else void Promise.all([import('./WindowHost'), styles]).then(([{ App }]) => root.render(<React.StrictMode><App /></React.StrictMode>));
}
