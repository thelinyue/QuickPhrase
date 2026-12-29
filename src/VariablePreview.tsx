import type { Segment } from './types';
import { parts, variableOutput, type Variable } from './variables';

type Part = string | { field: string };
export type PreviewEdits = Record<string, Part[]>;

// 文本框按 UTF-16 偏移编辑。只把本次替换触及的引用转为文字，同名引用仍可独立联动。
function editParts(items: Part[], rendered: string[], next: string, caret: number) {
  const previous = rendered.join('');
  let start = 0;
  while (start < caret && previous[start] === next[start]) start++;
  let end = previous.length;
  let nextEnd = next.length;
  while (end > start && nextEnd > start && previous[end - 1] === next[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  const result: Part[] = [];
  function append(part: Part) {
    const last = result.at(-1);
    if (typeof part === 'string' && typeof last === 'string') result[result.length - 1] = last + part;
    else if (part) result.push(part);
  }
  let offset = 0;
  let inserted = false;
  items.forEach((part, index) => {
    const value = rendered[index];
    const limit = offset + value.length;
    if (limit <= start) append(part);
    else {
      if (!inserted) {
        append(value.slice(0, Math.max(0, start - offset)));
        append(next.slice(start, nextEnd));
        inserted = true;
      }
      if (offset >= end) append(part);
      else if (limit > end) append(value.slice(end - offset));
    }
    offset = limit;
  });
  if (!inserted) append(next.slice(start, nextEnd));
  return result;
}

export function VariablePreview({ segments, fields, values, active, edits, update, disabled }: {
  segments: Segment[]; fields: Variable[]; values: Record<string, string>; active: string;
  edits: PreviewEdits; update: (next: PreviewEdits) => void; disabled: boolean;
}) {
  const outputs = new Map(fields.map(field => [field.name, variableOutput(field, values[field.name] || '')]));
  return segments.map((segment, si) => <div className="preview-section" key={si}>
    {segment.blocks.map((block, bi) => {
      if (block.kind !== 'text') return <span className="preview-material" key={bi}>【{block.name}】</span>;
      const key = si + ':' + bi;
      const items = edits[key] ?? parts(block.text).map(item => typeof item === 'string' ? item : { field: item.name });
      const rendered = items.map(item => (typeof item === 'string' ? item : outputs.get(item.field) ?? '').replace(/\r\n?/g, '\n'));
      const label = segments.length === 1 && segment.blocks.length === 1 ? '预览正文' : `第${si + 1}段第${bi + 1}块预览正文`;
      return <div className="preview-text" key={bi}>
        <div aria-hidden="true">{items.map((part, i) => typeof part === 'string' ? rendered[i] :
          <span key={i} className={part.field === active ? 'variable-chip current' : 'variable-chip'}>{rendered[i]}</span>)}</div>
        <textarea rows={1} aria-label={label} value={rendered.join('')} disabled={disabled}
          onChange={e => update({ ...edits, [key]: editParts(items, rendered, e.target.value, e.target.selectionStart) })} />
      </div>;
    })}
  </div>);
}
