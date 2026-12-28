import { useCallback, useEffect, useRef, useState } from 'react';
import { call } from './api';
import { DataSkeleton } from './Loading';
import { useModalClose } from './close';
import { Button, DialogHeader, DialogWindowClose, HelpPopover, Icon, measureTableHeader } from './ui';
import type { CloudCommandPermissions, CompanyFilePermissions, TeamStatus, TeamUser } from './types';

const filesDefault: CompanyFilePermissions = { canUpload: false, canRecycle: false, canRestore: false, version: 0, uploadVersion: 0 };
const commandsDefault: CloudCommandPermissions = { canUse: false, canManage: false, version: 0 };
const fileFields = ['canUpload', 'canRecycle', 'canRestore'] as const;
const commandFields = ['canUse', 'canManage'] as const;
type Permission = typeof fileFields[number] | typeof commandFields[number];
const labels = { canUpload: '上传', canRecycle: '删除', canRestore: '恢复', canUse: '使用命令', canManage: '维护命令' };

function permissionChange(user: TeamUser, key: Permission, checked: boolean) {
  if (key === 'canUse' || key === 'canManage') {
    const { canUse, canManage, version } = user.cloudCommandPermissions ?? commandsDefault;
    const next = { canUse, canManage, [key]: checked };
    // 关联权限随同一次请求提交，避免出现只有维护权却不能使用的中间状态。
    if (key === 'canManage' && checked) next.canUse = true;
    if (key === 'canUse' && !checked) next.canManage = false;
    return { cloudCommandPermissions: { ...next, expectedVersion: version } };
  }
  const { canUpload, canRecycle, canRestore, version } = user.companyFilePermissions ?? filesDefault;
  return { companyFilePermissions: { canUpload, canRecycle, canRestore, [key]: checked, expectedVersion: version } };
}

export function CloudPermissions({ status, version, close }: { status: TeamStatus; version: number; close: () => void }) {
  const epoch = status.sessionEpoch || 0;
  const [module, setModule] = useState<'files' | 'commands'>('files'), [query, setQuery] = useState('');
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{ id: string; values: Partial<Record<Permission, boolean>> }>();
  const busy = !!pending;
  const sequence = useRef(0), currentEpoch = useRef(epoch), busyRef = useRef(false);
  currentEpoch.current = epoch;
  const available = !!status.user?.admin && !status.offline && !status.user.disabled && !status.user.mustChangePassword;
  const capability = module === 'files' ? status.companyFilePermissions : status.cloudCommands;
  const [readError, setReadError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    const request = ++sequence.current;
    setReadError('');
    if (!available || !(status.companyFilePermissions || status.cloudCommands)) { setUsers([]); setLoaded(false); return; }
    try {
      const next = await call<TeamUser[]>('team_admin', { action: 'users', sessionEpoch: epoch });
      if (request === sequence.current && currentEpoch.current === epoch) { setUsers(next); setLoaded(true); }
    } catch (e) {
      if (request === sequence.current && currentEpoch.current === epoch) { setUsers([]); setLoaded(false); setReadError(String(e)); }
    }
  }, [available, epoch, status.companyFilePermissions, status.cloudCommands]);
  const latestLoad = useRef(load);
  latestLoad.current = load;
  useEffect(() => {
    if (!busyRef.current || !available) void load();
  }, [load, version, available]);
  useEffect(() => () => { ++sequence.current; }, []);
  const modal = useModalClose({ close, busy: () => busyRef.current });
  async function change(user: TeamUser, key: Permission, checked: boolean) {
    if (busyRef.current || modal.isClosing() || !available || !capability || user.admin) return;
    const request = permissionChange(user, key, checked);
    busyRef.current = true;
    ++sequence.current;
    setError('');
    setPending({ id: user.id, values: request.companyFilePermissions ?? request.cloudCommandPermissions });
    try {
      await call('team_admin', { action: 'update-user', id: user.id, sessionEpoch: epoch, request });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      setError(user.username + ' 的权限更新失败。' + reason.replace('草稿已保留，请刷新核对后再保存', '请核对最新权限后重试'));
    } finally {
      // 写接口仅返回账号 ID。成功或冲突后都重新读取权限和版本，避免下次覆盖其他管理员的修改。
      if (currentEpoch.current === epoch) await latestLoad.current();
      busyRef.current = false;
      setPending(undefined);
    }
  }
  const keys = module === 'files' ? fileFields : commandFields;
  const term = query.trim().toLowerCase();
  const filtered = users.filter(user => user.username.toLowerCase().includes(term) || user.displayName?.toLowerCase().includes(term));
  return <dialog ref={modal.ref} className="small-dialog cloud-permissions" aria-labelledby="cloud-permissions-title" onCancel={modal.onCancel} onKeyDown={modal.onKeyDown}>{modal.windowClose && <DialogWindowClose busy={busy} />}
    <DialogHeader title="权限管理" id="cloud-permissions-title" busy={busy} close={() => void modal.requestClose()} />
    <div className="cloud-segments" role="tablist" aria-label="授权模块">
      {(['files', 'commands'] as const).map(m => <Button variant="ghost" size="compact" role="tab" aria-selected={m === module} key={m} disabled={busy}
        onClick={() => { setModule(m); setError(''); }}>{m === 'files' ? '云文件' : '云命令'}</Button>)}
    </div>
    <div className="company-toolbar"><div className="company-search"><input aria-label="搜索用户名或昵称" placeholder="搜索用户名或昵称" value={query} onChange={e => setQuery(e.target.value)} /><Icon name="search" /></div>
      <HelpPopover name="权限说明">{module === 'files' ? '已改密的账号均可查看云文件。' : '维护包含使用，取消使用也会取消维护。'}服务管理员拥有全部权限。</HelpPopover>
      <Button disabled={busy || !available} onClick={() => { setError(''); void load(); }}>刷新账号</Button>
    </div>
    {!available && <p role="alert" className="validation-error">请联网并使用已完成改密的服务管理员账号。</p>}
    {!capability && <p role="alert" className="validation-error">当前闪云版本不支持此项授权，请升级服务端。</p>}
    {(error || modal.error) && <p role="alert" className="validation-error">{error || modal.error}</p>}
    <div className="cloud-permissions-table" aria-busy={busy}><table>
      <thead ref={measureTableHeader}><tr><th>账号／昵称</th><th>状态</th>
        {keys.map(key => <th key={key}>{labels[key]}{module === 'files' && '文件'}</th>)}
      </tr></thead>
      <tbody>{capability && filtered.map(user => {
        const values: Partial<Record<Permission, boolean>> = pending?.id === user.id ? pending.values
          : (module === 'files' ? user.companyFilePermissions : user.cloudCommandPermissions) ?? {};
        return <tr key={user.id}>
          <td>{user.username}<small>{user.displayName || '—'}</small></td>
          <td>{user.disabled ? '已停用' : user.admin ? '服务管理员' : '已启用'}</td>
          {keys.map(key => <td key={key}><input type="checkbox" aria-label={user.username + '的' + labels[key] + '权限'}
            checked={user.admin || !!values[key]} disabled={busy || !available || user.admin}
            onChange={e => void change(user, key, e.target.checked)} /></td>)}
        </tr>;
      })}</tbody>
    </table>
      {available && capability && (readError ? <p role="alert" className="validation-error">{readError}</p>
        : !loaded ? <DataSkeleton kind="members" label="正在读取权限列表…" />
        : !filtered.length && <div className="company-empty">没有匹配的账号</div>)}
    </div>
  </dialog>;
}
