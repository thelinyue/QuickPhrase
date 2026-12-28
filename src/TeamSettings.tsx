import { useDefaultTeam } from './useDefaultTeam';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { call, openWindow, useTeams } from './api';
import { PrivateSyncSettings } from './PrivateSyncSettings';
import { MemberSyncSettings } from './MemberSyncSettings';
import { AccountNotice, PasswordDialog, PasswordField, isConnectionFailure } from './AccountControls';
import { Button, FormDialog } from './ui';
import { useNotices } from './notices';
import { useCloseGuard } from './close';

function backupOption(backup: string) {
  return backup.trim() ? { backupServer: backup.trim() } : {};
}

function Addresses({ primary, backup, onChange, autoFocus }: {
  primary: string; backup: string; onChange?: (primary: string, backup: string) => void; autoFocus?: boolean;
}) {
  const [draft, setDraft] = useState({ primary, backup });
  const { primary: server, backup: external } = onChange ? { primary, backup } : draft;
  const [result, setResult] = useState<{ primary: string; backup?: string }>();
  const [testing, setTesting] = useState(false);
  const revision = useRef(0);
  function change(next: string, other: string) {
    revision.current++;
    setDraft({ primary: next, backup: other }); setResult(undefined); setTesting(false);
    onChange?.(next, other);
  }
  async function test() {
    const request = ++revision.current;
    setTesting(true); setResult(undefined);
    try {
      const response = await call<{ primary: string; backup?: string }>('test_team_addresses', { server, backupServer: external });
      if (revision.current === request) setResult(response);
    } catch (error) {
      if (revision.current === request) setResult({ primary: String(error) });
    } finally { if (revision.current === request) setTesting(false); }
  }
  return <>
    <label>服务地址<input name="server" value={server} onChange={e => change(e.target.value, external)} placeholder="http://192.168.1.20:7823" autoFocus={autoFocus} required autoComplete="off" /></label>
    {result && <small role="status">{result.primary}</small>}
    <label>外网地址（选填）<input name="backupServer" value={external} onChange={e => change(server, e.target.value)} placeholder="https://cloud.example.com" autoComplete="off" /></label>
    {result?.backup && <small role="status">{result.backup}</small>}
    <div className="address-test"><small>首选地址不可达时自动使用外网 HTTPS。</small><Button size="compact" busy={testing} disabled={!server.trim()} onClick={() => void test()}>测试连接</Button></div>
  </>;
}

