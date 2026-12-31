import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { call, closeWindow } from './api';
import { useEditorEscape } from './close';
import { mainTabLabels, mainTabOrder } from './MainScopeTabs';
import { initialSettingsTab, SettingsSidebar } from './SettingsSidebar';
import { showDoubleLine, type Settings } from './types';
import { Button, Icon, IconButton, Titlebar } from './ui';

export type WindowLayout = Pick<Settings,
  'theme' | 'windowsTheme' | 'appearance' | 'mainBlur' | 'fontSize' | 'categoryHeight' | 'categoryLayout' | 'categorySidebarWidth' |
  'showSearch' | 'showCommon' | 'mainTabOrder' | 'filesFirst' | 'teamsFirst' | 'doubleLinePhrases' | 'showTitle' | 'showPreview'
>;

const steps = [[2000, 'slow'], [800, 'pulse'], [150, 'static']] as const;
type Phase = 'waiting' | typeof steps[number][1];
function phaseAt(elapsed: number): Phase {
  return steps.find(([time]) => elapsed >= time)?.[1] ?? 'waiting';
}

/** 以这次请求为起点，窗口取数和共享素材准备接续计时，内容就绪可随时替换。 */
export function useLoadingPhase(key: string, startedAt?: number): Phase {
  const [state, setState] = useState(() => ({ key, phase: phaseAt(startedAt == null ? 0 : performance.now() - startedAt) }));
  useEffect(() => {
    if (!key) {
      setState(previous => previous.key ? { key, phase: 'waiting' } : previous);
      return;
    }
    const start = startedAt ?? performance.now();
    setState({ key, phase: phaseAt(performance.now() - start) });
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const [time, phase] of steps) {
      const delay = start + time - performance.now();
      if (delay > 0) timers.push(setTimeout(() => setState({ key, phase }), Math.ceil(delay)));
    }
    return () => {
      timers.forEach(clearTimeout);
    };
  }, [key, startedAt]);
  return key && key === state.key ? state.phase : 'waiting';
}

