import { displayText } from './variables';

// 与 Rust CompactPhrase 对应，仅用于列表展示。预览、编辑和投递仍按修订读取原文。
export type CompactPhrase = [string, string, string | null, string, string, string, string, number, number, Block[], number, boolean | null];
export function expandPhrase(row: CompactPhrase, libraryId: string): Phrase {
  const [id, rootId, groupId, title, color, background, shortcut, position, count, blocks, revision, ready] = row;
  const segments = Array.from({ length: count }, (_, i) => ({ blocks: i ? [] : blocks }));
  return { id, rootId, groupId, title, color, background, shortcut, position, segments, ready: ready ?? undefined,
    contentRef: { source: 'private', libraryId, id, revision } };
}

export type Block = { kind: 'text'; text: string } | { kind: 'image' | 'file'; path: string; name: string; companyAssetId?: string; companySessionEpoch?: number };
export interface Segment { blocks: Block[] }
export type ContentRef = { source: 'team'; teamId: string; id: string; revision: number; lifecycleVersion: number } | { source: 'private'; libraryId: string; id: string; revision: number; teamId?: never; lifecycleVersion?: never } | { source: 'member'; grantId: string; grantVersion: number; subscriptionVersion: number; generation: string; id: string; revision: number; teamId?: never; lifecycleVersion?: never };
export const contentKey = (p: Phrase) => p.contentRef?.source === 'private' ? `private:${p.contentRef.libraryId}:phrase:${p.contentRef.id}:${p.contentRef.revision}` : p.id;
export interface Phrase { id: string; rootId: string; groupId: string | null; title: string; color: string; background: string; shortcut: string; position: number; segments: Segment[]; contentRef?: ContentRef; ready?: boolean }
export interface Category { id: string; name: string; kind: 'phrase' | 'file'; parentId: string | null; position: number; background: string; readOnly?: boolean; sourceLabel?: string }
/** 选择器按同级列表顺序区分重名分类；显示序号不写入名称，操作仍提交独立 ID。 */
export function categoryLabel(category: Category, categories: Category[]) {
  const matches = categories.filter(c => c.kind === category.kind && c.parentId === category.parentId && c.name.toLowerCase() === category.name.toLowerCase());
  return matches.length > 1 ? `${category.name}（同名 ${matches.findIndex(c => c.id === category.id) + 1}）` : category.name;
}
export interface LinkedFile { id: string; categoryId: string; path: string; name: string; position: number; missing: boolean; cloud?: { server: string; userId: string; assetId: string } | null; customName?: boolean; canRename?: boolean; sourceName?: string; status?: string }
export interface CommonPhrase { id: string; text: string; position: number }
export interface RecycleItem { id: string; kind: 'phrase' | 'primary-category' | 'secondary-category'; label: string; location: string; deletedAt: number; phraseCount: number }
export interface RecycleRecord extends Omit<RecycleItem, 'phraseCount'> { categories: Category[]; phrases: Phrase[] }
export type Appearance = 'light' | 'dark' | 'system';
export type MainTab = 'personal' | 'file' | 'shared';
export function showDoubleLine(settings: Pick<Settings, 'doubleLinePhrases' | 'showTitle' | 'showPreview'>) {
  return !!settings.doubleLinePhrases && settings.showTitle && settings.showPreview;
}

export interface Settings {
  doubleLinePhrases?: boolean;
  customDockHeight?: boolean;
  categoryLayout?: 'auto' | 'oneRow' | 'twoRows' | 'left' | 'right';
  categorySidebarWidth?: number;
  mainTabOrder?: MainTab[]; appearance?: Appearance; draftPolicy?: 'append' | 'insert' | 'stop'; startup: boolean; tray: boolean; showFloatingOnMinimize: boolean; enter: 'enter' | 'ctrl-enter'; interval: number; exitSearch: boolean; autoHide: boolean; hideDelay: number; edgeAutoHide: boolean; edgeRevealDelay: 0 | 500 | 1000; showNumbers: boolean; showPreview: boolean; showTitle: boolean; showSearch: boolean; showCommon: boolean; dockCommon: boolean; fontSize: number; expand: boolean; dock: boolean; dockWecom?: boolean; dockDingTalk?: boolean; dockSide: 'left' | 'right'; searchMode: 'fuzzy' | 'exact'; searchHotkey: string; quickSearchHotkey: string; windowHotkey: string; commonHotkey: string; customHotkeys: boolean; sequenceHotkeys: boolean; sequenceDirectSend: boolean; sequenceBindings: string[]; globalPhraseHotkeys: boolean; pinned: boolean; categoryHeight: number; phraseDoubleClick: 'insert' | 'send'; commonSingleClick: 'select' | 'insert' | 'send'; freeResize: boolean; rememberDock: boolean; windowsTheme?: boolean; mainBlur?: number; theme: 'default' | 'green' | 'blue' | 'black' | 'pink' | 'lavender' | 'orange'; titleColor: string; phraseCategoryColor: string; autoGroupColor?: boolean; groupColorMode?: 'light' | 'soft' | 'vivid' | 'mixed'; autoPhraseBackground?: boolean; fileCategoryColor: string; filesFirst: boolean; teamsFirst: boolean; fileCategoryHeight: number; commonHeight: number; dockCommonRows: number }
