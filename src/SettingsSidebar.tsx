import { Button, Icon } from './ui';

const tabIcons = {
  常用设置: 'settings', 界面设置: 'eye', 吸附设置: 'dock', 账号与团队: 'users', 'AI 连接': 'spark',
  导入数据: 'download', 导出数据: 'upload', 快捷键: 'keyboard', 数据管理: 'folder', 关于: 'info',
};
const tabs = Object.keys(tabIcons) as (keyof typeof tabIcons)[];
export const hasTab = (name: string): name is keyof typeof tabIcons => Object.hasOwn(tabIcons, name);
export const accountTab = (tab: string) => tab === '缓存管理' ? '数据管理' : ['账号', '共享话术', '账号与同步', '账号与共享'].includes(tab) ? '账号与团队' : tab;
export function initialSettingsTab(name: string) {
  const tab = accountTab(name);
  return hasTab(tab) ? tab : tabs[0];
}

export function SettingsSidebar({ tab, version, onSelect }: { tab: string; version?: string; onSelect: (tab: string) => void }) {
  return <aside className="settings-sidebar">
    <nav>{tabs.map(t => <Button variant="ghost" key={t} className={tab === t ? 'active' : ''} onClick={() => { if (tab !== t) onSelect(t); }}><Icon name={tabIcons[t]} />{t}</Button>)}</nav>
    <div className="settings-brand"><span>闪语</span>{version && <small>{version}</small>}</div>
  </aside>;
}
