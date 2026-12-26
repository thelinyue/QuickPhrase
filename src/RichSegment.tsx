import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import type { Block } from './types';
import { iconPath } from './ui';
import { parts, token, variableTitle, type Variable } from './variables';

export interface SegmentHandle { capture: () => Range | null; insert: (blocks: Block[], at?: Range | null) => void; focus: () => void }

// WebView2 的 insertHTML 有时把光标留在不可编辑标签的文本末尾。
// 将端点移到标签外，避免下一次插入嵌套在变量内部，被 readBlocks 当成标签文字丢掉。
function normalizeChipRange(range: Range) {
  const chipAt = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest('[data-variable]');
  const start = chipAt(range.startContainer);
  if (range.collapsed) {
    if (!start) return;
    if (range.startOffset === 0) range.setStartBefore(start);
    else range.setStartAfter(start);
    range.collapse(true);
    return;
  }
  const end = chipAt(range.endContainer);
  if (start) range.setStartBefore(start);
  if (end) range.setEndAfter(end);
}

/** 只编辑有序的文字、图片和附件，不保存任意 HTML。浏览器负责光标、换行、撤销和中文输入法；
 * 输入后转换回 Block，自己的状态更新不重建 DOM，避免中文组词和选区被打断。
 * 工具栏与图片粘贴先保存 Range，导入完成后仍在该位置插入，媒体是可整体删除的行内节点。 */
export function RichSegment({ blocks, label, disabled, onChange, onFocus, onPasteImages, onVariable, ref }: { blocks: Block[]; label: string; disabled: boolean; onChange: (blocks: Block[]) => void; onFocus: () => void; onVariable: (field: Variable) => void; onPasteImages: (files: File[], at: Range | null) => void; ref: Ref<SegmentHandle> }) {
  const root = useRef<HTMLDivElement>(null); const selection = useRef<Range | null>(null); const current = useRef('');
  const capture = () => {
    const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
    if (range && root.current?.contains(range.startContainer) && root.current.contains(range.endContainer)) {
      selection.current = range.cloneRange();
      normalizeChipRange(selection.current);
    }
    return selection.current?.cloneRange() || null;
  };
  const publish = () => { if (!root.current) return; const value = readBlocks(root.current); current.current = JSON.stringify(value); onChange(value); capture(); };
  function insert(value: Block[], at = capture()) {
    const element = root.current; if (!element || disabled) return;
    element.focus(); const range = at && element.contains(at.startContainer) && element.contains(at.endContainer) ? at : document.createRange();
    if (range !== at) { range.selectNodeContents(element); range.collapse(false); }
    const selected = window.getSelection(); selected?.removeAllRanges(); selected?.addRange(range);
    const fragment = renderBlocks(value); const box = document.createElement('div'); box.append(fragment.cloneNode(true));
    // WebView2 有时已经插入附件却返回 false，不能仅按返回值再次插入。
    // 编辑命令保留系统撤销栈；只有命令失败且 DOM 未变化时才使用 Range。
    const before = element.innerHTML;
    const inserted = document.execCommand?.('insertHTML', false, box.innerHTML);
    if (!inserted && element.innerHTML === before) {
      range.deleteContents(); const last = fragment.lastChild; range.insertNode(fragment);
      if (last) range.setStartAfter(last); range.collapse(true); selected?.removeAllRanges(); selected?.addRange(range);
    } else if (selected?.rangeCount) {
      const caret = selected.getRangeAt(0);
      if (caret.collapsed && element.contains(caret.startContainer)) normalizeChipRange(caret);
    }
    publish();
  }
  useImperativeHandle(ref, () => ({ capture, insert, focus: () => {
    const at = selection.current;
    root.current?.focus();
    if (at && root.current?.contains(at.commonAncestorContainer)) {
      const selected = window.getSelection();
      selected?.removeAllRanges();
      selected?.addRange(at);
    }
  } }));
  useLayoutEffect(() => {
    const value = JSON.stringify(blocks); if (value === current.current || !root.current) return;
    const next = renderBlocks(blocks);
    current.current = value;
    // 编辑变量时原位更新标签，避免重建整段使已保存的 Range 折叠到段首。
    const chips = root.current.querySelectorAll<HTMLElement>('[data-variable]');
    const replacements = next.querySelectorAll<HTMLElement>('[data-variable]');
    if (chips.length && chips.length === replacements.length) {
      chips.forEach((chip, index) => {
        const replacement = replacements[index];
        chip.dataset.variable = replacement.dataset.variable;
        chip.textContent = replacement.textContent;
        chip.title = replacement.title;
      });
      if (JSON.stringify(readBlocks(root.current)) === value) return;
    }
    root.current.replaceChildren(next);
    selection.current = null;
  }, [blocks]);
  return <div ref={root} className="rich-segment" contentEditable={!disabled} suppressContentEditableWarning role="textbox" aria-label={label} aria-multiline="true" aria-disabled={disabled} data-placeholder="请输入话术，不超过5000个字"
    onFocus={onFocus} onBlur={capture} onPointerUp={capture} onKeyUp={capture} onInput={publish}
    onCopy={e => {
      const copy = document.createElement('div');
      const range = capture(); if (!range) return;
      copy.append(range.cloneContents());
      if (!copy.querySelector('[data-variable]')) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', copy.innerText || copy.textContent || '');
      e.clipboardData.setData('application/x-quickphrase-template', readBlocks(copy).map(b => b.kind === 'text' ? b.text : '').join(''));
    }}
    onPaste={e => {
      e.preventDefault(); if (disabled) return;
      const files = Array.from(e.clipboardData.files || []).filter(file => file.type.startsWith('image/'));
      if (!files.length) for (const item of Array.from(e.clipboardData.items || [])) {
        if (item.type.startsWith('image/')) { const file = item.getAsFile(); if (file) files.push(file); }
      }
      if (files.length) { onPasteImages(files, capture()); return; }
      const template = e.clipboardData.types?.includes('application/x-quickphrase-template')
        ? e.clipboardData.getData('application/x-quickphrase-template') : '';
      const text = template || e.clipboardData.getData('text/plain');
      if (text) insert([{ kind: 'text', text }]);
    }}
    onMouseDown={e => { if ((e.target as Element).closest('[data-variable]')) e.preventDefault(); }}
    onClick={e => {
      const variable = (e.target as Element).closest<HTMLElement>('[data-variable]');
      if (variable && !disabled) {
        const field = parts(variable.dataset.variable!)[0];
        if (typeof field !== 'string') onVariable(field);
        return;
      }
      const remove = (e.target as Element).closest('[data-remove-media]'); const media = remove?.closest<HTMLElement>('[data-block-kind]');
      if (!media || disabled) return; e.preventDefault(); const range = document.createRange(); range.selectNode(media); root.current?.focus();
      const selected = window.getSelection(); selected?.removeAllRanges(); selected?.addRange(range);
      if (!document.execCommand?.('delete')) media.remove(); publish();
    }} />;
}

