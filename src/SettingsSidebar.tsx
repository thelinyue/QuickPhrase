import { useLayoutEffect, useRef, useState } from 'react';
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
  ['常用设置', '最小化显示悬浮窗', 'showFloatingOnMinimize'], ['常用设置', '贴边隐藏', 'edgeAutoHide', '停留展开'],
  ['界面设置', '主题风格', 'theme', '系统 颜色 配色'], ['界面设置', '外观', 'appearance', '深色 浅色 跟随系统 夜间'],
  ['界面设置', '全局磨砂', 'mainBlur', '透明度 模糊 亚克力'], ['界面设置', '话术字体大小', 'fontSize', '字号'],
  ['界面设置', '标题颜色', 'titleColor'], ['界面设置', '分类背景色', 'phraseCategoryColor', '配色'],
  ['界面设置', '支持窗口自由拉宽拉窄', 'freeResize'], ['界面设置', '记住主窗口吸附状态', 'rememberDock'],
  ['界面设置', '显示底部吸附常用短语', 'dockCommon'], ['界面设置', '单个分类背景色', 'categoryColor'],
  ['界面设置', '新增二级分类自动配色', 'autoGroupColor', '分类配色偏好'], ['界面设置', '二级分类下的话术', 'expand', '默认展开 默认收起'],
  ['界面设置', '新增话术自动设置标题背景色', 'autoPhraseBackground'], ['界面设置', '话术显示模式', 'showTitle', '正文 摘要 显示标题和内容 只显示标题 只显示内容 只显示正文'],
  ['界面设置', '标题与内容排列', 'doubleLinePhrases', '单行显示 双行显示 两行 分行'],
  ['界面设置', '一级分类布局', 'categoryLayout', '左侧 右侧 纵向 顶部 换行 分类行数'],
  ['界面设置', '分类高度', 'categoryHeight'], ['界面设置', '文件分类高度', 'fileCategoryHeight'],
  ['界面设置', '主窗口短语行数', 'commonHeight'], ['界面设置', '底部短语行数', 'dockCommonRows'],
  ['界面设置', '显示顺序', 'mainTabOrder'], ['界面设置', '显示话术序号', 'showNumbers'],
  ['界面设置', '常用短语', 'showCommon', '显示主窗口常用短语'], ['界面设置', '主窗口置顶', 'pinned'], ['界面设置', '主窗口搜索', 'showSearch', '显示主窗口搜索功能'],
  ['吸附设置', '侧栏吸附', 'dock', '跟随 窗口'], ['吸附设置', '吸附软件', 'dockWecom', '企微 企业微信 钉钉'],
  ['吸附设置', '侧栏高度', 'customDockHeight', '自定义高度 窗口高度 双屏 跨屏'],
  ['吸附设置', '跟随位置', 'dockSide', '左侧 右侧'], ['搜索与发送', '发送按键', 'enter', '回车 Enter'],
  ['搜索与发送', '搜索结果双击', 'phraseDoubleClick', '直接发送 插入'], ['搜索与发送', '分段间隔', 'interval', '延时'],
  ['搜索与发送', '匹配方式', 'searchMode', '模糊匹配 精确匹配'], ['搜索与发送', '使用结果后', 'exitSearch', '退出 保留搜索'],
  ['快捷键', '主窗口搜索', 'searchHotkey', 'Alt Q'], ['快捷键', '快捷搜索', 'quickSearchHotkey', '斜杠 /'],
  ['快捷键', '显示／隐藏侧栏', 'windowHotkey', '显示/隐藏侧栏 显示侧栏'], ['快捷键', '定位到常用短语', 'commonHotkey'],
  ['快捷键', '全局生效', 'globalPhraseHotkeys', '生效范围'], ['快捷键', '序号直接发送', 'sequenceDirectSend'],
  ['快捷键', '序号快捷键', 'sequenceHotkeys', '序号话术快捷键'], ['快捷键', '序号绑定', 'sequenceBindingTarget', '发送序号'], ['快捷键', '自定义快捷键', 'customHotkeys'],
  ['账号与团队', '账号与团队', '', '登录 退出登录 注册账号 闪云 共享话术 成员话术 个人同步 订阅 修改密码 外网 局域网 修改连接'], ['AI 连接', 'AI 连接', '', 'MCP'],
  ['导入数据', '导入数据', '', '备份 恢复 导入话术 导入Excel 下载文字模板 预览导入 选择文件'], ['导入数据', '导入选项', 'importOptions'], ['导出数据', '导出数据', '', '完整备份 导出话术 Excel'],
  ['数据管理', '本地数据目录', 'directory', '存储 迁移 更换目录 打开数据文件夹 导出日志 诊断日志 日志'], ['数据管理', '本地缓存', 'cache', '清理缩略图 清理临时文件 打开缓存文件夹'],
  ['数据管理', '删除内容', 'remove', '清空 删除个人话术 删除常用短语'], ['关于', '关于闪语', '', '版本'],
  ['关于', '软件更新', 'update', '检查更新 查看更新 检查正式版'], ['关于', '更新设置', 'updatePreferences', '自动检查更新 工具商店'], ['关于', '更新通道', 'updateChannel', 'Beta 测试版 正式版'], ['关于', '下载线路', 'updateRoute', '自定义代理 恢复默认线路'],
];

export function SettingsSidebar({ tab, version, onSelect }: { tab: string; version?: string; onSelect: (tab: string, target?: string) => void }) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const term = query.trim().toLowerCase();
  const navigation = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (term) {
      navigation.current?.querySelector('.active')?.scrollIntoView?.({ block: 'nearest' });
      return;
    }
    navigation.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [tab, term, selected]);
  const matches = entries.filter(([page, title, , aliases]) => [page, title, aliases].join(' ').toLowerCase().includes(term));
  return <aside className="settings-sidebar">
    <input className="settings-search" type="search" placeholder="搜索设置" aria-label="搜索设置" value={query}
      aria-controls="settings-nav" aria-activedescendant={term && matches[selected] ? 'setting-result-' + selected : undefined}
      onChange={event => { setQuery(event.target.value); setSelected(0); }} onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape' && query) { event.stopPropagation(); event.preventDefault(); setQuery(''); }
        if (!term || !matches.length) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          setSelected((selected + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          const [page, , target] = matches[selected];
          onSelect(page, target);
        }
      }} />
    <nav id="settings-nav" ref={navigation} aria-label="设置导航">{term ? <>
      {matches.map(([page, title, target], index) => <Button variant="ghost" key={page + target} id={'setting-result-' + index}
        tabIndex={index === selected ? 0 : -1} onFocus={() => setSelected(index)} className={'settings-match' + (index === selected ? ' active' : '')}
        title={page + ' · ' + title} onClick={() => onSelect(page, target)}><span>{title}</span>{title !== page && <small>{page}</small>}</Button>)}
      {!matches.length && <small role="status">没有匹配的设置</small>}
    </> : groups.map(([group, pages]) => <div key={group} className="settings-group">
      {group && <small>{group}</small>}
      {pages.map(page => <Button variant="ghost" key={page} className={tab === page ? 'active' : ''} aria-current={tab === page ? 'page' : undefined}
        onClick={() => { if (tab !== page) onSelect(page); }}><Icon name={tabIcons[page]} />{page}</Button>)}
    </div>)}</nav>
    <div className="settings-brand"><span>闪语</span>{version && <small>{version}</small>}</div>
  </aside>;
}
