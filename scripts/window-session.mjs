import { setTimeout as delay } from 'node:timers/promises';

// 独立窗口销毁或完成业务卸载都表示关闭，最小化仍是活动会话。
export const sessionClosed = view => view.isClosed() || view.url().includes('#standby?');

export async function waitForSessionClose(view) {
  for (let i = 0; i < 100; i++) {
    if (sessionClosed(view)) return;
    await delay(50);
  }
  throw new Error('窗口仍有活动会话');
}

// 某些专项直接创建自定尺寸和可见性的窗口，先释放同名的空闲实例。
export async function releaseStandby(context, label) {
  const view = context.pages().find(page => page.url().endsWith('#standby?route=' + label));
  if (!view) return;
  const closed = view.waitForEvent('close', { timeout: 5000 });
  await view.evaluate(() => window.__TAURI_INTERNALS__.invoke('release_idle_window')).catch(error => {
    if (!view.isClosed() && !String(error).includes('closed')) throw error;
  });
  await closed;
}

// CDP 刚连接时，预览等窗口也可能停在没有 hash 的 about:blank。
export async function mainWindow(context) {
  for (let i = 0; i < 50; i++) {
    const main = context.pages().find(page => {
      const url = new URL(page.url());
      return url.protocol !== 'about:' && !url.hash;
    });
    if (main) return main;
    await delay(100);
  }
  throw new Error('未找到主窗口 WebView');
}

// 纯布局专项没有聊天宿主，显式创建所需的隐藏测试页面。原生交互专项走实际窗口。
export async function layoutWindow(context, label) {
  const find = () => context.pages().find(page => new URL(page.url()).hash === '#' + label);
  if (find()) return find();
  const main = await mainWindow(context);
  await main.evaluate(label => window.__TAURI_INTERNALS__.invoke('plugin:webview|create_webview_window', {
    options: { label, url: `index.html#${label}`, title: '布局验收', width: 600, height: 160, decorations: false, visible: false, focus: false, skipTaskbar: true },
  }), label);
  for (let i = 0; i < 100; i++) {
    if (find()) return find();
    await delay(50);
  }
  throw new Error(`创建布局验收窗口失败：${label}`);
}