/** 账号页提供连接、本人同步和成员分享；管理及改密仍使用独立窗口或浮层。 */
export function TeamSettings() {
  const { status } = useTeams();
  const [ownConnectionError, setOwnConnectionError] = useState('');
  const [privateConnectionError, setPrivateConnectionError] = useState('');
  const [memberConnectionError, setMemberConnectionError] = useState('');
  const connectionError = ownConnectionError || privateConnectionError || memberConnectionError;
  const [connection, setConnection] = useState(false);
  const [syncPaused, setSyncPaused] = useState(false);
  const [backup, setBackup] = useState('');
  const [server, setServer] = useState(''); const [username, setUsername] = useState('');
  const [registration, setRegistration] = useState<{ server: string; backup: string; username: string; mode?: string } | null>(null);
  const loginForm = useRef<HTMLFormElement>(null);
  const connectionRef = useRef({ server, backup, account: '' });
  const defaultTeam = useDefaultTeam(status);
  const notices = useNotices(); const [password, setPassword] = useState(false);
  const [busy, setBusy] = useState(false); const busyRef = useRef(false);
  useCloseGuard({ busy: () => busyRef.current || defaultTeam.saving });
  const account = `${status.server}:${status.user?.id || ''}:${status.sessionEpoch ?? ''}`; const accountRef = useRef(account); accountRef.current = account;
  connectionRef.current = { server, backup, account };
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const manageable = !!status.user && !status.user.mustChangePassword && !status.offline;
  useEffect(() => { setBackup(status.backupServer || ''); if (status.server) setServer(status.server); if (status.username) setUsername(status.username); }, [status.server, status.username, status.backupServer]);
  useEffect(() => { setPassword(false); setConnection(false); setRegistration(null); notices.clear(); setOwnConnectionError(''); setPrivateConnectionError(''); setMemberConnectionError(''); }, [account]);
  useEffect(() => { if (status.user?.mustChangePassword && !status.offline) setPassword(true); }, [account, status.user?.mustChangePassword, status.offline]);
  async function run(work: () => Promise<unknown>) {
    if (busyRef.current) return; busyRef.current = true; setBusy(true);
    const owner = account;
    try { await work(); if (accountRef.current === owner) setOwnConnectionError(''); } catch (e) { if (accountRef.current === owner) { if (isConnectionFailure(String(e))) setOwnConnectionError(String(e)); else notices.error(String(e)); } } finally { busyRef.current = false; setBusy(false); }
  }
  async function login(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const form = e.currentTarget; const password = String(new FormData(form).get('password'));
    await run(async () => { await call('team_login', { server, username, password, ...backupOption(backup) }); form.reset(); });
  }
  async function beginRegistration() {
    if (busyRef.current || status.user) return;
    busyRef.current = true; setBusy(true);
    const target = connectionRef.current;
    const current = () => mounted.current && connectionRef.current.account === target.account && connectionRef.current.server === target.server && connectionRef.current.backup === target.backup;
    try {
      const result = await call<{ server: string; enabled: boolean; mode?: string }>('team_registration', { server: target.server, ...backupOption(target.backup) });
      if (!current()) return;
      if (!result.enabled && !['invite','review'].includes(result.mode || '')) throw new Error('该闪云未开放自助注册。');
      setOwnConnectionError(''); notices.clear(); setRegistration({ server: result.server, backup: target.backup, username, mode: result.mode });
    } catch (e) { if (current()) notices.error(String(e)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  return <div className="team-settings account-settings"><h2 className="visually-hidden">账号与团队</h2>
    {!status.user ? <><form ref={loginForm} className="team-connection" onSubmit={login}><fieldset disabled={busy} className="dialog-fields"><Addresses key={account} primary={server} backup={backup} onChange={(value, other) => { setServer(value); setBackup(other); }} /><label>用户名<input value={username} onChange={e => setUsername(e.target.value)} required maxLength={64} autoComplete="username" /></label><PasswordField label="密码" name="password" current /></fieldset><div className="setting-buttons"><Button variant="primary" type="submit" busy={busy}>{busy ? '连接中…' : '登录'}</Button><Button disabled={busy} onClick={() => void beginRegistration()}>注册账号</Button></div></form></> : <>
      <section className="account-section account-identity"><div className="account-line"><strong>当前账号</strong><span className="account-user"><span className="account-user-name" title={status.user.displayName ? `${status.user.username} · ${status.user.displayName}` : status.user.username}>{status.user.username}{status.user.displayName && ` · ${status.user.displayName}`}</span><small>· {status.user.admin ? '服务管理员' : '用户'}</small></span><span className={`account-status${status.offline || connectionError ? ' offline' : ' connected'}`}>{status.offline || connectionError ? '已断开连接' : '已连接'}</span></div><div className="account-line"><strong className="account-service-brand"><img src="/shanyun.svg" width="16" height="16" alt="" aria-hidden="true" />闪云</strong><span className="account-server" title={status.connectedServer || status.server}>{status.connectedServer || status.server}</span>{status.backupServer && !status.offline && status.connectedServer && <small className="account-route">{status.connectedServer === status.backupServer ? '外网' : '局域网'}</small>}</div><div className="setting-buttons"><Button disabled={busy} onClick={() => setConnection(true)}>修改连接</Button><Button disabled={busy || status.offline} onClick={() => setPassword(true)}>修改密码</Button>{(status.offline || connectionError) && <Button disabled={busy} onClick={() => void run(() => call('team_refresh'))}>重连</Button>}<Button className="account-logout" variant="text" disabled={busy} onClick={() => void run(() => call('team_logout'))}>退出登录</Button></div>{status.offline && status.backupServer && !connectionError && <p className="account-warning">连接已断开，请测试服务地址和外网地址。</p>}{connectionError && <p role="alert" className="validation-error">{connectionError}</p>}{status.user.mustChangePassword && <p className="account-warning">请先修改初始密码。</p>}</section>
    </>}<section className="account-section sync-sharing-settings"><PrivateSyncSettings key={account} account={status} onPaused={setSyncPaused} onConnectionError={setPrivateConnectionError} /></section>{status.user && <><section className="account-section sync-sharing-settings"><h3>成员共享</h3><MemberSyncSettings key={`member:${account}`} account={status} syncPaused={syncPaused} onConnectionError={setMemberConnectionError} /></section>
      <section className="account-section shared-library-settings"><label className="default-team-setting">默认共享话术<select aria-label="默认共享话术" disabled={defaultTeam.saving} value={defaultTeam.id} onChange={e => void defaultTeam.save(e.target.value)}><option value="">未设置</option>{defaultTeam.id && !status.teams.some(t => t.teamId === defaultTeam.id) && <option value={defaultTeam.id} disabled>原默认库已不可访问</option>}{status.teams.map(t => <option key={t.teamId} value={t.teamId}>{t.name}</option>)}</select></label>{defaultTeam.error && <p role="alert">{defaultTeam.error}</p>}<div className="sync-row"><strong>共享话术</strong><div className="sync-controls"><span className="sync-summary">{status.user.admin ? '可管理' : '已加入'}：{status.teams.length}</span><div className="setting-buttons"><Button disabled={busy || !manageable} onClick={() => void run(() => openWindow('team-management'))}>管理话术</Button>{status.user.admin && <Button disabled={busy || !manageable} onClick={() => void run(() => openWindow('user-management'))}>账号管理</Button>}</div></div></div>{status.offline && <p className="account-hint">离线使用已缓存内容，重新连接后可管理。</p>}</section>
    </>}<AccountNotice message={notices.current?.message || ''} error={notices.current?.kind !== 'success'} count={notices.count} clear={() => notices.current && notices.dismiss(notices.current.id)} />{password && status.user && !status.offline && <PasswordDialog key={account} first={status.user.mustChangePassword} close={() => setPassword(false)} changed={() => { if (accountRef.current === account) notices.success('密码已修改'); }} />}
    {registration && !status.user && <FormDialog key={`register:${account}:${registration.server}`} close={() => { if (accountRef.current === account) setRegistration(current => current === registration ? null : current); }} spec={{ title: '注册账号', submit: registration.mode === 'review' ? '提交申请' : '注册', className: 'account-dialog registration-dialog', fields: <>
      <label>注册服务地址<input value={registration.server} readOnly /></label>
      <label>注册用户名<input name="username" defaultValue={registration.username} required maxLength={64} autoComplete="username" autoFocus /></label>
      {registration.mode === 'invite' && <label>邀请码<input name="invitation" required autoComplete="off" /></label>}
      <PasswordField label="注册密码" name="password" />
      <PasswordField label="确认密码" name="confirmation" />
      <p className="account-hint">{registration.mode === 'review' ? '管理员通过后即可登录。' : '密码至少8位，注册后使用普通账号权限。'}</p>
    </>, onSubmit: async form => {
      if (form.get('password') !== form.get('confirmation')) throw new Error('两次密码不一致。');
      const target = registration;
      if (accountRef.current !== account || !mounted.current) throw new Error('账号已变化，请重新注册。');
      const name = String(form.get('username'));
      if (!name.trim() || name !== name.trim()) throw new Error('用户名首尾不能有空格。');
      const extra = target.mode === 'invite' ? { invitation: String(form.get('invitation')).trim() } : target.mode === 'review' ? { review: true } : {};
      const result = await call<{ username: string; server: string; pending?: boolean }>('team_register', { server: target.server, ...backupOption(target.backup), username: name, password: String(form.get('password')), ...extra });
      if (accountRef.current !== account || !mounted.current) return;
      loginForm.current?.reset(); setServer(result.server); setUsername(result.username);
      notices.success(result.pending ? '申请已提交，管理员通过后即可登录。' : '注册成功，请登录');
    } }} />}
    {connection && status.user && <FormDialog key={`connection:${account}`} close={() => { if (accountRef.current === account) setConnection(false); }} spec={{ title: '修改连接', submit: '连接', className: 'account-dialog', fields: <>
      <Addresses primary={status.server} backup={status.backupServer || ''} autoFocus />
      <label>用户名<input name="username" defaultValue={status.username} required maxLength={64} autoComplete="username" /></label>
      <PasswordField label="密码" name="password" current optional />
      <p className="account-hint">仅修改外网地址可留空密码。更换服务器或账号需重新登录。</p>
    </>, onSubmit: async form => {
      const server = String(form.get('server')).trim(), username = String(form.get('username')).trim();
      const password = String(form.get('password')), backupServer = String(form.get('backupServer')).trim();
      if (!password && server === status.server && username === status.username) {
        await call('set_team_backup', { sessionEpoch: status.sessionEpoch, backupServer });
        return;
      }
      if (!password) throw new Error('更换服务器或账号时请输入密码。');
      await call('team_login', { server, username, password, ...backupOption(backupServer) });
    } }} />}
  </div>;
}
