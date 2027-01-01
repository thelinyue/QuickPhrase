import { useLayoutEffect, useRef } from 'react';
import { emit } from '@tauri-apps/api/event';
import { useLibrary } from './api';
import { CommonDockWindow } from './CommonPhrases';
import { Button } from './ui';
import { useWindowInput } from './useWindowInput';
import { prepareFirstFrame, useWindowAppearance } from './windowsTheme';

/** 底栏沿用常用短语增量刷新、输入保护和原生首帧握手，不挂载管理窗口宿主。 */
export function CommonDock() {
  const { library, error, refresh } = useLibrary('common-dock');
  useWindowAppearance(library?.settings);
  useWindowInput();
  const ready = !!library || !!error;
  const shown = useRef(false);
  useLayoutEffect(() => {
    if (!ready || shown.current) return;
    let disposed = false;
    void prepareFirstFrame().then(() => {
      if (disposed) return;
      shown.current = true;
      return emit('frame-ready-common-dock');
    });
    return () => { disposed = true; };
  }, [ready]);
  if (library) return <CommonDockWindow library={library} />;
  if (error) return <div role="alert">{error}<Button onClick={() => void refresh()}>重试</Button></div>;
  return null;
}
