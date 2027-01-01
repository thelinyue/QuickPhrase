import { useEffect } from 'react';
import { call } from './api';
import { dismissPhrasePreview } from './PhrasePreview';

export function useWindowInput(enabled = true) {
  useEffect(() => {
    if (!enabled) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) dismissPhrasePreview(); };
    document.addEventListener('pointerdown', dismissPhrasePreview);
    document.addEventListener('scroll', dismissPhrasePreview, true);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', dismissPhrasePreview); document.removeEventListener('scroll', dismissPhrasePreview, true); document.removeEventListener('keydown', escape); };
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    // 失焦窗口保留的 DOM activeElement 不能覆盖另一窗口的输入状态；OS 切窗也重新同步。
    const updateInput = () => { const focused = document.hasFocus(); const modal = focused && !!document.querySelector('dialog[open],.context-menu,.team-dropdown,.footer-notice-detail'); const input = focused ? document.activeElement?.closest('input,textarea,select,[contenteditable="true"]') : null; const search = !modal && !!input?.hasAttribute('data-shortcut-search'); void call('set_shortcut_input', { active: modal || !!input, search }).catch(() => {}); };
    const changeFocus = () => queueMicrotask(updateInput);
    document.addEventListener('focusin', changeFocus); document.addEventListener('focusout', changeFocus);
    window.addEventListener('focus', changeFocus); window.addEventListener('blur', changeFocus);
    const observer = new MutationObserver(changeFocus); observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] }); updateInput();
    return () => { observer.disconnect(); document.removeEventListener('focusin', changeFocus); document.removeEventListener('focusout', changeFocus); window.removeEventListener('focus', changeFocus); window.removeEventListener('blur', changeFocus); };
  }, [enabled]);
}
