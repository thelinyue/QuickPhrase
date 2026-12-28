import { Fragment, useEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, closeWindow, openWindow } from './api';
import { Button, Feedback, Highlight, Titlebar } from './ui';
import { FirstSteps, ShortcutTable, VariablePractice, WindowMap } from './GuidePractice';
import { groups, lessons, type Destination, type Topic } from './guideTopics';
import type { Settings, TeamStatus } from './types';

const topics: Topic[] = groups.flatMap(([, pages]) => [...pages]);
const entries = topics.flatMap(topic => lessons[topic].map((lesson, index) => ({
  ...lesson, topic, index, text: [topic, lesson.title, lesson.body, lesson.aliases].join(' ').toLowerCase(),
})));
const texts = entries.map(entry => entry.text);
const steps: Destination[] = ['主窗口', '主窗口', '快捷键'];

function useGuideSearch(term: string) {
  const [matches, setMatches] = useState<{ term: string; indices: number[] }>();
  useEffect(() => {
    if (!/[a-z]/i.test(term)) return;
    let cancelled = false;
    void call<number[]>('search_guide', { query: term, entries: texts }).then(indices => {
      if (!cancelled && indices) setMatches({ term, indices });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [term]);
  if (!term) return [];
  const words = term.split(/s+/);
  const results = matches?.term === term ? matches.indices.map(i => entries[i]) : entries.filter(entry => words.every(word => entry.text.includes(word)));
  return results.sort((a, b) => Number(b.title.toLowerCase().includes(term)) - Number(a.title.toLowerCase().includes(term)));
}

export function UsageGuideWindow({ settings }: { settings?: Settings }) {
  const [topic, setTopic] = useState<Topic>('快速上手');
  const [section, setSection] = useState(0);
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [highlight, setHighlight] = useState('');
  const main = useRef<HTMLElement>(null);
  const focusResult = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const term = query.trim().toLowerCase();
  const results = useGuideSearch(term);
  const first = topic === '快速上手';
  const folding = topic === '常见问题' || topic === '效率技巧';
  const page = topics.indexOf(topic);

  useEffect(() => {
    let disposed = false;
    // 指引真正可见后才记录首次展示，避免窗口创建失败吞掉下次入门提示。
    let frame = 0;
    const markVisible = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { void getCurrentWindow().isVisible().then(visible => {
        if (visible && !disposed) {
          document.removeEventListener('visibilitychange', markVisible);
          return call('mark_usage_guide_shown');
        }
      }).catch(e => { if (!disposed) setMessage(String(e)); }); });
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      event.preventDefault();
      if (search.current?.value) { setQuery(''); setSelected(0); search.current.focus(); }
      else void closeWindow();
    };
    document.addEventListener('visibilitychange', markVisible);
    document.addEventListener('keydown', escape);
    markVisible();
    return () => { disposed = true; document.removeEventListener('visibilitychange', markVisible); cancelAnimationFrame(frame); document.removeEventListener('keydown', escape); };
  }, []);
  useEffect(() => {
    const panel = main.current;
    if (!panel) return;
    if (term) return;
    panel.scrollTop = 0;
    if (highlight) {
      const item = panel.querySelector<HTMLElement>('[data-match]');
      if (item instanceof HTMLDetailsElement) item.open = true;
      if (focusResult.current) {
        focusResult.current = false;
        const heading = item?.querySelector<HTMLElement>('summary, h3') || panel.querySelector<HTMLElement>('.guide-map h3') || panel.querySelector('h2');
        heading?.focus({ preventScroll: true });
      }
      item?.scrollIntoView?.({ block: 'nearest' });
    }
    document.querySelector('.guide-sidebar [aria-current]')?.scrollIntoView?.({ block: 'nearest' });
  }, [topic, section, highlight, term]);
  useEffect(() => {
    document.getElementById('guide-result-' + selected)?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);

  function go(next: Topic, index = 0, match = '') {
    focusResult.current = !!match;
    setTopic(next); setSection(index); setHighlight(match); setSelected(0); setQuery('');
  }
  async function open(target: Destination | '开始使用') {
    try {
      if (target === '主窗口' || target === '开始使用') await call('window_action', { action: target === '主窗口' ? 'show' : 'start-using' });
      else if (target === '回收站') await openWindow('recycle-bin');
      else if (target === '闪云中心') {
        const account = await call<TeamStatus>('get_team_status');
        if (account.user && !account.user.mustChangePassword && (account.companyFiles || account.cloudCommands)) await openWindow('company-files');
        else await openWindow('settings', '', '', '账号与团队');
      } else await openWindow('settings', '', '', target);
    } catch (error) { setMessage(String(error)); }
  }
  function action(target: Destination) {
    return <Button variant="text" onClick={() => void open(target)}>{target === '主窗口' ? '前往' : '打开'}{target}</Button>;
  }
  const route = (delta: number) => {
    if (first && section + delta >= 0 && section + delta <= 2) go(topic, section + delta);
    else go(topics[page + delta], page === 1 && delta < 0 ? 2 : 0);
  };
  return <section className="client-window usage-guide-window"><Titlebar title="使用指引" minimize />
    <div className="settings-layout">
      <aside className="settings-sidebar guide-sidebar">
        <input ref={search} type="search" className="settings-search" placeholder="搜索使用方法" aria-label="搜索使用方法" value={query}
          aria-controls="guide-nav" aria-activedescendant={results[selected] ? 'guide-result-' + selected : undefined}
          onChange={event => { setQuery(event.target.value); setSelected(0); }} onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || !results.length) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault(); setSelected((selected + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
            } else if (event.key === 'Enter' && results[selected]) {
              event.preventDefault(); go(results[selected].topic, results[selected].index, term);
            }
          }} />
        <nav id="guide-nav" aria-label="指引主题">{term ? <>
          {results.map((item, i) => <Button key={item.title} tabIndex={i === selected ? 0 : -1} onFocus={() => setSelected(i)} id={'guide-result-' + i} variant="ghost" className={'guide-hit' + (i === selected ? ' active' : '')}
            onClick={() => go(item.topic, item.index, term)}><Highlight text={item.title} query={term} /><small>{item.topic}</small></Button>)}
          {!results.length && <small role="status">没有匹配的使用方法</small>}
        </> : groups.map(([group, pages]) => <div className="settings-group" key={group}><small>{group}</small>
          {pages.map(name => <Button key={name} variant="ghost" aria-current={topic === name ? 'page' : undefined} className={topic === name ? 'active' : ''} onClick={() => go(name)}>{name}</Button>)}
        </div>)}</nav>
      </aside>
      <div className="guide-page">
        <main ref={main} className="guide-content" key={topic + section + highlight}>
          <h2 tabIndex={-1}>{first ? lessons.快速上手[section].title : topic}{first && <small>{section + 1} / 3</small>}</h2>
          {first ? <><FirstSteps step={section} settings={settings} />{action(steps[section])}</> : topic === '认识闪语' ? <WindowMap selected={section} open={open} /> : <>
            {topic === '动态话术' && <VariablePractice />}
            {(topic === '快捷操作' || topic === '搜索与发送') && <ShortcutTable settings={settings} brief={topic === '搜索与发送'} />}
            {topic === '搜索与发送' && <p className="guide-note">当前搜索结果双击{settings?.phraseDoubleClick === 'send' ? '直接发送' : '插入到输入区'}，发送按键为 {settings?.enter === 'ctrl-enter' ? 'Ctrl+Enter' : 'Enter'}。</p>}
            {lessons[topic].map((lesson, i) => {
              const match = !!highlight && section === i;
              const title = <Highlight text={lesson.title} query={highlight} />;
              const body = <><p><Highlight text={lesson.body} query={highlight} /></p>{lesson.target && action(lesson.target)}</>;
              return folding ? <Fragment key={lesson.title}>
                {lesson.group && <h3 className="guide-group">{lesson.group}</h3>}
                <details data-match={match || undefined}><summary className="ui-disclosure">{title}</summary>{body}</details>
              </Fragment>
                : <section key={lesson.title} data-match={match || undefined}><h3 tabIndex={-1}>{title}</h3>{body}</section>;
            })}
          </>}
        </main>
        <footer className="guide-footer">
          <Button variant="ghost" onClick={() => void open('开始使用')}>开始使用</Button>
          {(page > 0 || section > 0) && <Button onClick={() => route(-1)}>上一步</Button>}
          {first && section === 2 ? <Button variant="primary" onClick={() => go('效率技巧')}>查看更多技巧</Button>
            : page < topics.length - 1 && <Button variant="primary" onClick={() => route(1)}>下一步</Button>}
        </footer>
      </div>
    </div><Feedback message={message} clear={() => setMessage('')} />
  </section>;
}