export type PhraseColor = Pick<Phrase, 'id' | 'rootId' | 'groupId' | 'background' | 'position'>;
export interface Library { categoryColorSources?: Record<string, 'legacy' | 'auto' | 'default'>; phraseColors?: PhraseColor[]; deletionIds?: string[]; settingsRevision?: number; categories: Category[]; phrases: Phrase[]; files: LinkedFile[]; commonPhrases: CommonPhrase[]; settings: Settings; dataDir: string; libraryId?: string; privateRevisions?: Record<string, number>; privateReady?: Record<string, boolean>; ownerLabel?: string }
export interface CloudSearchHit { kind: 'knowledge' | 'command'; id: string; teamId: string; title: string; source: string }
export interface SearchHit { previewSource?: string; matched?: string; snippet?: string; id: string; kind: 'phrase' | 'file'; phrase: Phrase | null; file: LinkedFile | null; sourceLabel?: string; teamId?: string; privateKey?: string }
export type TeamRole = 'member' | 'editor' | 'manager';
export const teamRoleLabel = (role: TeamRole) => role === 'manager' ? '库管理员' : role === 'editor' ? '编辑者' : '查看者';
export interface CompanyFilePermissions { canUpload: boolean; canRecycle: boolean; canRestore: boolean; version: number; uploadVersion: number }
export interface CloudCommandPermissions { canUse: boolean; canManage: boolean; version: number }
export interface CloudCommandSummary { id: string; name: string; category: string; description: string; revision: number; updatedAt: number; maintainedBy: string; maintainerName: string; deletedAt: number | null }
export interface CloudCommand extends CloudCommandSummary { body: string }
export interface CloudCommandsView { commands: CloudCommandSummary[]; total: number; categories: string[] }
export interface CloudCommandDraft { name: string; category: string; description: string; body: string; expectedRevision: number | null }
export interface TeamUser { id: string; username: string; admin: boolean; disabled: boolean; mustChangePassword: boolean; displayName: string; contact: string; canCreateTeams: boolean; companyFilePermissions?: CompanyFilePermissions; cloudCommandPermissions?: CloudCommandPermissions; memberships?: { teamId: string; name: string; role: TeamRole }[] }
export interface TeamInfo { teamId: string; name: string; version: number; editable: boolean; role: TeamRole; membershipVersion: number; lifecycleVersion: number; memberCount?: number }
export interface TeamStatus { backupServer?: string | null; connectedServer?: string | null; sessionEpoch?: number; server: string; username: string; user: TeamUser | null; teams: TeamInfo[]; teamContentVersions?: Record<string, number>; teamSyncTimes?: Record<string, number>; offline: boolean; privateSync?: boolean; memberPhraseSync?: boolean; companyFiles?: boolean; companyFilePermissions?: boolean; cloudCommands?: boolean }
export interface MemberSubscription { grantId: string | null; version: number }
export interface MemberGrant { id: string; owner: TeamMemberIdentity; enabled: boolean; mode: 'all' | 'selected'; rootIds: string[]; roots: Category[]; version: number }
export interface MemberSources { grantIds: string[]; hiddenIds: string[]; expectedVersion: number }
export interface MemberOverview { sources?: MemberSources | null; sharing: MemberGrant | null; users: TeamMemberIdentity[]; offline?: boolean; available: MemberGrant[]; subscription: MemberSubscription; categories: Category[]; sourceReady: boolean }
export interface MemberView { categories: Category[]; phrases: Phrase[]; subscription: MemberSubscription; ownerLabel: string; state: string; message: string; lastSuccessfulSyncAt: number | null }
export interface CompanyFile { assetId: string; name: string; size: number; uploadedBy: string; uploaderName: string; uploaderUsername?: string; createdAt: number; deletedAt: number | null; deletedBy?: string | null; deleterUsername?: string; cached: boolean }
export interface CompanyUpload { id: string; name: string; size: number }
export interface CompanyView { version: number; files: CompanyFile[]; uploads: CompanyUpload[]; offline?: boolean }
export interface CompanyTransfer { sessionEpoch: number; assetId: string; name: string; direction: 'upload' | 'download'; automatic?: boolean; speed?: number; done: number; total: number; status: string; revision: number; message?: string }
export interface TeamView { team: TeamInfo; categories: Category[]; phrases: Phrase[]; offline: boolean }
export interface TeamMembership { userId: string; teamId: string; role: TeamRole }
export interface TeamMemberIdentity { userId: string; username: string; displayName: string; disabled: boolean }
export interface TeamMember extends TeamMembership, TeamMemberIdentity {}
export interface TeamMembers { membershipVersion: number; lifecycleVersion: number; memberCount: number; phraseCount: number; members: TeamMember[] }
export interface DeletedTeam { teamId: string; name: string; lifecycleVersion: number; deletedAt: number; deletedBy: string; memberCount: number; phraseCount: number }
export interface TeamAssetCleanup { teamId: string; name: string; pendingAssets: number }
export interface TeamRecycle { id: string; teamId: string; label: string; deletedAt: number; categories: Category[]; phrases: { title: string; segments: { blocks: ({ kind: 'text'; text: string } | { kind: 'image' | 'file'; assetId: string; name: string })[] }[] }[] }
export interface TargetContext { hwnd: number; focus: number; pid: number; clipboardSequence?: number; inputEpoch?: number }
export interface ShortcutCandidates { sessionId: string; layoutKey: string; maxWidth: number; maxHeight: number; shortcut: string; phrases: Phrase[]; selectedIndex: number; target: TargetContext }
export interface DeliveryReport {
  status: 'submitted' | 'interrupted' | 'failed'; mode?: 'insert' | 'send';
  totalSegments?: number; touchedSegments?: number; interruptedSegment?: number | null;
  completedSegments: number; completedBlocks: number; insertedBreaks?: number;
  lastStep?: 'none' | 'paste' | 'sendKey' | 'fileConfirm' | 'inputChangedOrUncertain';
  error: string | null; noticeStored?: boolean; noticeId?: number;
}
export function deliverySummary(message: string, status: 'failed' | 'interrupted') {
  if (status === 'interrupted' && message === '操作已停止') return '已中断，请核对聊天窗口';
  const first = message.split(/[。；\n]/)[0];
  if (/已提交 .*段/.test(first)) return first;
  if (/发送结果待核对/.test(first)) return '请核对消息是否已发送';
  if (/已提交粘贴，请检查输入框|已粘贴，请检查输入框|未能确认文字已粘贴|无法确认话术已粘贴|粘贴按键结果待核对/.test(first)) return '请检查输入框内容';
  if (/未能识别聊天输入框|请完整显示企微聊天窗口|请点击聊天输入框后重试/.test(first)) return first;
  if (/会话已切换/.test(first)) return '会话已切换，已停止发送';
  if (/剪贴板已更新|剪贴板已变化/.test(first)) return '剪贴板已变化，发送已停止';
  if (/目标窗口已失效|请先聚焦目标|目标上下文已变化/.test(first)) return '请选择聊天窗口';
  if (/光标|输入焦点|输入位置|目标焦点/.test(first)) return status === 'interrupted' ? '请检查输入框内容' : '请点击聊天输入框后重试';
  return message.includes('；') || message.includes('\n') ? first : message;
}
export function deliverySuccess(report: DeliveryReport, requested: 'insert' | 'send') {
  if ((report.mode ?? requested) === 'insert') return '已提交插入';
  return '已提交发送 ' + report.completedSegments + ' 段';
}
export interface ImportPreview { id: string; kind: 'excel' | 'backup'; filename: string; categories: number; phrases: number; commonPhrases: number; files: number; images: number; recycled: number; rows: { category: string; title: string; text: string }[]; notes: string[] }
export const textOf = (phrase: Phrase) => phrase.segments.map(s => s.blocks.filter((b): b is Extract<Block, { kind: 'text' }> => b.kind === 'text').map(b => displayText(b.text)).join('')).join('\n');
export const labelOf = (phrase: Phrase) => phrase.title || textOf(phrase).trim().slice(0, 35) || phrase.segments.flatMap(s => s.blocks).filter(b => b.kind !== 'text').map(b => `${b.kind === 'image' ? '图片' : '文件'}：${b.name}`).join(' · ') || '附件话术';
export const localDate = () => new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

/** 使用系统时区显示完整时间；旧库没有成功记录时不推断时间。 */
export function syncTime(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return '暂无成功同步记录';
  const date = new Date(value), pad = (n: number) => String(n).padStart(2, '0');
  if (Number.isNaN(date.getTime())) return '暂无成功同步记录';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 搜索身份不包含修订号，刷新后保留选中；执行仍使用带修订的内容引用。 */
export function searchHitKey(hit: SearchHit | CloudSearchHit) {
  if (!('phrase' in hit)) return JSON.stringify([hit.kind, hit.teamId, hit.id]);
  const ref = hit.phrase?.contentRef;
  return JSON.stringify([hit.kind, ref?.source || (hit.teamId ? 'team' : hit.kind === 'file' ? 'file' : 'private'), ref?.source === 'private' ? ref.libraryId : ref?.source === 'team' ? ref.teamId : ref?.source === 'member' ? ref.grantId : hit.teamId || '', ref?.id || hit.id]);
}
export const searchDeliveryKey = (hit: SearchHit) => hit.privateKey || (hit.phrase ? contentKey(hit.phrase) : hit.id);
