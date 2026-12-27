import { useState } from 'react';
import { Button, Icon } from './ui';

const tabIcons = {
  常用设置: 'settings', 界面设置: 'eye', 吸附设置: 'dock', 搜索与发送: 'search', 快捷键: 'keyboard',
  账号与团队: 'users', 'AI 连接': 'spark', 导入数据: 'download', 导出数据: 'upload', 数据管理: 'folder', 关于: 'info',
};
type Tab = keyof typeof tabIcons;
const groups: [string, Tab[]][] = [
  ['使用偏好', ['常用设置', '界面设置', '吸附设置', '搜索与发送', '快捷键']],
  ['账号与服务', ['账号与团队', 'AI 连接']],
  ['本地数据', ['导入数据', '导出数据', '数据管理']],
  ['', ['关于']],
];
const aliases: Record<string, Tab> = {
  缓存管理: '数据管理', 存储与缓存: '数据管理', 界面与主题: '界面设置', 窗口与吸附: '吸附设置', 关于闪语: '关于',
  账号: '账号与团队', 共享话术: '账号与团队', 账号与同步: '账号与团队', 账号与共享: '账号与团队',
};
export const hasTab = (name: string): name is Tab => Object.hasOwn(tabIcons, name);
export const accountTab = (tab: string) => Object.hasOwn(aliases, tab) ? aliases[tab] : tab;
export function initialSettingsTab(name: string) {
  const tab = accountTab(name);
  return hasTab(tab) ? tab : '常用设置';
}

// 用控件的 data-setting 定位；别名仅用于搜索，不占用设置页的文字空间。
const entries: [Tab, string, string, string?][] = [
  ['常用设置', '开机启动', 'startup', '自启'], ['常用设置', '最小化到托盘', 'tray'],
  ['常用设置', '悬浮窗', 'showFloatingOnMinimize'], ['常用设置', '贴边隐藏', 'edgeAutoHide', '停留展开'],
  ['界面设置', '主题风格', 'theme', '系统 颜色 配色'], ['界面设置', '外观', 'appearance', '深色 浅色 跟随系统 夜间'],
  ['界面设置', '全局磨砂', 'mainBlur', '透明度 模糊 亚克力'], ['界面设置', '话术字体大小', 'fontSize', '字号'],
  ['界面设置', '标题颜色', 'titleColor'], ['界面设置', '分类背景色', 'phraseCategoryColor', '配色'],
  ['界面设置', '自动配色', 'autoGroupColor'], ['界面设置', '话术显示模式', 'showTitle', '正文 摘要'],
  ['界面设置', '分类高度', 'categoryHeight'], ['界面设置', '文件分类高度', 'fileCategoryHeight'],
  ['界面设置', '主窗口短语行数', 'commonHeight'], ['界面设置', '底部短语行数', 'dockCommonRows'],
  ['界面设置', '显示顺序', 'mainTabOrder'], ['界面设置', '话术序号', 'showNumbers'],
  ['界面设置', '常用短语', 'showCommon'], ['界面设置', '主窗口置顶', 'pinned'], ['界面设置', '主窗口搜索', 'showSearch'],
  ['吸附设置', '侧栏吸附', 'dock', '跟随 窗口'], ['吸附设置', '吸附软件', 'dockWecom', '企微 企业微信 钉钉'],
  ['吸附设置', '跟随位置', 'dockSide', '左侧 右侧'], ['搜索与发送', '发送按键', 'enter', '回车 Enter'],
  ['搜索与发送', '搜索结果双击', 'phraseDoubleClick', '直接发送 插入'], ['搜索与发送', '分段间隔', 'interval', '延时'],
  ['搜索与发送', '匹配方式', 'searchMode', '模糊 精确'], ['搜索与发送', '使用结果后', 'exitSearch', '退出 保留搜索'],
  ['快捷键', '主窗口搜索', 'searchHotkey', 'Alt Q'], ['快捷键', '快捷搜索', 'quickSearchHotkey', '斜杠 /'],
  ['快捷键', '序号快捷键', 'sequenceHotkeys'], ['快捷键', '自定义快捷键', 'customHotkeys'],
  ['账号与团队', '账号与团队', '', '登录 注册 闪云 共享 同步 订阅 密码'], ['AI 连接', 'AI 连接', '', 'MCP'],
  ['导入数据', '导入数据', '', '备份 恢复'], ['导出数据', '导出数据', '', '备份'],
  ['数据管理', '本地数据目录', 'directory', '存储 迁移'], ['数据管理', '本地缓存', 'cache', '清理 缩略图'],
  ['数据管理', '删除内容', 'remove', '清空'], ['关于', '关于闪语', '', '版本 更新'],
];

export function SettingsSidebar({ tab, version, onSelect }: { tab: string; version?: string; onSelect: (tab: string, target?: string) => void }) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const matches = entries.filter(([page, title, , aliases]) => [page, title, aliases].join(' ').toLowerCase().includes(term));
  const recycle = <Button variant="ghost" onClick={() => onSelect('回收站')}><Icon name="recycle" />回收站</Button>;
  return <aside className="settings-sidebar">
    <input className="settings-search" type="search" placeholder="搜索设置" aria-label="搜索设置" value={query}
      onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' && query) { event.stopPropagation(); event.preventDefault(); setQuery(''); }
        if (event.key === 'Enter' && term) {
          event.preventDefault();
          if (matches.length) onSelect(matches[0][0], matches[0][2]);
          else if ('回收站'.includes(term)) onSelect('回收站');
        }
      }} />
    <nav aria-label="设置导航">{term ? <>
      {matches.map(([page, title, target]) => <Button variant="ghost" key={page + target} className="settings-match"
        title={page + ' · ' + title} onClick={() => onSelect(page, target)}><span>{title}</span>{title !== page && <small>{page}</small>}</Button>)}
      {'回收站'.includes(term) ? recycle : !matches.length && <small role="status">没有匹配的设置</small>}
    </> : groups.map(([group, pages]) => <div key={group} className="settings-group">
      {group && <small>{group}</small>}
      {pages.map(page => <Button variant="ghost" key={page} className={tab === page ? 'active' : ''} aria-current={tab === page ? 'page' : undefined}
        onClick={() => { if (tab !== page) onSelect(page); }}><Icon name={tabIcons[page]} />{page}</Button>)}
      {group === '本地数据' && recycle}
    </div>)}</nav>
    <div className="settings-brand"><span>闪语</span>{version && <small>{version}</small>}</div>
  </aside>;
}
