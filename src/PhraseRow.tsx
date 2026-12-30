import { memo, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { IconButton, FileIcon, Highlight, Icon, phraseTitleStyle, useEnterSubmit } from './ui';
import { usePhraseHover } from './PhrasePreview';
import { labelOf, textOf, type Phrase, type LinkedFile, type Settings } from './types';

interface Props { canReorder?: boolean; previewSource?: string; material?: string; source?: string; snippet?: string; onInspect?: () => void; action?: 'failed' | 'working' | 'submitted' | 'interrupted'; deliveryKey?: string; searchSendOnly?: boolean; sendDirection?: 'left' | 'right'; phrase?: Phrase; file?: LinkedFile; index: number; selected: boolean; busy: boolean; settings: Settings; query?: string; onSelect: (e: MouseEvent) => void; onDeliver: (mode: 'insert' | 'send', triggerKey?: number) => void; onContext: (e: MouseEvent) => void;
  onCopy?: () => void;
  onPhraseClick?: (detail: number) => void;
  reorder?: { drop?: string; picked: boolean; press: (e: PointerEvent<HTMLDivElement>) => void; key: (e: KeyboardEvent<HTMLButtonElement>) => void; clear: () => void };
}
/** 行内容和发送按钮分开处理。发送始终使用该行身份，固定按钮列保证显隐时文字不移动。 */
export function PhraseRow({ onInspect, onCopy, canReorder, previewSource, material, source, snippet, action, deliveryKey, searchSendOnly = false, sendDirection = 'left', phrase, file, index, selected, busy, settings, query, onSelect, onDeliver, onContext, onPhraseClick, reorder }: Props) {
  const hover = usePhraseHover(phrase, busy, previewSource || source);
  const enterSubmit = useEnterSubmit();
  const label = file?.name || (phrase ? labelOf(phrase) : '');
  const inspect = action === 'failed' || action === 'interrupted' ? onInspect : undefined;
  // 旧版以橙色写入默认色；保留原记录，渲染时让旧默认色和新空值共同跟随全局设置。
  return <div className={`content-row${file ? ' file-row' : ''}${selected || reorder?.picked ? ' selected' : ''}`} data-phrase-click={onPhraseClick ? '' : undefined} data-action={action} role="option" id={query ? 'search-option-' + index : undefined} aria-selected={selected || !!reorder?.picked} tabIndex={0} data-row={file?.id || phrase?.id} data-row-index={index} data-drag-phrase={reorder ? phrase?.id : undefined} data-drop-ungrouped={reorder && !phrase?.groupId ? phrase?.rootId : undefined} data-drop={reorder?.drop} {...hover}
    onPointerDown={e => { if (!inspect || !(e.target as Element).closest('.row-send')) reorder?.press(e); }} onClick={e => {
      if (onPhraseClick) {
        if (!busy && !(e.ctrlKey || e.shiftKey || e.metaKey || e.altKey)) onPhraseClick(e.detail);
      } else if (!reorder || !(e.ctrlKey || e.shiftKey || e.metaKey)) onSelect(e);
    }} onContextMenu={onContext}
    onDoubleClick={e => { if (!onPhraseClick && !searchSendOnly && !(e.target as HTMLElement).closest('.row-send,.reorder-grip,.row-copy-button') && !busy && !((file || reorder) && (e.ctrlKey || e.shiftKey || e.metaKey))) onDeliver(file ? 'insert' : settings.phraseDoubleClick || 'insert'); }}
    onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && !(e.target as HTMLElement).closest('.row-send,.reorder-grip,.row-copy-button')) { e.preventDefault(); if (!busy && enterSubmit()) onDeliver(searchSendOnly ? 'send' : 'insert', 13); } }}>
    <span className="row-slot">
      {settings.showNumbers && <span className="row-index" data-digits={String(index + 1).length}>{index + 1}</span>}
      <IconButton type="button" className={`row-send${reorder ? ' reorder-grip row-grip' : ''}`} data-can-reorder={canReorder || undefined} data-delivery-key={inspect ? undefined : deliveryKey} data-material={file?.cloud?.assetId || (phrase?.ready === false ? deliveryKey : undefined)} aria-label={`${inspect ? '查看投递详情' : '直接发送'} ${label}`} aria-keyshortcuts={reorder ? 'Alt+ArrowUp Alt+ArrowDown' : undefined} disabled={busy}
        data-picked={reorder?.picked || undefined}
        onMouseDown={e => { if (e.button === 0) e.preventDefault(); }}
        onKeyDown={e => {
          if (inspect) return;
          if (reorder && (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey)) { reorder.key(e); return; }
          if (e.key === 'Enter') { e.preventDefault(); if (!busy && !e.nativeEvent.isComposing && enterSubmit()) { reorder?.clear(); onDeliver('send', 13); } }
        }}
        onClick={e => {
          e.stopPropagation();
          if (inspect) { inspect(); return; }
          if (reorder && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) return;
          if (!busy && e.detail < 2) { reorder?.clear(); onDeliver('send'); }
        }} onDoubleClick={e => e.stopPropagation()}>
        <svg className="send-arrow" data-direction={sendDirection} viewBox="0 0 20 20" aria-hidden="true">
          <path d="M2.7 9.05 16 3.15c.94-.41 1.82.4 1.45 1.38L15.8 8.7 7.1 10l8.7 1.3 1.65 4.17c.37.98-.51 1.79-1.45 1.38L2.7 10.95c-.94-.42-.94-1.48 0-1.9Z" />
        </svg>
        {action && <Icon name={action === 'submitted' ? 'check' : action === 'working' ? 'refresh' : 'warning'} />}
      </IconButton>
    </span>
    <RowContent {...{ phrase, file, settings, query, label, snippet, source, material }} highlighted={!onPhraseClick && selected} />
    {onCopy && <IconButton className="row-copy-button" title="复制话术" aria-label={`复制话术 ${label}`} disabled={busy}
      onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); if (e.detail < 2) onCopy(); }}><Icon name="copy" /></IconButton>}
  </div>;
}

