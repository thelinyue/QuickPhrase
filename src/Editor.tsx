import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { call, closeWindow, useTeams } from './api';
import { TeamEditorLoading, useLoadingPhase } from './Loading';
import { IconButton, Button, Icon, HelpPopover, nextPhraseBackground, ColorPicker, phraseTitleColor, phraseTitleStyle, Titlebar } from './ui';
import { ShortcutDialog } from './ShortcutDialog';
import { useModalClose, useCloseGuard, useEditorEscape } from './close';
import { categoryLabel, localDate, type Block, type Library, type Phrase, type TeamInfo, type TeamView } from './types';
import { RichSegment, type SegmentHandle } from './RichSegment';
import { VariableDialog, VariableMenu } from './VariableDialog';
import { FieldInput } from './VariableForm';
import { token, updateVariables, variablesOf, type Variable } from './variables';
import { PhrasePreviewContent } from './PhrasePreview';
import { CompanyFilePicker } from './CompanyFiles';
import type { CompanyView } from './types';

const basename = (path: string) => path.split(/[\\/]/).pop() || path;

/** 编辑器的唯一内容源是有序分段。媒体插入会在当前选区拆分文字，不将图片或文件移动到段尾。 */
export function Editor({ library, id, afterId, categoryId, groupId, team }: { library: Library; id: string; afterId: string; categoryId: string; groupId: string; team?: TeamInfo }) {
  const { status: companyStatus } = useTeams();
  const [fileMenu, setFileMenu] = useState(false), [companyPicker, setCompanyPicker] = useState(false);
  const companyPosition = useRef<{ input: SegmentHandle | undefined; at: Range | null }>({ input: undefined, at: null });
  const original = library.phrases.find(p => p.id === id); const after = library.phrases.find(p => p.id === afterId);
  const [reviewedCategories, setReviewedCategories] = useState<Library['categories'] | null>(null);
  const editorCategories = reviewedCategories || library.categories;
  const roots = editorCategories.filter(c => c.kind === 'phrase' && !c.parentId);
  const [draft, setDraft] = useState<Phrase>(() => original ? structuredClone(original) : { id, rootId: after?.rootId || categoryId || roots[0]?.id || '', groupId: after?.groupId || groupId || null, title: '', color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '' }] }] });
  // 让富文本节点跟随段落移动，序号只负责显示和投递顺序。
  const segmentKeys = useRef(draft.segments.map((_, i) => i));
  const nextKey = useRef(draft.segments.length);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [variable, setVariable] = useState<{ original?: Variable; at: Range | null; segment: number; menu: boolean }>();
  const fields = useMemo(() => variablesOf(draft), [draft]);
  const always = fields.some(f => f.always);
  const variableMenu = !!variable?.menu;
  function openVariable(original?: Variable, segment = active.current) {
    if (variableMenu) return setVariable(undefined);
    const at = inputs.current.get(segment)?.capture() || null;
    if (!original && at?.cloneContents().querySelector('[data-block-kind], [data-variable]')) {
      setError('请仅选择要转换的文字，或将光标放到插入位置。'); return;
    }
    setVariable({ original, at, segment, menu: !original && !at?.toString() });
  }
  function confirmVariable(field: Variable) {
    if (!variable) return;
    const { original, at, segment } = variable;
    const next = { ...field, always };
    if (original) update(p => updateVariables(p, f => f.name === original.name ? next : f));
    else inputs.current.get(segment)?.insert([{ kind: 'text', text: token(next) }], at);
    setVariable(undefined);
    requestAnimationFrame(() => inputs.current.get(segment)?.focus());
  }
  const [automaticBackground, setAutomaticBackground] = useState(() => !id && !!library.settings.autoPhraseBackground);
  const suggestedBackground = useMemo(() => automaticBackground && draft.rootId
    ? nextPhraseBackground(library.phraseColors ?? library.phrases.filter(p => p.title.trim()), draft.rootId, draft.groupId, team ? '' : afterId)
    : '', [automaticBackground, library.phraseColors, library.phrases, draft.rootId, draft.groupId, team, afterId]);
  const title = draft.title.trim();
  const background = automaticBackground && title ? suggestedBackground : draft.background;
  const titleStyle = phraseTitleStyle(draft.color, library.settings.titleColor, background);
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const busyRef = useRef(false);
  // 云文件入口必须先解析附件；加载失败也不能保存成一条不含文件的话术。
  const [cloudLoading, setCloudLoading] = useState(() => !id && (new URLSearchParams(location.hash.split('?')[1]).get('tab') || '').startsWith('cloud:'));
  const [cloudError, setCloudError] = useState('');
  const [shortcutOpen, setShortcutOpen] = useState(false); const active = useRef(0); const inputs = useRef(new Map<number, SegmentHandle>());
  const [addingMedia, setAddingMedia] = useState(false); const mediaBusy = useRef(false);
  const initialFilePicker = useRef(false);
  const saved = useRef(JSON.stringify(draft));
  useCloseGuard({ busy: () => busyRef.current || mediaBusy.current, dirty: () => JSON.stringify(draft) !== saved.current });
  useEditorEscape(closeWindow);
  const [baseVersion, setBaseVersion] = useState(team?.version || 0); const [latest, setLatest] = useState<TeamView | null>(null);
  const [baseLifecycle, setBaseLifecycle] = useState(team?.lifecycleVersion || 0);
  const libraryId = useRef(library.libraryId).current;
  const [privateRevision, setPrivateRevision] = useState(original?.contentRef?.source === 'private' ? original.contentRef.revision : undefined);
  const update = (fn: (draft: Phrase) => void) => { setDraft(previous => { const next = structuredClone(previous); fn(next); return next; }); setError(''); };
  const count = (kind: 'image' | 'file') => draft.segments.reduce((n, s) => n + s.blocks.filter(b => b.kind === kind).length, 0);
  useEffect(() => {
    const tab = new URLSearchParams(location.hash.split('?')[1]).get('tab') || ''; if (id || !tab.startsWith('cloud:')) return;
    const [, epoch, selection] = tab.split(':'); let live = true;
    const ids = selection?.split(',') || [];
    if (!ids.length || ids.length > 9 || ids.some(id => !id) || new Set(ids).size !== ids.length) {
      setCloudError('请选择 1 至 9 个不同的云文件。'); return;
    }
    void call<CompanyView>('get_company_files', { sessionEpoch: Number(epoch), recycled: false, query: '' }).then(view => {
      // 先复核整批，再一次性写入草稿，避免中间文件失效时生成残缺话术。
      const files = ids.map(assetId => {
        const file = view.files.find(item => item.assetId === assetId && !item.deletedAt);
        if (!file) throw new Error('云文件已回收或不存在，请重新选择。');
        return file;
      });
      if (!live) return;
      update(p => {
        p.title ||= files[0].name;
        for (const file of files) p.segments[0].blocks.push({ kind: 'file', path: '', name: file.name, companyAssetId: file.assetId, companySessionEpoch: Number(epoch) });
      });
      setCloudLoading(false);
    }).catch(e => { if (live) setCloudError(String(e)); }); return () => { live = false; };
  }, [id]);
  useEffect(() => {
    if (!fileMenu && !variableMenu) return;
    const tool = document.querySelector(variableMenu ? '.editor-variable-tool' : '.editor-file-tool');
    const close = () => variableMenu ? setVariable(undefined) : setFileMenu(false);
    const outside = (event: Event) => { if (!tool?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      close();
      tool?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [fileMenu, variableMenu]);
  useEffect(() => {
    if (id || initialFilePicker.current || new URLSearchParams(location.hash.split('?')[1]).get('tab') !== 'local-file') return;
    if (team?.editable === false) return;
    initialFilePicker.current = true;
    void media('file', true);
  }, [id, team?.editable]);
  async function media(kind: 'image' | 'file', initial = false) {
    if (mediaBusy.current || busyRef.current) return; mediaBusy.current = true; setAddingMedia(true);
    const input = inputs.current.get(active.current); const at = input?.capture(); try {
      const chosen = await open({ multiple: true, directory: false, title: kind === 'image' ? '添加图片' : '添加话术附件', filters: kind === 'image' ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }] : undefined });
      const paths = !chosen ? [] : typeof chosen === 'string' ? [chosen] : chosen;
      if (!paths.length) return;
      if (count(kind) + paths.length > 9) throw new Error(`每条话术最多9${kind === 'image' ? '张图片' : '个文件'}。`);
      const blocks = kind === 'image' ? await call<Block[]>('import_images', { paths }) : paths.map(path => ({ kind: 'file' as const, path, name: basename(path) }));
      input?.insert(blocks, at);
      if (initial) update(p => { p.title ||= basename(paths[0]); });
    } catch (e) { setError(String(e)); } finally { mediaBusy.current = false; setAddingMedia(false); }
  }
  /** 粘贴只读取本次事件提供的图片，复用图片导入限制；异步导入始终回到原分段和选区。 */
  async function pasteImages(files: File[], segment: number, at: Range | null) {
    if (mediaBusy.current || busyRef.current) return; mediaBusy.current = true; setAddingMedia(true);
    try {
      if (count('image') + files.length > 9) throw new Error('每条话术最多9张图片。');
      if (files.some(file => file.size > 128 * 1024 * 1024)) throw new Error('图片超过128MB。');
      const images = await Promise.all(files.map(async file => Array.from(new Uint8Array(await file.arrayBuffer()))));
      const blocks = await call<Block[]>('import_pasted_images', { images });
      inputs.current.get(segment)?.insert(blocks, at);
    } catch (e) { setError(String(e)); } finally { mediaBusy.current = false; setAddingMedia(false); }
  }
  function date() { inputs.current.get(active.current)?.insert([{ kind: 'text', text: localDate() }]); }
  // 只记录被移除的整段；恢复时插回原位置，保留其余分段后续的编辑和原生撤销历史。
  const [removed, setRemoved] = useState<{ index: number; key: number; segment: Phrase['segments'][number] }[]>([]);
  const focusAfterChange = useRef<number | null>(null);
  const undoDeletion = useRef(false);
  useLayoutEffect(() => {
    const index = focusAfterChange.current;
    if (index === null) return;
    focusAfterChange.current = null;
    inputs.current.get(index)?.focus();
  }, [draft.segments]);
  function removeSegment(index: number) {
    const [key] = segmentKeys.current.splice(index, 1);
    setRemoved([...removed, { index, key, segment: draft.segments[index] }]);
    undoDeletion.current = true;
    focusAfterChange.current = Math.min(index, draft.segments.length - 2);
    update(p => p.segments.splice(index, 1));
  }
  function restoreSegment() {
    const last = removed.at(-1);
    if (!last || busy || addingMedia) return;
    setRemoved(removed.slice(0, -1));
    segmentKeys.current.splice(last.index, 0, last.key);
    focusAfterChange.current = last.index;
    update(p => p.segments.splice(last.index, 0, last.segment));
  }
  function moveSegment(index: number, offset: number) {
    const to = index + offset;
    if (busy || addingMedia || to < 0 || to >= draft.segments.length) return;
    const keys = segmentKeys.current;
    keys.splice(to, 0, ...keys.splice(index, 1));
    update(p => p.segments.splice(to, 0, ...p.segments.splice(index, 1)));
    active.current = to;
    requestAnimationFrame(() => inputs.current.get(to)?.focus());
  }
  function addSegment() { const index = active.current + 1; segmentKeys.current.splice(index, 0, nextKey.current++); update(draft => draft.segments.splice(index, 0, { blocks: [{ kind: 'text', text: '' }] })); active.current = index; requestAnimationFrame(() => inputs.current.get(index)?.focus()); }
  async function save(e: FormEvent) { e.preventDefault(); if (busyRef.current || mediaBusy.current || cloudLoading) return; busyRef.current = true; setBusy(true);
    const companyFiles = draft.segments.flatMap((s, segment) => s.blocks.flatMap((b, block) => b.kind === 'file' && b.companyAssetId ? [{ segment, block, assetId: b.companyAssetId, sessionEpoch: b.companySessionEpoch }] : []));
    const phrase = { ...draft, title, background: id || title ? background : '' };
    try { if (team) await call('save_team_phrase', { draft: { teamId: team.teamId, expectedVersion: baseVersion, expectedLifecycleVersion: baseLifecycle, phrase, companyFiles } }); else await call(companyFiles.length ? 'save_company_private_phrase' : 'save_phrase', { phrase, afterId: afterId || null, libraryId, expectedRevision: privateRevision ?? null, ...(companyFiles.length ? { companyFiles } : {}) }); saved.current = JSON.stringify(draft); busyRef.current = false; await closeWindow(); }
    catch (e) { setError(String(e)); } finally { busyRef.current = false; setBusy(false); }
  }
  return <section className="client-window editor-window"><Titlebar title={id ? '编辑话术' : '新增话术'} /><form className="editor-form" onSubmit={save}>
    {!team && original && library.libraryId === libraryId && original.contentRef?.source === 'private' && privateRevision !== original.contentRef.revision && <div className="validation-error"><p>话术已更新，草稿已保留。</p><Button variant="secondary" type="button" disabled={busy} onClick={() => { segmentKeys.current = original.segments.map(() => nextKey.current++); setRemoved([]); setDraft(structuredClone(original)); setPrivateRevision(original.contentRef!.revision); }}>使用新版</Button><Button variant="secondary" type="button" disabled={busy} onClick={() => setPrivateRevision(original.contentRef!.revision)}>保留草稿，再次保存</Button></div>}
    <div className="phrase-kind">
      <strong title={team?.name}>{team ? `共享话术 · ${team.name}` : '个人话术'}</strong>
    </div>
    <div className="editor-categories"><label>一级分类<select required disabled={busy} value={draft.rootId} onChange={e => update(p => { p.rootId = e.target.value; p.groupId = null; })}><option value="">请选择一级分类</option>{roots.map(c => <option key={c.id} value={c.id}>{categoryLabel(c, editorCategories)}</option>)}</select></label><label>二级分类（可选）<select disabled={busy} value={draft.groupId || ''} onChange={e => update(p => { p.groupId = e.target.value || null; })}><option value="">不选二级分类</option>{editorCategories.filter(c => c.parentId === draft.rootId).map(c => <option key={c.id} value={c.id}>{categoryLabel(c, editorCategories)}</option>)}</select></label></div>
    <label className="title-field" htmlFor="phrase-title">话术标题（可不填）</label>
    <div className="title-and-colors">
      <input id="phrase-title" style={titleStyle} disabled={busy} placeholder="最多 200 个字" value={draft.title} onChange={e => update(p => { p.title = e.target.value; })} />
      <ColorPicker kind="ink" label="标题色" value={phraseTitleColor(draft.color) || ''}
        defaultColor={titleStyle.color || 'var(--phrase-title-color)'} background={background}
        disabled={busy || team?.editable === false} onChange={color => update(p => { p.color = color; })} />
      <ColorPicker kind="background" label="背景色" value={background} disabled={busy || team?.editable === false}
        onChange={color => { setAutomaticBackground(false); update(p => { p.background = color; }); }} />
    </div>
    <div className="editor-toolbar">
      <span>话术内容</span>
      {fields.length > 0 && <div className="variable-policy">
        <label><input type="checkbox" disabled={busy} checked={always} onChange={e => {
          const enabled = e.target.checked;
          update(p => updateVariables(p, field => ({ ...field, always: enabled })));
        }} />预览确认</label>
        <HelpPopover name="预览确认说明">
          <p>勾选后，每次插入、发送或复制前都先核对完整内容。</p>
          <p>自由填写可以留空。自动留空直接按未填写规则输出。所有值就绪时直接执行。</p>
          <p>共享或成员话术使用剪贴板变量时，始终需要确认。</p>
        </HelpPopover>
      </div>}
      <span className="toolbar-spacer" />
      <Button variant="ghost" className="editor-tool-button" aria-label="日期" title="日期" disabled={busy || addingMedia} onClick={date}>
        <Icon name="calendar" /><span>日期</span>
      </Button>
      <Button variant="ghost" className="editor-tool-button" aria-label="图片" title="图片" disabled={busy || addingMedia} onClick={() => void media('image')}>
        <Icon name="image" /><span>图片</span>
      </Button>
      <span className="editor-file-tool">
        <Button variant="ghost" className="editor-tool-button" aria-label="文件" title="文件" disabled={busy || addingMedia} aria-expanded={fileMenu} onClick={() => {
          const input = inputs.current.get(active.current);
          companyPosition.current = { input, at: input?.capture() || null };
          setFileMenu(v => !v);
        }}><Icon name="attachment" /><span>文件</span></Button>
        {fileMenu && <div className="context-menu editor-file-menu">
          <Button variant="ghost" onClick={() => { setFileMenu(false); void media('file'); }}>本机文件</Button>
          {companyStatus.companyFiles && <Button variant="ghost" disabled={companyStatus.offline || companyStatus.user?.mustChangePassword || count('file') >= 9} onClick={() => { setFileMenu(false); setCompanyPicker(true); }}>云文件</Button>}
        </div>}
      </span>
      <Button variant="ghost" className="editor-tool-button" aria-label="分段" title="分段" disabled={busy || addingMedia} onClick={addSegment}>
        <Icon name="segment" /><span>分段</span>
      </Button>
      <span className="editor-variable-tool">
        <Button variant="ghost" className="editor-tool-button" aria-label="变量" title="变量" disabled={busy || addingMedia} aria-expanded={variableMenu}
          onMouseDown={e => e.preventDefault()} onClick={() => openVariable()}>
          <Icon name="variable" /><span>变量</span>
        </Button>
        {variable?.menu && <VariableMenu fields={fields} create={() => setVariable({ ...variable, menu: false })} insert={confirmVariable} />}
      </span>
    </div>
    {removed.length > 0 && <div className="segment-undo" role="status">
      已删除第{removed[removed.length - 1].index + 1}段
      <Button variant="text" size="compact" disabled={busy || addingMedia} onClick={restoreSegment}>撤销删除</Button>
    </div>}
    <div className="segment-editor" onKeyDown={e => {
      if (!removed.length || !undoDeletion.current || !e.ctrlKey || e.shiftKey || e.altKey || e.nativeEvent.isComposing || e.key.toLowerCase() !== 'z') return;
      e.preventDefault();
      if (!e.repeat) restoreSegment();
    }}>{draft.segments.map((segment, si) => <div className={`segment${draft.segments.length > 1 ? ' multiple' : ''}`} key={segmentKeys.current[si]} onKeyDown={e => {
      if (!e.altKey || e.nativeEvent.isComposing || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault(); moveSegment(si, e.key === 'ArrowUp' ? -1 : 1);
    }}>
      {draft.segments.length > 1 && <div className="segment-label"><span>第{si + 1}段</span>
        <IconButton size="compact" disabled={busy || addingMedia || !si} title="上移（Alt + ↑）" aria-label={`上移第${si + 1}段`} onClick={() => moveSegment(si, -1)}><Icon name="up" /></IconButton>
        <IconButton size="compact" disabled={busy || addingMedia || si === draft.segments.length - 1} title="下移（Alt + ↓）" aria-label={`下移第${si + 1}段`} onClick={() => moveSegment(si, 1)}><Icon name="down" /></IconButton>
        <IconButton size="compact" danger title="删除分段" disabled={busy || addingMedia} aria-label={`删除第${si + 1}段`} onClick={() => removeSegment(si)}><Icon name="trash" /></IconButton>
      </div>}
      <RichSegment onVariable={field => openVariable(field, si)} blocks={segment.blocks} label={`第${si + 1}段文字`} disabled={busy} ref={input => { if (input) inputs.current.set(si, input); else inputs.current.delete(si); }} onFocus={() => { active.current = si; }} onChange={blocks => {
        undoDeletion.current = false;
        update(p => { p.segments[si].blocks = blocks; });
      }} onPasteImages={(files, at) => void pasteImages(files, si, at)} />
    </div>)}</div>
    {cloudLoading && !cloudError && <p role="status">正在加载云文件…</p>}
    {(error || cloudError) && <div className="validation-error" role="alert">{cloudError || error}</div>}
    {team && error && <div className="conflict-review"><Button variant="secondary" type="button" onClick={() => void call<TeamView>('get_team_view', { teamId: team.teamId }).then(setLatest).catch(e => setError(String(e)))}>查看最新版本，保留当前草稿</Button>{latest && <><div className="latest-phrase">{latest.phrases.find(p => p.contentRef?.id === draft.contentRef?.id) ? <PhrasePreviewContent phrase={latest.phrases.find(p => p.contentRef?.id === draft.contentRef?.id)!} /> : <p>当前分类：{latest.categories.map(c => c.name).join('、')}</p>}</div><Button variant="secondary" type="button" onClick={() => { const current = latest.phrases.find(p => p.contentRef?.id === draft.contentRef?.id); if (draft.contentRef && !current) { setError('原话术已删除，请另存为新话术。'); return; } setBaseVersion(latest.team.version); setBaseLifecycle(latest.team.lifecycleVersion); setReviewedCategories(latest.categories); if (!latest.categories.some(c => c.id === draft.rootId && !c.parentId)) update(p => { p.rootId = ''; p.groupId = null; }); if (current) update(p => { p.id = current.id; p.contentRef = current.contentRef; }); setLatest(null); setError('已采用最新版本号，当前草稿保留。请检查后再次保存。'); }}>已比较，保留草稿继续编辑</Button></>}</div>}
    <footer className="editor-footer">
      {!team && <Button variant="text" className="editor-shortcut" disabled={busy || addingMedia} onClick={() => setShortcutOpen(true)}
        title={draft.shortcut || '自定义快捷键'} aria-label={draft.shortcut || '自定义快捷键'}>
        <Icon name="keyboard" /><span>{draft.shortcut || '自定义快捷键'}</span>
      </Button>}
      <span className="attachment-limit">
        {fields.length > 0 && `变量 ${fields.length} · `}{draft.segments.length > 1 && `${draft.segments.length} 段 · `}图片 {count('image')}/9 · 文件 {count('file')}/9
      </span>
      <Button variant="text" disabled={busy || addingMedia} onClick={() => {
        inputs.current.get(active.current)?.capture(); setPreviewOpen(true);
      }}>效果预览</Button>
      <Button disabled={busy || addingMedia} onClick={() => void closeWindow()}>取消</Button>
      <Button variant="primary" type="submit" disabled={busy || addingMedia || cloudLoading || team?.editable === false}>{busy ? '保存中' : '确定'}</Button>
    </footer>
  </form>{previewOpen && <EffectPreview phrase={draft} fields={fields} close={() => {
    setPreviewOpen(false);
    requestAnimationFrame(() => inputs.current.get(active.current)?.focus());
  }} />}{variable && !variable.menu && <VariableDialog original={variable.original} selected={variable.at?.toString() || ''} fields={fields} confirm={confirmVariable} close={() => {
    setVariable(undefined);
    requestAnimationFrame(() => inputs.current.get(variable.segment)?.focus());
  }} />}{companyPicker && <CompanyFilePicker limit={9 - count('file')} close={() => { setCompanyPicker(false); companyPosition.current.input?.focus(); }} onConfirm={(files, epoch) => { const { input, at } = companyPosition.current; input?.insert(files.map(file => ({ kind: 'file' as const, path: '', name: file.name, companyAssetId: file.assetId, companySessionEpoch: epoch })), at); setCompanyPicker(false); }} />}{shortcutOpen && <ShortcutDialog id={draft.id} value={draft.shortcut} onConfirm={async shortcut => update(p => { p.shortcut = shortcut; })} close={() => setShortcutOpen(false)} />}</section>;
}

// 预演只使用本次输入、模板默认值和本机时间，不读取剪贴板，不调用投递接口。
function EffectPreview({ phrase, fields, close }: { phrase: Phrase; fields: Variable[]; close: () => void }) {
  const modal = useModalClose({ close });
  const editable = fields.filter(f => f.fill !== 'blank');
  const [defaults] = useState(() => {
    const date = localDate(), time = new Date().toTimeString().slice(0, 5);
    return Object.fromEntries(fields.map(field => {
      const now = field.format === 'time' ? time : field.format === 'date' ? date : date + ' ' + time;
      return [field.name, field.initial || (field.kind === 'datetime' ? now : '')];
    }));
  });
  const [values, setValues] = useState<Record<string, string>>(defaults);
  return <dialog ref={modal.ref} className="variable-dialog effect-preview" aria-label="效果预览" onCancel={modal.onCancel} onKeyDown={modal.onKeyDown}>
    <header className="standard-titlebar">效果预览<span className="titlebar-spacer" />
      <IconButton data-dialog-close aria-label="关闭弹窗" onClick={() => void modal.requestClose()}><Icon name="close" /></IconButton></header>
    <div className="variable-body">
      {!!editable.length && <div className="variable-fields">{editable.map(field => <div className="variable-line" key={field.name}>
        <span>{field.name}{field.required && ' *'}</span>
        <FieldInput field={field} value={Object.hasOwn(values, field.name) ? values[field.name] : ''} update={value => setValues({ ...values, [field.name]: value })} />
      </div>)}</div>}
      <div className="variable-preview"><PhrasePreviewContent phrase={phrase} values={values} /></div>
      {!!editable.length && <footer><Button variant="text" onClick={() => setValues({})}>清空</Button><Button onClick={() => setValues(defaults)}>恢复默认</Button></footer>}
    </div>
  </dialog>;
}

/** 编辑前下载完整素材；加载完才建立草稿，后续同步不覆盖用户正在输入的内容。 */
export function TeamEditor({ library, teamId, id, afterId, categoryId, groupId, startedAt, setEditorReady }: {
  library: Library; teamId: string; id: string; afterId: string; categoryId: string; groupId: string;
  startedAt?: number; setEditorReady?: (ready: boolean) => void;
}) {
  const { status } = useTeams();
  const [view, setView] = useState<TeamView | null>(null); const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const phase = useLoadingPhase(view || error ? '' : 'editor-' + attempt, attempt ? undefined : startedAt);
  const ready = !!view || !!error || phase !== 'waiting';
  useEffect(() => { if (ready) setEditorReady?.(true); }, [ready, setEditorReady]);
  useEffect(() => {
    let active = true;
    async function prepare() {
      if (id) await call('prepare_team_phrase', { id });
      if (!active) return;
      const next = await call<TeamView>('get_team_view', { teamId });
      if (!next.team.editable) throw new Error('没有该共享话术的编辑权限。');
      if (id && !next.phrases.some(p => p.id === id)) throw new Error('话术版本已变化，请回到列表重新选择。');
      if (active) setView(next);
    }
    void prepare().catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [teamId, id, attempt]);
  if (!view) return <TeamEditorLoading id={id} phase={phase} error={error} retry={() => { setError(''); setAttempt(value => value + 1); }} />;
  const current = status.teams.find(t => t.teamId === teamId);
  const editable = !!current?.editable && !status.offline && current.lifecycleVersion === view.team.lifecycleVersion;
  return <><Editor library={{ ...library, categories: view.categories, phrases: view.phrases }} team={{ ...view.team, editable }} id={id} afterId={afterId} categoryId={categoryId} groupId={groupId} />{!editable && <div className="review-toast" role="status">该库已离线、权限或状态已变化，草稿保留，当前无法保存。</div>}</>;
}

export { FileEditor } from './FileAssociation';
