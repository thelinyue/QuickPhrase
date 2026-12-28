import { useEffect, useRef, useState } from 'react';
import { call } from './api';
import { Button, HelpPopover } from './ui';
import { useCloseGuard } from './close';

/** 服务设置不影响账号列表读取；失败保留原值，切号和较旧的读取响应不能覆盖新设置。 */
export function RegistrationControl({ version, sessionEpoch }: { version: number; sessionEpoch?: number }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [mode, setMode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false); const busyRef = useRef(false);
  const [retry, setRetry] = useState(0); const request = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current++; }; }, []);
  useCloseGuard({ busy: () => busyRef.current });
  useEffect(() => {
    if (busyRef.current) return;
    const id = ++request.current;
    void call<{ enabled: boolean; mode?: string }>('team_admin', { action: 'registration', sessionEpoch }).then(value => {
      if (id === request.current) { setMode(value.mode || ''); setEnabled(value.enabled); setError(''); }
    }).catch(e => { if (id === request.current) setError(String(e)); });
    return () => { request.current++; };
  }, [version, retry, sessionEpoch]);
  async function save() {
    if (busyRef.current || enabled === null) return;
    request.current++;
    busyRef.current = true; setBusy(true); setError('');
    try {
      const result = await call<{ enabled: boolean }>('team_admin', { action: 'set-registration', request: { enabled: !enabled }, sessionEpoch });
      if (mounted.current) setEnabled(result.enabled);
    } catch (e) { if (mounted.current) setError(String(e)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  if (mode === 'invite' || mode === 'review') return <div className="registration-control">
    <strong>{mode === 'invite' ? '邀请注册' : '审核注册'}</strong>
    <Button disabled={busy} onClick={() => void call('open_cloud_workspace', { sessionEpoch }).catch(e => setError(String(e)))}>管理后台</Button>
    {error && <span role="alert">{error}</span>}
  </div>;
  return <div className="registration-control">
    <label className="account-switch"><span>允许自助注册</span><input type="checkbox" role="switch" aria-label="允许自助注册" checked={enabled === true} disabled={enabled === null || busy} aria-busy={busy} onChange={() => void save()} /><i aria-hidden="true" /></label>
    <HelpPopover name="自助注册权限说明">新账号可查看云文件、使用已开放的成员话术。</HelpPopover>
    {error && <><span className="validation-error" role="alert">{error}</span><Button variant="text" disabled={busy} onClick={() => setRetry(v => v + 1)}>重新读取注册设置</Button></>}
  </div>;
}