// 外层回调随选区和拖拽变化，正文与高亮只在显示内容发生变化时重绘。
const RowContent = memo(function RowContent({ phrase, file, settings, query, label, snippet, source, material, highlighted }:
  Pick<Props, 'phrase' | 'file' | 'settings' | 'query' | 'snippet' | 'source' | 'material'> & { label: string; highlighted: boolean }) {
  const imageCount = phrase?.segments.flatMap(segment => segment.blocks).filter(block => block.kind === 'image').length || 0;
  const hasImage = imageCount > 0;
  const hasFile = phrase?.segments.some(segment => segment.blocks.some(block => block.kind === 'file'));
  // 纯文字不再占用图标列，混排时优先提示图片。
  const phraseIcon = hasImage ? 'phrase-image' : hasFile ? 'phrase-file' : null;
  const body = phrase ? textOf(phrase).trim().replace(/\s+/g, ' ') : '';
  const title = file?.name || phrase?.title.trim() || (!body && hasImage && !hasFile ? imageCount + ' 张图片' : '') || (phrase && (!settings.showPreview || !body) ? label : '');
  const hasPreviewText = !!(settings.showPreview && (snippet || body));
  // 成员搜索来源由闪云客户端格式化为「来自昵称（账号）」或「来自账号」。仅缩短行尾显示。
  const memberName = phrase?.contentRef?.source === 'member' && source?.replace(/^来自/, '').replace(/（[^（）]+）$/, '');
  const extension = file ? /\.[a-z0-9]{1,12}$/i.exec(title) : null;
  const terms = query?.trim().toLowerCase().split(/\s+/).filter(Boolean) || [];
  const matchedFiles = terms.length && phrase?.segments.flatMap(s => s.blocks).filter(b => b.kind !== 'text' && terms.some(t => b.name.toLowerCase().includes(t))).map(b => b.kind !== 'text' ? b.name : '').join(' · ') || '';
  const titleText = <Highlight text={title} query={query} suffixStart={extension && extension.index > 0 ? extension.index : undefined} />;
  return <>
    {file && <span className="row-icon"><FileIcon path={file.path || file.sourceName || file.name} /></span>}
    <span className="row-copy">
    {title && (file || settings.showTitle !== false || !phrase || !body || terms.some(t => title.toLowerCase().includes(t))) && <span className="row-title" title={file ? title : undefined} style={file || (highlighted && !phrase?.background) ? undefined : phraseTitleStyle(phrase?.color, settings.titleColor, phrase?.background)}>{phrase && !hasPreviewText ? <span data-preview-text>{titleText}</span> : titleText}</span>}
    {phrase && (settings.showPreview || matchedFiles) && <span className="row-preview">{hasPreviewText && <span data-preview-text>{(snippet || body).split(/(⟦[^⟧]+⟧)/u).map((part, index) => index % 2 ? <span key={index} className="variable-chip">{part.slice(1, -1)}</span> : <Highlight key={index} text={part} query={query} />)}</span>}{matchedFiles && <>{settings.showPreview && ' · '}<Highlight text={matchedFiles} query={query} /></>}</span>}
    {phrase?.shortcut && <span className="row-shortcut" title={phrase.shortcut}>{phrase.shortcut.replaceAll('+', ',')}</span>}
    </span>
    {phraseIcon && <span className="row-icon" data-kind={phraseIcon} title={hasImage ? '含图片话术' : '含文件话术'}><Icon name={phraseIcon} /></span>}
    {memberName ? <span className="row-origin search-origin member-origin" title={source}>
      <Icon name="users" /><span>{memberName}</span>
    </span> : source && <span className="row-origin search-origin" title={source}>{source === '个人话术' ? '个人' : source}</span>}
    {!source && phrase && phrase.segments.length > 1 && <span className="row-origin">{phrase.segments.length}段</span>}
    {file && !query && <span className="row-source">{file.cloud ? '云端' : '本地'}</span>}
    {file && (file.status || file.missing) && <span className="row-status">{material || file.status || '文件失效'}</span>}
    {phrase?.ready === false && <span className="row-status" title={material || '使用时自动下载'}>{material || '未缓存'}</span>}
  </>;
});
