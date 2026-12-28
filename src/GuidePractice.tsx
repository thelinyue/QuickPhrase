import { useState } from 'react';
import { Button, Icon } from './ui';
import { lessons, type Destination } from './guideTopics';
import { searchShortcutLabel } from './SearchShortcutInput';
import type { Settings } from './types';

export function ShortcutTable({ settings, brief }: { settings?: Settings; brief?: boolean }) {
  const key = (value: string | undefined, fallback: string) => searchShortcutLabel(value ?? fallback) || '未设置';
  const rows = [
    ['全局', key(settings?.searchHotkey, 'Q'), '搜索主窗口话术'],
    ['目标输入区', key(settings?.quickSearchHotkey, 'Slash'), '打开快捷搜索'],
    ['全局', key(settings?.windowHotkey, 'W'), '显示或隐藏窗口'],
    ['全局', key(settings?.commonHotkey, 'E'), '定位常用短语'],
    ['搜索结果', '↑ ↓', '选择上一条或下一条'],
    ['主窗口搜索', 'Enter', '插入到输入区'],
    ['快捷搜索', 'Enter', '直接发送选中的话术'],
    ['同键候选', 'Space', '插入到输入区'],
    ['同键候选', 'Enter', '直接发送'],
    ['常用短语', 'Enter', '直接发送'],
    ['整理列表', 'Ctrl + 单击', '多选'],
    ['整理列表', 'Shift + 单击', '连续选择'],
  ];
  return <table className="guide-table"><thead><tr><th>场景</th><th>按键</th><th>操作</th></tr></thead>
    <tbody>{rows.slice(0, brief ? 4 : rows.length).map(([scope, shortcut, action]) => <tr key={scope + action}><td>{scope}</td><td><kbd>{shortcut}</kbd></td><td>{action}</td></tr>)}</tbody>
  </table>;
}

export function FirstSteps({ step, settings }: { step: number; settings?: Settings }) {
  if (step === 2) return <><ShortcutTable brief settings={settings} /><p>试着在主窗口搜索「问候」，按 ↑ ↓ 选中结果，按 Enter 插入。快捷搜索里选中话术后按 Enter 会直接发送。</p></>;
  if (step === 1) return <>
    <div className="guide-example"><strong>记事本</strong><p>您好，请问有什么可以帮您？</p></div>
    <ol className="guide-steps"><li>打开记事本，点击空白输入区。</li><li>回到闪语，单击刚保存的「问候语」。</li><li>在记事本里检查文字，也可选中话术按 Enter 插入。</li></ol>
    <p className="guide-note">话术列表单击添加到输入区，双击或点击折翼图标直接发送。企业微信和钉钉会把已有草稿一起发出。中断后请先核对实际结果。</p>
  </>;
  return <>
    <div className="guide-example"><div><Icon name="phrase-text" />个人话术<span>售前咨询</span></div>
      <strong>问候语</strong><p>您好，请问有什么可以帮您？</p></div>
    <ol className="guide-steps">
      <li><h3>创建分类</h3>在「个人话术」点击「新增一级分类」，输入「售前咨询」。已有分类时可以直接选用。</li>
      <li><h3>添加话术</h3>点击「新增话术」或右键列表空白处新增，标题填写「问候语」。</li>
      <li><h3>填写正文并保存</h3>输入上面的示例或自己的常用回复，保存后在列表找到它。</li>
    </ol>
  </>;
}

const regions = ['闪语', '个人话术 · 共享 · 文件', '售前咨询　售后服务', '常见问题', '发货时间', '好的　收到　稍等', '搜索话术', '设置'];
const icons = ['dock', 'users', 'folder', 'down', 'phrase-text', 'plus', 'search', 'settings'];
export function WindowMap({ selected, open }: { selected: number; open: (target: Destination) => void }) {
  const [index, setIndex] = useState(selected);
  const lesson = lessons.认识闪语[index];
  const target = lesson.target;
  return <div className="guide-map">
    <div className="guide-model" role="group" aria-label="主窗口示意">
      {regions.map((label, i) => <Button variant="ghost" key={label} aria-pressed={i === index} aria-label={lessons.认识闪语[i].title}
        onFocus={() => setIndex(i)} onPointerEnter={() => setIndex(i)} onClick={() => setIndex(i)}>
        <Icon name={icons[i]} />{label}{i === 0 && <><Icon name="pin" /><Icon name="menu" /></>}
      </Button>)}
    </div>
    <section aria-live="polite"><h3 tabIndex={-1}>{lesson.title}</h3><p>{lesson.body}</p>
      {target && <Button onClick={() => open(target)}>打开{target}</Button>}</section>
  </div>;
}

/** 练习只使用组件内的虚拟数据。示例剪贴板和预览都不触发系统读取、保存或投递。 */
export function VariablePractice() {
  const [name, setName] = useState('张先生');
  const [kind, setKind] = useState('售后咨询');
  const [date, setDate] = useState('2026-12-28');
  const [items, setItems] = useState(['订单号']);
  const [sample, setSample] = useState(false);
  return <section className="guide-practice">
    <h3>试填变量</h3>
    <p>您好，<mark>客户姓名</mark>，您的<mark>服务类型</mark>已经收到。</p>
    <div className="guide-fields">
      <label>客户姓名<input value={name} onChange={e => setName(e.target.value)} /></label>
      <label>服务类型<select value={kind} onChange={e => setKind(e.target.value)}><option>售后咨询</option><option>配送申请</option></select></label>
      <label>回复日期<input type="date" value={date} onChange={e => setDate(e.target.value)} /></label>
    </div>
    <div className="guide-checks">需要确认{['订单号', '收货地址'].map(item => <label key={item}><input type="checkbox" checked={items.includes(item)} onChange={e => setItems(e.target.checked ? [...items, item] : items.filter(value => value !== item))} />{item}</label>)}
      <label><input type="checkbox" checked={sample} onChange={e => setSample(e.target.checked)} />使用示例剪贴板</label></div>
    <div className="guide-example" aria-live="polite"><strong>效果预览</strong>
      <p>您好，{name || '客户'}，您的{kind}已经收到。{sample && '工单号 QP-1001。'}</p>
      <p>{name || '客户'}，{items.length > 0 && '请确认' + items.join('、') + '。'}我们会在{date || '约定日期'}前回复您。</p>
    </div>
  </section>;
}
