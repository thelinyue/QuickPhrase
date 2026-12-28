import { Button } from './ui';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { openWindow } from './api';
import { teamRoleLabel, type TeamStatus } from './types';

/** 共享话术名称和选择入口合为一个控件；键盘、搜索和当前标记共享同一份授权列表。 */
export function TeamSelector({ status, teamId, active = !!teamId, onChange, onError, disabled = false, showManagement = true, defaultTeamId }: { status: TeamStatus; teamId: string; active?: boolean; onChange: (id: string) => void; onError: (message: string) => void; disabled?: boolean; showManagement?: boolean; defaultTeamId?: string }) {
  const [open, setOpen] = useState(false); const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null); const trigger = useRef<HTMLButtonElement>(null); const search = useRef<HTMLInputElement>(null);
  const current = status.teams.find(t => t.teamId === teamId);
  const manage = !!status.user && !status.user.mustChangePassword && !status.offline;
  const teams = status.teams.filter(t => t.name.toLowerCase().includes(query.trim().toLowerCase()));
  function close(focus = false) { setOpen(false); setQuery(''); if (focus) trigger.current?.focus(); }
  useLayoutEffect(() => {
    const anchor = root.current;
    const menu = anchor?.querySelector<HTMLElement>('.team-dropdown');
    if (!open || !anchor || !menu || !anchor.closest('.main-scope-tabs')) return;
    // 入口可拖到任意位置。优先左对齐，右侧放不下时靠右对齐，再将菜单限制在窗口内。
    const place = () => {
      const { left, right, bottom } = anchor.getBoundingClientRect();
      const width = menu.offsetWidth;
      const limit = window.innerWidth - 6 - width;
      const x = left <= limit ? left : right - width;
      menu.style.left = Math.max(6, Math.min(limit, x)) - left + 'px';
      menu.style.maxHeight = window.innerHeight - bottom - 10 + 'px';
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(menu);
    observer?.observe(anchor);
    window.addEventListener('resize', place);
    return () => { observer?.disconnect(); window.removeEventListener('resize', place); };
  });
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) close(); };
    document.addEventListener('pointerdown', outside);
    if (status.teams.length > 8) search.current?.focus(); else root.current?.querySelector<HTMLElement>('[role="menuitem"][aria-current="true"],[role="menuitem"]')?.focus();
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  useEffect(() => { close(); }, [status.server, status.user?.id, status.sessionEpoch, disabled]);
  const action = (create = false) => { close(); void openWindow(status.user ? 'team-management' : 'settings', '', '', status.user ? (create ? 'create' : 'teams') : '账号').catch(e => onError(String(e))); };
  return <div className="team-selector" ref={root}>
    {defaultTeamId !== undefined ? <div className={`team-split${teamId ? ' active' : ''}`}>
      <Button variant="ghost" className="scope-name" aria-label={current ? '共享话术：' + current.name : '共享话术'} aria-pressed={!!teamId} disabled={disabled} title={current?.name || '共享话术'} onClick={() => {
        if (defaultTeamId && status.teams.some(t => t.teamId === defaultTeamId)) { close(); onChange(defaultTeamId); }
        else { setOpen(v => !v); if (defaultTeamId) onError('默认共享话术已不可访问，请重新设置。'); }
      }}><span>{current?.name || '共享话术'}</span>{status.offline && current && <small>离线</small>}</Button>
      <Button variant="ghost" ref={trigger} className="scope-name team-arrow" aria-label="选择共享话术" disabled={disabled} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(v => !v)}>▾</Button>
    </div> : <Button variant="ghost" ref={trigger} className={`scope-name${active ? ' active' : ''}`} aria-label={current ? '共享话术：' + current.name : '共享话术'} aria-pressed={active} disabled={disabled} aria-haspopup="menu" aria-expanded={open} title={current?.name || '共享话术'} onClick={() => setOpen(v => !v)}><span>{current?.name || '共享话术'}</span>{status.offline && current && <small>离线</small>}<span aria-hidden="true">▾</span></Button>}
    {open && <div className="team-dropdown" role="menu" aria-label="选择共享话术" onKeyDown={e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const items = Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') || []);
      if (!items.length) return;
      e.preventDefault(); const at = items.indexOf(document.activeElement as HTMLButtonElement); const index = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : at < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[index].focus();
    }}>
      {status.teams.length > 8 && <input ref={search} aria-label="搜索共享话术" placeholder="搜索共享话术" value={query} onChange={e => setQuery(e.target.value)} />}
      <div className="team-options">{teams.map(t => <Button variant="ghost" key={t.teamId} role="menuitem" aria-current={t.teamId === teamId ? 'true' : undefined} title={`${t.name} · ${status.user?.admin ? '服务管理员' : teamRoleLabel(t.role)}`} onClick={() => { close(); onChange(t.teamId); }}><span className="team-option-check" aria-hidden="true">{t.teamId === teamId ? '✓' : ''}</span><span className="team-option-name">{t.name}{t.teamId === defaultTeamId && <small> · 默认</small>}</span><small>{status.user?.admin ? '服务管理员' : teamRoleLabel(t.role)}</small></Button>)}</div>
      {!teams.length && <p>{status.teams.length ? '没有匹配的共享话术' : status.user ? '尚未加入共享话术' : '请先连接并登录'}</p>}
      {showManagement && <div className="team-dropdown-actions">{status.user ? <><Button variant="ghost" role="menuitem" disabled={!manage} onClick={() => action()}>共享话术管理</Button>{(status.user.admin || status.user.canCreateTeams) && <Button variant="ghost" role="menuitem" disabled={!manage} onClick={() => action(true)}>新建共享话术</Button>}</> : <Button variant="ghost" role="menuitem" onClick={() => action()}>账号</Button>}</div>}
    </div>}
  </div>;
}
