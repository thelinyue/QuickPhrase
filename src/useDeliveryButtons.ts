import { useLayoutEffect, useRef } from 'react';
import { call } from './api';
import { listen } from '@tauri-apps/api/event';
import type { TargetContext } from './types';

interface NativeClick { version: number; index: number; x: number; y: number; target: TargetContext; ticket: number; mode?: 'insert' | 'send' | null }
let current: NativeClick | undefined;
// click() 同步分发，只给这一次处理函数传递原生凭据。不能在异步回调中取下一次的目标。
export function deliveryClick() { return current; }

/** 在鼠标按下之前提供原生窗口客户区坐标。只上报可点击区域，不传话术或按钮文字。
 * 发送箭头平时隐藏；用所在行检查遮挡，滚动、换页、浮层变化时重新核对。 */
export function useDeliveryButtons(panel: 'main' | 'common-dock', scope: string, onError: (message: string) => void) {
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
      const width = innerWidth, height = innerHeight;
      const candidates = document.querySelectorAll<HTMLElement>('.row-send,[data-common]');
      for (const button of candidates) {
        if (!button.dataset.deliveryKey) continue;
        const { left, right, top, bottom } = button.getBoundingClientRect();
        const x = (left + right) / 2, y = (top + bottom) / 2;
        if (right <= left || bottom <= top || x < 0 || x >= width || y < 0 || y >= height || !hit(button, x, y)) continue;
        visible.push(button);
        const clip = button.closest('.content-row')?.getBoundingClientRect() ?? { top, bottom };
        rects.push([Math.ceil(left * scale), Math.ceil(Math.max(top, clip.top) * scale), Math.floor(right * scale), Math.floor(Math.min(bottom, clip.bottom) * scale)]);
      }
      const dragIndices = visible.flatMap((button, index) => button.dataset.canReorder === 'true' ? [index] : []);
      const commonIndices = visible.flatMap((button, index) => button.hasAttribute('data-common') ? [index] : []);
      const map = { width: Math.round(innerWidth * scale), height: Math.round(innerHeight * scale), rects, dragIndices, commonIndices };
      const identities = visible.map(button => button.dataset.deliveryKey);
      const visibleMaterials = visible.flatMap(button => button.dataset.material ? [button.dataset.material] : []);
      const signature = JSON.stringify([map, identities, visibleMaterials]);
      if (signature === last && visible.every((el, i) => el === buttons[i])) return;
      buttons = visible;
      keys = identities;
      last = signature;
      version = ++generation.current;
      void call('set_delivery_buttons', { map: { ...map, version }, visibleMaterials }).catch(() => { last = ''; });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const resize = new ResizeObserver(schedule), changes = new MutationObserver(schedule);
    resize.observe(document.body);
    changes.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'open', 'data-category-layout', 'data-double-line', 'data-delivery-key', 'data-can-reorder', 'data-material'] });
    document.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    // Tauri 默认的 Any 也会收到 emit_to。不能让另一面板用自己的按钮地图处理这次点击。
    const errors = listen<string>('delivery-click-error', ({payload}) => { if (!disposed) onError(payload); }, { target: panel });
    const off = listen<NativeClick>('delivery-click', ({payload}) => {
      if (disposed) return;
      // 只记录原生凭据和固定原因，绝不改用当前坐标下的新按钮。
      const reject = (message: string) => {
        onError(message);
        void call('report_error', { message: `投递按钮未受理，点击凭据=${payload.ticket}，原因=${message}` }).catch(() => {});
      };
      const button = buttons[payload.index];
      if (payload.version !== version || !button?.isConnected || !keys[payload.index] || keys[payload.index] !== button.dataset.deliveryKey) {
        return reject('按钮位置或内容已变化，请重新选择。');
      }
      if (button.matches(':disabled')) return reject('按钮暂不可用，请等待当前操作完成。');
      const x = payload.x / devicePixelRatio, y = payload.y / devicePixelRatio;
      const box = button.getBoundingClientRect();
      if (x < box.left || x >= box.right || y < box.top || y >= box.bottom || !hit(button, x, y)) {
        return reject('按钮已移动或被遮挡，请重新选择。');
      }
      current = payload;
      try { button.click(); } finally { current = undefined; }
    }, { target: panel });
    void off.then(() => { if (!disposed) { ready = true; schedule(); } }).catch(() => {});
    return () => {
      disposed = true; void off.then(fn => fn()).catch(() => {}); void errors.then(fn => fn()).catch(() => {});
      resize.disconnect(); changes.disconnect(); cancelAnimationFrame(frame);
      document.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [panel, scope, onError]);
}
