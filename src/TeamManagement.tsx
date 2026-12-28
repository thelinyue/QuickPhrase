import { DataSkeleton, LoadingError } from './Loading';
import { useEffect, useRef, useState } from 'react';
import { emitTo, listen } from '@tauri-apps/api/event';
import { confirm, save } from '@tauri-apps/plugin-dialog';
import { call, openWindow, useTeams } from './api';
import { Button, IconButton, FormDialog, Titlebar, type DialogSpec } from './ui';
import { AccountNotice, PasswordDialog, PasswordField } from './AccountControls';
import { UserAccountCard, type AccountEdit } from './UserAccountCard';
import { RegistrationControl } from './RegistrationControl';
import { useNotices } from './notices';
import { useCloseGuard } from './close';
import { syncTime, teamRoleLabel, type DeletedTeam, type TeamAssetCleanup, type TeamInfo, type TeamMember, type TeamMemberIdentity, type TeamMembers, type TeamRole, type TeamUser } from './types';

function positionTeamActions(details: HTMLDetailsElement | null) {
  if (!details?.open) return;
  const menu = details.querySelector<HTMLElement>('.context-menu');
  if (!menu) return;
  const rect = details.getBoundingClientRect();
  const viewport = details.closest('.management-content')?.getBoundingClientRect();
  if (viewport && (rect.bottom <= viewport.top || rect.top >= viewport.bottom)) {
    details.open = false;
    return;
  }
  menu.style.left = Math.max(4, rect.right - menu.offsetWidth) + 'px';
  menu.style.top = (rect.bottom + menu.offsetHeight + 4 <= innerHeight ? rect.bottom + 2 : rect.top - menu.offsetHeight - 2) + 'px';
}

type Page = 'list' | 'members' | 'deleted';

