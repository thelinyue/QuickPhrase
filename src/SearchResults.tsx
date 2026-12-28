import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { searchHitKey, type SearchHit, type CloudSearchHit } from './types';
import { revealSelectedRow, WindowedRows } from './WindowedRows';

/** 两处搜索共用先话术后文件的顺序；选中、编号和投递均使用该顺序，组内保持查询顺序。 */
export const orderSearchResults = <T extends SearchHit>(hits: T[]) => [...hits.filter(hit => hit.kind === 'phrase'), ...hits.filter(hit => hit.kind === 'file')];

export function SearchResults<T extends SearchHit | CloudSearchHit>({ results, selectedIndex, renderRow, onPhraseRange, doubleLine }: {
  doubleLine?: boolean;
  onPhraseRange?: (range: { start: number; end: number }) => void;
  results: T[]; selectedIndex: number; renderRow: (hit: T, index: number) => ReactNode;
}) {
  const firstGroup = useRef<HTMLDivElement>(null);
  const selectedKey = results[selectedIndex] && searchHitKey(results[selectedIndex]);
  useLayoutEffect(() => {
    revealSelectedRow(firstGroup.current?.closest('#search-results, .quick-search-results') ?? null, selectedIndex);
  }, [selectedKey, selectedIndex, doubleLine]);
  const groups: { label: string; count: number; offset: number }[] = [];
  const labels = { phrase: '话术', file: '文件', knowledge: '知识', command: '命令' };
  for (const [offset, hit] of results.entries()) {
    const label = labels[hit.kind], previous = groups.at(-1);
    if (previous?.label === label) previous.count++;
    else groups.push({ label, count: 1, offset });
  }
  return <>{groups.map(group => <div ref={group.offset === 0 ? firstGroup : undefined} className="search-result-group"
    data-double-line={doubleLine && results[group.offset].kind === 'phrase' || undefined} role="group" aria-label={group.label} key={group.label}>
    <div className="search-group-title" aria-hidden="true">{group.label}</div>
    <WindowedRows onRange={group.offset === 0 ? onPhraseRange : undefined} count={group.count} total={results.length} offset={group.offset} renderRow={i => renderRow(results[i], i)} />
  </div>)}</>;
}
