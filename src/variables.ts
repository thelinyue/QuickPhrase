import type { Phrase } from './types';

export const variableKinds = { text: '文本输入', clipboard: '剪贴板', single: '单项选择', multiple: '多项选择', datetime: '日期时间' };
export type Variable = {
  name: string; kind: keyof typeof variableKinds; required?: boolean; always?: boolean;
  initial?: string; options?: string[]; custom?: boolean; multiline?: boolean;
  trim?: boolean; format?: string; pattern?: string;
};

export const formats = { any: '不限制', digits: '纯数字', alphanumeric: '英文字母和数字', phone: '中国大陆手机号', email: '邮箱地址', url: '网址', custom: '自定义正则表达式' };
export function variableTitle(field: Variable) {
  const rules = [field.name, variableKinds[field.kind], field.required ? '必填' : '选填'];
  if (field.kind === 'datetime') {
    rules.push(field.format === 'date' ? '当前日期' : field.format === 'time' ? '当前时间' : '当前日期和时间');
  } else if (field.kind === 'single' || field.kind === 'multiple') {
    rules.push(field.custom ? '可自定义输入' : '从选项中选择');
  } else {
    if (field.kind === 'clipboard') rules.push(field.trim ? '去除首尾空格' : '保留首尾空格');
    if (field.multiline) rules.push('多行输入');
    rules.push(formats[field.format as keyof typeof formats] || formats.any);
  }
  if (field.initial) rules.push('有默认值');
  return rules.join(' · ');
}

// 定义留在原文字块，避免改变附件位置、共享协议及备份结构。分隔符在 JSON 字符串内转义。
export function token(field: Variable) {
  return '⟦QP1:' + JSON.stringify(field).replaceAll('⟧', '\\u27e7').replaceAll('⟦', '\\u27e6') + '⟧';
}

export function parts(text: string): (string | Variable)[] {
  if (!text.includes('⟦QP1:')) return [text];
  const result: (string | Variable)[] = [];
  let start = 0;
  for (const match of text.matchAll(/⟦QP1:([^⟧]+)⟧/gu)) {
    let field: Variable;
    try { field = JSON.parse(match[1]); } catch { continue; }
    if (typeof field?.name !== 'string' || !Object.hasOwn(variableKinds, field.kind)) continue;
    if (match.index > start) result.push(text.slice(start, match.index));
    result.push(field);
    start = match.index + match[0].length;
  }
  if (start < text.length) result.push(text.slice(start));
  return result;
}

export function displayText(text: string) {
  if (!text.includes('⟦QP1:')) return text;
  return parts(text).map(p => typeof p === 'string' ? p : '⟦' + p.name + '⟧').join('');
}

export function variablesOf(phrase: Phrase) {
  const fields = new Map<string, Variable>();
  for (const segment of phrase.segments) for (const block of segment.blocks) {
    if (block.kind === 'text') for (const part of parts(block.text)) {
      if (typeof part !== 'string') fields.set(part.name, part);
    }
  }
  return [...fields.values()];
}

export function updateVariables(phrase: Phrase, change: (field: Variable) => Variable) {
  for (const segment of phrase.segments) for (const block of segment.blocks) {
    if (block.kind === 'text' && block.text.includes('⟦QP1:')) {
      block.text = parts(block.text).map(p => typeof p === 'string' ? p : token(change(p))).join('');
    }
  }
}
