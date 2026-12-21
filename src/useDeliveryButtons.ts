import { useLayoutEffect, useRef } from 'react';
import { call } from './api';
import { listen } from '@tauri-apps/api/event';
import type { TargetContext } from './types';

interface NativeClick { version: number; index: number; x: number; y: number; target: TargetContext; ticket: number }
let current: NativeClick | undefined;
// click() 同步分发，只给这一次处理函数传递原生凭据。不能在异步回调中取下一次的目标。
export function deliveryClick() { return current; }

/** 在鼠标按下之前提供原生窗口客户区坐标。只上报可点击区域，不传话术或按钮文字。
 * 发送箭头平时隐藏；用所在行检查遮挡，滚动、换页、浮层变化时重新核对。 */
export function useDeliveryButtons(scope: string) {
  const generation = useRef(0);
  useLayoutEffect(() => {
    if (!('__TAURI_INTERNALS__' in window) || typeof ResizeObserver === 'undefined') return;
    let frame = 0, last = '', version = 0, disposed = false, ready = false;
    let buttons: HTMLElement[] = [];
    let keys: (string | undefined)[] = [];
    const hit = (button: HTMLElement, x: number, y: number) => {
      const element = document.elementFromPoint(x, y);
      return !!element && (button.contains(element) || (button.matches('.row-send') && element.closest('.content-row') === button.closest('.content-row')));
    };
    const measure = () => {
      frame = 0;
      if (disposed || !ready) return;
      const scale = devicePixelRatio, rects: number[][] = [], visible: HTMLElement[] = [];
      for (const button of document.querySelectorAll<HTMLElement>('.row-send,[data-common]')) {
        const { left, right, top, bottom } = button.getBoundingClientRect();
        if (right <= 0 || bottom <= 0 || top >= innerHeight || left >= innerWidth) continue;
        const owner = button.closest('.content-row') ?? button;
        if (!hit(button, (left + right) / 2, (top + bottom) / 2)) continue;
        visible.push(button);
        const clip = owner.getBoundingClientRect();
        rects.push([Math.ceil(left * scale), Math.ceil(Math.max(top, clip.top) * scale), Math.floor(right * scale), Math.floor(Math.min(bottom, clip.bottom) * scale)]);
      }
      const dragIndices = visible.flatMap((button, index) => button.classList.contains('row-grip') ? [index] : []);
      const map = { width: Math.round(innerWidth * scale), height: Math.round(innerHeight * scale), rects, dragIndices };
      const identities = visible.map(button => button.dataset.deliveryKey);
      const signature = JSON.stringify([map, identities]);
      if (signature === last && visible.every((el, i) => el === buttons[i])) return;
      buttons = visible;
      keys = identities;
      last = signature;
      version = ++generation.current;
      void call('set_delivery_buttons', { map: { ...map, version } }).catch(() => { last = ''; });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const resize = new ResizeObserver(schedule), changes = new MutationObserver(schedule);
    resize.observe(document.body);
    changes.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'data-delivery-key'] });
    document.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    const off = listen<NativeClick>('delivery-click', ({payload}) => {
      if (disposed || payload.version !== version) return;
      const button = buttons[payload.index];
      if (!button?.isConnected || button.matches(':disabled') || !keys[payload.index] || keys[payload.index] !== button.dataset.deliveryKey) return;
      const x = payload.x / devicePixelRatio, y = payload.y / devicePixelRatio;
      const box = button.getBoundingClientRect();
      if (x < box.left || x >= box.right || y < box.top || y >= box.bottom || !hit(button, x, y)) return;
      current = payload;
      try { button.click(); } finally { current = undefined; }
    });
    void off.then(() => { if (!disposed) { ready = true; schedule(); } }).catch(() => {});
    return () => {
      disposed = true; void off.then(fn => fn()).catch(() => {});
      resize.disconnect(); changes.disconnect(); cancelAnimationFrame(frame);
      document.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [scope]);
}
