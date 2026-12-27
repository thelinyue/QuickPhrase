import type { CSSProperties } from 'react';
import type { Category, Settings } from './types';

// 持久化标准色值，明暗和磨砂只影响绘制。每一列是同一色系。
export const colorModes = { light: '淡雅', soft: '柔和', vivid: '鲜艳', mixed: '混合' } as const;
const hues = ['红', '橙', '黄', '绿', '青', '蓝', '紫', '粉'];
function row(mode: 'light' | 'soft' | 'vivid', coverage: number, light: string[], dark: string[]) {
  return hues.map((hue, i) => ({ name: colorModes[mode] + hue, mode, hue, coverage, light: '#' + light[i], dark: '#' + dark[i] }));
}
const chromatic = [
  ...row('light', 82,
    ['fce4e4', 'fce6d5', 'f6edcf', 'e5eed6', 'd6eee8', 'dbe9f7', 'eee4f7', 'f4e1e9'],
    ['503438', '513d30', '4a432c', '354631', '284642', '304257', '413651', '503445']),
  ...row('soft', 88,
    ['ffb3b3', 'ffc18c', 'ffe08a', 'a9dda3', '8eddd0', '99c6ff', 'c8acf5', 'f5aacd'],
    ['7c3940', '80502c', '716022', '396738', '22655d', '315c89', '604781', '763e5b']),
  ...row('vivid', 94,
    ['ff6666', 'ff933d', 'ffcc33', '53c96b', '26c6b0', '549eff', 'aa7afa', 'f76ba7'],
    ['b82c3b', 'ab5008', '876706', '16733e', '00776a', '145ebe', '7b3abc', 'ab2869']),
];
const neutral = ['ffffff', 'f2f2f2', 'e4e4e4', 'cecece', 'aeaeae', '858585', '555555', '303030'];
export const categoryColors = [...chromatic, ...neutral.map((light, i) => ({
  name: ['白色', '雪白', '浅灰', '银灰', '中灰', '石灰', '深灰', '炭黑'][i], coverage: 98,
  light: '#' + light, dark: '#' + ['ffffff', 'dcdcdc', 'bbbbbb', '929292', '707070', '535353', '393939', '242424'][i],
}))];
export const defaultCategoryBackground = 'var(--category-default, #eef1f4)';
export type ColorPreview = { libraryId?: string; kind: Category['kind']; id?: string; color: string };

export function swatchInk(color: string) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const value = parseInt(color.slice(i, i + 2), 16) / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  });
  return .2126 * r + .7152 * g + .0722 * b > .179 ? '#000' : '#fff';
}
const presets = new Map([...categoryColors, { light: '#e3e8ef', dark: '#475766', coverage: 82 }].map(p => [p.light, p]));
export function categoryStyle(value = ''): CSSProperties {
  const light = value.toLowerCase();
  if (!/^#[0-9a-f]{6}$/.test(light)) return {};
  const preset = presets.get(light);
  const dark = preset?.dark ?? light;
  return {
    '--category-light': light, '--category-dark': dark, '--category-light-ink': swatchInk(light),
    '--category-dark-ink': swatchInk(dark), '--category-coverage': (preset?.coverage ?? 98) + '%',
  } as CSSProperties;
}

export function nextGroupColor(categories: Category[], parentId: string, mode: Settings['groupColorMode'] = 'soft') {
  const siblings = categories.filter(c => c.parentId === parentId).sort((a, b) => a.position - b.position);
  const used = siblings.map(c => c.background?.toLowerCase());
  const lastHue = chromatic.find(c => c.light === used.at(-1))?.hue;
  // 混合档交错三个明度，先用完每种颜色，再从使用次数最少的颜色中轮换。
  const pool = mode === 'mixed' ? chromatic.map((_, i) => chromatic[(i % 3) * 8 + i % 8]) : chromatic.filter(c => c.mode === mode);
  const counts = new Map<string, number>();
  for (const color of used) counts.set(color, (counts.get(color) ?? 0) + 1);
  const min = Math.min(...pool.map(c => counts.get(c.light) ?? 0));
  const available = pool.filter(c => (counts.get(c.light) ?? 0) === min);
  return (available.find(c => c.hue !== lastHue) ?? available[0]).light;
}