function renderBlocks(blocks: Block[]) {
  const fragment = document.createDocumentFragment();
  for (const block of blocks) {
    if (block.kind === 'text') {
      for (const part of parts(block.text)) {
        if (typeof part === 'string') { fragment.append(document.createTextNode(part)); continue; }
        const chip = document.createElement('span');
        chip.className = 'variable-chip'; chip.contentEditable = 'false';
        chip.dataset.variable = token(part); chip.textContent = part.name; chip.title = variableTitle(part);
        fragment.append(chip);
      }
      continue;
    }
    const media = document.createElement('span'); media.className = `media-block inline-${block.kind}`; media.contentEditable = 'false';
    media.dataset.blockKind = block.kind; media.dataset.path = block.path; media.dataset.name = block.name; media.title = block.name;
    if (block.companyAssetId) { media.dataset.companyAssetId = block.companyAssetId; media.dataset.companySessionEpoch = String(block.companySessionEpoch); }
    if (block.kind === 'image') { const img = document.createElement('img'); img.src = convertFileSrc(block.path); img.alt = block.name; img.draggable = false; media.append(img); }
    else {
      // 可编辑正文不交给 React 重建；命令式节点仍使用共用 SVG 和按钮材料。
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); icon.setAttribute('viewBox', '0 0 20 20'); icon.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path'); path.setAttribute('d', iconPath('attachment')); icon.append(path);
      const name = document.createElement('span'); name.textContent = block.name; media.append(icon, name);
    }
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'ui-button ui-button--ghost ui-icon-button'; remove.dataset.removeMedia = ''; remove.setAttribute('aria-label', `删除附件 ${block.name}`); remove.textContent = '×'; media.append(remove);
    fragment.append(media);
  }
  return fragment;
}

/** div/p/br 只转成换行；图片及文件只读取我们生成的节点，粘贴 HTML 不进入数据模型。 */
function readBlocks(root: HTMLElement): Block[] {
  const blocks: Block[] = [];
  const text = (value: string) => { if (!value) return; const last = blocks.at(-1); if (last?.kind === 'text') last.text += value; else blocks.push({ kind: 'text', text: value }); };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) { text(node.textContent || ''); return; }
    if (!(node instanceof HTMLElement)) return;
    if (node.dataset.variable) { text(node.dataset.variable); return; }
    const kind = node.dataset.blockKind;
    if (kind === 'image' || kind === 'file') { blocks.push({ kind, path: node.dataset.path || '', name: node.dataset.name || '', ...(node.dataset.companyAssetId ? { companyAssetId: node.dataset.companyAssetId, companySessionEpoch: Number(node.dataset.companySessionEpoch) } : {}) }); return; }
    if (node.tagName === 'BR') {
      // Chromium 在空行或最后一个换行之后添加占位 br，它本身不代表额外的一行。
      if (!node.nextSibling && (!node.previousSibling || (node.previousSibling as Element).tagName === 'BR')) return;
      text('\n'); return;
    }
    const line = node.tagName === 'DIV' || node.tagName === 'P';
    if (line && node.previousSibling) text('\n');
    node.childNodes.forEach(walk);
    if (line && node.nextSibling && !['DIV', 'P'].includes((node.nextSibling as Element).tagName)) text('\n');
  };
  root.childNodes.forEach(walk);
  return blocks.length ? blocks : [{ kind: 'text', text: '' }];
}
