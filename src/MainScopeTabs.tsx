import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MainTab, Settings } from './types';

export const mainTabLabels: Record<MainTab, string> = { personal: '个人话术', file: '文件', shared: '共享话术' };

export function mainTabOrder(settings: Pick<Settings, 'mainTabOrder' | 'filesFirst' | 'teamsFirst'>): MainTab[] {
  if (settings.mainTabOrder) return settings.mainTabOrder;
  if (settings.filesFirst) return settings.teamsFirst ? ['file', 'shared', 'personal'] : ['file', 'personal', 'shared'];
  return settings.teamsFirst ? ['shared', 'personal', 'file'] : ['personal', 'file', 'shared'];
}

export function moveMainTab(order: MainTab[], tab: MainTab, index: number) {
  const next = order.filter(item => item !== tab);
  next.splice(index, 0, tab);
  return next;
}

interface Gesture {
  pointerId: number;
  tab: MainTab;
  startX: number;
  neighbors: number[];
  order: MainTab[];
  index: number;
  moved: boolean;
}

export function MainScopeTabs({ order, tabs, onChange }: { order: MainTab[]; tabs: Record<MainTab, ReactNode>; onChange: (order: MainTab[]) => void }) {
  const nav = useRef<HTMLElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const focusTab = useRef<MainTab | null>(null);
  const [preview, setPreview] = useState<MainTab[] | null>(null);
  function cancel() { gesture.current = null; setPreview(null); }
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !gesture.current?.moved) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancel);
    };
  }, []);
  useLayoutEffect(() => {
    if (!focusTab.current) return;
    nav.current?.querySelector<HTMLButtonElement>(`[data-main-tab="${focusTab.current}"] .scope-name`)?.focus();
    focusTab.current = null;
  }, [order]);

  return <nav ref={nav} className="main-scope-tabs" aria-label="内容入口" data-reordering={preview ? '' : undefined}
    onPointerDown={e => {
      suppressClick.current = false;
      const button = (e.target as Element).closest<HTMLButtonElement>('button.scope-name');
      const tab = button?.closest<HTMLElement>('[data-main-tab]')?.dataset.mainTab as MainTab | undefined;
      if (e.button !== 0 || !button || !tab || button.disabled) return;
      const bounds = button.getBoundingClientRect();
      const index = order.indexOf(tab);
      const neighbors = [...e.currentTarget.children].filter(el => (el as HTMLElement).dataset.mainTab !== tab).map(el => {
        const rect = el.getBoundingClientRect();
        return rect.left + rect.width / 2 - (bounds.left + bounds.width / 2) + e.clientX;
      });
      gesture.current = { pointerId: e.pointerId, tab, startX: e.clientX, order, index, neighbors, moved: false };
    }}
    onPointerMove={e => {
      const drag = gesture.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      const initial = !drag.moved;
      if (initial) {
        if (Math.abs(e.clientX - drag.startX) < 5) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.moved = true;
        suppressClick.current = true;
      }
      e.preventDefault();
      // 按下时记录相邻入口的中心点，预览重排后仍用同一组坐标，避免临界位置来回跳。
      const index = drag.neighbors.filter(center => e.clientX >= center).length;
      if (initial || index !== drag.index) {
        drag.index = index;
        setPreview(moveMainTab(drag.order, drag.tab, index));
      }
    }}
    onPointerUp={e => {
      const drag = gesture.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      cancel();
      if (!drag.moved || drag.index === drag.order.indexOf(drag.tab)) return;
      const bounds = e.currentTarget.parentElement!.getBoundingClientRect();
      if (e.clientX >= bounds.left && e.clientX <= bounds.right && e.clientY >= bounds.top && e.clientY <= bounds.bottom) {
        onChange(moveMainTab(drag.order, drag.tab, drag.index));
      }
    }}
    onPointerLeave={() => { if (!gesture.current?.moved) cancel(); }}
    onPointerCancel={cancel} onLostPointerCapture={cancel}
    onClickCapture={e => { if (suppressClick.current && e.detail > 0) { suppressClick.current = false; e.preventDefault(); e.stopPropagation(); } }}
    onKeyDown={e => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const button = (e.target as Element).closest('button.scope-name');
      const tab = button?.closest<HTMLElement>('[data-main-tab]')?.dataset.mainTab as MainTab | undefined;
      if (!tab) return;
      e.preventDefault();
      const index = order.indexOf(tab) + (e.key === 'ArrowLeft' ? -1 : 1);
      if (index < 0 || index >= order.length) return;
      focusTab.current = tab;
      onChange(moveMainTab(order, tab, index));
    }}>
    {(preview || order).map(tab => <div key={tab} data-main-tab={tab} data-moving={preview && gesture.current?.tab === tab ? '' : undefined}>{tabs[tab]}</div>)}
  </nav>;
}