/** 管理窗口只维护表单草稿，服务端负责授权和事务；账号切换后旧人员响应与表单全部失效。 */
export function TeamManagementWindow({ mode, tab = '', teamId: initialTeam = '' }: { mode?: 'users' | 'teams'; tab?: string; teamId?: string }) {
  const { status, version, loaded: statusReady } = useTeams(); const user = status.user;
  const available = !!user && !user.mustChangePassword && !status.offline;
  useEffect(() => {
    const reposition = () => positionTeamActions(document.querySelector('.team-more[open]'));
    window.addEventListener('resize', reposition);
    return () => window.removeEventListener('resize', reposition);
  }, []);
  const usersPage = mode === 'users' || (!mode && tab === 'users');
  const [page, setPage] = useState<Page>(tab === 'deleted' ? 'deleted' : initialTeam ? 'members' : 'list');
  const [teamId, setTeamId] = useState(initialTeam); const team = status.teams.find(t => t.teamId === teamId);
  const manageable = !!team && (user?.admin || team.role === 'manager');
  const [users, setUsers] = useState<TeamUser[]>([]); const [deleted, setDeleted] = useState<DeletedTeam[] | null>(null); const [cleanup, setCleanup] = useState<TeamAssetCleanup[]>([]);
  const [base, setBase] = useState<TeamMembers | null>(null);
  const [pendingMembers, setPendingMembers] = useState<TeamMember[]>();
  const memberRead = useRef(0);
  const [busy, setBusy] = useState(false); const busyRef = useRef(false); const [password, setPassword] = useState(false);
  const notices = useNotices();
  const setMessage = (text: string, error = false) => { if (!text) notices.clear(); else notices.show(text, error ? 'error' : 'success'); }; const [dialog, setDialog] = useState<DialogSpec | null>(null);
  const [revision, setRevision] = useState(0); const [query, setQuery] = useState(''); const [filter, setFilter] = useState('all'); const [offset, setOffset] = useState(0);
  const [groupFilter, setGroupFilter] = useState('managed'); const [more, setMore] = useState(false); const [usersReady, setUsersReady] = useState(false);
  const [directoryError, setDirectoryError] = useState('');
  const [membersError, setMembersError] = useState('');
  const [edit, setEdit] = useState<AccountEdit | null>(null); const editRef = useRef(edit); editRef.current = edit;
  const [membershipUser, setMembershipUser] = useState(''); const editTrigger = useRef<HTMLElement | null>(null);
  const discarding = useRef(false);
  const navigationRef = useRef<(tab: string, id: string) => Promise<void>>(async () => {});
  const account = `${status.server}:${user?.id || ''}:${status.sessionEpoch ?? ''}`; const accountRef = useRef(account); accountRef.current = account;
  const statusRef = useRef(status); statusRef.current = status;
  const dialogAllowed = useRef<() => boolean>(() => true); const moreRef = useRef<HTMLDivElement>(null);
  const lastAccount = useRef('');
  const pendingCreate = useRef(tab === 'create' && !usersPage);
  const online = () => !!statusRef.current.user && !statusRef.current.user.mustChangePassword && !statusRef.current.offline;
  const mayManage = (selected: TeamInfo) => statusRef.current.teams.some(t => t.teamId === selected.teamId && t.lifecycleVersion === selected.lifecycleVersion && (statusRef.current.user?.admin || t.role === 'manager'));
  function finishEdit(focus = true) {
    editRef.current = null; setEdit(null);
    if (focus) requestAnimationFrame(() => { editTrigger.current?.querySelector<HTMLButtonElement>('.user-edit-value')?.focus(); });
  }
  // 行内草稿只在明确保存时提交；导航先确认放弃，确认返回后再次核对账号和权限。
  async function accountNavigate(action: () => void) {
    if (busyRef.current || discarding.current) return;
    const scope = account; const current = editRef.current;
    if (current && current.value !== current.original) {
      discarding.current = true;
      let accepted = false;
      try { accepted = await confirm('放弃未保存的账号资料修改？', { title: '未保存的账号资料', kind: 'warning' }); }
      finally { discarding.current = false; }
      if (!accepted) return;
    }
    if (accountRef.current !== scope || !online() || !statusRef.current.user?.admin) return;
    finishEdit(false); setMembershipUser(''); setMore(false); action();
  }
  useCloseGuard({ busy: () => busyRef.current || discarding.current, dirty: () => !!(editRef.current && editRef.current.value !== editRef.current.original), beforeClose: async () => {
    finishEdit(false); return true;
  } });
  async function saveInline() {
    const current = editRef.current;
    if (!current || busyRef.current || discarding.current) return;
    if (current.value === current.original) { finishEdit(); return; }
    const person = users.find(u => u.id === current.userId);
    if (!person || !online() || !user?.admin) return;
    const scope = account;
    await run(async () => {
      // 现有接口支持字段级更新，只提交正在编辑的字段，避免覆盖其他管理员刚修改的资料。
      const request = { [current.field]: current.value };
      await submit('update-user', request, '', person.id);
      if (accountRef.current !== scope || !online() || !statusRef.current.user?.admin || editRef.current !== current) return;
      setUsers(previous => previous.map(u => u.id === person.id ? { ...u, [current.field]: current.value } : u));
      finishEdit(); setMessage('账号资料已更新');
    });
  }
  function navigate(next: Page, id = teamId) {
    if (busyRef.current || (next === page && id === teamId)) return;
    setBase(null); setDialog(null); setPage(next); setTeamId(id); setQuery(''); setOffset(0);
  }
  navigationRef.current = async (tab, id) => {
    navigate(tab === 'deleted' ? 'deleted' : id ? 'members' : 'list', id);
    if (tab === 'create' && !busyRef.current && online() && (statusRef.current.user?.admin || statusRef.current.user?.canCreateTeams)) createOrRename();
  };
  useEffect(() => {
    let disposed = false; const stops: (() => void)[] = [];
    void listen<{ tab: string; teamId: string }>('team-management-navigation', e => void navigationRef.current(e.payload.tab, e.payload.teamId)).then(fn => { if (disposed) fn(); else stops.push(fn); });
    return () => { disposed = true; stops.forEach(fn => fn()); };
  }, []);
  useEffect(() => {
    // 首次授权到达后才使用入口共享话术；切号或退出后不能恢复上个账号的入口上下文。
    const first = !lastAccount.current && !!user;
    setUsers([]); setDeleted(null); setCleanup([]); setBase(null); setPendingMembers(undefined); setDialog(null); setPage(first && initialTeam ? 'members' : first && tab === 'deleted' ? 'deleted' : 'list'); setTeamId(first ? initialTeam : ''); if (user) lastAccount.current = account; setUsersReady(false); setPassword(false); setMore(false); setMessage(''); setQuery(''); setOffset(0);
  }, [account]);
  useEffect(() => { finishEdit(false); setMembershipUser(''); setMore(false); }, [account, available, user?.admin]);
  useEffect(() => { if (!user?.admin && page === 'deleted') setPage('list'); }, [user?.admin, page]);
  useEffect(() => {
    if (user && page === 'members' && (!team || !manageable)) { setTeamId(''); setPage('list'); setDialog(null); setBase(null); setPendingMembers(undefined); }
  }, [status.teams, teamId, page, manageable, team, user]);
  useEffect(() => {
    setBase(null); setPendingMembers(undefined); setDialog(null);
  }, [teamId, team?.lifecycleVersion]);
  useEffect(() => { if (dialog && (!online() || !dialogAllowed.current())) setDialog(null); }, [status, dialog]);
  useEffect(() => {
    if (!more) return;
    const close = (event: PointerEvent) => { if (!moreRef.current?.contains(event.target as Node)) setMore(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setMore(false); moreRef.current?.querySelector('button')?.focus(); } };
    moreRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape); };
  }, [more]);
  useEffect(() => {
    setDirectoryError('');
    if (!available || !user?.admin) {
      setUsers([]); setUsersReady(false); setDeleted(null); setCleanup([]);
      if (!available) setDialog(null);
      return;
    }
    let active = true;
    // 成员表和添加成员所需的账号目录并行读取，分别就绪，避免慢目录阻塞已有成员。
    if (usersPage || page === 'members') {
      void call<TeamUser[]>('team_admin', { action: 'users' }).then(value => {
        if (active) { setUsers(value); setUsersReady(true); }
      }).catch(e => { if (active) setDirectoryError(String(e)); });
    } else if (page === 'deleted') {
      void Promise.all([
        call<DeletedTeam[]>('team_admin', { action: 'deleted-teams' }),
        call<TeamAssetCleanup[]>('team_admin', { action: 'asset-cleanup' }),
      ]).then(([items, pending]) => {
        if (active) { setDeleted(items); setCleanup(pending); }
      }).catch(e => { if (active) setDirectoryError(String(e)); });
    }
    return () => { active = false; };
  }, [account, user?.admin, available, page, usersPage, revision, version]);
  async function readMembers() {
    const request = ++memberRead.current;
    setMembersError('');
    try {
      const value = await call<TeamMembers>('team_admin', { action: 'members', teamId, sessionEpoch: status.sessionEpoch });
      if (request === memberRead.current) setBase(value);
    } catch (e) {
      if (request === memberRead.current) { setBase(null); setMembersError(String(e)); }
    }
  }
  useEffect(() => {
    if (usersPage || page !== 'members' || !available || !manageable || !team) {
      setBase(null); setPendingMembers(undefined); return;
    }
    void readMembers();
    return () => { ++memberRead.current; };
  }, [account, available, page, usersPage, teamId, manageable, team?.membershipVersion, team?.lifecycleVersion, revision]);
  async function submit<T>(action: string, request?: unknown, targetTeam = teamId, id?: string): Promise<T> {
    const scope = account;
    if (accountRef.current !== scope || !online()) throw new Error('账号或连接已变化，请重新操作。');
    const result = await call<T>('team_admin', { action, teamId: targetTeam || undefined, id, request });
    if (accountRef.current !== scope) throw new Error('账号已变化，请重新操作。');
    setRevision(v => v + 1); return result;
  }
  async function run(work: () => Promise<void>) {
    if (busyRef.current || !available) return; busyRef.current = true; setBusy(true);
    const scope = account;
    try { await work(); } catch (e) { if (accountRef.current === scope) setMessage(String(e), true); } finally { busyRef.current = false; setBusy(false); }
  }
  function profile(person?: TeamUser) {
    showDialog({ title: person ? `修改资料 · ${person.username}` : '新建账号', submit: person ? '保存' : '创建', className: 'account-dialog', fields: <>
      <label>用户名<input name="username" required maxLength={64} defaultValue={person?.username || ''} autoFocus /></label>
      <label>昵称<span className="optional">（可选）</span><input name="displayName" maxLength={50} defaultValue={person?.displayName || ''} /></label>
      <label>联系方式<span className="optional">（可选）</span><input name="contact" maxLength={100} defaultValue={person?.contact || ''} /></label>
      {!person && <><PasswordField label="初始密码" name="password" generate /><p>首次登录需改密；创建共享话术权限默认关闭。</p></>}
    </>, onSubmit: async f => {
      const request = { username: String(f.get('username')), displayName: String(f.get('displayName')), contact: String(f.get('contact')), ...(!person ? { password: String(f.get('password')) } : {}) };
      await submit(person ? 'update-user' : 'create-user', request, '', person?.id);
      setMessage(person ? '账号资料已更新' : '账号已创建');
    } }, () => !!statusRef.current.user?.admin);
  }
  function resetPassword(person: TeamUser) {
    showDialog({ title: `重置密码 · ${person.username}`, submit: '重置', className: 'account-dialog', fields: <><p>重置后需重新登录并改密。</p><PasswordField label="新初始密码" name="password" autoFocus generate /></>, onSubmit: async f => { await submit('update-user', { password: String(f.get('password')) }, '', person.id); setMessage('初始密码已重置'); } }, () => !!statusRef.current.user?.admin);
  }
  function createOrRename(rename = false, selected = team) {
    showDialog({ title: rename ? '重命名共享话术' : '新建共享话术', submit: rename ? '保存' : '创建', className: 'account-dialog', fields: <><label>共享话术名称<input name="name" maxLength={40} required defaultValue={rename ? selected?.name : ''} autoFocus /></label>{!rename && !user?.admin && <p>创建后你是管理员。</p>}</>, onSubmit: async f => {
      const id = await submit<string>(rename ? 'update-team' : 'create-team', { name: String(f.get('name')), ...(rename ? { expectedLifecycleVersion: selected?.lifecycleVersion } : {}) }, rename ? selected?.teamId : '');
      if (!rename) { setPage('members'); setTeamId(id); setQuery(''); setOffset(0); await emitTo('main', 'team-scope-navigation', { teamId: id }); }
      setMessage(rename ? '共享话术名称已更新' : '共享话术已创建');
    } }, () => rename ? !!selected && mayManage(selected) : !!(statusRef.current.user?.admin || statusRef.current.user?.canCreateTeams));
  }
  useEffect(() => {
    if (!pendingCreate.current || !available) return;
    pendingCreate.current = false;
    if (user?.admin || user?.canCreateTeams) createOrRename();
  }, [account, available]);
  // 服务端按完整名单和版本写入。每次只修改一处，成功和冲突都重新读取，避免拿筛选结果覆盖其他成员。
  async function saveMembers(members: TeamMember[]) {
    if (!team || !base) return;
    const valid = () => accountRef.current === account && online() && mayManage(team);
    if (!valid()) throw new Error('账号或权限已变化，请重新操作。');
    setPendingMembers(members);
    try {
      await call('team_admin', { action: 'set-members', teamId, sessionEpoch: status.sessionEpoch, request: {
        expectedMembershipVersion: base.membershipVersion, expectedLifecycleVersion: base.lifecycleVersion,
        members: members.map(({ userId, teamId, role }) => ({ userId, teamId, role })),
      } });
    } catch (error) {
      if (valid()) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message.replace('请刷新后比较；当前草稿已保留', '请核对最新名单后重试'));
      }
    } finally {
      if (valid()) await readMembers();
      setPendingMembers(undefined);
    }
  }
  function changeMember(member: TeamMember, role?: TeamRole) {
    if (!base || !team || role === member.role) return;
    void run(async () => {
      if (!role && !await confirm('将「' + member.username + '」移出「' + team.name + '」？', { title: '移出成员', kind: 'warning' })) return;
      await saveMembers(role ? base.members.map(m => m.userId === member.userId ? { ...m, role } : m)
        : base.members.filter(m => m.userId !== member.userId));
    });
  }
  function transfer() {
    if (!team || !base) return;
    const candidates = base.members.filter(m => !m.disabled && m.role !== 'manager');
    if (!candidates.length) { setMessage('请先添加一名在用成员', true); return; }
    showDialog({ title: `移交管理员 · ${team.name}`, submit: '确认移交', className: 'account-dialog', fields: <><label>接收人<select name="target" required>{candidates.map(m => <option key={m.userId} value={m.userId}>{m.username}{m.displayName ? ` · ${m.displayName}` : ''}</option>)}</select></label><p>移交后，你将成为查看者。</p></>, onSubmit: async f => {
      const target = candidates.find(m => m.userId === f.get('target'));
      if (!target) throw new Error('请选择有效接收人。');
      await submit('transfer-manager', { targetUserId: target.userId, expectedMembershipVersion: base.membershipVersion, expectedLifecycleVersion: base.lifecycleVersion }); setMessage('已移交，你现在是查看者');
    } }, () => mayManage(team));
  }
  async function leave(selected: TeamInfo) {
    if (!await confirm(`退出「${selected.name}」？将清理本库缓存，再次加入需管理员添加。`, { title: '退出共享话术', kind: 'warning' })) return;
    await submit('leave-team', { expectedMembershipVersion: selected.membershipVersion, expectedLifecycleVersion: selected.lifecycleVersion }, selected.teamId); setMessage('已退出共享话术');
  }
  async function deleteTeam(selected: TeamInfo) {
    const counts = await call<TeamMembers>('team_admin', { action: 'members', teamId: selected.teamId });
    if (accountRef.current !== account || !online() || !mayManage(selected)) return;
    if (!await confirm(`将「${selected.name}」移入已删除共享话术？\n成员 ${counts.memberCount} 人，话术 ${counts.phraseCount} 条（含回收记录）。仅服务管理员可恢复。`, { title: '删除整组共享话术', kind: 'warning' })) return;
    await submit('delete-team', { expectedLifecycleVersion: counts.lifecycleVersion }, selected.teamId); setMessage('整组共享话术已删除，可由服务管理员恢复');
  }
  function purge(item: DeletedTeam) {
    showDialog({ title: '永久删除整组共享话术', hasDraft: false, submit: '永久删除', className: 'account-dialog', danger: true, fields: <><p>将永久删除「{item.name}」及其成员关系、全部话术和素材，不能还原。</p><label>输入完整共享话术名称<input name="confirmName" required autoComplete="off" autoFocus /></label></>, onSubmit: async f => {
      const result = await submit<TeamAssetCleanup>('purge-team', { expectedLifecycleVersion: item.lifecycleVersion, confirmName: String(f.get('confirmName')) }, item.teamId);
      setMessage(result.pendingAssets ? `已永久删除，${result.pendingAssets} 个素材待清理` : '共享话术及受控素材已永久删除');
    } }, () => !!statusRef.current.user?.admin);
  }
  // 提交期间同时锁住父窗口导航，避免另一入口复用窗口时把表单草稿换到其他共享话术。
  function showDialog(spec: DialogSpec, allowed: () => boolean = () => true) {
    const scope = account;
    dialogAllowed.current = allowed;
    setDialog({ ...spec, onSubmit: async form => {
      if (!online() || !allowed() || accountRef.current !== scope) throw new Error('账号或权限已变化，请重新操作。');
      if (busyRef.current) return;
      busyRef.current = true; setBusy(true);
      try { await spec.onSubmit(form); } finally { busyRef.current = false; setBusy(false); }
    } });
  }
  function addMember() {
    if (!base || !team) return;
    showDialog({ title: '添加成员', submit: '添加', className: 'account-dialog', fields: user?.admin ? <label>用户名<select name="user" required defaultValue=""><option value="" disabled>选择已有用户名</option>{users.filter(u => !u.admin && !u.disabled && !base.members.some(m => m.userId === u.id)).map(u => <option key={u.id} value={u.id}>{u.username}{u.displayName ? ` · ${u.displayName}` : ''}</option>)}</select></label> : <label>用户名<input name="username" placeholder="输入完整用户名" maxLength={64} required autoFocus /></label>, onSubmit: async form => {
      const person = users.find(u => u.id === form.get('user'));
      const identity = user?.admin ? person && { userId: person.id, username: person.username, displayName: person.displayName, disabled: person.disabled } : await call<TeamMemberIdentity>('team_admin', { action: 'lookup-member', teamId, request: { username: String(form.get('username')).trim() } });
      if (!identity || identity.disabled) throw new Error('请选择已启用的用户名。');
      if (accountRef.current !== account || !online() || !mayManage(team)) throw new Error('账号或权限已变化，请重新操作。');
      if (base.members.some(m => m.userId === identity.userId)) throw new Error('该用户名已在本库。');
      await saveMembers([...base.members, { ...identity, teamId, role: 'member' }]);
    } }, () => mayManage(team));
  }
  async function backup() {
    setMore(false);
    const path = await save({ title: '保存共享数据备份', defaultPath: '闪语共享数据备份.zip', filters: [{ name: '共享数据备份', extensions: ['zip'] }] });
    if (accountRef.current !== account || !online() || !statusRef.current.user?.admin) return;
    if (path) { await call('backup_team_server', { path }); setMessage('共享数据备份已保存'); }
  }
  const term = query.trim().toLowerCase();
  const hasManaged = status.teams.some(t => t.role === 'manager');
  const filteredUsers = users.filter(u => `${u.username} ${u.displayName} ${u.contact}`.toLowerCase().includes(term) && (filter === 'all' || (filter === 'disabled' ? u.disabled : !u.disabled)));
  const filteredTeams = status.teams.filter(t => t.name.toLowerCase().includes(term) && (user?.admin || !hasManaged || groupFilter === 'all' || t.role === 'manager'));
  const filteredMembers = (pendingMembers ?? base?.members ?? []).filter(m => `${m.username} ${m.displayName}`.toLowerCase().includes(term));
  const filteredDeleted = (deleted || []).filter(t => t.name.toLowerCase().includes(term));
  const count = usersPage ? filteredUsers.length : page === 'members' ? filteredMembers.length : page === 'deleted' ? filteredDeleted.length : filteredTeams.length;
  const lastPage = Math.max(0, Math.ceil(count / 20) - 1), currentPage = Math.min(offset, lastPage);
  const rows = <T,>(items: T[]) => items.slice(currentPage * 20, currentPage * 20 + 20);
  const waiting = usersPage ? !usersReady : page === 'members' ? !base : page === 'deleted' && !deleted;
  const readError = page === 'members' && !usersPage ? membersError || directoryError : directoryError;
  const loadingState = readError ? <LoadingError message={readError} retry={() => setRevision(v => v + 1)} />
    : waiting && <DataSkeleton key={account + page + teamId} kind={usersPage ? 'accounts' : 'members'}
        label={usersPage ? '正在读取账号…' : page === 'members' ? '正在读取成员…' : '正在读取已删除共享话术…'} />;
  const pagination = <div className="management-pagination"><span>{waiting ? '—' : <>共 {count} {page === 'members' ? '名成员' : '组共享话术'}</>}</span><Button disabled={currentPage === 0} onClick={() => setOffset(Math.max(0, currentPage - 1))}>上一页</Button><span>{currentPage + 1}／{lastPage + 1}</span><Button disabled={currentPage === lastPage} onClick={() => setOffset(currentPage + 1)}>下一页</Button></div>;
  const search = (label: string, placeholder: string) => <input type="search" aria-label={label} placeholder={placeholder} value={query} onChange={e => { setQuery(e.target.value); setOffset(0); }} />;
  const sameAccount = lastAccount.current === account;
  const blocked = !available || !sameAccount || (usersPage && !user?.admin);
  return <section className={`client-window team-management ${usersPage ? 'user-management' : 'group-management'}`}><Titlebar title={usersPage ? '账号管理' : '共享话术管理'} minimize /><div className="management-account"><span>{!statusReady ? '' : user ? `${user.admin ? '服务管理员' : '用户名'}：${user.username}` : '未登录'}</span>{usersPage && !blocked && usersReady && <span className="user-account-count">共 {count} 个账号</span>}<span title={status.server}>{status.offline ? '离线' : status.server}</span></div>
    {!statusReady || (user && !sameAccount) ? <div className="management-content"><DataSkeleton kind={usersPage ? 'accounts' : 'members'} label="正在读取账号…" /></div>
      : blocked ? <div className="management-content"><p className="management-notice">{!user ? '请先登录。' : user.mustChangePassword ? '请先修改初始密码。' : status.offline ? '离线，管理暂不可用。' : '账号管理仅服务管理员可用。'}</p></div> : <>
      {usersPage ? <><RegistrationControl key={account} version={version} sessionEpoch={status.sessionEpoch} /><div className="management-toolbar user-toolbar">
        <div className="user-search-controls"><input type="search" aria-label="搜索用户名" placeholder="搜索账号、昵称、联系方式" value={query} disabled={busy} onChange={e => { const value = e.target.value; void accountNavigate(() => { setQuery(value); setOffset(0); }); }} /><select aria-label="用户名状态筛选" value={filter} disabled={busy} onChange={e => { const value = e.target.value; void accountNavigate(() => { setFilter(value); setOffset(0); }); }}><option value="all">全部状态</option><option value="active">已启用</option><option value="disabled">已停用</option></select></div>
        <div className="user-toolbar-actions"><div className="user-pagination" aria-label="账号分页"><IconButton aria-label="上一页" title="上一页" disabled={busy || currentPage === 0} onClick={() => void accountNavigate(() => setOffset(currentPage - 1))}>‹</IconButton><span>{currentPage + 1}／{lastPage + 1}</span><IconButton aria-label="下一页" title="下一页" disabled={busy || currentPage === lastPage} onClick={() => void accountNavigate(() => setOffset(currentPage + 1))}>›</IconButton></div>
        <Button variant="primary" disabled={busy} onClick={() => void accountNavigate(() => profile())}>新建账号</Button><div className="management-more" ref={moreRef}><IconButton variant="secondary" className="user-toolbar-more" aria-label="更多" title="更多" aria-haspopup="menu" aria-expanded={more} disabled={busy} onClick={() => { setMembershipUser(''); setMore(value => !value); }}>···</IconButton>{more && <div role="menu" className="management-more-menu"><Button variant="ghost" role="menuitem" onClick={() => void run(backup)}>共享数据备份</Button><p>账号、共享话术、云文件及回收记录，不含个人内容。</p></div>}</div></div>
      </div><div className="management-content user-cards">{rows(filteredUsers).map(u => <UserAccountCard key={u.id} person={u} self={u.id === user?.id} busy={busy} edit={edit} expanded={membershipUser === u.id}
        beginEdit={(field, trigger) => { void accountNavigate(() => { editTrigger.current = trigger.parentElement; const next = { userId: u.id, field, original: u[field], value: u[field] }; editRef.current = next; setEdit(next); }); }}
        changeEdit={value => { const current = editRef.current; if (current) { const next = { ...current, value }; editRef.current = next; setEdit(next); } }} saveEdit={() => void saveInline()} cancelEdit={() => finishEdit()}
        profile={() => void accountNavigate(() => profile(u))} password={() => void accountNavigate(() => { if (u.id === user?.id) setPassword(true); else resetPassword(u); })}
        toggleEnabled={() => void run(async () => { if (u.disabled || await confirm(`停用用户名 ${u.username}？将终止其全部登录。`, { title: '停用用户名', kind: 'warning' })) { await submit('update-user', { disabled: !u.disabled }, '', u.id); setMessage('账号状态已更新'); } })}
        togglePermission={() => void run(async () => { await submit('update-user', { canCreateTeams: !u.canCreateTeams }, '', u.id); if (online() && statusRef.current.user?.admin) { setUsers(previous => previous.map(person => person.id === u.id ? { ...person, canCreateTeams: !u.canCreateTeams } : person)); setMessage(u.canCreateTeams ? '已取消创建共享话术权限' : '已授予创建共享话术权限'); } })}
        expand={open => { setMore(false); setMembershipUser(open ? u.id : ''); }} openTeam={id => void accountNavigate(() => { void (id ? openWindow('team-management', '', '', 'teams', '', '', id) : openWindow('team-management')).catch(e => setMessage(String(e), true)); })}
      />)}
        {loadingState}
        {!waiting && !readError && !filteredUsers.length && <p className="management-empty">没有匹配的用户名</p>}
      </div></> : page === 'list' ? <><div className="management-toolbar">{search('搜索共享话术', '搜索共享话术')}{!user?.admin && hasManaged && <select aria-label="共享话术范围" value={groupFilter} onChange={e => { setGroupFilter(e.target.value); setOffset(0); }}><option value="managed">可管理的共享话术</option><option value="all">全部已加入共享话术</option></select>}{(user?.admin || user?.canCreateTeams) && <Button variant="primary" disabled={busy} onClick={() => createOrRename()}>新建共享话术</Button>}{user?.admin && <Button disabled={busy} onClick={() => void navigate('deleted')}>已删除共享话术</Button>}</div><div className="management-content" onScroll={event => positionTeamActions(event.currentTarget.querySelector('details[open]'))}><table className="team-table management-groups"><thead><tr><th>共享话术名称</th><th>成员数</th><th>我的角色</th><th>操作</th></tr></thead><tbody>{rows(filteredTeams).map(t => <tr key={t.teamId}><td>{t.name}<small>{status.teamSyncTimes?.[t.teamId] == null ? '尚未同步' : '最近同步：' + syncTime(status.teamSyncTimes[t.teamId])}</small></td><td>{t.memberCount ?? '—'}</td><td>{user?.admin ? '服务管理员' : teamRoleLabel(t.role)}</td><td><div className="management-row-actions">{user?.admin || t.role === 'manager' ? <><Button variant="text" disabled={busy} onClick={() => void navigate('members', t.teamId)}>管理成员</Button><Button variant="text" disabled={busy} onClick={() => createOrRename(true, t)}>重命名</Button><details className="team-more" onToggle={event => positionTeamActions(event.currentTarget)} onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.stopPropagation();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}>
          <summary className="ui-disclosure" aria-label={`${t.name}的更多操作`}>更多</summary>
          <div className="context-menu category-context-menu">
            <Button variant="ghost" danger disabled={busy} onClick={event => {
              event.currentTarget.closest('details')?.removeAttribute('open');
              void run(() => deleteTeam(t));
            }}>删除整组共享话术</Button>
          </div>
        </details></> : <Button variant="text" disabled={busy} onClick={() => void run(() => leave(t))}>退出共享话术</Button>}</div></td></tr>)}</tbody></table>{!filteredTeams.length && <p className="management-empty">{term ? '没有匹配的共享话术' : '暂无共享话术'}</p>}</div>{pagination}</> : page === 'members' && team && manageable ? <><div className="management-toolbar"><Button disabled={busy} onClick={() => void navigate('list')}>返回</Button><strong className="management-current-team" title={team.name}>{team.name}</strong>{search('搜索成员', '搜索用户名、昵称')}<Button variant="primary" disabled={busy || !base || (!!user?.admin && !usersReady)} onClick={addMember}>添加成员</Button></div><div className="management-content">{!user?.admin && <div className="management-member-summary"><Button variant="text" disabled={busy || !base} onClick={transfer}>移交管理员</Button><Button variant="text" disabled title="请先移交管理员，再退出">退出共享话术</Button></div>}<table className="team-table management-members"><thead><tr><th>用户名</th><th>昵称</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows(filteredMembers).map(m => <tr key={m.userId}><td>{m.username}{m.userId === user?.id && <small>本人</small>}</td><td>{m.displayName || '—'}</td><td><select aria-label={`${m.username}的共享话术角色`} value={m.role} disabled={busy || (!user?.admin && m.role === 'manager')} onChange={e => changeMember(m, e.target.value as TeamRole)}><option value="member">查看者</option><option value="editor">编辑者</option>{(user?.admin || m.role === 'manager') && <option value="manager">库管理员</option>}</select></td><td>{m.disabled ? '已停用' : '已启用'}</td><td><Button variant="text" danger disabled={busy || (!user?.admin && m.role === 'manager')} onClick={() => changeMember(m)}>移出</Button></td></tr>)}</tbody></table>
      {loadingState}
      {base && !readError && !filteredMembers.length && <p className="management-empty">{term ? '没有匹配的成员' : '尚未分配成员'}</p>}</div>{pagination}</> : page === 'deleted' && user?.admin ? <><div className="management-toolbar"><Button disabled={busy} onClick={() => void navigate('list')}>返回</Button><strong>已删除共享话术</strong>{search('搜索已删除共享话术', '搜索共享话术')}<Button disabled={busy} onClick={() => setRevision(v => v + 1)}>刷新</Button></div><div className="management-content"><table className="team-table management-deleted"><thead><tr><th>共享话术</th><th>删除者／时间</th><th>成员／话术</th><th>操作</th></tr></thead><tbody>{rows(filteredDeleted).map(item => <tr key={item.teamId}><td>{item.name}</td><td>{item.deletedBy}<small>{new Date(item.deletedAt * 1000).toLocaleString()}</small></td><td>{item.memberCount} 人／{item.phraseCount} 条</td><td><div className="management-row-actions"><Button variant="text" disabled={busy} onClick={() => void run(async () => { if (await confirm(`恢复整组共享话术「${item.name}」及原成员角色？`, { title: '恢复整组共享话术' })) { await submit('restore-team', { expectedLifecycleVersion: item.lifecycleVersion }, item.teamId); setMessage('整组共享话术已恢复'); } })}>恢复整组共享话术</Button><Button variant="text" danger disabled={busy} onClick={() => purge(item)}>永久删除整组共享话术</Button></div></td></tr>)}</tbody></table>
      {loadingState}
      {!waiting && !readError && !filteredDeleted.length && <p className="management-empty">没有已删除共享话术</p>}{cleanup.length > 0 && <div className="management-conflict"><strong>素材待清理</strong>{cleanup.map(item => <p key={item.teamId}>{item.name} · {item.pendingAssets} 个素材，将自动重试。</p>)}</div>}</div>{pagination}</> : <div className="management-content" />}
    </>}<AccountNotice message={notices.current?.message || ''} error={notices.current?.kind !== 'success'} count={notices.count} clear={() => notices.current && notices.dismiss(notices.current.id)} />{dialog && sameAccount && available && (!usersPage || user?.admin) && <FormDialog spec={dialog} windowClose close={() => setDialog(null)} />}{password && sameAccount && available && user?.admin && <PasswordDialog windowClose close={() => setPassword(false)} changed={() => { if (accountRef.current === account) setMessage('密码已修改'); }} />}
  </section>;
}
