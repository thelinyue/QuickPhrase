import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import { save } from '@tauri-apps/plugin-dialog';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { call, useTeamView } from './api';
import { useCatalogRefresh } from './useCatalogRefresh';
import { CommandSplitter, useDetailNavigation } from './CommandSplitter';
import { DataSkeleton, LoadingError } from './Loading';
import { Button, Icon } from './ui';
import { deliverySuccess, type DeliveryReport, labelOf, textOf, type TeamStatus } from './types';

// 直接读取 Markdown 渲染出的标题，兼容重复标题、内联样式及代码块内的井号。
function KnowledgeBody({ body }: { body: string }) {
  const content = useRef<HTMLDivElement>(null);
  const [headings, setHeadings] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    setHeadings(Array.from(content.current!.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'))
      .filter(heading => heading.textContent.trim()));
  }, [body]);
  return <>
    {headings.length >= 3 && <select className="knowledge-outline" aria-label="文章目录" value="" onChange={event => {
      const heading = headings[Number(event.target.value)];
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      heading.scrollIntoView({ block: 'start' });
    }}>
      <option value="" disabled>文章目录</option>
      {headings.map((heading, i) => <option key={i} value={i}>{heading.textContent}</option>)}
    </select>}
    <div className="knowledge-body" ref={content}>
      {/* 外部地址不打开或自动加载。图片仅从当前团队的授权附件读取。 */}
      <Markdown skipHtml remarkPlugins={[remarkGfm]} disallowedElements={['a', 'img', 'input']} unwrapDisallowed>
        {body}
      </Markdown>
    </div>
  </>;
}

type Entry = { id: string; title: string; folder: string; revision: number };
type Asset = { id: string; name: string; size: number; image: boolean };
type Related = { id: string; title: string };
type Article = {
  links?: { commands: Related[]; articles: Related[] };
  id: string;
  revision: number;
  files: Asset[];
  doc: { title: string; folder: string; body: string; note: string; phraseIds: string[] };
};
type Props = { openCommand?: (id: string, teamId: string) => void; status: TeamStatus; active: boolean; version: number; publicKnowledge?: boolean; initialTeam?: string; initialId?: string };

