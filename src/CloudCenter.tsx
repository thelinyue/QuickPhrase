import { lazy, Suspense, useEffect, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { call, useTeams } from './api';
import { DataSkeleton } from './Loading';
import { CompanyFilesPanel } from './CompanyFiles';
import { CloudCommands, canUseCloudCommands } from './CloudCommands';
import { CloudPermissions } from './CloudPermissions';
import { Button, Icon, Titlebar } from './ui';

type Workspace = { knowledge: boolean; web: boolean; publicKnowledge?: boolean; teamCommands?: boolean };
type Location = { id: string; teamId: string; visit: number; epoch: number };
const TeamKnowledge = lazy(() => import('./TeamKnowledge'));

/** 只在首次进入时请求命令和知识，切换后保留阅读位置，切换账号时销毁旧视图。 */
export function CloudCenter() {
  const { status, version, loaded } = useTeams();
  const [module, setModule] = useState('files'), [permissionsEpoch, setPermissionsEpoch] = useState<number | null>(null);
  const epoch = status.sessionEpoch || 0, commands = canUseCloudCommands(status);
  const [workspace, setWorkspace] = useState<Workspace & { epoch: number }>();
  const [navigation, navigate] = useState(() => location.hash.split('?')[1] || '');
  const [targets, setTargets] = useState<{ commands?: Location; knowledge?: Location }>({});
  const [visited, setVisited] = useState({ commands: -1, knowledge: -1 });
  const [error, setError] = useState('');
  const authorized = !!(status.companyFiles || status.cloudCommands) && !!status.user && !status.user.disabled && !status.user.mustChangePassword;
  const support = authorized && workspace?.epoch === epoch ? workspace : undefined;
  useEffect(() => {
    let live = true;
    setError('');
    if (authorized) void call<Workspace | null>('cloud_workspace', { sessionEpoch: epoch }).then(info => {
      if (live) setWorkspace(info ? { ...info, epoch } : undefined);
    }).catch(e => { if (live) setError(String(e)); });
    return () => { live = false; };
  }, [epoch, authorized, status.offline]);
  const knowledge = support?.knowledge && (support.publicKnowledge || status.teams.length > 0);
  const commandTarget = targets.commands?.epoch === epoch ? targets.commands : undefined;
  const knowledgeTarget = targets.knowledge?.epoch === epoch ? targets.knowledge : undefined;
  useEffect(() => {
    const stop = listen<string>('cloud-navigation', e => navigate(e.payload));
    return () => { void stop.then(fn => fn()); };
  }, []);
  useEffect(() => {
    if (!navigation || !loaded || !support) return;
    navigate('');
    const params = new URLSearchParams(navigation);
    const id = params.get('id'), teamId = params.get('teamId') || '', tab = params.get('tab');
    if (!id || (tab !== 'knowledge' && tab !== 'command')) return;
    if (document.querySelector('dialog[open]')) { setError('请先完成当前操作，再打开搜索结果。'); return; }
    const available = tab === 'knowledge' ? knowledge && !!teamId : commands && (!teamId || support.teamCommands);
    const member = teamId === 'public' ? tab === 'knowledge' && support.publicKnowledge : status.teams.some(t => t.teamId === teamId);
    if (!available || params.get('sessionEpoch') !== String(epoch) || (teamId && !member)) {
      setError('账号或权限已变化，请重新搜索。'); return;
    }
    setError('');
    const page = tab === 'command' ? 'commands' : 'knowledge';
    setTargets(old => ({ ...old, [page]: { id, teamId, epoch, visit: (old[page]?.visit || 0) + 1 } }));
    visit(page);
  }, [navigation, loaded, support, epoch, commands, knowledge, status.teams]);
  const active = commands && module === `commands:${epoch}` ? 'commands' : knowledge && module === `knowledge:${epoch}` ? 'knowledge' : 'files';
  function visit(target: 'commands' | 'knowledge') {
    setVisited(value => ({ ...value, [target]: epoch }));
    setModule(`${target}:${epoch}`);
  }
  useEffect(() => {
    const outside = (e: PointerEvent) => document.querySelectorAll<HTMLDetailsElement>('.cloud-module-more[open]').forEach(menu => { if (!menu.contains(e.target as Node)) menu.open = false; });
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented && !document.querySelector('dialog[open]')) document.querySelectorAll<HTMLDetailsElement>('.cloud-module-more[open]').forEach(menu => { menu.open = false; menu.querySelector('summary')?.focus(); e.preventDefault(); }); };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, []);
  return <section className="client-window company-window cloud-center"><Titlebar title="闪云中心" minimize maximize />
    <div className="cloud-center-navigation"><div className="cloud-segments" role="tablist" aria-label="闪云中心模块">
      <Button variant="ghost" size="compact" role="tab" id="cloud-files-tab" aria-controls="cloud-files-panel" aria-selected={active === 'files'} onClick={() => setModule('files')}>云文件</Button>
      {commands && <Button variant="ghost" size="compact" role="tab" id="cloud-commands-tab" aria-controls="cloud-commands-panel" aria-selected={active === 'commands'} onClick={() => visit('commands')}>云命令</Button>}
      {knowledge && <Button variant="ghost" size="compact" role="tab" id="knowledge-tab" aria-controls="knowledge-panel" aria-selected={active === 'knowledge'} onClick={() => visit('knowledge')}>知识库</Button>}
    </div><span className="toolbar-spacer" /><span className="cloud-account">{status.user?.displayName || status.user?.username || status.username}</span>
    {!status.offline && support?.web && <Button onClick={() => void call('open_cloud_workspace', { sessionEpoch: epoch }).catch(e => setError(String(e)))}>{status.user?.admin ? '管理后台' : '闪云网页版'}</Button>}
    {status.user?.admin && <Button disabled={status.offline} onClick={() => setPermissionsEpoch(epoch)}><Icon name="shield" />权限管理</Button>}</div>
    {error && <p role="alert" className="company-message">{error}</p>}
    {status.user?.admin && !status.cloudCommands && <p className="company-message">当前闪云版本不支持云命令，升级服务端后可用；云文件不受影响。</p>}
    <div className="cloud-module" role="tabpanel" id="cloud-files-panel" aria-labelledby="cloud-files-tab" hidden={active !== 'files'}>{loaded ? <CompanyFilesPanel key={epoch} status={status} active={active === 'files'} /> : <DataSkeleton kind="files" label="正在读取闪云账号…" />}</div>
    {commands && visited.commands === epoch && <div className="cloud-module" role="tabpanel" id="cloud-commands-panel" aria-labelledby="cloud-commands-tab" hidden={active !== 'commands'}><CloudCommands key={`${epoch}:${commandTarget?.visit}`} initialId={commandTarget?.id} initialTeam={commandTarget?.teamId} teamCommands={workspace?.epoch === epoch && workspace.teamCommands} status={status} active={active === 'commands'} /></div>}
    {knowledge && visited.knowledge === epoch && <div className="cloud-module" role="tabpanel" id="knowledge-panel" aria-labelledby="knowledge-tab" hidden={active !== 'knowledge'}>
      <Suspense fallback={<DataSkeleton kind="records" label="正在加载知识库…" />}><TeamKnowledge key={`${epoch}:${knowledgeTarget?.visit}`} initialId={knowledgeTarget?.id} initialTeam={knowledgeTarget?.teamId}
        openCommand={commands ? (id, teamId) => navigate(new URLSearchParams({ tab: 'command', id, teamId, sessionEpoch: String(epoch) }).toString()) : undefined}
        publicKnowledge={support?.publicKnowledge} status={status} active={active === 'knowledge'} version={version} /></Suspense>
    </div>}
    {permissionsEpoch === epoch && status.user?.admin && <CloudPermissions key={epoch} status={status} version={version} close={() => setPermissionsEpoch(current => current === epoch ? null : current)} />}
  </section>;
}
