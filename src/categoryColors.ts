import type { Category } from './types';

// 保存浅色值，和旧库、备份及共享库沿用同一个 background 字段。
export const categoryColors = [
  { name: '雾蓝', light: '#dbe9f7', dark: '#345978' },
  { name: '青绿', light: '#d6eee8', dark: '#2e6159' },
  { name: '浅紫', light: '#eee4f7', dark: '#654c82' },
  { name: '暖杏', light: '#fce6d5', dark: '#834a32' },
  { name: '灰粉', light: '#f4e1e9', dark: '#78465c' },
  { name: '沙黄', light: '#f6edcf', dark: '#6c5526' },
  { name: '豆绿', light: '#e5eed6', dark: '#4c6233' },
  { name: '蓝灰', light: '#e3e8ef', dark: '#475766' },
] as const;

export const defaultCategoryBackground = 'var(--category-default, #eef1f4)';

export function categoryBackground(value: string | undefined, selected: boolean) {
  const color = value?.toLowerCase() ?? '';
  const preset = categoryColors.find(item => item.light === color);
  if (preset) return selected ? preset.dark : preset.light;
  if (!/^#[0-9a-f]{6}$/.test(color)) return selected ? '#445160' : defaultCategoryBackground;
  // 旧自定义色继续保留原色系，两种状态分别保证黑字和白字可读。
  return selected ? `color-mix(in srgb, ${color} 27%, #263442)` : `color-mix(in srgb, ${color} 45%, white)`;
}

export function nextGroupColor(categories: Category[], parentId: string) {
  const siblings = categories.filter(category => category.parentId === parentId).sort((a, b) => a.position - b.position);
  const colors = siblings.map(category => category.background?.toLowerCase() ?? '');
  const unused = categoryColors.find(color => !colors.includes(color.light));
  const previous = categoryColors.findIndex(color => color.light === colors.at(-1));
  return (unused ?? categoryColors[(previous + 1) % categoryColors.length]).light;
}

/** 共享库的空色只用于显示。分类主键派生起点，刷新与重排后颜色一致。 */
export function sharedCategoryColor(id: string) {
  let offset = 0;
  for (const character of id) offset += character.charCodeAt(0);
  return categoryColors[offset % categoryColors.length].light;
}