function Attachment({ file, teamId, sessionEpoch }: { file: Asset; teamId: string; sessionEpoch: number }) {
  const [url, setUrl] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [expanded, expand] = useState(false);
  const { id, size, image, name } = file;
  useEffect(() => {
    if (!image || size > 12 * 1024 * 1024) return;
    let live = true,
      src = '';
    void call<ArrayBuffer>('knowledge_file', { teamId, sessionEpoch, id, size })
      .then((data) => {
        if (live) {
          src = URL.createObjectURL(new Blob([data], { type: 'image/png' }));
          setUrl(src);
        }
      })
      .catch((e) => {
        if (live) setError(String(e));
      });
    return () => {
      live = false;
      if (src) URL.revokeObjectURL(src);
    };
  }, [teamId, sessionEpoch, id, size, image]);
  async function download() {
    setBusy(true);
    setError('');
    try {
      const path = await save({ title: '另存知识附件', defaultPath: name });
      if (path) await call('knowledge_file', { teamId, sessionEpoch, id, size, path });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="knowledge-attachment">
      {url && (
        <Button
          variant="ghost"
          aria-label={expanded ? '缩小图片' : '放大图片'}
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          <img src={url} alt={name} />
        </Button>
      )}
      <Button disabled={busy} onClick={() => void download()}>
        {busy ? '正在保存…' : '另存为'} · {name}
      </Button>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export default function TeamKnowledge(props: Props) {
  const [choice, choose] = useState<string>();
  const teams = [...props.status.teams, ...(props.publicKnowledge ? [{ teamId: 'public', name: '全员知识', lifecycleVersion: 1, membershipVersion: 0 }] : [])];
  const team = teams.find((t) => t.teamId === (choice ?? props.initialTeam)) ?? teams[0];
  if (!team) return null;
  return (
    <Reader
      {...props}
      key={`${team.teamId}:${team.lifecycleVersion}:${team.membershipVersion}`}
      teams={teams}
      initialId={choice === undefined && props.initialTeam === team.teamId ? props.initialId : undefined}
      teamId={team.teamId}
      choose={choose}
    />
  );
}

function Reader({
  status,
  version,
  active,
  teamId,
  choose,
  teams,
  initialId,
  openCommand,
}: Props & { teams: { teamId: string; name: string }[]; teamId: string; choose: (team: string) => void }) {
  const sessionEpoch = status.sessionEpoch || 0;
  const [inserting, setInserting] = useState(false);
  const requested = useRef(initialId);
  const related = useRef<string | undefined>(undefined);
  const workspace = useRef<HTMLDivElement>(null),
    sequence = useRef(0);
  const [query, search] = useState(''),
    [folder, filter] = useState('');
  const [entries, setEntries] = useState<Entry[]>(),
    [selection, select] = useState(initialId || '');
  const [article, setArticle] = useState<Article>();
  const navigation = useDetailNavigation(workspace, !!initialId);
  const [error, fail] = useState(''),
    [detailError, detailFail] = useState(''),
    [feedback, report] = useState('');
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    fail('');
    try {
      const rows = await call<Entry[]>('get_team_knowledge', { sessionEpoch, teamId, query });
      if (request === sequence.current) {
        setEntries(rows);
        if (requested.current && !query && !rows.some(row => row.id === requested.current)) {
          related.current = undefined;
          fail('该文章已下架或不可访问。');
          navigation.reset();
        }
        requested.current = undefined;
      }
    } catch (e) {
      if (request === sequence.current) {
        setEntries(undefined);
        setArticle(undefined);
        fail(String(e));
      }
    }
  }, [sessionEpoch, teamId, query]);
  useCatalogRefresh('knowledge-changed', sessionEpoch, query, refresh, () => {
    ++sequence.current;
  });
  useEffect(() => {
    const stop = listen<number>('cloud-commands-changed', (event) => {
      if (event.payload === sessionEpoch) void refresh();
    });
    return () => { void stop.then(dispose => dispose()); };
  }, [refresh, sessionEpoch]);
  const rows = entries?.filter(
    (row) => !folder || row.folder === folder || row.folder.startsWith(folder + '/'),
  );
  const selected = rows?.find((row) => row.id === selection) ?? rows?.[0];
  const id = selected?.id,
    revision = selected?.revision;
  useLayoutEffect(() => {
    // 仅用户主动跳转相关文章时交接焦点，目录刷新和异步加载不打断后续输入。
    if (!id || related.current !== id) return;
    related.current = undefined;
    if (!active || (document.activeElement !== document.body && !workspace.current?.contains(document.activeElement))) return;
    const target = window.innerWidth < 900 ? '.command-back' : '.knowledge-detail';
    workspace.current?.querySelector<HTMLElement>(target)?.focus();
  }, [id, active]);
  const current = article && article.id === id && article.revision === revision ? article : undefined;
  const { view } = useTeamView(current?.doc.phraseIds.length ? teamId : '', status, version);
  useEffect(() => {
    let live = true;
    detailFail('');
    report('');
    if (!id) return;
    void call<Article>('get_team_knowledge', { sessionEpoch, teamId, article: id })
      .then((data) => {
        if (!live) return;
        if (data.revision !== revision) {
          void refresh();
          return;
        }
        setArticle(data);
      })
      .catch((e) => {
        if (live) {
          setArticle(undefined);
          detailFail(String(e));
        }
      });
    return () => {
      live = false;
    };
  }, [sessionEpoch, teamId, id, revision, entries, status.user?.cloudCommandPermissions?.version]);
  const folders = new Set(folder ? [folder] : []);
  for (const item of entries ?? []) {
    const parts = item.folder.split('/');
    if (item.folder) parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join('/')));
  }
  return (
    <main className="company-content commands-content">
      <div className="company-toolbar">
        <select aria-label="知识库团队" value={teamId} onChange={(e) => choose(e.target.value)}>
          {teams.map((team) => (
            <option key={team.teamId} value={team.teamId}>
              {team.name}
            </option>
          ))}
        </select>
        <div className="company-search">
          <input
            aria-label="搜索知识"
            placeholder="搜索标题、正文或目录"
            maxLength={200}
            value={query}
            onChange={(e) => {
              search(e.target.value);
              setEntries(undefined);
              navigation.reset();
            }}
          />
          <Icon name="search" />
        </div>
        <select
          aria-label="知识目录"
          title={folder || '全部目录'}
          value={folder}
          onChange={(e) => {
            filter(e.target.value);
            navigation.reset();
          }}
        >
          <option value="">全部目录</option>
          {[...folders].sort().map((path) => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
        </select>
        <Button onClick={() => {
          void call('team_refresh').then(refresh).catch(e => report(String(e)));
        }}>
          <Icon name="refresh" />
          刷新
        </Button>
      </div>
      {!error && rows?.length === 0 ? (
        <div className="company-empty knowledge-empty" role="status">
          {query || folder ? '没有匹配的知识' : '暂无已发布文章'}
        </div>
      ) : (
        <div
          className={`commands-workspace${navigation.detail && selected ? ' commands-show-detail' : ''}`}
          ref={workspace}
        >
          <div className="commands-list" id="knowledge-list" aria-label="知识文章">
            {rows?.map((row) => (
              <Button
                key={row.id}
                variant="ghost"
                className={`command-list-row${row.id === id ? ' selected' : ''}`}
                aria-pressed={row.id === id}
                onClick={() => {
                  related.current = undefined;
                  select(row.id);
                  navigation.navigate(true);
                }}
              >
                <span>
                  <strong>{row.title}</strong>
                </span>
                <p title={row.folder || '未分类'}>{row.folder || '未分类'}</p>
              </Button>
            ))}
            {error ? (
              <LoadingError message={error} retry={() => void refresh()} />
            ) : !rows && <DataSkeleton kind="records" label="正在加载知识…" />}
          </div>
          <article key={id} tabIndex={-1} className="command-detail knowledge-detail" aria-label="知识详情">
            <Button className="command-back" onClick={() => navigation.navigate(false)}>
              <Icon name="back" />
              返回列表
            </Button>
            {current ? (
              <>
                <small>
                  {current.doc.folder || '未分类'} · 版本 {current.revision}
                </small>
                <h1>{current.doc.title}</h1>
                <KnowledgeBody body={current.doc.body} />
                {current.doc.note && (
                  <aside>
                    <strong>内部提醒</strong>
                    <p>{current.doc.note}</p>
                  </aside>
                )}
                {current.files.map((file) => (
                  <Attachment key={file.id} file={file} teamId={teamId} sessionEpoch={sessionEpoch} />
                ))}
                {!!current.links?.articles.length && <h3>相关文章</h3>}
                {current.links?.articles.map(item => <Button key={item.id} onClick={() => {
                  related.current = item.id;
                  requested.current = item.id;
                  search(''); filter(''); select(item.id); navigation.navigate(true);
                }}>{item.title}</Button>)}
                {openCommand && !!current.links?.commands.length && <h3>关联命令</h3>}
                {openCommand && current.links?.commands.map(item => <Button key={item.id}
                  onClick={() => openCommand(item.id, teamId === 'public' ? '' : teamId)}>{item.title}</Button>)}
                {!!current.doc.phraseIds.length && <h3>关联话术</h3>}
                {current.doc.phraseIds.map((key) => {
                  const phrase = view?.phrases.find((item) => item.contentRef?.id === key);
                  if (!phrase) return <p key={key}>话术待同步或已移除</p>;
                  return (
                    <section key={key}>
                      <strong>{labelOf(phrase)}</strong>
                      <p>{textOf(phrase)}</p>
                      <Button
                        onClick={() =>
                          void call('copy_phrase', { id: phrase.id })
                            .then(() => report('话术已复制'))
                            .catch((e) => report(String(e)))
                        }
                      >
                        复制话术
                      </Button>
                      <Button disabled={inserting} onClick={async () => {
                        setInserting(true);
                        report('正在插入…');
                        try {
                          const result = await call<DeliveryReport>('deliver_content', { id: phrase.id, kind: 'phrase', mode: 'insert' });
                          report(result.status === 'submitted' ? deliverySuccess(result, 'insert') : result.error || '插入已停止，请检查目标输入框。');
                        } catch (e) { report(String(e)); }
                        finally { setInserting(false); }
                      }}>插入输入框</Button>
                    </section>
                  );
                })}
                {feedback && <p role="status">{feedback}</p>}
              </>
            ) : detailError ? (
              <LoadingError message={detailError} retry={() => void refresh()} />
            ) : (
              selected && <DataSkeleton kind="detail" label="正在读取知识详情…" />
            )}
          </article>
          <CommandSplitter knowledge workspace={workspace} active={active} />
        </div>
      )}
    </main>
  );
}