export function LoadingError({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="loading-error"><span role="alert">{message}</span>{retry && <Button onClick={retry}>重试</Button>}</div>;
}

function LoadingStatus({ phase, label }: { phase: Phase; label: string }) {
  return <span role="status" className={phase === 'slow' ? 'loading-status' : 'visually-hidden'}>{label}</span>;
}

/** 只在当前请求缺少可显示内容时挂载。占位与真实行分开，避免参与表格勾选和键盘导航。 */
export function DataSkeleton({ kind, label }: {
  kind: 'files' | 'picker' | 'records' | 'detail' | 'accounts' | 'members'; label: string;
}) {
  const phase = useLoadingPhase('data');
  if (phase === 'waiting') return null;
  return <div className="data-loading">
    <div className={"skeleton skeleton-" + kind} data-phase={phase} aria-hidden="true">
      {kind === 'detail' ? <><i /><i /><i /><div className="skeleton-body"><i /><i /><i /></div></> :
        Array.from({ length: kind === 'accounts' ? 3 : 5 }, (_, index) => <div key={index}>
          <i /><i />{kind !== 'records' && <><i /><i /></>}
        </div>)}
    </div>
    <LoadingStatus phase={phase} label={label} />
  </div>;
}

export function CategorySkeleton({ phase }: { phase: Phase }) {
  if (phase === 'waiting') return null;
  return <div aria-hidden="true" className="skeleton skeleton-categories" data-phase={phase}><i /><i /><i /></div>;
}

function PhraseRows({ phase }: { phase: Phase }) {
  const rows = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(1);
  useLayoutEffect(() => {
    const element = rows.current!;
    const measure = () => {
      const height = element.firstElementChild?.getBoundingClientRect().height;
      if (height) setCount(Math.max(1, Math.floor(element.clientHeight / height)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(element.firstElementChild!);
    return () => observer.disconnect();
  }, []);
  return <div ref={rows} className="skeleton skeleton-rows" data-phase={phase} aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div key={index}><i /><i /><i /></div>)}
  </div>;
}

export function PhraseSkeleton({ phase, label }: { phase: Phase; label: string }) {
  if (phase === 'waiting') return null;
  return <div className="phrase-loading"><PhraseRows phase={phase} /><LoadingStatus phase={phase} label={label} /></div>;
}

export function MainSkeleton({ phase, layout }: { phase: Phase; layout: WindowLayout }) {
  const [error, setError] = useState('');
  const auto = !layout.categoryLayout || layout.categoryLayout === 'auto';
  return <section className="client-window main-window">
    <header className="main-titlebar"><img className="app-symbol" src="/quickphrase.png" alt="" draggable={false} data-tauri-drag-region />
      <strong data-tauri-drag-region>闪语</strong>
      <span className="titlebar-spacer" data-tauri-drag-region />
      <div className="titlebar-actions"><IconButton aria-label="最小化" onClick={() => void call('window_action', { action: 'minimize' }).catch(e => setError(String(e)))}><Icon name="minus" /></IconButton></div>
    </header>
    <div className="main-search-content" data-category-layout={layout.categoryLayout}
      style={{ '--category-preferred-width': (layout.categorySidebarWidth ?? 92) + 'px' } as CSSProperties}>
      <div className="scope-bar" inert><div className="main-scope-tabs">{mainTabOrder(layout).map(tab =>
        <Button key={tab} variant="ghost" className={tab === 'personal' ? 'scope-name active' : 'scope-name'}>{mainTabLabels[tab]}</Button>)}</div></div>
      <div className="category-wrap"><div className="category-tabs" style={auto ? { height: layout.categoryHeight } : undefined}><CategorySkeleton phase={phase} /></div></div>
      <div className="list-area"><div className="content-list" data-double-line={showDoubleLine(layout) || undefined}>
        <PhraseSkeleton phase={phase} label="正在读取本地话术…" />
      </div></div>
      {(layout.showCommon || layout.showSearch) && <div className="main-floating-tools skeleton-tools skeleton" aria-hidden="true" data-phase={phase}>
        {layout.showCommon && <div className="common-phrases"><i /><i /><i /></div>}
        {layout.showSearch && <div className="search-bar" id="search-bar"><Icon name="search" /><i /></div>}
      </div>}
    </div>
    <footer className="main-footer">{error && <span role="alert">{error}</span>}</footer>
  </section>;
}

export function SettingsSkeleton({ phase, tab, onSelect }: { phase: Phase; tab: string; onSelect: (tab: string) => void }) {
  const active = initialSettingsTab(tab);
  return <section className="client-window settings-window"><Titlebar title="设置" minimize />
    <div className="settings-layout">
      <SettingsSidebar tab={active} onSelect={onSelect} />
      <div className="settings-content settings-loading">
        <div className="skeleton" data-phase={phase} aria-hidden="true">
          {active === '界面设置' && <div className="skeleton-group"><i /><div className="panel-options">
            {Array.from({ length: 7 }, (_, index) => <i key={index} />)}
          </div></div>}
          {[0, 1].map(group => <div className="skeleton-group" key={group}><i />
            {[0, 1, 2, 3].map(row => <div className="settings-row" key={row}>
              <i /><i className={active === '常用设置' && row !== 3 ? 'skeleton-switch' : 'skeleton-field'} />
            </div>)}
          </div>)}
        </div>
        <LoadingStatus phase={phase} label={'正在读取' + active + '…'} />
      </div>
    </div>
  </section>;
}

export function TeamEditorLoading({ id, phase, error, retry }: { id: string; phase: Phase; error?: string; retry?: () => void }) {
  useEditorEscape(closeWindow);
  return <section className="client-window editor-window"><Titlebar title={id ? '编辑话术' : '新增话术'} />
    <div className="editor-form">
      {error ? <LoadingError message={error} retry={retry} /> : <div className="editor-loading">
        {phase !== 'waiting' && <><div className="skeleton skeleton-form" data-phase={phase} aria-hidden="true">
          <i /><i /><div className="editor-categories"><i /><i /></div><i /><i />
          <div className="skeleton-body"><i /><i /><i />{id && <i />}</div>
        </div><LoadingStatus phase={phase} label={id ? '正在准备话术和素材…' : '正在读取共享分类…'} /></>}
      </div>}
      <footer className="editor-footer"><Button onClick={() => void closeWindow()}>取消</Button></footer>
    </div>
  </section>;
}
