import { layoutWindow, mainWindow, sessionClosed } from './window-session.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chromium, errors } from 'playwright';

// 隔离数据、隐藏窗口，只通过 CDP 操作 DOM。原生菜单实际创建和读取，弹出与实体点击不执行。
const repo = process.cwd(), evidence = path.join(repo, '.build', 'category-menus-' + Date.now());
await fs.mkdir(evidence, { recursive: true });
const server = net.createServer();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
await new Promise(resolve => server.close(resolve));
// 后台桌面上的主窗常被子窗口遮挡，保持渲染以便等待动画帧和截图。
const app = spawn(path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: {
  ...process.env, SHANYU_TEST_DATA_DIR: path.join(evidence, 'data'),
  WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--disable-backgrounding-occluded-windows --remote-debugging-port=' + port,
} });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, page, settings; const results = [], menus = [];
const invoke = (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
const transfer = async (cmd, args = {}, devicePart = false) => {
  const [library, account] = await Promise.all([invoke('get_library'), invoke('get_team_status')]);
  return invoke(cmd, { merge: false, restoreSettings: false, operationId: randomUUID(), ...args, target: { source: 'private', libraryId: library.libraryId, sessionEpoch: account.sessionEpoch, devicePart } });
};
const check = (label, fn) => fn().then(() => { results.push(label); console.log('通过：' + label); });
// 隐藏主窗有时不提交截图帧，DOM 尺寸与交互断言仍可完成。
const captureMain = async name => {
  try { await page.screenshot({ path: path.join(evidence, name), timeout: 3000 }); }
  catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
    console.warn('隐藏主窗口未生成截图：' + name);
  }
};
const click = async locator => { await locator.waitFor(); for (let i = 0; i < 30 && !(await locator.isEnabled()); i++) await delay(50); assert.ok(await locator.isEnabled()); await locator.evaluate(el => el.click()); };
const setInput = async (view, selector, value) => view.locator(selector).evaluate((el, value) => { const prototype = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(prototype, 'value').set; setter.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); }, value);
const submit = async () => { await page.locator('dialog form').evaluate(form => form.requestSubmit()); await page.locator('dialog').waitFor({ state: 'detached' }); };
async function openMenu(locator, right = false) {
  await page.evaluate(() => { window.__categoryQA.menu = null; document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
  await page.locator('.context-menu').waitFor({ state: 'detached' });
  if (right) await locator.evaluate(el => { const box = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 })); });
  else await click(locator);
  await page.waitForFunction(() => document.querySelector('.category-context-menu') || window.__categoryQA.menu?.ready);
  if (await page.locator('.category-context-menu').count()) {
    const items = await page.locator('.category-context-menu [role="menuitem"]').evaluateAll(buttons => buttons.map(b => ({ text: b.textContent, enabled: !b.disabled })));
    await page.evaluate(items => { window.__categoryQA.menu = { kind: 'dom', ready: true, items }; }, items);
    menus.push(items); return items;
  }
  const native = await page.evaluate(async () => {
    const menu = window.__categoryQA.menu;
    const entries = await window.__TAURI_INTERNALS__.invoke('plugin:menu|items', { rid: menu.rid, kind: 'Menu' });
    return Promise.all(entries.map(async ([rid, id, kind]) => ({ rid, id, kind, text: await window.__TAURI_INTERNALS__.invoke('plugin:menu|text', { rid, kind }), enabled: await window.__TAURI_INTERNALS__.invoke('plugin:menu|is_enabled', { rid, kind }) })));
  });
  menus.push(native.map(({ text, enabled }) => ({ text, enabled }))); return native;
}
const action = async text => {
  if (await page.evaluate(() => window.__categoryQA.menu?.kind === 'dom')) { await click(page.getByRole('menuitem', { name: text, exact: true })); return; }
  await page.evaluate(text => {
  const item = window.__categoryQA.menu.items.find(i => i.text === text);
  if (!item || item.enabled === false) throw new Error('菜单项不可操作：' + text);
  const channel = Number(item.handler.split(':')[1]);
  window.__TAURI_INTERNALS__.runCallback(channel, { index: 0, message: 'qa-menu-action' });
  }, text);
};
const hook = async view => view.evaluate(() => {
  if (window.__categoryQA) return;
  const original = window.fetch.bind(window);
  window.__categoryQA = { menu: null, savePath: null, commands: [], heights: [], deliveries: [], mockDelivery: false };
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname !== 'ipc.localhost') return original(input, init);
    const command = decodeURIComponent(url.pathname.slice(1)); let args = JSON.parse(init.body);
    const qa = window.__categoryQA; qa.commands.push(command);
    if (command === 'set_common_dock_height') qa.heights.push(args.height);
    const response = value => new Response(JSON.stringify(value), { headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' } });
    // 发送交互只记录路由参数，绝不执行系统焦点、剪贴板或按键操作。
    // 模拟系统策略，避免验收时修改用户的 Windows 个性化设置或拉起系统页面。
    if (command === 'apply_windows_theme' && qa.blurIssue) return response({ acrylic: false, issue: qa.blurIssue });
    if (command === 'open_transparency_settings') return response(null);
    if (command === 'get_target' && qa.mockDelivery) return response({ hwnd: 1, focus: 1, pid: 1 });
    if (command === 'deliver_content') {
      if (!qa.mockDelivery) throw new Error('隔离验证未开启发送记录');
      qa.deliveries.push(args);
      if (qa.holdDelivery) await new Promise(resolve => { qa.finishDelivery = resolve; });
      return response({ status: 'submitted', completedSegments: 1, completedBlocks: 1, error: null });
    }
    if (command === 'copy_phrase') throw new Error('隔离界面验证禁止操作系统剪贴板');
    if (command === 'plugin:menu|popup') return response(null);
    if (['plugin:window|show', 'plugin:window|set_focus'].includes(command)) return response(null);
    if (command === 'plugin:webview|create_webview_window') args = { ...args, options: { ...args.options, visible: false, focus: false, skipTaskbar: true } };
    if (command === 'plugin:dialog|confirm') return response(true);
    if (command === 'plugin:dialog|message') return response(args.buttons?.OkCancelCustom?.[0] ?? 'Ok');
    if (command === 'plugin:dialog|save') return response(qa.savePath);
    const result = await original(input, { ...init, body: JSON.stringify(args) });
    if (command === 'get_library') qa.library = await result.clone().json();
    if (command === 'plugin:menu|new' && args.kind === 'Menu') { const created = await result.clone().json(); qa.menu = { rid: created[0], items: args.options.items, ready: true }; }
    return result;
  };
});
try {
  for (let i = 0; i < 50; i++) {
    try { browser = await chromium.connectOverCDP('http://127.0.0.1:' + port); break; }
    catch { if (app.exitCode !== null) throw new Error('隔离客户端提前退出'); await delay(200); }
  }
  assert.ok(browser);
  const context = browser.contexts()[0]; context.setDefaultTimeout(7000);
  page = await mainWindow(context);
  // 隐藏 WebView 可能暂停色彩过渡，按系统减少动态效果的路径检查选中颜色。
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('.main-window').waitFor(); await hook(page);
  const initial = await invoke('get_library'); assert.equal(initial.dataDir, path.join(evidence, 'data'));
  assert.equal(initial.settings.windowsTheme, true);
  assert.equal(initial.settings.autoGroupColor, false);
  assert.equal(initial.settings.appearance, 'system');
  for (let i = 0; ; i++) {
    try { await invoke('save_settings', { settings: { ...initial.settings, windowsTheme: false, appearance: 'light', dock: false, dockCommon: false, pinned: false, customHotkeys: false, searchHotkey: '8', windowHotkey: '9', commonHotkey: '0' } }); break; }
    catch (error) { if (i >= 30 || !String(error).includes('服务尚未启动')) throw error; await delay(100); }
  }
  const top = page.getByRole('button', { name: '一级分类菜单', exact: true });
  const primaryLabels = ['新增话术', '新增二级分类', '管理当前分类'];
  const manageLabels = ['重命名', '复制到…', '移动到…', '复制到共享话术', '导出本分类话术', '移入回收站'];
  const openSettings = async () => {
    await click(page.getByRole('button', { name: '主菜单', exact: true }));
    await click(page.getByRole('menuitem', { name: '设置', exact: true }));
    for (let i = 0; i < 50 && !settings; i++) { settings = context.pages().find(p => p.url().includes('#settings')); if (!settings) await delay(100); }
    assert.ok(settings); await hook(settings); await settings.locator('.general-settings').waitFor();
    await click(settings.getByRole('button', { name: '界面设置', exact: true }));
    await settings.locator('.interface-settings').waitFor();
  };
  await check('新库没有预设分类，空态可创建首个分类，最后一个分类仍可删除', async () => {
    assert.deepEqual(initial.categories, []);
    await page.getByText('还没有一级分类', { exact: true }).waitFor();
    await captureMain('phrase-no-categories.png');
    await click(page.locator('.empty-state button'));
    await setInput(page, 'dialog input[name=name]', '首个分类验证'); await submit();
    const first = (await invoke('get_library')).categories[0];
    await openMenu(top); await action('管理当前分类'); assert.ok(await page.getByRole('menuitem', { name: '移入回收站' }).isEnabled());
    await page.keyboard.press('Escape');
    await invoke('delete_category', { id: first.id });
    assert.deepEqual((await invoke('get_library')).categories, []);
    await page.getByText('还没有一级分类', { exact: true }).waitFor();
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await page.getByText('还没有一级分类', { exact: true }).waitFor();
    await captureMain('files-no-categories.png');
    await click(page.locator('.empty-state button'));
    await setInput(page, 'dialog input[name=name]', '首个文件分类验证'); await submit();
    assert.equal((await invoke('get_library')).categories[0].kind, 'file');
    await page.getByRole('button', { name: '首个文件分类验证', exact: true }).evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await click(page.getByRole('menuitem', { name: '删除', exact: true }));
    await page.getByText('还没有一级分类', { exact: true }).waitFor();
    assert.deepEqual((await invoke('get_library')).categories, []);
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
  });
  // 后续业务验收显式创建夹具，产品空库不生成这些分类。
  const phraseRoot = await invoke('save_category', { category: { id: '', name: '常用', kind: 'phrase', parentId: null, position: 0, background: '' } });
  await invoke('save_category', { category: { id: '', name: '默认', kind: 'file', parentId: null, position: 0, background: '' } });
  await page.getByRole('button', { name: '常用', exact: true }).waitFor();
  await check('仅剩一个一级分类时允许删除，排序和迁移禁用，菜单方向键跳过禁用项', async () => {
    const menu = await openMenu(top); assert.deepEqual(menu.map(i => i.text), primaryLabels);
    await page.keyboard.press('ArrowDown'); assert.equal(await page.evaluate(() => document.activeElement.textContent), '新增话术');
    await page.keyboard.press('End'); await page.keyboard.press('Enter');
    for (const label of ['复制到…', '移动到…', '复制到共享话术']) assert.ok(await page.getByRole('menuitem', { name: label, exact: true }).isDisabled());
    await page.keyboard.press('End'); assert.equal(await page.evaluate(() => document.activeElement.textContent), '默认背景');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '移入回收站');
    await page.keyboard.press('ArrowUp'); assert.equal(await page.evaluate(() => document.activeElement.textContent), '导出本分类话术');
    await page.keyboard.press('ArrowUp'); assert.equal(await page.evaluate(() => document.activeElement.textContent), '重命名');
    await page.keyboard.press('Escape'); assert.deepEqual(await page.getByRole('menuitem').allTextContents(), primaryLabels);
    await page.keyboard.press('Escape'); await page.locator('.context-menu').waitFor({ state: 'detached' });
  });
  const category = (name, parentId = null) => invoke('save_category', { category: { id: '', name, kind: 'phrase', parentId, position: 0, background: '' } });
  const target = await category('目标分类'); const second = await category('另一分类');
  const pro = await category('PRO', phraseRoot); const other = await category('通用', phraseRoot);
  const merged = await category('pro', target);
  const phrase = (title, rootId, groupId, shortcut = '') => invoke('save_phrase', { phrase: { id: '', title, rootId, groupId, shortcut, position: 0, color: '#ff5100', background: '', segments: [{ blocks: [{ kind: 'text', text: title + '正文' }] }] } });
  const original = await phrase('示例话术', phraseRoot, pro, 'Ctrl+Alt+1'); await phrase('未分组话术', phraseRoot, null);
  await invoke('save_common_phrase', { phrase: { id: '', text: '谢谢', position: 0 } });
  await page.getByRole('button', { name: '常用', exact: true }).waitFor();
  await check('吸附图标以20像素原位绘制，保持按钮尺寸', async () => {
    const size = await page.getByRole('button', { name: '吸附', exact: true }).evaluate(el => ({ button: el.getBoundingClientRect().width, icon: el.querySelector('svg').getBoundingClientRect().width }));
    assert.deepEqual(size, { button: 26, icon: 20 });
  });
  await check('右上角一级分类菜单只保留分类操作', async () => {
    const menu = await openMenu(top);
    assert.deepEqual(menu.map(i => i.text), primaryLabels);
  });
  await check('从主菜单设置进入界面设置并预选分类，色板仅修改指定标签', async () => {
    await openSettings();
    assert.equal(await settings.getByLabel('背景色所属分类', { exact: true }).inputValue(), phraseRoot); assert.equal(await page.locator('dialog').count(), 0);
    await click(settings.getByRole('button', { name: '设置 常用 背景色', exact: true }));
    assert.equal(await settings.getByRole('group', { name: '分类背景色色板' }).getByRole('button').count(), 32);
    const red = settings.getByRole('button', { name: '鲜艳红', exact: true });
    await red.dispatchEvent('pointerover');
    await page.waitForFunction(() => document.querySelector('.category-tabs .active').style.getPropertyValue('--category-light') === '#ff6666', undefined, { polling: 50 });
    assert.equal((await invoke('get_library')).categories.find(c => c.id === phraseRoot).background, '');
    await red.dispatchEvent('pointerout');
    await page.waitForFunction(() => document.querySelector('.category-tabs .active').hasAttribute('data-default-color'), undefined, { polling: 50 });
    await settings.screenshot({ path: path.join(evidence, 'category-color-settings.png') });
    await settings.getByRole('button', { name: '淡雅绿', exact: true }).evaluate(el => el.focus());
    await settings.keyboard.press('Escape'); assert.equal(await settings.locator('.category-color-popover').count(), 0); assert.equal(await settings.locator('.interface-settings').count(), 1);
    await click(settings.getByRole('button', { name: '设置 常用 背景色', exact: true }));
    await click(settings.getByRole('button', { name: '淡雅绿', exact: true }));
    await page.waitForFunction(() => document.querySelector('.category-tabs .active').style.getPropertyValue('--category-light') === '#e5eed6', undefined, { polling: 50 });
    const lib = await invoke('get_library'); assert.equal(lib.categories.find(c => c.id === phraseRoot).background, '#e5eed6'); assert.equal(lib.categories.find(c => c.id === target).background, '');
  });
  await check('分类栏高度保存，标签换行且正文区域仍可用', async () => {
    const height = settings.getByLabel('一级分类区域高度', { exact: true }); await height.fill('87'); await height.press('Tab');
    await page.waitForFunction(() => document.querySelector('.category-tabs').getBoundingClientRect().height === 87);
    assert.equal(await page.locator('.category-tabs').evaluate(el => getComputedStyle(el).flexWrap), 'wrap');
    assert.ok((await page.locator('.list-area').boundingBox()).height > 400);
  });
  await check('一级分类右键直接进入管理页，32像素行高、文字留白与8像素圆角', async () => {
    const menu = await openMenu(page.getByRole('button', { name: '常用', exact: true }), true);
    assert.deepEqual(menu.slice(1).map(i => i.text), manageLabels); assert.equal(menu.find(i => i.text === '移入回收站').enabled, true);
    const geometry = await page.locator('.category-context-menu').evaluate(el => { const style = getComputedStyle(el); return { width: el.getBoundingClientRect().width, radius: style.borderRadius, rows: [...el.querySelectorAll('[role="menuitem"]')].map(b => ({ height: b.getBoundingClientRect().height, padding: getComputedStyle(b).paddingLeft })) }; });
    assert.equal(geometry.width, 246); assert.equal(geometry.radius, '8px'); assert.ok(geometry.rows.every(r => r.height === 32 && r.padding === '23px'));
    await captureMain('primary-category-menu.png');
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight })); await page.setViewportSize({ width: 300, height: 400 });
    await page.getByRole('button', { name: '常用', exact: true }).evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 298, clientY: 398 })));
    const box = await page.locator('.category-context-menu').boundingBox(); assert.ok(box.x >= 2 && box.y >= 2 && box.x + box.width <= 300 && box.y + box.height <= 400);
    const layer = await page.locator('.category-context-menu').evaluate(el => { const toast = document.querySelector('.review-toast'); return { menu: Number(getComputedStyle(el).zIndex), toast: toast ? Number(getComputedStyle(toast).zIndex) : 0 }; });
    assert.ok(layer.menu > layer.toast, '错误提示不能盖住菜单项目');
    await captureMain('primary-category-menu-compact.png'); await page.setViewportSize(viewport);
  });
  await check('一级分类右键和右上入口新增二级分类归属正确，加号创建一级分类', async () => {
    for (const right of [true, false]) {
      await click(page.getByRole('button', { name: '常用', exact: true }));
      if (right) { await openMenu(page.getByRole('button', { name: '目标分类', exact: true }), true); await action('返回，目标分类'); }
      else { await click(page.getByRole('button', { name: '目标分类', exact: true })); await openMenu(top); }
      await action('新增二级分类');
      await page.getByRole('heading', { name: '新增二级分类', exact: true }).waitFor();
      const name = right ? '右键新增二级验证' : '右上新增二级验证';
      await setInput(page, 'dialog input[name="name"]', name); await submit();
      const lib = await invoke('get_library'); const created = lib.categories.find(c => c.name === name);
      assert.ok(created); assert.equal(created.parentId, target); assert.equal(created.kind, 'phrase');
      assert.equal(await page.locator('.category-tabs .active').textContent(), '目标分类');
      assert.equal(lib.categories.filter(c => c.kind === 'phrase' && !c.parentId).length, 3);
      await invoke('delete_category', { id: created.id });
    }
    await click(page.getByRole('button', { name: '新增一级分类', exact: true }));
    await page.getByRole('heading', { name: '新增一级分类', exact: true }).waitFor();
    await setInput(page, 'dialog input[name="name"]', '右键新增同级验证'); await submit();
    const created = (await invoke('get_library')).categories.find(c => c.name === '右键新增同级验证');
    assert.ok(created); assert.equal(created.parentId, null); assert.equal(created.kind, 'phrase');
    await invoke('delete_category', { id: created.id });
    await click(page.getByRole('button', { name: '常用', exact: true }));
  });
  await check('设置窗口复用时预选当前分类，切回界面设置可调整颜色', async () => {
    await click(page.getByRole('button', { name: '目标分类', exact: true })); await openSettings();
    assert.equal(await settings.getByLabel('背景色所属分类').inputValue(), target);
    assert.equal(context.pages().filter(p => p.url().includes('#settings')).length, 1);
    await click(page.getByRole('button', { name: '常用', exact: true }));
  });
  await check('二级分类右键保持所属一级分类，新增话术预选正确分组', async () => {
    const heading = page.locator('.group-heading').filter({ hasText: 'PRO' });
    await openMenu(heading, true);
    assert.deepEqual((await page.evaluate(() => window.__categoryQA.menu.items)).map(i => i.text), ['新增话术', '新增同级分类', '重命名', '删除', '删除但保留话术', '复制到', '移动到']);
    assert.equal(await page.locator('.category-tabs .active').textContent(), '常用');
    await action('新增话术');
    await page.waitForFunction(() => window.__categoryQA.commands.includes('begin_window_session'));
    let editor;
    for (let i = 0; i < 30 && !editor; i++) { editor = context.pages().find(p => p.url().includes('#editor')); if (!editor) await delay(100); }
    assert.ok(editor); await editor.locator('.editor-form').waitFor(); await hook(editor);
    assert.equal(await editor.locator('.editor-categories select').nth(0).inputValue(), phraseRoot);
    assert.equal(await editor.locator('.editor-categories select').nth(1).inputValue(), pro);
    await editor.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|close', {})).catch(error => { if (!String(error).includes('has been closed')) throw error; });
  });
  await check('复制菜单动作同名分组合并，副本快捷键清空', async () => {
    await openMenu(page.locator('.group-heading').filter({ hasText: 'PRO' }), true); await action('复制到');
    await page.locator('dialog select[name="target"]').selectOption(target); await submit();
    const lib = await invoke('get_library'); const copied = lib.phrases.find(p => p.rootId === target && p.title === '示例话术');
    assert.ok(copied); assert.equal(copied.groupId, merged); assert.equal(copied.shortcut, ''); assert.notEqual(copied.id, original);
    assert.ok(lib.phrases.some(p => p.id === original && p.rootId === phraseRoot));
  });
  const startDrag = async locator => {
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 6, box.y + box.height / 2);
  };
  const dragOver = async (selector, x, y, mark = selector) => {
    const box = await page.locator(selector).boundingBox();
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 5 });
    await page.locator(mark + '[data-drop]').waitFor();
  };
  await check('主列表拖动一级标签与二级分组，松手保存，Esc 取消', async () => {
    await click(page.getByRole('button', { name: '常用', exact: true }));
    await startDrag(page.locator(`[data-drag-root="${target}"]`));
    await dragOver(`[data-drag-root="${phraseRoot}"]`, 0.2, 0.5);
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelector('.category-tabs [data-drag-root]')?.dataset.dragRoot === id, target);
    assert.equal((await invoke('get_library')).categories.filter(c => c.kind === 'phrase' && !c.parentId)[0].id, target);
    await startDrag(page.locator(`[data-drag-group="${other}"] .group-toggle`));
    await page.locator(`[data-drag-group="${pro}"].collapsed`).waitFor();
    await page.locator(`[data-drag-group="${other}"].collapsed`).waitFor();
    await page.locator(`[data-row="${original}"]`).waitFor({ state: 'detached' });
    await dragOver(`[data-drag-group="${pro}"]`, 0.55, 0.2);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await page.locator(`[data-row="${original}"]`).waitFor();
    assert.deepEqual((await invoke('get_library')).categories.filter(c => c.parentId === phraseRoot).map(c => c.id), [pro, other]);
    await startDrag(page.locator(`[data-drag-group="${other}"] .group-toggle`));
    await page.locator(`[data-drag-group="${pro}"].collapsed`).waitFor();
    await dragOver(`[data-drag-group="${pro}"]`, 0.55, 0.2);
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelector('[data-drag-group]')?.dataset.dragGroup === id, other);
    await page.locator(`[data-row="${original}"]`).waitFor();
    assert.deepEqual((await invoke('get_library')).categories.filter(c => c.parentId === phraseRoot).map(c => c.id), [other, pro]);
  });
  await check('分组手柄与展开箭头分离，话术可拖回当前一级分类的未分组', async () => {
    const heading = page.locator(`[data-drag-group="${pro}"]`);
    const arrow = await heading.locator('.group-arrow').boundingBox();
    const grip = await heading.locator('.group-grip').boundingBox();
    assert.ok(arrow.x + arrow.width < grip.x);
    const fixture = await phrase('拖回一级分类验收', phraseRoot, pro);
    const row = `[data-drag-phrase="${fixture}"]`;
    const rootTab = `[data-drag-root="${phraseRoot}"]`;
    const verifyUngrouped = async () => {
      await page.locator(`${row}[data-drop-ungrouped="${phraseRoot}"]`).waitFor();
      const saved = (await invoke('get_library')).phrases.find(p => p.id === fixture);
      assert.deepEqual([saved.rootId, saved.groupId], [phraseRoot, null]);
    };
    for (const target of ['.ungrouped-drop-target', rootTab, `[data-drop-ungrouped="${phraseRoot}"][data-drag-phrase]:not(${row})`]) {
      const before = await page.locator(row).boundingBox();
      await startDrag(page.locator(row));
      await page.locator('.ungrouped-drop-target').waitFor();
      assert.equal(await page.locator('.ungrouped-drop-target').textContent(), '未分组');
      assert.equal((await page.locator(row).boundingBox()).y, before.y);
      if (target.endsWith(`not(${row})`)) {
        const box = await page.locator(target).first().boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
        await page.locator(`${rootTab}[data-drop="move"]`).waitFor();
      } else await dragOver(target, 0.55, 0.5);
      assert.equal(await page.locator('.drag-destination').count(), 0);
      await page.mouse.up();
      await verifyUngrouped();
      await startDrag(page.locator(row));
      await dragOver(`[data-drag-group="${pro}"]`, 0.55, 0.5);
      await page.mouse.up();
      await page.locator(`.phrase-group:has([data-drag-group="${pro}"]) ${row}`).waitFor();
    }
    const rowTarget = await phrase('跨分组松手落点', phraseRoot, other);
    const targetRow = `[data-drag-phrase="${rowTarget}"]`;
    // 新行在来源分组之前，等列表更新后再读取拖动起点。
    await page.locator(targetRow).waitFor();
    const deliveriesBefore = await page.evaluate(() => window.__categoryQA.commands.filter(command => command === 'deliver_content').length);
    await startDrag(page.locator(row));
    await dragOver(targetRow, 0.55, 0.5, `[data-drag-group="${other}"]`);
    assert.equal(await page.locator(`[data-drag-group="${other}"]`).getAttribute('data-drop'), 'move');
    await page.mouse.up();
    await page.locator(`[data-drop-group="${other}"] ${row}`).waitFor();
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === fixture).groupId, other);
    assert.equal(await page.evaluate(() => window.__categoryQA.commands.filter(command => command === 'deliver_content').length), deliveriesBefore);
    for (const id of [fixture, rowTarget]) await invoke('delete_item', { id, kind: 'phrase' });
  });
  await check('主列表话术排序及多选拖入其他一级分类的折叠分组写入数据库', async () => {
    const first = await phrase('拖动验收甲', phraseRoot, other, 'Ctrl+Alt+2');
    const second = await phrase('拖动验收乙', phraseRoot, other);
    const firstRow = `[data-drag-phrase="${first}"]`, secondRow = `[data-drag-phrase="${second}"]`;
    const targetTab = `[data-drag-root="${target}"]`, targetGroup = `[data-drag-group="${merged}"]`;
    await click(page.locator(targetTab));
    await click(page.locator(`${targetGroup} .group-toggle`));
    await click(page.locator(`[data-drag-root="${phraseRoot}"]`));
    await page.locator(secondRow).waitFor();
    await startDrag(page.locator(secondRow));
    await dragOver(firstRow, 0.55, 0.2);
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelectorAll('[data-drag-phrase]')[1]?.dataset.dragPhrase === id, second);
    await page.keyboard.press('Escape');
    await page.locator(secondRow).click({ modifiers: ['Control'] });
    await page.locator(firstRow).click({ modifiers: ['Control'] });
    await startDrag(page.locator(secondRow));
    await dragOver(targetTab, 0.5, 0.5);
    await page.locator(`${targetGroup}.collapsed`).waitFor();
    await dragOver(targetGroup, 0.55, 0.5);
    await page.mouse.up();
    await page.locator(secondRow).waitFor({ state: 'detached' });
    await page.locator(`[data-drag-root="${phraseRoot}"].active`).waitFor();
    const moved = (await invoke('get_library')).phrases.filter(p => p.id === first || p.id === second);
    assert.deepEqual(moved.map(p => [p.id, p.rootId, p.groupId, p.shortcut]), [[second, target, merged, ''], [first, target, merged, 'Ctrl+Alt+2']]);
    await click(page.locator(targetTab));
    await click(page.locator(`${targetGroup} .group-toggle`));
    for (const id of [first, second]) await invoke('delete_item', { id, kind: 'phrase' });
    await click(page.locator(`[data-drag-root="${phraseRoot}"]`));
  });
  await check('分类导出菜单只导出当前分类及其分组', async () => {
    const output = path.join(evidence, '分类导出.zip');
    await openMenu(top); await action('管理当前分类'); await action('导出本分类话术');
    const exportView = await (async () => { for (let i = 0; i < 50; i++) { const found = context.pages().find(p => p.url().includes('#settings')); if (found) return found; await delay(100); } throw new Error('设置窗口未打开'); })();
    await hook(exportView); await exportView.locator('.data-transfer').waitFor();
    assert.equal(await exportView.getByLabel('导出分类').inputValue(), phraseRoot);
    await exportView.evaluate(output => { window.__categoryQA.savePath = output; }, output);
    await click(exportView.getByRole('button', { name: '导出', exact: true })); await exportView.getByText('导出完成', { exact: true }).waitFor();
    await click(exportView.getByRole('button', { name: '关闭窗口', exact: true }));
    settings = null;
    const preview = await transfer('preview_import', { path: output }); assert.equal(preview.phrases, 2); assert.equal(preview.commonPhrases, 0); assert.equal(preview.categories, 3);
  });
  await check('话术空白菜单新增话术和二级分类，归属当前一级分类，取消不写库', async () => {
    await click(page.getByRole('button', { name: '另一分类', exact: true }));
    const blank = async () => {
      const prevented = await page.locator('.content-list').evaluate(el => !el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 450 })));
      assert.ok(prevented); assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['新增话术', '新增二级分类']);
    };
    await blank(); await captureMain('blank-create-menu.png');
    await click(page.getByRole('menuitem', { name: '新增话术', exact: true }));
    let editor; for (let i = 0; i < 140 && !editor; i++) { editor = context.pages().find(p => p.url().includes('#editor')); if (!editor) await delay(50); }
    assert.ok(editor); await editor.locator('.editor-form').waitFor(); await hook(editor);
    assert.equal(await editor.locator('.editor-categories select').nth(0).inputValue(), second);
    assert.equal(await editor.locator('.editor-categories select').nth(1).inputValue(), '');
    const before = (await invoke('get_library')).phrases.length; await click(editor.getByRole('button', { name: '取消', exact: true }));
    for (let i = 0; i < 40 && !sessionClosed(editor); i++) await delay(50); assert.ok(sessionClosed(editor));
    assert.equal((await invoke('get_library')).phrases.length, before);
    await blank(); await click(page.getByRole('menuitem', { name: '新增二级分类', exact: true }));
    await setInput(page, 'dialog input[name="name"]', '空白菜单新分组'); await click(page.locator('dialog').getByRole('button', { name: '取消', exact: true }));
    assert.ok(!(await invoke('get_library')).categories.some(c => c.name === '空白菜单新分组'));
    await blank(); await click(page.getByRole('menuitem', { name: '新增二级分类', exact: true }));
    await setInput(page, 'dialog input[name="name"]', '空白菜单新分组'); await submit();
    const saved = (await invoke('get_library')).categories.find(c => c.name === '空白菜单新分组'); assert.equal(saved.parentId, second);
    await invoke('delete_category', { id: saved.id, recycle: false });
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await page.locator('.content-list').evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 450 })));
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['关联文件', '刷新']); await click(page.getByRole('menuitem', { name: '刷新', exact: true }));
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true })); await click(page.getByRole('button', { name: '常用', exact: true }));
    await openSettings();
  });
  await check('参考设置页真实开关、标签色板、显示模式及高度同步主窗口', async () => {
    assert.ok(await settings.getByRole('button', { name: '账号与团队', exact: true }).isVisible());
    await settings.getByLabel('背景色所属分类', { exact: true }).selectOption(phraseRoot);
    await click(settings.getByRole('button', { name: '设置 常用 背景色', exact: true }));
    await settings.screenshot({ path: path.join(evidence, 'settings-palette.png') });
    await click(settings.getByRole('button', { name: '淡雅蓝', exact: true }));
    await page.waitForFunction(() => document.querySelector('.category-tabs .active').style.getPropertyValue('--category-light') === '#dbe9f7', undefined, { polling: 50 });
    await click(settings.getByLabel('只显示标题', { exact: true })); await page.waitForFunction(() => document.querySelectorAll('.row-preview').length === 0);
    await click(settings.getByLabel('只显示内容', { exact: true })); await page.waitForFunction(() => document.querySelectorAll('.row-title').length === 0);
    await click(settings.getByLabel('显示标题和内容', { exact: true })); await page.locator('.row-preview').first().waitFor();
    await settings.screenshot({ path: path.join(evidence, 'settings.png') });
    await captureMain('main.png');
    assert.equal((await invoke('get_library')).settings.categoryHeight, 87);
  });
  await check('移动菜单保留快捷键并切换到目标，删除保留话术不会丢失分段', async () => {
    await openMenu(page.locator('.group-heading').filter({ hasText: 'PRO' }), true); await action('移动到'); await page.locator('dialog select[name="target"]').selectOption(second); await submit();
    await page.waitForFunction(() => document.querySelector('.category-tabs .active').textContent === '另一分类');
    let lib = await invoke('get_library'); assert.equal(lib.phrases.find(p => p.id === original).shortcut, 'Ctrl+Alt+1');
    await openMenu(page.locator('.group-heading').filter({ hasText: 'PRO' }), true); await action('删除但保留话术');
    await page.waitForFunction(() => document.querySelectorAll('.group-heading').length === 0);
    lib = await invoke('get_library'); const retained = lib.phrases.find(p => p.id === original); assert.equal(retained.groupId, null); assert.equal(retained.rootId, second); assert.equal(retained.shortcut, 'Ctrl+Alt+1'); assert.equal(retained.segments[0].blocks[0].text, '示例话术正文');
  });
  let duplicateRoot1, duplicateRoot2, duplicateGroup1, duplicateGroup2, selectedPhrase, hoveredPhrase;
  const renameCategory = async name => {
    const input = page.locator('.category-name-input');
    await input.waitFor();
    assert.equal(await page.locator('dialog').count(), 0);
    await setInput(page, '.category-name-input', name);
    await input.dispatchEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    await input.waitFor({ state: 'detached' });
  };
  await check('同级一级、二级分类允许重名新增和重命名，原名称与独立ID保留', async () => {
    for (let i = 0; i < 2; i++) { await click(page.getByRole('button', { name: '新增一级分类', exact: true })); await setInput(page, 'dialog input[name="name"]', '111'); await submit(); }
    let lib = await invoke('get_library');
    const roots = lib.categories.filter(c => c.kind === 'phrase' && !c.parentId && c.name === '111');
    assert.equal(roots.length, 2); [duplicateRoot1, duplicateRoot2] = roots.map(c => c.id); assert.notEqual(duplicateRoot1, duplicateRoot2);
    await page.locator('.category-tabs button[title="111（同名 2）"]').waitFor();
    assert.equal(await page.locator('.category-tabs .active').getAttribute('title'), '111（同名 2）');
    await openMenu(top); await action('管理当前分类'); await action('重命名'); await renameCategory('112');
    await page.locator('.category-tabs button').filter({ hasText: /^112$/ }).waitFor();
    await openMenu(top); await action('管理当前分类'); await action('重命名'); await renameCategory('111');
    duplicateGroup1 = await category('111', duplicateRoot2);
    const group = page.locator('.group-heading').filter({ has: page.getByRole('button', { name: '111', exact: true }) }); await group.waitFor();
    await openMenu(group, true); await action('新增同级分类'); await setInput(page, 'dialog input[name="name"]', '111'); await submit();
    lib = await invoke('get_library'); const groups = lib.categories.filter(c => c.parentId === duplicateRoot2 && c.name === '111');
    assert.equal(groups.length, 2); duplicateGroup2 = groups[1].id; assert.notEqual(duplicateGroup1, duplicateGroup2);
    const renamedGroup = page.locator(`[data-group-id="${duplicateGroup2}"]`);
    await openMenu(group.nth(1), true); await action('重命名'); await renameCategory('112');
    await click(renamedGroup.locator('.group-edit')); await renameCategory('111');
    assert.equal((await invoke('get_library')).categories.filter(c => c.parentId === duplicateRoot2 && c.name === '111').length, 2);
    selectedPhrase = await phrase('选中色验证', duplicateRoot2, duplicateGroup1);
    hoveredPhrase = await phrase('悬停色验证', duplicateRoot2, duplicateGroup2);
  });
  await check('左右吸附时二级分类名称、改名文本与话术标题对齐', async () => {
    const { settings: saved } = await invoke('get_library');
    const heading = page.locator(`[data-group-id="${duplicateGroup1}"]`);
    const title = page.locator(`[data-row="${selectedPhrase}"] .row-title`);
    const textStart = locator => locator.evaluate(element => {
      const style = getComputedStyle(element);
      return element.getBoundingClientRect().left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    });
    try {
      for (const dockSide of ['right', 'left']) {
        // 独立窗口按屏幕位置确定方向，只有开启目标吸附时才使用 dockSide。
        await invoke('save_settings', { settings: { ...saved, dock: true, dockWecom: true, dockSide } });
        await page.waitForFunction(side => document.querySelector('.main-window').dataset.dockSide === side, dockSide, { polling: 50 });
        const expected = await textStart(title);
        assert.equal(await textStart(heading.locator('.group-name')), expected);
        await click(heading.locator('.group-edit'));
        const input = heading.locator('.category-name-input');
        assert.equal(await textStart(input), expected);
        await input.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        await input.waitFor({ state: 'detached' });
      }
    } finally {
      await invoke('save_settings', { settings: saved });
      await page.waitForFunction(side => document.querySelector('.main-window').dataset.dockSide === side, saved.dockSide, { polling: 50 });
    }
  });
  await check('二级分组标题、手柄和铅笔共用整行悬停底色', async () => {
    const heading = page.locator(`[data-group-id="${duplicateGroup2}"]`);
    const overlays = () => heading.evaluate(el => [
      getComputedStyle(el).backgroundImage, getComputedStyle(el).borderRadius,
      ...[...el.querySelectorAll('button')].map(button => getComputedStyle(button).backgroundColor),
    ]);
    await page.evaluate(() => document.activeElement?.blur());
    await page.mouse.move(315, 12);
    assert.equal((await overlays())[0], 'none');
    const hoverColor = 'linear-gradient(rgba(0, 0, 0, 0.08), rgba(0, 0, 0, 0.08))';
    for (const selector of ['.group-toggle', '.group-grip', '.group-edit']) {
      const box = await heading.locator(selector).boundingBox();
      assert.ok(box);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      assert.deepEqual(await overlays(), [hoverColor, '0px', ...Array(3).fill('rgba(0, 0, 0, 0)')]);
    }
  });
  await check('编辑器重名选择项带序号，保存使用所选分类ID而非名称', async () => {
    await openMenu(top); await action('新增话术');
    let editor;
    for (let i = 0; i < 30 && !editor; i++) { editor = context.pages().find(p => p.url().includes('#editor')); if (!editor) await delay(100); }
    assert.ok(editor); await editor.locator('.editor-form').waitFor(); await hook(editor);
    const selects = editor.locator('.editor-categories select');
    const rootOptions = await selects.nth(0).locator('option').evaluateAll(options => options.map(o => ({ id: o.value, label: o.textContent })));
    assert.equal(rootOptions.find(o => o.id === duplicateRoot1).label, '111（同名 1）');
    assert.equal(rootOptions.find(o => o.id === duplicateRoot2).label, '111（同名 2）');
    await selects.nth(0).selectOption(duplicateRoot2);
    assert.deepEqual(await selects.nth(1).locator('option').allTextContents(), ['不选二级分类', '111（同名 1）', '111（同名 2）']);
    await selects.nth(1).selectOption(duplicateGroup2); await setInput(editor, '#phrase-title', '选择器验证'); await editor.locator('.rich-segment').evaluate(el => { el.textContent = '同名分类仍独立关联'; el.dispatchEvent(new InputEvent('input', { bubbles: true })); });
    await editor.screenshot({ path: path.join(evidence, 'duplicate-category-editor.png') });
    await editor.locator('.editor-form').evaluate(form => form.requestSubmit());
    for (let i = 0; i < 40 && !sessionClosed(editor); i++) await delay(50);
    assert.ok(sessionClosed(editor));
    const saved = (await invoke('get_library')).phrases.find(p => p.title === '选择器验证');
    assert.equal(saved.rootId, duplicateRoot2); assert.equal(saved.groupId, duplicateGroup2);
    await click(page.locator('.category-tabs button[title="111（同名 1）"]'));
    assert.equal(await page.locator('.content-list .content-row').count(), 0);
    await click(page.locator('.category-tabs button[title="111（同名 2）"]'));
    await page.locator(`[data-row="${selectedPhrase}"]`).waitFor();
  });
  await check('同名一级分类背景色入口按ID预选，复用设置窗口不会混淆分类', async () => {
    for (const [id, title] of [[duplicateRoot1, '111（同名 1）'], [duplicateRoot2, '111（同名 2）']]) {
      await click(page.locator(`.category-tabs button[title="${title}"]`)); await openSettings();
      await settings.waitForFunction(id => document.querySelector('select[aria-label="背景色所属分类"]').value === id, id);
    }
    assert.equal(context.pages().filter(p => p.url().includes('#settings')).length, 1);
    await settings.screenshot({ path: path.join(evidence, 'primary-category-settings-navigation.png') });
  });
  const appearance = row => row.evaluate(el => ({ background: getComputedStyle(el).backgroundColor, selected: el.getAttribute('aria-selected'), send: getComputedStyle(el.querySelector('.row-send')).visibility, positions: [...el.querySelectorAll('.row-icon,.row-index,.row-title,.row-preview')].map(child => child.getBoundingClientRect().x) }));
  const hover = async row => { const box = await row.boundingBox(); assert.ok(box); await page.mouse.move(box.x + box.width - 6, box.y + box.height / 2); };
  // 鼠标事件仅由 CDP 发送到隐藏 WebView，不移动系统鼠标，也不改变外部窗口焦点。
  const leaveRows = () => page.mouse.move(315, 12);
  const clickPhrase = row => row.dispatchEvent('click', { detail: 1, bubbles: true });
  await check('话术选中与悬停同色，插入后恢复且发送列不跳动', async () => {
    const a = page.locator(`.content-list [data-row="${selectedPhrase}"]`), b = page.locator(`.content-list [data-row="${hoveredPhrase}"]`);
    await page.evaluate(() => Object.assign(window.__categoryQA, { mockDelivery: true, holdDelivery: true, deliveries: [] }));
    const textColor = await a.locator('.row-preview').evaluate(el => getComputedStyle(el).color);
    await clickPhrase(a); await leaveRows();
    await page.waitForFunction(() => window.__categoryQA.finishDelivery);
    const selected = await appearance(a);
    assert.equal(selected.background, 'rgb(238, 244, 248)'); assert.equal(selected.send, 'visible'); assert.equal(selected.selected, 'true');
    assert.equal(await a.locator('.row-preview').evaluate(el => getComputedStyle(el).color), textColor);
    assert.deepEqual(await a.evaluate(el => {
      const row = el.getBoundingClientRect(), list = el.closest('.content-list');
      return [row.left === list.getBoundingClientRect().left, row.width === list.clientWidth, getComputedStyle(el).borderRadius];
    }), [true, true, '0px']);
    const normal = await appearance(b); assert.equal(normal.selected, 'false');
    const slot = target => target.evaluate(el => {
      const number = el.querySelector('.row-index'), send = el.querySelector('.row-send');
      const area = send.getBoundingClientRect();
      return [getComputedStyle(number).visibility, getComputedStyle(send).visibility, area.width, area.height, el.querySelector('.row-copy').getBoundingClientRect().left - area.left];
    });
    assert.deepEqual(await slot(b), ['visible', 'hidden', 24, 26, 28]);
    await hover(b);
    assert.deepEqual(await slot(b), ['hidden', 'visible', 24, 26, 28]);
    const hovered = await appearance(b); assert.equal(hovered.background, 'rgb(238, 244, 248)'); assert.equal(hovered.send, 'visible');
    assert.deepEqual(hovered.positions, normal.positions);
    await hover(a);
    assert.deepEqual(await page.evaluate(() => window.__categoryQA.deliveries.map(d => d.mode)), ['insert']);
    await page.evaluate(() => {
      window.__categoryQA.holdDelivery = false;
      window.__categoryQA.finishDelivery();
      window.__categoryQA.finishDelivery = undefined;
    });
    await page.waitForFunction(id => document.querySelector(`[data-row="${id}"]`)?.getAttribute('aria-selected') === 'false', selectedPhrase);
    assert.equal((await appearance(a)).background, hovered.background);
    assert.deepEqual(await a.locator('.row-send svg').last().evaluate(el => {
      const style = getComputedStyle(el);
      return [style.width, style.backgroundColor];
    }), ['16px', 'rgba(0, 0, 0, 0)']);
    await leaveRows(); const restored = await appearance(a); assert.equal(restored.background, 'rgba(0, 0, 0, 0)'); assert.deepEqual(restored.positions, selected.positions);
    assert.equal((await appearance(b)).background, 'rgba(0, 0, 0, 0)'); assert.equal((await appearance(b)).send, 'hidden');
    await page.evaluate(() => { window.__categoryQA.mockDelivery = false; window.__categoryQA.deliveries = []; });
  });
  await check('标题背景八色可预览和取消，选中后保留色块且有色无色对齐', async () => {
    const a = page.locator(`.content-list [data-row="${selectedPhrase}"]`), b = page.locator(`.content-list [data-row="${hoveredPhrase}"]`);
    const openPalette = async () => {
      await openMenu(a, true); await action('话术设置'); await action('标题背景色');
      return page.getByRole('group', { name: '标题背景色', exact: true });
    };
    const background = () => a.locator('.row-title').evaluate(el => getComputedStyle(el).backgroundColor);
    const red = 'rgb(206, 53, 64)';
    let palette = await openPalette();
    assert.equal(await palette.getByRole('button').count(), 8);
    await click(palette.getByRole('button', { name: '朱红', exact: true }));
    assert.equal(await palette.getByRole('button', { name: '朱红' }).getAttribute('aria-pressed'), 'true');
    await click(page.getByRole('button', { name: '取消', exact: true }));
    assert.equal(await background(), 'rgba(0, 0, 0, 0)');
    palette = await openPalette(); await click(palette.getByRole('button', { name: '朱红', exact: true }));
    await submit();
    await a.dispatchEvent('contextmenu', { bubbles: true, cancelable: true });
    const titleLayout = row => row.locator('.row-title').evaluate(el => {
      const style = getComputedStyle(el);
      return [el.getBoundingClientRect().x + parseFloat(style.paddingLeft), el.getBoundingClientRect().height, style.fontSize, style.fontWeight];
    });
    assert.deepEqual(await titleLayout(a), await titleLayout(b));
    assert.equal((await titleLayout(a))[1], 24);
    assert.equal((await titleLayout(a))[3], '400');
    assert.equal(await background(), red);
    assert.equal((await appearance(a)).background, 'rgb(238, 244, 248)');
    assert.equal((await appearance(a)).selected, 'true');
    await captureMain('phrase-title-color-selected.png');
    await openPalette(); await click(page.getByRole('button', { name: '无背景', exact: true }));
    await submit(); assert.equal(await background(), 'rgba(0, 0, 0, 0)');
  });
  await check('设置侧栏各项选中时悬停仍可读', async () => {
    await openSettings();
    const items = settings.locator('.settings-sidebar nav button').filter({ hasNotText: '回收站' });
    assert.deepEqual(await items.allTextContents(), ['常用设置', '界面设置', '吸附设置', '搜索与发送', '快捷键', '账号与团队', 'AI 连接', '导入数据', '导出数据', '数据管理', '关于']);
    for (const item of await items.all()) {
      await click(item);
      await item.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
      const box = await item.boundingBox();
      await settings.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const surface = await item.evaluate(el => [el.classList.contains('active'), getComputedStyle(el).color, getComputedStyle(el).backgroundColor]);
      assert.deepEqual(surface, [true, 'rgb(255, 255, 255)', 'rgb(61, 85, 106)']);
    }
    await click(settings.getByRole('button', { name: '界面设置', exact: true }));
  });
  await check('标题背景自动配色默认关闭，启用后只为新建编辑器提供颜色资料', async () => {
    await openSettings();
    const toggle = settings.getByRole('checkbox', { name: '新增话术自动设置标题背景色' });
    assert.equal(await toggle.isChecked(), false);
    await click(toggle);
    const args = { route: 'editor', id: '', afterId: '', teamId: '' };
    await page.waitForFunction(async () => (await window.__TAURI_INTERNALS__.invoke('get_library')).settings.autoPhraseBackground, undefined, { polling: 50 });
    const editorLibrary = await invoke('get_window_library', args);
    assert.equal(editorLibrary.phrases.length, 0);
    const metadata = editorLibrary.phraseColors.find(p => p.id === selectedPhrase);
    assert.deepEqual(Object.keys(metadata).sort(), ['background', 'groupId', 'id', 'position', 'rootId']);
    assert.equal((await invoke('get_window_library', { ...args, id: selectedPhrase })).phraseColors, undefined);
    await click(toggle);
    await page.waitForFunction(async () => !(await window.__TAURI_INTERNALS__.invoke('get_library')).settings.autoPhraseBackground, undefined, { polling: 50 });
  });
  await check('点击空白取消话术与短语选中，切换两处区域不残留选中底色', async () => {
    await page.evaluate(() => { window.__categoryQA.mockDelivery = true; window.__categoryQA.deliveries = []; });
    const row = page.locator(`.content-list [data-row="${selectedPhrase}"]`), common = page.locator('.main-window [data-common]').first();
    // 单击高亮只持续到投递完成，跨进程读取时模拟投递可能已经结束。
    await leaveRows();
    assert.equal(await row.evaluate(async el => {
      el.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true }));
      await Promise.resolve();
      return el.getAttribute('aria-selected');
    }), 'true');
    await click(common); await leaveRows(); assert.equal((await appearance(row)).selected, 'false');
    assert.equal((await appearance(row)).background, 'rgba(0, 0, 0, 0)'); assert.equal(await common.getAttribute('aria-selected'), 'false');
    await clickPhrase(row); assert.equal(await common.getAttribute('aria-selected'), 'false');
    await click(page.locator('.content-list')); await leaveRows();
    assert.equal((await appearance(row)).selected, 'false'); assert.equal((await appearance(row)).background, 'rgba(0, 0, 0, 0)');
    await click(common); await click(page.locator('.content-list')); await leaveRows();
    assert.equal(await common.getAttribute('aria-selected'), 'false'); assert.equal(await common.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(243, 246, 249)');
    await captureMain('phrase-and-common-unselected.png');
    await page.evaluate(() => { window.__categoryQA.mockDelivery = false; window.__categoryQA.deliveries = []; });
  });
  await check('搜索结果复用悬停与选中样式，上下选择后移出恢复正确颜色', async () => {
    await page.locator('.search-bar input').focus();
    await setInput(page, '.search-bar input', '色验证');
    await page.waitForFunction(() => document.querySelectorAll('#search-results .content-row').length === 2, undefined, { polling: 50 });
    const a = page.locator('#search-results .content-row').nth(0), b = page.locator('#search-results .content-row').nth(1);
    await leaveRows(); assert.equal((await appearance(a)).background, 'rgb(100, 119, 138)');
    await hover(b); assert.equal((await appearance(b)).background, 'rgb(238, 244, 248)'); assert.equal((await appearance(a)).selected, 'true');
    await captureMain('search-selected-and-hovered.png');
    await leaveRows();
    await page.locator('.search-bar input').evaluate(el => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    await page.waitForFunction(() => document.querySelectorAll('#search-results .content-row')[1].getAttribute('aria-selected') === 'true');
    assert.equal((await appearance(b)).background, 'rgb(100, 119, 138)'); assert.equal((await appearance(a)).background, 'rgba(0, 0, 0, 0)');
    await click(page.getByRole('button', { name: '清空搜索', exact: true }));
  });
  await check('完整备份不合并导入保留重名分类，原始分类和话术不被覆盖', async () => {
    const output = path.join(evidence, '重名分类备份.zip');
    await transfer('export_data', { path: output, kind: 'backup', categoryId: duplicateRoot2 });
    const preview = await transfer('preview_import', { path: output }); assert.equal(preview.categories, 3); assert.equal(preview.phrases, 3);
    await transfer('confirm_import', { previewId: preview.id });
    const lib = await invoke('get_library'); const roots = lib.categories.filter(c => !c.parentId && c.name === '111');
    assert.equal(roots.length, 3);
    assert.ok(lib.categories.some(c => c.id === duplicateRoot2 && c.name === '111'));
    assert.equal(lib.categories.filter(c => c.parentId === duplicateRoot2 && c.name === '111').length, 2);
    const importedRoot = roots.find(c => c.id !== duplicateRoot1 && c.id !== duplicateRoot2);
    assert.equal(lib.categories.filter(c => c.parentId === importedRoot.id && c.name === '111').length, 2);
    const imported = lib.phrases.filter(p => p.rootId === importedRoot.id); assert.equal(imported.length, 3);
    assert.equal(new Set(imported.map(p => p.groupId)).size, 2); assert.ok(!imported.some(p => p.id === selectedPhrase || p.id === hoveredPhrase));
  });
  await check('左下菜单在按钮上方留4像素，窄窗菜单完整显示且不遮挡工具栏', async () => {
    const disposable = await category('删除保留验证'); const retainedId = await phrase('保留删除测试', disposable, null);
    await page.getByRole('button', { name: '删除保留验证', exact: true }).waitFor(); await click(page.getByRole('button', { name: '删除保留验证', exact: true }));
    await page.getByRole('button', { name: '主菜单', exact: true }).dispatchEvent('click', { detail: 1 });
    await page.waitForFunction(() => document.activeElement?.matches('.context-menu'));
    for (const name of ['新增话术', '新增一级分类', '新增二级分类', '删除一级分类但保留话术', '退出闪语']) assert.equal(await page.getByRole('menuitem', { name, exact: true }).count(), 0);
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['设置', '回收站', '使用指引']);
    const trigger = await page.getByRole('button', { name: '主菜单', exact: true }).boundingBox(); const menu = await page.getByRole('menu').boundingBox();
    assert.ok(Math.abs(trigger.y - menu.y - menu.height - 4) < 1); assert.equal(menu.x, Math.max(2, trigger.x));
    await captureMain('main-menu.png'); await page.keyboard.press('Escape');
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight })); await page.setViewportSize({ width: 300, height: 400 });
    await click(page.getByRole('button', { name: '主菜单', exact: true }));
    const compactTrigger = await page.getByRole('button', { name: '主菜单', exact: true }).boundingBox(); const compactMenu = await page.getByRole('menu').boundingBox();
    assert.ok(Math.abs(compactTrigger.y - compactMenu.y - compactMenu.height - 4) < 1); assert.ok(compactMenu.y >= 2);
    assert.ok(compactMenu.y + compactMenu.height <= compactTrigger.y - 4);
    const lastItem = await page.getByRole('menuitem', { name: '使用指引', exact: true }).boundingBox();
    assert.ok(lastItem.y >= compactMenu.y && lastItem.y + lastItem.height <= compactMenu.y + compactMenu.height);
    await captureMain('main-menu-compact.png'); await page.keyboard.press('Escape');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true })); await click(page.getByRole('button', { name: '主菜单', exact: true }));
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['设置', '回收站', '使用指引']);
    const fileTrigger = await page.getByRole('button', { name: '主菜单', exact: true }).boundingBox(); const fileMenu = await page.getByRole('menu').boundingBox();
    assert.ok(Math.abs(fileTrigger.y - fileMenu.y - fileMenu.height - 4) < 1); assert.ok(fileMenu.y >= 2);
    await captureMain('main-file-menu-compact.png'); await page.keyboard.press('Escape');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true })); await page.setViewportSize(viewport);
    const lib = await invoke('get_library'); assert.ok(lib.categories.some(c => c.id === disposable)); assert.equal(lib.phrases.find(p => p.id === retainedId).rootId, disposable); assert.ok(lib.phrases.some(p => p.id === selectedPhrase));
  });
  await check('话术一级标签默认高度自动换行，长标签不溢出且列表可用', async () => {
    const current = await invoke('get_library'); await invoke('save_settings', { settings: { ...current.settings, categoryHeight: 31 } });
    const longName = '这是用于验证一级话术分类自动换行的较长分类名称'.repeat(2).slice(0, 40); await category(longName);
    await page.getByRole('button', { name: longName, exact: true }).waitFor();
    await page.waitForFunction(() => { const el = document.querySelector('.category-tabs'); return el.getBoundingClientRect().height > 31 && el.getBoundingClientRect().height <= 200; }, undefined, { polling: 50 });
    const sizes = await page.locator('.category-tabs').evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth, lines: new Set(Array.from(el.querySelectorAll('button')).map(b => b.getBoundingClientRect().y)).size })); assert.ok(sizes.scroll <= sizes.width + 1); assert.ok(sizes.lines > 1);
    const stretched = await page.locator('.category-tabs [data-category-id]').evaluateAll(tabs => tabs.some(tab => {
      const range = document.createRange();
      range.selectNodeContents(tab);
      const style = getComputedStyle(tab);
      const natural = range.getBoundingClientRect().width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      return tab.offsetWidth > Math.max(parseFloat(style.minWidth), natural) + 1;
    }));
    assert.equal(stretched, false, '短分类应按内容宽度排列，避免额外分配行尾空白');
    assert.ok((await page.locator('.content-list').boundingBox()).height > 100); await captureMain('category-auto-wrap.png');
    const viewport = page.viewportSize() || await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    try {
      await page.setViewportSize({ width: 300, height: 400 });
      await invoke('save_settings', { settings: { ...current.settings, categoryLayout: 'auto', categoryHeight: 200, showCommon: true, showSearch: true, doubleLinePhrases: true, fontSize: 18 } });
      // 隐藏 WebView 可能暂停动画帧，按时间轮询实际布局和命中范围。
      await page.waitForFunction(() => {
        const list = document.querySelector('.content-list[data-double-line]');
        return list && list.clientHeight >= 112 && ['#search-bar input', '.common-phrases'].every(selector => {
          const el = document.querySelector(selector);
          if (!el || el.clientHeight < 24) return false;
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        });
      }, undefined, { polling: 50 });
    } finally {
      await page.setViewportSize(viewport);
      await invoke('save_settings', { settings: { ...current.settings, categoryHeight: 31 } });
    }
  });
  await check('列表设置双键快捷键、删除取消及冲突提示，搜索复用逗号格式标签', async () => {
    await click(page.locator('.category-tabs button[title="111（同名 2）"]'));
    const a = page.locator(`.content-list [data-row="${selectedPhrase}"]`);
    const menu = async row => { await row.evaluate(el => { const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 100, clientY: r.top + 10 })); }); await click(page.getByRole('menuitem', { name: '话术设置', exact: true })); await click(page.getByRole('menuitem', { name: '自定义快捷键', exact: true })); await page.getByLabel('第一个按键', { exact: true }).waitFor(); };
    await menu(a); await page.getByLabel('功能键', { exact: true }).selectOption('Ctrl');
    await page.getByLabel('第一个按键', { exact: true }).press('1'); await page.getByLabel('第二个按键', { exact: true }).press('2');
    await submit();
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === selectedPhrase).shortcut, 'Ctrl+1+2');
    await a.locator('.row-shortcut').waitFor(); assert.equal(await a.locator('.row-shortcut').textContent(), 'Ctrl,1,2');
    await menu(a); await click(page.getByRole('button', { name: '删除话术快捷键', exact: true })); await click(page.locator('dialog').getByRole('button', { name: '取消', exact: true }));
    await page.locator('dialog').waitFor({ state: 'hidden' });
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === selectedPhrase).shortcut, 'Ctrl+1+2');
    const b = page.locator(`.content-list [data-row="${hoveredPhrase}"]`); await menu(b);
    await page.getByLabel('功能键', { exact: true }).selectOption('Ctrl'); await page.getByLabel('第一个按键', { exact: true }).press('1');
    await page.locator('dialog form').evaluate(form => form.requestSubmit()); await page.locator('dialog [role="alert"]').waitFor();
    assert.ok((await page.locator('dialog [role="alert"]').textContent()).includes('冲突')); assert.equal((await invoke('get_library')).phrases.find(p => p.id === hoveredPhrase).shortcut, '');
    await page.getByLabel('功能键', { exact: true }).selectOption(''); await page.getByLabel('第一个按键', { exact: true }).press('y'); await page.getByLabel('第二个按键', { exact: true }).press('c'); await submit();
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === hoveredPhrase).shortcut, 'Y+C');
    await b.locator('.row-shortcut').waitFor();
    assert.equal(await b.locator('.row-shortcut').textContent(), 'Y,C');
    await page.locator('.search-bar input').fill('选中色验证');
    await hover(page.locator('#search-results .content-row').first());
    await page.locator('#search-results .row-shortcut').waitFor();
    assert.equal(await page.locator('#search-results .row-shortcut').textContent(), 'Ctrl,1,2'); await page.locator('.search-bar input').press('Escape');
    await menu(b); await click(page.getByRole('button', { name: '删除话术快捷键', exact: true })); await submit();
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === hoveredPhrase).shortcut, ''); assert.equal(await b.locator('.row-shortcut').count(), 0);
  });
  await check('编辑器快捷键确认仅改草稿，话术保存后持久化双键序列', async () => {
    await page.locator('.content-list').evaluate(el => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 450 })));
    await click(page.getByRole('menuitem', { name: '新增话术', exact: true }));
    let editor; for (let i = 0; i < 40 && !editor; i++) { editor = context.pages().find(p => p.url().includes('#editor')); if (!editor) await delay(50); }
    assert.ok(editor); await editor.locator('.editor-form').waitFor(); await hook(editor);
    assert.equal(await editor.locator('.editor-categories select').nth(0).inputValue(), duplicateRoot2);
    await click(editor.getByRole('button', { name: '自定义快捷键', exact: true }));
    await editor.getByLabel('第一个按键', { exact: true }).press('1'); await editor.getByLabel('第二个按键', { exact: true }).press('1');
    await editor.locator('dialog form').evaluate(form => form.requestSubmit()); await editor.locator('dialog').waitFor({ state: 'detached' });
    assert.ok(!(await invoke('get_library')).phrases.some(p => p.shortcut === '1+1'));
    await click(editor.getByRole('button', { name: '1+1', exact: true })); await click(editor.getByRole('button', { name: '自定义快捷键使用说明', exact: true }));
    await editor.screenshot({ path: path.join(evidence, 'shortcut-editor-help.png') }); await click(editor.locator('dialog').getByRole('button', { name: '取消', exact: true }));
    await setInput(editor, '#phrase-title', '双键序列保存验证'); await editor.locator('.rich-segment').evaluate(el => { el.textContent = '双键话术'; el.dispatchEvent(new InputEvent('input', { bubbles: true })); });
    await editor.locator('.editor-form').evaluate(form => form.requestSubmit()); for (let i = 0; i < 40 && !sessionClosed(editor); i++) await delay(50); assert.ok(sessionClosed(editor));
    const p = (await invoke('get_library')).phrases.find(p => p.title === '双键序列保存验证'); assert.equal(p.shortcut, '1+1'); assert.equal(p.rootId, duplicateRoot2);
  });
  await check('底部短语横条按宽度换行，隐藏整栏且不留下菜单或新增按钮，设置可恢复', async () => {
    const current = (await invoke('get_library')).settings; await invoke('save_settings', { settings: { ...current, dockCommon: true } });
    for (const text of ['不客气，有问题随时联系我们哈。', '好的，有问题随时联系我们哈。', '收到 这边看下日志稍后给您回复', '接受一下', '麻烦输入下验证码']) await invoke('save_common_phrase', { phrase: { id: '', text, position: 0 } });
    const count = (await invoke('get_library')).commonPhrases.length;
    const dock = await layoutWindow(context, 'common-dock'); assert.ok(dock); await hook(dock); await dock.setViewportSize({ width: 580, height: 180 });
    await dock.getByRole('option', { name: '麻烦输入下验证码', exact: true }).waitFor();
    const positions = await dock.locator('[data-common]').evaluateAll(els => els.map(el => el.getBoundingClientRect().top)); assert.ok(Math.max(...positions) > Math.min(...positions));
    const before = await dock.locator('.common-phrases').boundingBox(); await dock.screenshot({ clip: before, path: path.join(evidence, 'common-dock-wrapped.png') });
    await dock.waitForFunction(height => window.__categoryQA.heights.includes(height), Math.ceil(before.height));
    await click(dock.getByRole('button', { name: '隐藏短语', exact: true })); await dock.locator('.common-phrases').waitFor({ state: 'detached' });
    assert.equal(await dock.getByRole('option').count(), 0);
    assert.equal(await dock.getByRole('button', { name: '常用短语菜单', exact: true }).count(), 0);
    assert.equal(await dock.getByRole('button', { name: '新增常用短语', exact: true }).count(), 0);
    const hidden = (await invoke('get_library')).settings; assert.equal(hidden.dockCommon, false); assert.equal(hidden.showCommon, current.showCommon);
    assert.equal(await dock.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible', {})), false);
    await invoke('save_settings', { settings: { ...hidden, dockCommon: true } });
    await dock.getByRole('option', { name: '麻烦输入下验证码', exact: true }).waitFor(); assert.equal(await dock.getByRole('option').count(), count);
  });
  const dock = await layoutWindow(context, 'common-dock'); assert.ok(dock); await hook(dock);
  const choose = async (view, label) => {
    const input = view.getByLabel(label, { exact: true });
    const checked = await input.getAttribute('type') === 'checkbox' ? !await input.isChecked() : true;
    await click(input);
    // React 首次提交前也可能暂时没有禁用控件；同时核对目标值，才能确认本次保存完成。
    for (let i = 0; i < 100 && (!await input.isEnabled() || await input.isChecked() !== checked); i++) await delay(20);
    assert.ok(await input.isEnabled()); assert.equal(await input.isChecked(), checked);
  };
  const number = async (label, value) => { const input = settings.getByLabel(label, { exact: true }); await setInput(settings, `[aria-label="${label}"]`, String(value)); await input.evaluate(el => el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))); await settings.waitForFunction(() => !document.querySelector('.settings-content input:disabled')); };
  await check('话术和两处短语双击各发送一次，短语单击插入，搜索保留双击设置', async () => {
    await click(settings.getByRole('button', { name: '常用设置', exact: true }));
    assert.equal((await invoke('get_library')).settings.phraseDoubleClick, 'insert'); assert.equal((await invoke('get_library')).settings.commonSingleClick, 'insert');
    assert.equal(await settings.getByText('输入框有内容', { exact: true }).count(), 0);
    await invoke('patch_settings', { patch: { draftPolicy: 'stop' } });
    await settings.screenshot({ path: path.join(evidence, 'switches.png') });
    assert.equal((await invoke('get_library')).settings.draftPolicy, 'stop');
    await click(settings.getByRole('button', { name: '搜索与发送', exact: true }));
    const doubleRow = settings.locator('.settings-row').filter({ hasText: '搜索结果双击' });
    assert.equal(await settings.locator('.settings-row').filter({ hasText: '常用短语单击' }).count(), 0);
    await page.waitForFunction(() => document.querySelector('[data-row]'));
    for (const view of [page, dock]) await view.evaluate(() => { window.__categoryQA.mockDelivery = true; window.__categoryQA.deliveries = []; });
    const sample = page.locator('.content-list [data-row]').first(); const id = await sample.getAttribute('data-row');
    const library = await invoke('get_library'); const contentId = `private:${library.libraryId}:phrase:${id}:${library.privateRevisions[`phrase:${id}`]}`;
    // 隐藏 WebView 可能无法接收指针命中，用完整的 DOM 连击序列验证投递参数。
    await sample.evaluate(el => {
      for (const [type, detail] of [['click', 1], ['click', 2], ['dblclick', 2]]) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, detail }));
      }
    });
    await page.waitForFunction(() => window.__categoryQA.deliveries.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__categoryQA.deliveries.map(({id,kind,mode}) => ({id,kind,mode}))), [{ id: contentId, kind: 'phrase', mode: 'send' }]);
    const shortId = (await invoke('get_library')).commonPhrases[0].id;
    const gesture = async view => { await view.locator(`[data-common="${shortId}"]`).evaluate(el => { for (const [type, detail] of [['click',1],['click',2],['dblclick',2]]) el.dispatchEvent(new MouseEvent(type, { bubbles: true, detail })); }); };
    await page.waitForFunction(() => document.querySelector('.main-window [data-common]:enabled'));
    await gesture(page); await page.waitForFunction(() => window.__categoryQA.deliveries.length === 2);
    await gesture(dock); await dock.waitForFunction(() => window.__categoryQA.deliveries.length === 1);
    assert.equal(await page.evaluate(() => window.__categoryQA.deliveries[1].mode), 'send');
    assert.equal(await dock.evaluate(() => window.__categoryQA.deliveries[0].mode), 'send');
    assert.equal((await invoke('get_library')).settings.commonSingleClick, 'insert');
    await dock.waitForFunction(() => document.querySelector('[data-common]:enabled'));
    await dock.locator(`[data-common="${shortId}"]`).dispatchEvent('click', { detail: 1, bubbles: true });
    await dock.waitForFunction(() => window.__categoryQA.deliveries.length === 2);
    assert.equal(await dock.evaluate(() => window.__categoryQA.deliveries[1].mode), 'insert');
    await choose(doubleRow, '直接发送');
    assert.equal((await invoke('get_library')).settings.phraseDoubleClick, 'send');
    await choose(doubleRow, '插入输入框');
    await choose(settings, '保留搜索'); await choose(settings, 'Ctrl+Enter 键');
    assert.equal(await settings.getByRole('spinbutton', { name: '自定义分段间隔' }).count(), 0);
    await choose(settings, '1000 毫秒'); const saved = (await invoke('get_library')).settings;
    assert.equal(saved.enter, 'ctrl-enter'); assert.equal(saved.exitSearch, false); assert.equal(saved.interval, 1000);
    assert.equal(await settings.getByText('吸附时自动隐藏', { exact: true }).count(), 0);
    assert.equal(await settings.getByText('贴边显示防误触', { exact: true }).count(), 0);
    await settings.screenshot({ path: path.join(evidence, 'settings-general-aligned.png') });
  });
  // 隐藏 WebView 会暂停动画帧，跨窗口保存后按实际 DOM 状态等待。
  const waitMain = predicate => page.waitForFunction(predicate, undefined, { polling: 50 });
  await check('七种主题、字体大小及标题色板保存后同步主窗口和底部面板', async () => {
    await click(settings.getByRole('button', { name: '界面设置', exact: true }));
    const theme = settings.getByLabel('主题风格', { exact: true }); assert.equal(await theme.locator('option').count(), 8);
    for (const [label, value] of [['深色', 'dark'], ['跟随系统', 'system'], ['浅色', 'light']]) {
      await choose(settings, label);
      for (const view of [page, dock, settings]) {
        await view.waitForFunction(mode => document.documentElement.dataset.appearance === mode, value, { polling: 50 });
        const dark = await view.evaluate(() => getComputedStyle(document.documentElement).colorScheme === 'dark');
        assert.equal(dark, value === 'system' ? await view.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches) : value === 'dark');
        assert.equal(await view.evaluate(() => getComputedStyle(document.body).color), dark ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)');
      }
      if (value === 'dark') await settings.screenshot({ path: path.join(evidence, 'settings-dark.png') });
    }
    await theme.selectOption('green'); await waitMain(() => document.documentElement.dataset.theme === 'green'); await dock.waitForFunction(() => document.documentElement.dataset.theme === 'green');
    assert.equal(await page.locator('.main-titlebar').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(62, 114, 86)');
    await settings.getByLabel('话术字体大小', { exact: true }).selectOption('16');
    await waitMain(() => getComputedStyle(document.querySelector('.content-list')).fontSize === '16px');
    await click(settings.getByRole('button', { name: '设置 话术标题 字体颜色', exact: true })); assert.equal(await settings.getByRole('group', { name: '标题字体色色板' }).getByRole('button').count(), 8);
    await settings.screenshot({ path: path.join(evidence, 'settings-title-color-palette.png') });
    await click(settings.getByRole('button', { name: '蓝色', exact: true }));
    await click(page.locator('.content-list')); await waitMain(() => getComputedStyle(document.querySelector('.content-list .row-title')).color === 'rgb(0, 0, 255)');
    const saved = (await invoke('get_library')).settings; assert.equal(saved.theme, 'green'); assert.equal(saved.fontSize, 16); assert.equal(saved.titleColor, '#0000ff');
  });
  await check('私人和文件默认背景色独立生效，分类自身颜色优先且恢复默认不改其他分类', async () => {
    await click(settings.getByRole('button', { name: '设置 个人分类 背景色', exact: true })); await click(settings.getByRole('button', { name: '淡雅橙', exact: true }));
    await waitMain(() => document.querySelector('.category-tabs .active').style.getPropertyValue('--category-light') === '#fce6d5');
    await click(settings.getByRole('button', { name: '设置 文件分类 背景色', exact: true })); await click(settings.getByRole('button', { name: '银灰', exact: true }));
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await waitMain(() => document.querySelector('.category-tabs .active').style.getPropertyValue('--category-light') === '#cecece');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
    assert.equal(await page.locator('.category-wrap .wrap-toggle').count(), 0);
    await click(page.locator('[data-drag-root="' + phraseRoot + '"]'));
    await waitMain(() => getComputedStyle(document.querySelector('.category-tabs .active')).color === 'rgb(0, 0, 0)');
    assert.equal(await page.locator('.category-tabs .active').evaluate(el => getComputedStyle(el).boxShadow), 'none');
    const before = (await invoke('get_library')).categories.map(c => ({ id: c.id, background: c.background }));
    await click(settings.getByRole('button', { name: '设置 个人分类 背景色', exact: true })); await click(settings.getByRole('button', { name: '恢复默认颜色', exact: true }));
    assert.deepEqual((await invoke('get_library')).categories.map(c => ({ id: c.id, background: c.background })), before);
    await click(page.locator('.category-tabs button[title="111（同名 2）"]'));
  });
  await check('面板开关、类目顺序与自由拉宽设置同步，原生窗口可调整属性实际变化', async () => {
    await choose(settings, '显示主窗口搜索功能'); await page.locator('#search-bar').waitFor({ state: 'detached' });
    await choose(settings, '显示主窗口常用短语'); await page.locator('.common-phrases').waitFor({ state: 'detached' });
    await choose(settings, '显示底部吸附常用短语'); await dock.locator('.common-phrases').waitFor({ state: 'detached' });
    assert.equal(await settings.getByLabel('显示底部吸附搜索栏').count(), 0); assert.equal(await dock.getByRole('textbox').count(), 0);
    const order = settings.getByRole('group', { name: '内容入口显示顺序', exact: true });
    assert.equal(await order.locator('select').count(), 3);
    const saves = await settings.evaluate(() => window.__categoryQA.commands.filter(c => c === 'patch_settings').length);
    await click(order.getByRole('combobox').nth(0)); await settings.keyboard.press('Escape');
    assert.equal(await settings.evaluate(() => window.__categoryQA.commands.filter(c => c === 'patch_settings').length), saves);
    await order.getByRole('combobox').nth(0).selectOption('file');
    await waitMain(() => document.querySelector('.main-scope-tabs').firstElementChild.dataset.mainTab === 'file');
    assert.deepEqual(await order.locator('select').evaluateAll(selects => selects.map(s => s.value)), ['file', 'personal', 'shared']);
    await order.getByRole('combobox').nth(0).selectOption('shared');
    await waitMain(() => document.querySelector('.main-scope-tabs').firstElementChild.dataset.mainTab === 'shared');
    assert.deepEqual((await invoke('get_library')).settings.mainTabOrder, ['shared', 'file', 'personal']);
    for (const control of await order.locator('select').all()) assert.equal(await control.evaluate(el => getComputedStyle(el).appearance), 'none');
    const boxes = await Promise.all((await order.locator('select').all()).map(select => select.boundingBox()));
    assert.ok(boxes.every(box => box.y === boxes[0].y && box.height === boxes[0].height));
    await settings.screenshot({ path: path.join(evidence, 'settings-order.png') });
    await order.getByRole('combobox').nth(0).selectOption('personal');
    await order.getByRole('combobox').nth(1).selectOption('file');
    await waitMain(() => document.querySelector('.main-scope-tabs').firstElementChild.dataset.mainTab === 'personal');
    // 设置通知由主窗口异步应用；等待真实原生属性，不能把 IPC 返回当成窗口已更新。
    await choose(settings, '支持窗口自由拉宽拉窄'); await waitMain(async () => !await window.__TAURI_INTERNALS__.invoke('plugin:window|is_resizable')); assert.equal(await invoke('plugin:window|is_resizable'), false);
    await choose(settings, '支持窗口自由拉宽拉窄'); await waitMain(async () => await window.__TAURI_INTERNALS__.invoke('plugin:window|is_resizable')); assert.equal(await invoke('plugin:window|is_resizable'), true);
    await choose(settings, '记住主窗口吸附状态'); assert.equal((await invoke('get_library')).settings.rememberDock, false);
    await choose(settings, '记住主窗口吸附状态');
    for (const label of ['显示主窗口搜索功能', '显示主窗口常用短语', '显示底部吸附常用短语']) await choose(settings, label);
    assert.equal(await dock.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible', {})), false);
  });
  await check('分类与侧边短语高度验证，底部短语1至3行及自适应可滚动访问全部记录', async () => {
    await number('文件分类区域高度', 200); await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await waitMain(() => document.querySelector('.category-tabs').getBoundingClientRect().height === 200);
    await number('文件分类区域高度', 201);
    await settings.getByText('文件分类区域高度应为31—200的整数。', { exact: true }).waitFor();
    assert.equal(await settings.getByLabel('文件分类区域高度', { exact: true }).inputValue(), '201');
    assert.equal((await invoke('get_library')).settings.fileCategoryHeight, 200);
    await number('文件分类区域高度', 200);
    await settings.getByLabel('主窗口短语最多显示行数').selectOption('1');
    await waitMain(() => document.querySelector('.common-phrases').style.maxHeight === '40px');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
    for (const [label, count] of [['一行',1],['两行',2],['三行',3],['自适应',0]]) {
      await choose(settings, label); await dock.waitForFunction(count => document.querySelector('.common-phrases').style.maxHeight === (count ? count * 27 + 1 : 150) + 'px', count, { polling: 50 });
      assert.equal(await dock.locator('[data-common]').count(), (await invoke('get_library')).commonPhrases.length);
      if (count) assert.ok((await dock.locator('.common-phrases').boundingBox()).height <= count * 27 + 1);
    }
    await number('文件分类区域高度', 31); await settings.getByLabel('主窗口短语最多显示行数').selectOption('2');
    if (await settings.getByRole('status').count()) await click(settings.getByRole('status'));
    await settings.locator('.settings-content').evaluate(el => { el.scrollTop = 0; }); await settings.screenshot({ path: path.join(evidence, 'settings-interface-aligned.png') });
    const geometry = await settings.locator('.settings-content').evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth })); assert.ok(geometry.scroll <= geometry.width + 1);
  });
  await check('新增设置完整备份可预览和恢复，隐藏客户端与正式数据保持隔离', async () => {
    for (const view of [page, dock, settings]) await view.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|hide', {}));
    const output = path.join(evidence, '设置备份.zip'); await transfer('export_data', { path: output, kind: 'backup', categoryId: null });
    const before = (await invoke('get_library')).settings; const preview = await transfer('preview_import', { path: output, restoreSettings: true });
    await invoke('save_settings', { settings: { ...before, theme: 'orange', fontSize: 12, filesFirst: false, teamsFirst: !before.teamsFirst, draftPolicy: 'insert', autoPhraseBackground: !before.autoPhraseBackground } });
    await assert.rejects(transfer('confirm_import', { previewId: preview.id }), /已更新/);
    await transfer('refresh_import_preview', { previewId: preview.id });
    await transfer('confirm_import', { previewId: preview.id });
    // 个人内容仅恢复便携设置；设备设置必须经独立预览和确认，避免跨账号覆盖本机布局。
    const after = (await invoke('get_library')).settings;
    assert.deepEqual(after, { ...before, teamsFirst: !before.teamsFirst, draftPolicy: 'insert' });
    const devicePreview = await transfer('preview_import', { path: output, restoreSettings: true }, true);
    await transfer('confirm_import', { previewId: devicePreview.id }, true);
    assert.deepEqual((await invoke('get_library')).settings, before);
    await waitMain(() => document.documentElement.dataset.theme === 'green');
    for (const view of [page, dock, settings]) assert.equal(await view.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:window|is_visible', {})), false);
  });
  await check('二级分类展开、折叠和切换外观均保持设置的配色', async () => {
    const rootId = await category('配色验证');
    const rootButton = page.locator(`[data-drag-root="${rootId}"]`);
    await rootButton.waitFor({ state: 'attached' });
    async function addGroup(name) {
      await openMenu(rootButton, true); await action('返回，配色验证'); await action('新增二级分类');
      await setInput(page, 'dialog input[name="name"]', name); await submit();
      return (await invoke('get_library')).categories.find(item => item.name === name);
    }
    assert.equal((await addGroup('继承默认')).background, '');
    await choose(settings, '新增二级分类时自动配色');
    const first = await addGroup('配色售前'), second = await addGroup('配色售后');
    assert.equal(first.background, '#ffb3b3'); assert.equal(second.background, '#ffc18c');
    const heading = page.locator(`[data-group-id="${first.id}"]`);
    await openMenu(heading, true);
    assert.equal(await page.getByRole('menuitemradio', { name: '柔和红', exact: true }).getAttribute('aria-checked'), 'true');
    await click(page.getByRole('menuitemradio', { name: '淡雅紫', exact: true }));
    await page.waitForFunction(id => document.querySelector(`[data-group-id="${id}"]`)?.style.getPropertyValue('--category-light') === '#eee4f7', first.id, { polling: 50 });
    const style = locator => locator.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color]);
    const groupStyle = ['rgb(238, 228, 247)', 'rgb(0, 0, 0)'];
    assert.deepEqual(await style(heading), groupStyle);
    const toggle = heading.locator('.group-toggle');
    for (const _ of [0, 1]) {
      const expanded = await toggle.getAttribute('aria-expanded');
      await click(toggle);
      assert.notEqual(await toggle.getAttribute('aria-expanded'), expanded);
      assert.deepEqual(await style(heading), groupStyle);
    }
    assert.deepEqual(await style(page.locator(`[data-group-id="${second.id}"]`)), ['rgb(255, 193, 140)', 'rgb(0, 0, 0)']);
    const activeRoot = await style(rootButton);
    await choose(settings, '深色');
    await waitMain(() => document.documentElement.dataset.appearance === 'dark');
    assert.deepEqual(await style(rootButton), activeRoot);
    assert.deepEqual(await style(heading), groupStyle);
    await choose(settings, '新增二级分类时自动配色');
    assert.equal((await addGroup('配色已关闭')).background, '');
    assert.equal((await invoke('get_library')).categories.find(item => item.id === first.id).background, '#eee4f7');
    await click(settings.locator('.settings-row').filter({ hasText: '整理分类配色' }).getByRole('button', { name: '个人话术' }));
    const review = settings.getByRole('dialog');
    assert.equal(await review.getByRole('checkbox', { name: /配色售前/ }).count(), 0);
    assert.equal(await review.getByRole('checkbox', { name: /配色售后/ }).isChecked(), true);
    const windowClose = review.locator('.dialog-window-close');
    const closeStyle = () => windowClose.evaluate(button => ({
      background: getComputedStyle(button).backgroundColor,
      glyph: getComputedStyle(button.querySelector('svg')).visibility,
      focused: document.activeElement === button,
    }));
    const idle = { background: 'rgba(0, 0, 0, 0)', glyph: 'hidden', focused: false };
    assert.deepEqual(await closeStyle(), idle);
    await settings.screenshot({ path: path.join(evidence, 'review-colors.png') });
    const area = await windowClose.boundingBox();
    await settings.mouse.move(area.x + area.width / 2, area.y + area.height / 2);
    assert.equal((await closeStyle()).glyph, 'visible');
    await settings.mouse.move(60, 100);
    assert.deepEqual(await closeStyle(), idle);
    await review.getByRole('button', { name: '关闭弹窗' }).focus();
    await settings.keyboard.press('Shift+Tab');
    const keyboard = await closeStyle();
    assert.ok(keyboard.focused && keyboard.glyph === 'visible' && keyboard.background !== idle.background);
    await click(review.getByRole('button', { name: '恢复所选默认色' }));
    await review.waitFor({ state: 'detached' });
    const reviewed = (await invoke('get_library')).categories;
    assert.equal(reviewed.find(item => item.id === first.id).background, '#eee4f7');
    assert.equal(reviewed.find(item => item.id === second.id).background, '');
  });
  await check('选中文件名使用白底和14号文字，窄窗与搜索保留扩展名', async () => {
    const { settings: current } = await invoke('get_library');
    await invoke('save_settings', { settings: { ...current, showSearch: true } });
    const fileCategory = await invoke('save_category', { category: { id: '', name: '文件名验证', kind: 'file', parentId: null, position: 0, background: '' } });
    const filename = '文字清晰度验证文件名长度超出窄窗仍保留后缀.pdf';
    const filePath = path.join(evidence, filename);
    await fs.writeFile(filePath, '样本');
    await invoke('add_files', { categoryId: fileCategory, paths: [filePath] });
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await click(page.getByRole('button', { name: '文件名验证', exact: true }));
    await page.setViewportSize({ width: 300, height: 400 });
    const row = page.locator('.content-list .file-row').first();
    await click(row);
    const verifyName = async target => {
      assert.equal(await target.getAttribute('title'), filename);
      assert.equal(await target.locator('.file-name-extension').textContent(), '.pdf');
      assert.equal(await target.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
      assert.equal(await target.evaluate(el => getComputedStyle(el).color), 'rgb(23, 33, 43)');
      assert.equal(await target.evaluate(el => getComputedStyle(el).fontSize), '14px');
    };
    await verifyName(row.locator('.row-title'));
    await page.locator('#search-bar input').focus();
    await setInput(page, '#search-bar input', '清晰度');
    await verifyName(page.locator('#search-results .file-row.selected .row-title'));
  });
  await check('Windows 系统主题浅深同步，跟随系统强调色并支持实色回退', async () => {
    const { settings: current } = await invoke('get_library');
    const native = await invoke('apply_windows_theme', { enabled: true, dark: false, allowAcrylic: true });
    assert.match(native.accent, /^#[0-9a-f]{6}$/);
    assert.ok(['#fff', '#000'].includes(native.accentInk));
    await invoke('save_settings', { settings: { ...current, windowsTheme: true, appearance: 'light' } });
    for (const view of [page, settings]) {
      await view.waitForFunction(accent => {
        const root = document.documentElement;
        return root.dataset.theme === 'windows' && root.style.getPropertyValue('--windows-accent') === accent;
      }, native.accent, { polling: 50 });
      assert.equal(await view.evaluate(() => document.documentElement.hasAttribute('data-native-acrylic')), native.acrylic);
      assert.equal(await view.evaluate(() => getComputedStyle(document.body).color), 'rgb(0, 0, 0)');
    }
    if (native.acrylic) {
      // DWM 开启后仍可能被 WebView 的近实色背景盖住，核对实际合成用的透明度。
      const glass = await page.evaluate(() => {
        const ctx = document.createElement('canvas').getContext('2d');
        const alpha = (selector, pseudo) => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = getComputedStyle(document.querySelector(selector), pseudo).backgroundColor;
          ctx.fillRect(0, 0, 1, 1);
          return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
        };
        return {
          window: alpha('.main-window'),
          surfaces: ['.main-titlebar', '.scope-bar', '.category-wrap', '.category-tabs', '.content-list', '.main-footer', '#search-bar'].map(selector => alpha(selector)),
          underlay: getComputedStyle(document.querySelector('.main-floating-tools'), '::before').content,
          filter: getComputedStyle(document.querySelector('#search-bar')).backdropFilter,
        };
      });
      assert.ok(Math.abs(glass.window - 0.72) < 1 / 255, '全局磨砂默认档需保留 72% 底色');
      assert.ok(glass.surfaces.every(opacity => opacity === 0));
      assert.equal(glass.underlay, 'none');
      assert.equal(glass.filter, 'none');
      await click(settings.getByRole('button', { name: '界面设置', exact: true }));
      const slider = settings.getByRole('slider', { name: '全局磨砂' });
      for (const [key, level] of [['Home', 0], ['End', 100]]) {
        await slider.press(key);
        await page.waitForFunction(async level => {
          const root = document.documentElement;
          const library = await window.__TAURI_INTERNALS__.invoke('get_library');
          return library.settings.mainBlur === level && root.hasAttribute('data-native-acrylic') === (level > 0);
        }, level, { polling: 100 });
        for (const view of [page, settings, dock]) await view.waitForFunction(level => {
          const root = document.documentElement;
          return root.hasAttribute('data-native-acrylic') === (level > 0) &&
            Number(root.style.getPropertyValue('--glass-strength')) === level / 100;
        }, level, { polling: 50 });
        if (level) {
          const paints = await Promise.all([page, settings, dock].map(view => view.evaluate(() => {
            const base = getComputedStyle(document.querySelector('.client-window')).backgroundColor;
            const panels = document.querySelectorAll('.settings-sidebar, .settings-content, .common-phrases, .search-bar, .standard-titlebar');
            return { base, fills: Array.from(panels, el => getComputedStyle(el).backgroundColor) };
          })));
          for (const { base, fills } of paints) {
            assert.equal(base, paints[0].base);
            assert.ok(fills.every(color => color === 'rgba(0, 0, 0, 0)'), '窗口内部区域重复叠色');
          }
        }
      }
      await check('磨砂分段控件透明，模拟系统限制、开启入口和重试恢复', async () => {
        const material = await settings.evaluate(() => {
          const label = document.querySelector('.settings-options label:has(input[type="radio"]:checked)');
          const nav = document.querySelector('.settings-sidebar nav button.active');
          return [label.parentElement, label, nav].map(el => {
            const style = getComputedStyle(el), marker = getComputedStyle(el, '::after');
            return { background: style.backgroundColor, shadow: style.boxShadow, marker: [marker.width, marker.height], color: marker.backgroundColor };
          });
        });
        for (const item of material) assert.equal(item.background, 'rgba(0, 0, 0, 0)', '选中项与普通项共用窗口底色');
        assert.equal(material[1].shadow, 'none');
        assert.deepEqual(material[1].marker, ['20px', '2px']);
        assert.deepEqual(material[2].marker, ['3px', '16px']);
        for (const item of material.slice(1)) assert.notEqual(item.color, 'rgba(0, 0, 0, 0)');
        for (const [issue, message] of [['transparencyOff', 'Windows 透明效果已关闭'], ['highContrast', '当前对比度主题限制了透明效果'], ['unsupported', '当前 Windows 版本暂不支持磨砂效果'], ['failed', '磨砂效果加载失败']]) {
          await settings.evaluate(issue => {
            window.__categoryQA.blurIssue = issue;
            return window.__TAURI_INTERNALS__.invoke('plugin:event|emit', { event: 'windows-theme-changed', payload: null });
          }, issue);
          await settings.getByText(message, { exact: true }).waitFor();
          if (issue === 'transparencyOff') {
            await click(settings.getByRole('button', { name: '前往开启 ↗' }));
            await settings.waitForFunction(() => window.__categoryQA.commands.includes('open_transparency_settings'));
          }
        }
        await settings.evaluate(() => { window.__categoryQA.blurIssue = null; });
        await click(settings.getByRole('button', { name: '重试', exact: true }));
        await settings.waitForFunction(() => document.documentElement.hasAttribute('data-native-acrylic') && !document.querySelector('.blur-status'));
      });
      await invoke('save_settings', { settings: { ...current, windowsTheme: true, appearance: 'light' } });
    }
    const checkDefaultSelection = async () => {
      const active = page.locator('.category-tabs button.active[data-default-color]');
      const scope = page.locator('.main-scope-tabs .scope-name.active');
      const appearance = locator => locator.evaluate(el => {
        const style = getComputedStyle(el);
        return { fill: style.backgroundColor, ink: style.color, weight: style.fontWeight, textStroke: style.webkitTextStrokeWidth, stroke: style.borderWidth, acrylic: document.documentElement.hasAttribute('data-native-acrylic') };
      });
      await active.waitFor({ state: 'attached', timeout: 3000 });
      const [tab, scopeStyle] = await Promise.all([appearance(active), appearance(scope)]);
      assert.equal(tab.ink, scopeStyle.ink);
      assert.equal(tab.weight, tab.acrylic ? '600' : '400');
      assert.equal(tab.textStroke, '0px');
      assert.equal(tab.stroke, '0px');
      assert.equal(tab.fill, scopeStyle.fill);
      if (tab.acrylic) assert.equal(tab.fill, 'rgba(0, 0, 0, 0)');
    };
    await invoke('save_settings', { settings: { ...current, windowsTheme: true, appearance: 'light', fileCategoryColor: '' } });
    await waitMain(() => !!document.querySelector('.category-tabs button.active[data-default-color]'));
    await checkDefaultSelection();
    await captureMain('windows-system-light.png');
    const icons = () => page.locator('.titlebar-actions [aria-pressed]').evaluateAll(buttons => buttons.map(button => {
      const path = getComputedStyle(button.querySelector('path'));
      return { color: path.stroke, fill: path.fill, background: getComputedStyle(button).backgroundColor };
    }));
    for (const enabled of [false, true]) {
      await invoke('save_settings', { settings: { ...current, windowsTheme: true, appearance: 'light', pinned: enabled, dock: enabled } });
      await page.waitForFunction(value => document.querySelectorAll('.titlebar-actions [aria-pressed="' + value + '"]').length === 2, String(enabled), { polling: 50 });
      const ink = 'rgb(0, 0, 0)';
      assert.deepEqual(await icons(), Array(2).fill({ color: ink, fill: enabled ? ink : 'none', background: 'rgba(0, 0, 0, 0)' }));
    }
    await invoke('save_settings', { settings: { ...current, windowsTheme: true, appearance: 'dark' } });
    for (const view of [page, settings]) {
      await view.waitForFunction(() => getComputedStyle(document.body).color === 'rgb(255, 255, 255)', undefined, { polling: 50 });
    }
    await invoke('save_settings', { settings: { ...current, windowsTheme: true, appearance: 'dark', fileCategoryColor: '' } });
    await waitMain(() => !!document.querySelector('.category-tabs button.active[data-default-color]'));
    await checkDefaultSelection();
    if (native.acrylic) {
      const controls = await settings.locator('.settings-sidebar input, select[data-setting="theme"]').evaluateAll(nodes =>
        nodes.map(node => getComputedStyle(node).backgroundColor));
      assert.deepEqual(controls, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'], '深色搜索和主题控件应透出窗口底色');
    }
    await captureMain('windows-system-dark.png');
    await settings.screenshot({ path: path.join(evidence, 'windows-settings-dark.png') });
    const fallback = await invoke('apply_windows_theme', { enabled: true, dark: true, allowAcrylic: false });
    assert.equal(fallback.acrylic, false);
    await invoke('apply_windows_theme', { enabled: true, dark: true, allowAcrylic: true });
  });
  await check('浅深和窄窗下交替选择默认与彩色一级分类，正文、色块、选中高度和标签位置一致', async () => {
    const { settings: previous } = await invoke('get_library');
    const blue = await invoke('save_category', { category: { id: '', name: '蓝色分类', kind: 'phrase', parentId: null, position: 0, background: '#549eff' } });
    const neutral = await category('无配色分类');
    await phrase('蓝色分类内容', blue, null);
    await phrase('无配色分类内容', neutral, null);
    const group = await category('默认色分组', neutral);
    await phrase('分组测试内容', neutral, group);
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
    const tab = id => page.locator('.category-tabs button[data-category-id="' + id + '"]');
    const metrics = locator => locator.evaluate(el => {
      const style = getComputedStyle(el);
      return { size: [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight], fill: style.backgroundColor,
        ink: style.color, stroke: style.borderWidth, inset: parseFloat(style.paddingTop), weight: style.fontWeight, textStroke: style.webkitTextStrokeWidth };
    });
    for (const appearance of ['light', 'dark']) {
      await invoke('save_settings', { settings: { ...previous, windowsTheme: true, appearance } });
      await page.waitForFunction(a => document.documentElement.dataset.appearance === a, appearance, { polling: 50 });
      await page.setViewportSize({ width: appearance === 'light' ? 440 : 300, height: 500 });
      await click(tab(neutral));
      const heading = page.locator('[data-group-id="' + group + '"]');
      await heading.waitFor();
      const colors = await heading.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.color, style.backgroundColor];
      });
      assert.notEqual(colors[0], colors[1], '二级分类默认底色与文字必须可区分');
      await page.locator('.content-list').getByText('无配色分类内容', { exact: true }).waitFor();
      const [blueIdle, neutralActive] = await Promise.all([metrics(tab(blue)), metrics(tab(neutral))]);
      assert.equal(await tab(neutral).getAttribute('aria-current'), 'true');
      assert.equal(await tab(blue).getAttribute('aria-current'), null);
      await click(tab(blue));
      await page.locator('.content-list').getByText('蓝色分类内容', { exact: true }).waitFor();
      const [blueActive, neutralIdle] = await Promise.all([metrics(tab(blue)), metrics(tab(neutral))]);
      assert.equal(await tab(blue).getAttribute('aria-current'), 'true');
      assert.equal(await tab(neutral).getAttribute('aria-current'), null);
      assert.deepEqual(blueActive.size, blueIdle.size);
      assert.deepEqual(neutralActive.size, neutralIdle.size);
      const acrylic = await page.evaluate(() => document.documentElement.hasAttribute('data-native-acrylic'));
      for (const [active, idle] of [[blueActive, blueIdle], [neutralActive, neutralIdle]]) {
        assert.equal(idle.inset - active.inset, 3);
        for (const state of [active, idle]) {
          assert.equal(state.weight, acrylic && state === neutralActive ? '600' : '400');
          assert.equal(state.textStroke, '0px');
          assert.equal(state.stroke, '0px');
        }
      }
      assert.equal(blueActive.fill, blueIdle.fill);
      assert.equal(blueActive.ink, blueIdle.ink);
      if (acrylic) {
        assert.equal(neutralActive.fill, 'rgba(0, 0, 0, 0)');
        assert.equal(neutralActive.fill, neutralIdle.fill);
        assert.notEqual(neutralActive.ink, neutralIdle.ink);
      } else assert.notEqual(neutralActive.fill, neutralIdle.fill);
      await captureMain('category-selection-' + appearance + '.png');
    }
    await invoke('save_settings', { settings: previous });
  });
  await check('一级分类限一行或两行，左右栏共享宽度、反向拖宽、窄窗回缩及纵向排序', async () => {
    const { settings: previous } = await invoke('get_library');
    for (let i = 1; i <= 15; i++) await category('售后与技术支持' + i);
    const patch = patch => invoke('patch_settings', { patch });
    const bar = page.locator('.category-tabs');
    await page.setViewportSize({ width: 300, height: 400 });
    await bar.getByTitle('售后与技术支持15', { exact: true }).waitFor();
    for (const [categoryLayout, limit] of [['oneRow', 31], ['twoRows', 59]]) {
      await patch({ categoryLayout, categoryHeight: 200, showCommon: true, showSearch: true });
      await waitMain(() => document.querySelector('.category-tabs').scrollHeight > 200);
      await page.waitForFunction(h => document.querySelector('.category-tabs').offsetHeight === h, limit);
      const last = bar.getByTitle('售后与技术支持15', { exact: true });
      await click(last);
      await waitMain(() => document.querySelector('.category-tabs .active')?.title === '售后与技术支持15');
      const selected = await last.boundingBox(), viewport = await bar.boundingBox();
      assert.ok(selected.y >= viewport.y && selected.y + selected.height <= viewport.y + viewport.height, '选中分类应完整可见');
      await captureMain('categories-' + categoryLayout + '.png');
    }
    await patch({ categoryLayout: 'left', categorySidebarWidth: 150, appearance: 'light', mainBlur: 60 });
    const separator = page.getByRole('separator', { name: '调整分类栏宽度' });
    await separator.waitFor();
    const first = bar.locator('[data-drag-root]').first();
    await click(first);
    await waitMain(() => document.querySelector('.category-tabs').scrollTop <= 2);
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange', 'windows']) {
      await patch({ theme: theme === 'windows' ? 'default' : theme, windowsTheme: theme === 'windows' });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      const sizes = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const bar = rect('.category-tabs'), list = rect('.content-list'), tools = rect('.main-floating-tools');
        return { barRight: bar.right, barBottom: bar.bottom, listLeft: list.left, listWidth: list.width,
          toolsTop: tools.top, toolsWidth: tools.width, width: innerWidth, scrollWidth: document.documentElement.scrollWidth };
      });
      assert.ok(sizes.barRight === sizes.listLeft && sizes.listWidth >= 200 && sizes.barBottom <= sizes.toolsTop &&
        sizes.toolsWidth === sizes.width - 16 && sizes.scrollWidth === sizes.width, theme + ' 窄窗分栏 ' + JSON.stringify(sizes));
      assert.equal(await first.evaluate(el => getComputedStyle(el).boxShadow), 'none', '选中分类应无描边');
    }
    await page.locator('.content-list').focus();
    // CDP 只截取 WebView 前景。透明背景上的滤镜也会再次合成底色，三项都需检查。
    if (await page.evaluate(() => document.documentElement.hasAttribute('data-native-acrylic'))) {
      const surfaces = await page.evaluate(() => {
        const elements = document.querySelectorAll('.category-tabs, .content-list, .group-heading[data-default-color], .main-floating-tools :is(.common-phrases, .search-bar)');
        return Array.from(elements, el => {
          const style = getComputedStyle(el);
          return [el.className, style.backgroundColor, style.backgroundImage, style.backdropFilter];
        });
      });
      for (const [name, ...layers] of surfaces) assert.deepEqual(layers, ['rgba(0, 0, 0, 0)', 'none', 'none'], name);
      await captureMain('categories-left-acrylic.png');
    }
    await patch({ mainBlur: 0 });
    await waitMain(() => !document.documentElement.hasAttribute('data-native-acrylic'));
    assert.equal(await page.locator('.content-list').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', '列表聚焦时不能铺满灰底');
    await captureMain('categories-left-narrow.png');
    await page.setViewportSize({ width: 440, height: 580 });
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 150);
    const split = await separator.boundingBox();
    await page.mouse.move(split.x + split.width / 2, split.y + 60);
    await page.mouse.down();
    await page.mouse.move(split.x + split.width / 2 - 36, split.y + 60, { steps: 4 });
    await page.mouse.up();
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 114);
    await page.waitForFunction(async () => (await window.__TAURI_INTERNALS__.invoke('get_library')).settings.categorySidebarWidth === 114, undefined, { polling: 50 });
    await page.mouse.move(300, 230);
    await waitMain(() => {
      const handle = document.querySelector('.category-splitter');
      return ['::before', '::after'].every(part => getComputedStyle(handle, part).content === 'none');
    });
    await captureMain('categories-left.png');
    const savedSplit = await separator.boundingBox();
    await page.mouse.move(savedSplit.x + 4, savedSplit.y + 60);
    await page.mouse.down();
    await page.mouse.move(savedSplit.x + 45, savedSplit.y + 60);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 114);
    const second = bar.locator('[data-drag-root]').nth(1);
    const secondId = await second.getAttribute('data-drag-root');
    await startDrag(second);
    const box = await first.boundingBox();
    await page.mouse.move(box.x + box.width * .75, box.y + box.height * .35, { steps: 4 });
    // 隐藏 WebView 可暂停绘制拖动指示线。松手时使用实际坐标计算落点，核对最终顺序。
    await page.mouse.up();
    await page.waitForFunction(id => document.querySelector('[data-drag-root]').dataset.dragRoot === id, secondId, { polling: 50 });
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await page.locator('.files-tabs').waitFor();
    assert.equal((await bar.boundingBox()).width, 114);
    await patch({ categoryLayout: 'right' });
    await page.locator('[data-category-layout="right"] .category-splitter').waitFor();
    const rightSplit = await separator.boundingBox();
    const fileList = await page.locator('.content-list').boundingBox();
    assert.equal((await bar.boundingBox()).width, 114);
    assert.equal(rightSplit.x, fileList.x + fileList.width, '右栏把手从列表边缘开始，避开滚动条');
    await page.mouse.move(rightSplit.x + 4, rightSplit.y + 60);
    await page.mouse.down();
    await page.mouse.move(rightSplit.x - 32, rightSplit.y + 60, { steps: 4 });
    await page.mouse.up();
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 150);
    await page.setViewportSize({ width: 300, height: 400 });
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 100);
    assert.equal((await page.locator('.content-list').boundingBox()).width, 200);
    await page.setViewportSize({ width: 440, height: 580 });
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 150);
    const reset = await separator.boundingBox();
    await page.mouse.dblclick(reset.x + reset.width / 2, reset.y + 60);
    await waitMain(() => document.querySelector('.category-wrap').offsetWidth === 92);
    await invoke('save_settings', { settings: previous });
  });
  const commands = await page.evaluate(() => window.__categoryQA.commands);
  assert.ok(!commands.includes('copy_phrase'));
  const deliveries = await Promise.all([page, dock].map(view => view.evaluate(() => window.__categoryQA.deliveries)));
  const report = { date: new Date().toISOString(), scope: 'settings-shortcuts-blank-menu-common-dock', results, menus, deliveries, limits: ['窗口保持隐藏；分类菜单使用实际DOM点击，未使用实体键鼠', '点击与搜索发送仅记录统一接口参数，get_target和deliver_content使用模拟结果，未执行系统焦点、剪贴板或按键', '菜单最小尺寸采用300×400页面视口，未替代真实DPI或多显示器验收', '未执行真实快捷键触发、发送、吸附、新装、升级及卸载验收'] };
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ evidence, scope: report.scope, checks: results.length }, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: path.join(evidence, 'failure.png') }).catch(() => {});
  const diagnostics = page ? await page.evaluate(() => ({ commands: window.__categoryQA?.commands, menu: window.__categoryQA?.menu, invokeDescriptor: { writable: Object.getOwnPropertyDescriptor(window.__TAURI_INTERNALS__, 'invoke')?.writable, configurable: Object.getOwnPropertyDescriptor(window.__TAURI_INTERNALS__, 'invoke')?.configurable } })).catch(() => null) : null;
  await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify({ results, error: String(error), stack: error.stack, diagnostics }, null, 2));
  throw error;
} finally {
  if (page && !page.isClosed()) await invoke('window_action', { action: 'exit' }).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  for (let i = 0; i < 25 && app.exitCode === null; i++) await delay(40);
  if (app.exitCode === null) app.kill();
}
