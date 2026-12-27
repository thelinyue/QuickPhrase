import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, withWindowLock } from './api';
import { prepareFirstFrame } from './windowsTheme';
import { WindowCloseScope } from './close';

/** 只保留宿主。关闭后卸载整棵业务组件树，避免隐藏状态继续读库、监听传输或保留草稿。 */
export function ReusableWindow({ children }: { children: () => ReactNode }) {
  const route = getCurrentWindow().label;
  // 直开的设置窗由原生在同一次操作中登记会话并生成地址。预热和再次唤醒仍先订阅再读快照。
  const direct = useRef(route === 'settings' && location.hash.startsWith('#settings?')).current;
  const [active, setActive] = useState(direct);
  const [error, setError] = useState('');
  const revision = useRef(0);
  useEffect(() => {
    let disposed = false, stop: (() => void) | undefined;
    const refresh = async () => {
      const request = ++revision.current;
      const query = await call<string | null>('window_session');
      if (disposed || request !== revision.current || query === null) return;

      history.replaceState(null, '', `#${route}?${query}&reusable=1`);
      setActive(true);
    };
    const failed = (reason: unknown) => {
      if (disposed) return;
      setError(`窗口加载失败，请关闭后重试。${String(reason)}`);
      void prepareFirstFrame().then(() => getCurrentWindow().show());
    };
    void listen('window-session', () => { void refresh().catch(failed); }).then(unlisten => {
      if (disposed) { unlisten(); return; }
      stop = unlisten;
      if (!direct) return refresh();
    }).catch(failed);
    return () => { disposed = true; stop?.(); };
  }, [route, direct]);

  const finish = useCallback(() => withWindowLock(route, async () => {
    await call('finish_window_session');
    ++revision.current;
    flushSync(() => setActive(false));
    history.replaceState(null, '', `#standby?route=${route}`);
  }), [route]);

  if (error) return <div role="alert">{error}</div>;
  if (!active) return null;
  return <WindowCloseScope onAccepted={finish}>{children()}</WindowCloseScope>;
}
