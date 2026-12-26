import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { searchHitKey, type SearchHit } from './types';
import { revealSelectedRow, WindowedRows } from './WindowedRows';

/** 两处搜索共用先话术后文件的顺序；选中、编号和投递均使用该顺序，组内保持查询顺序。 */
export const orderSearchResults = (hits: SearchHit[]) => [...hits.filter(hit => hit.kind === 'phrase'), ...hits.filter(hit => hit.kind === 'file')];

export function SearchResults({ results, selectedIndex, renderRow, onPhraseRange }: {
  onPhraseRange?: (range: { start: number; end: number }) => void;
  results: SearchHit[]; selectedIndex: number; renderRow: (hit: SearchHit, index: number) => ReactNode;
}) {
  const firstGroup = useRef<HTMLDivElement>(null);
  const selectedKey = results[selectedIndex] && searchHitKey(results[selectedIndex]);
  useLayoutEffect(() => {
    revealSelectedRow(firstGroup.current?.closest('#search-results, .quick-search-results') ?? null, selectedIndex);
  }, [selectedKey, selectedIndex]);
  const firstFile = results.findIndex(hit => hit.kind === 'file');
  const phrases = firstFile < 0 ? results.length : firstFile;
  const groups = [{ label: '话术', count: phrases, offset: 0 }, { label: '文件', count: results.length - phrases, offset: phrases }];
  return <>{groups.filter(group => group.count).map(group => <div ref={group.offset === 0 ? firstGroup : undefined} className="search-result-group" role="group" aria-label={group.label} key={group.label}>
    <div className="search-group-title" aria-hidden="true">{group.label}</div>
    <WindowedRows onRange={group.offset === 0 ? onPhraseRange : undefined} count={group.count} total={results.length} offset={group.offset} renderRow={i => renderRow(results[i], i)} />
  </div>)}</>;
}
