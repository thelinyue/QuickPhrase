import { layoutWindow, mainWindow } from './window-session.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

// 使用隐藏的实际 Windows 客户端及独立数据库。搜索、记录、事件和高度 IPC 实际执行，
// 投递只模拟回执，绝不操作真实聊天、系统剪贴板、输入焦点或实体按键。
const repo = process.cwd(), evidence = path.join(repo, '.build', 'search-history-' + Date.now());
await fs.mkdir(evidence, { recursive: true });
const data = path.join(evidence, 'data'), checks = [];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let app, browser, page, dock, libraryId;
const mainOnly = !process.argv.includes('--filter=LegacyDock');
const invoke = (cmd, args = {}, target = page) => target.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
const click = async locator => { await locator.waitFor({ state: 'attached' }); assert.ok(await locator.isEnabled()); await locator.evaluate(el => el.click()); };
const setInput = (target, value) => target.locator('.search-bar input').evaluate((el, value) => {
  el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}, value);
const check = async (label, fn) => { await fn(); checks.push(label); console.log('通过：' + label); };
const record = query => invoke('record_search_history', { libraryId, query });
const read = () => invoke('get_search_history', { libraryId });
const clear = () => invoke('clear_search_history', { libraryId });

async function hook(target) {
  await target.evaluate(() => {
    const original = window.fetch.bind(window);
    window.__historyQA = { requests: [], heights: [], deliveries: [], status: 'submitted' };
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url);
      if (url.hostname !== 'ipc.localhost') return original(input, init);
      const cmd = decodeURIComponent(url.pathname.slice(1)); const args = JSON.parse(init.body), qa = window.__historyQA;
      qa.requests.push({ cmd, args });
      if (cmd === 'search_scoped_content' && qa.searchDelay) await new Promise(resolve => setTimeout(resolve, qa.searchDelay));
      const response = value => new Response(JSON.stringify(value), { headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' } });
      if (cmd === 'get_target') return response({ hwnd: 1, focus: 2, pid: 3 });
      if (cmd === 'deliver_content') { qa.deliveries.push(args); return response({ status: qa.status, completedSegments: qa.status === 'submitted' ? 1 : 0, completedBlocks: qa.status === 'submitted' ? 1 : 0, error: qa.status === 'submitted' ? null : '隔离验证：操作已停止' }); }
      if (['copy_phrase', 'copy_linked_files', 'open_linked_file'].includes(cmd)) throw new Error('隔离验证禁止系统复制或打开文件');
      if (['plugin:window|show', 'plugin:window|set_focus', 'plugin:menu|popup', 'show_phrase_preview'].includes(cmd)) return response(null);
      if (cmd === 'set_common_dock_height') { qa.heights.push(args.height); qa.geometry = args; }
      return original(input, init);
    };
  });
}
async function start() {
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port; await new Promise(resolve => server.close(resolve));
  app = spawn(path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], {
    cwd: repo, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, SHANYU_TEST_DATA_DIR: data, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port },
  });
  browser = null;
  for (let i = 0; i < 80; i++) {
    try { browser = await chromium.connectOverCDP('http://127.0.0.1:' + port); break; }
    catch { if (app.exitCode !== null) throw new Error('隔离客户端提前退出'); await delay(150); }
  }
  assert.ok(browser, 'WebView2 调试连接超时');
  const context = browser.contexts()[0]; context.setDefaultTimeout(7000);
  page = await mainWindow(context);
  await page.locator('.main-window').waitFor();
  dock = await layoutWindow(context, 'common-dock');
  assert.ok(dock); await dock.locator('.common-dock').waitFor();
  await hook(page); await hook(dock);
  const initial = await invoke('get_library'); assert.equal(initial.dataDir, data); libraryId = initial.libraryId;
  for (let i = 0; ; i++) {
    try {
      await invoke('save_settings', { libraryId, settings: { ...initial.settings, showPreview: true, showSearch: true, showCommon: true, dockSearch: true, dockCommon: false, dock: false, pinned: false, exitSearch: false, customHotkeys: false, sequenceHotkeys: false, searchHotkey: '8', windowHotkey: '9', commonHotkey: '0' } }); break;
    } catch (error) { if (i >= 30 || !String(error).includes('服务尚未启动')) throw error; await delay(100); }
  }
  await invoke('mark_usage_guide_shown');
  await page.locator('.search-bar input').waitFor();
  if (!mainOnly) await dock.locator('.search-bar input').focus();
  // 本机其他客户端可能占用默认快捷键，关闭启动提示后再检查隔离投递回执。
  for (const target of [page, dock]) for (let i = 0; i < 10; i++) {
    const summary = target.locator('.footer-notice-line button[aria-expanded="false"]');
    if (await summary.count()) await click(summary);
    const close = target.locator('.feedback-close, .footer-notice-actions button').first();
    if (!await close.count()) break;
    await click(close); await target.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  }
}
async function stop() {
  if (page && !page.isClosed()) await invoke('window_action', { action: 'exit' }).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (app) { for (let i = 0; i < 30 && app.exitCode === null; i++) await delay(40); if (app.exitCode === null) app.kill(); }
}
async function waitResults(target) { await target.locator('.search-panel .content-row,.dock-search-results .content-row').first().waitFor(); }

async function legacyDockChecks() {
  await check('首次记录为空，不占显示空间；两处搜索均可用', async () => {
    assert.deepEqual(await read(), []); assert.equal(await page.locator('.search-history').count(), 0); assert.equal(await dock.locator('.search-history').count(), 0);
    const root = await invoke('save_category', { libraryId, category: { id: '', name: '验证分类', kind: 'phrase', parentId: null, position: 0, background: '' } });
    for (const title of ['OS支持UPS型号', 'pro-ups型号', 'OS如何连接UPS', 'OS管理员权限', 'OS恢复出厂设置', 'UGOS重置系统']) await invoke('save_phrase', { libraryId, phrase: { id: '', rootId: root, groupId: null, title, color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '您好，这边为您提供 UPS SSH DNS 故障检查说明及连接方式。' }] }] }, afterId: null });
    await setInput(page, 'UPS'); await waitResults(page); assert.deepEqual(await read(), []);
  });
  await check('两处混合搜索按话术和文件分组，窄窗口不溢出，跨组键盘投递使用文件身份', async () => {
    const categoryId = await invoke('save_category', { category: { id: '', name: '混合分组验证', kind: 'file', parentId: null, position: 0, background: '' } });
    const source = path.join(evidence, 'UPS混合资料.pdf'); await fs.writeFile(source, '分组验证'); await invoke('add_files', { categoryId, paths: [source] });
    const file = (await invoke('get_library')).files.find(f => f.path === source);
    await page.locator('.review-toast').waitFor({ state: 'hidden' });
    for (const target of [page, dock]) {
      await setInput(target, 'UPS'); await waitResults(target);
      const list = target.locator(target === page ? '#search-results' : '.dock-search-results');
      await list.locator('.file-row').waitFor();
      assert.deepEqual(await list.locator('.search-group-title').allTextContents(), ['话术', '文件']);
      assert.equal(await target.locator('.search-kind,.dock-search-tabs').count(), 0);
      assert.equal(await list.locator('.row-source').count(), 0);
      assert.equal(await list.locator('.content-row').last().getAttribute('data-row'), file.id);
      const count = await list.locator('.content-row').count();
      for (let i = 1; i < count; i++) await target.locator('.search-bar input').press('ArrowDown');
      assert.equal(await list.locator('.selected').getAttribute('data-row'), file.id);
      const before = await target.evaluate(() => window.__historyQA.deliveries.length);
      await target.locator('.search-bar input').press('Enter');
      await target.waitForFunction(n => window.__historyQA.deliveries.length === n + 1, before);
      assert.deepEqual(await target.evaluate(() => { const d = window.__historyQA.deliveries.at(-1); return { id: d.id, kind: d.kind }; }), { id: file.id, kind: 'file' });
      await target.locator('.review-toast,.dock-status').evaluateAll(items => items.forEach(item => item.click()));
      for (const width of [300, 304]) {
        await target.setViewportSize({ width, height: target === page ? 718 : 420 });
        assert.ok(await list.evaluate(el => el.scrollWidth <= el.clientWidth));
        await list.evaluate(el => el.scrollTop = 0);
        await target.screenshot({ path: path.join(evidence, `grouped-${target === page ? 'main' : 'dock'}-${width}.png`) });
      }
    }
    await check('搜索结果右键菜单保留原列表与滚动，Esc回到原行，菜单投递保持目标，外部点击仍收起', async () => {
      await setInput(page, 'UPS'); await waitResults(page);
      for (const selector of ['.content-row:not(.file-row)', '.file-row']) {
        const row = page.locator('#search-results ' + selector).last();
        await row.scrollIntoViewIfNeeded();
        await row.evaluate(el => { const qa = window.__historyQA; qa.menuRow = el; qa.menuList = el.closest('#search-results'); qa.menuScroll = qa.menuList.scrollTop; });
        await row.click({ button: 'right' });
        const menu = page.getByRole('menu'); await menu.waitFor();
        const retained = () => page.evaluate(() => { const qa = window.__historyQA; return qa.menuRow.isConnected && qa.menuList === document.querySelector('#search-results') && qa.menuList.scrollTop === qa.menuScroll && document.querySelector('.search-bar input').value === 'UPS'; });
        assert.ok(await retained());
        await page.keyboard.press('ArrowDown'); assert.ok(await retained());
        await menu.getByRole('menuitem', { name: '直接发送', exact: true }).hover(); assert.ok(await retained());
        if (selector === '.content-row:not(.file-row)') await page.screenshot({ path: path.join(evidence, 'search-context-menu.png') });
        await page.keyboard.press('Escape'); await menu.waitFor({ state: 'hidden' });
        assert.ok(await page.evaluate(() => document.activeElement === window.__historyQA.menuRow)); assert.ok(await retained());
        await row.click({ button: 'right' });
        const count = await page.evaluate(() => window.__historyQA.deliveries.length);
        await menu.getByRole('menuitem', { name: selector === '.content-row:not(.file-row)' ? '添加到输入区（双击）' : '发到输入区（双击）', exact: true }).click();
        await page.waitForFunction(n => window.__historyQA.deliveries.length === n + 1, count);
        assert.equal(await page.evaluate(() => window.__historyQA.deliveries.at(-1).kind), selector === '.content-row:not(.file-row)' ? 'phrase' : 'file');
        assert.ok(await retained());
        await page.locator('.review-toast').evaluateAll(items => items.forEach(item => item.click()));
      }
      await page.getByRole('button', { name: '主菜单', exact: true }).click();
      await page.locator('.search-panel').waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
    });
    await invoke('remove_linked_files', { ids: [file.id] }); await clear();
    await setInput(page, 'UPS'); await setInput(dock, 'UPS');
  });
  await check('两处搜索仅悬停显示快捷键，相同库通知不重查，后台更新不卸载结果行', async () => {
    let current = await invoke('get_library'); const first = current.phrases[0];
    await invoke('save_phrase', { libraryId, phrase: { ...first, shortcut: 'Q+W' }, afterId: null });
    await setInput(dock, 'UPS');
    for (const target of [page, dock]) {
      await waitResults(target);
      const row = target.locator('.search-panel .content-row,.dock-search-results .content-row').filter({ has: target.locator('.row-shortcut') }).first();
      await target.mouse.move(1, 1);
      await target.waitForFunction(() => !document.querySelector('.search-panel .row-send:disabled,.dock-search-results .row-send:disabled'));
      assert.equal(await row.locator('.row-shortcut').evaluate(el => getComputedStyle(el).visibility), 'hidden');
      const textGeometry = () => row.evaluate(el => { const parent = el.getBoundingClientRect(), text = el.querySelector('.row-preview').getBoundingClientRect(); return { x: text.x - parent.x, y: text.y - parent.y, width: text.width, height: text.height }; });
      const before = await textGeometry(); await row.hover();
      assert.equal(await row.locator('.row-shortcut').evaluate(el => getComputedStyle(el).visibility), 'visible');
      assert.deepEqual(await textGeometry(), before);
      await target.mouse.move(1, 1);
      await target.evaluate(() => {
        const row = document.querySelector('.search-panel .content-row,.dock-search-results .content-row');
        window.__historyQA.row = row; window.__historyQA.searchCount = window.__historyQA.requests.filter(r => r.cmd === 'search_scoped_content').length;
      });
    }
    for (let i = 0; i < 5; i++) await invoke('plugin:event|emit', { event: 'library-changed', payload: null });
    await delay(500);
    for (const target of [page, dock]) {
      assert.equal(await target.evaluate(() => window.__historyQA.requests.filter(r => r.cmd === 'search_scoped_content').length === window.__historyQA.searchCount), true);
      assert.equal(await target.evaluate(() => window.__historyQA.row.isConnected), true);
      await target.evaluate(() => { window.__historyQA.searchDelay = 350; });
    }
    current = await invoke('get_library');
    await invoke('save_phrase', { libraryId, phrase: { ...current.phrases[0], title: current.phrases[0].title + ' 更新' }, afterId: null });
    for (const target of [page, dock]) {
      await target.waitForFunction(() => !!document.querySelector('.search-panel .row-send:disabled,.dock-search-results .row-send:disabled'));
      assert.equal(await target.evaluate(() => window.__historyQA.row.isConnected), true);
    }
    for (const target of [page, dock]) {
      await target.waitForFunction(() => !document.querySelector('.search-panel .row-send:disabled,.dock-search-results .row-send:disabled'));
      assert.equal(await target.evaluate(() => window.__historyQA.row.isConnected), true);
      await target.evaluate(() => { window.__historyQA.searchDelay = 0; });
    }
    await page.screenshot({ path: path.join(evidence, 'search-stable.png') });
  });
  await check('主窗口使用成功后记录；跨窗口事件自动刷新；失败与中断不记录', async () => {
    await click(page.locator('.search-panel .row-send').first());
    await click(page.getByRole('button', { name: '清空搜索', exact: true }));
    await page.getByRole('region', { name: '搜索记录' }).getByRole('button', { name: 'UPS', exact: true }).waitFor();
    await click(dock.getByRole('button', { name: '关闭底部搜索结果', exact: true }));
    await dock.getByRole('region', { name: '搜索记录' }).getByRole('button', { name: 'UPS', exact: true }).waitFor();
    assert.deepEqual(await read(), ['UPS']);
    for (const status of ['failed', 'interrupted']) {
      await page.evaluate(status => { window.__historyQA.status = status; }, status);
      await setInput(page, 'SSH'); await waitResults(page); await click(page.locator('.search-panel .row-send').first());
      await page.getByRole('alert').filter({ hasText: '操作已停止' }).waitFor();
      assert.deepEqual(await read(), ['UPS']); await click(page.getByRole('button', { name: '关闭提示', exact: true }));
    }
    await page.evaluate(() => { window.__historyQA.status = 'submitted'; });
    await click(page.getByRole('button', { name: '清空搜索', exact: true }));
  });
  await check('历史去空白、重复置顶和最多10条；两处标签自动换行、超高滚动且长词可查看全文', async () => {
    const terms = ['SSH', 'DNS', '网络检查', '存储检查', '日志分析', '文件传输', '设备配置', '供电状态', '连接状态', '非常长的搜索关键词用于验证省略显示并保留完整内容'.repeat(3)];
    for (const term of terms) await record(term);
    await record(' UPS '); const items = await read(); assert.equal(items.length, 10); assert.equal(items[0], 'UPS'); assert.equal(items.filter(x => x === 'UPS').length, 1);
    await page.waitForFunction(() => document.querySelectorAll('.search-history-items button').length === 10);
    await page.setViewportSize({ width: 300, height: 400 }); await dock.setViewportSize({ width: 300, height: 420 });
    for (const target of [page, dock]) {
      const geometry = await target.locator('.search-history').evaluate(el => {
        const items = el.querySelector('.search-history-items'), buttons = [...items.querySelectorAll('button')];
        const long = buttons.find(b => b.title.length > 50);
        return { height: el.getBoundingClientRect().height, tagsHeight: items.clientHeight, headerHeight: el.querySelector('header')?.getBoundingClientRect().height || 0, wrap: getComputedStyle(items).flexWrap, rows: new Set(buttons.map(b => b.offsetTop)).size, scroll: items.scrollHeight > items.clientHeight, horizontalOverflow: items.scrollWidth > items.clientWidth, long: { title: long.title, textOverflow: getComputedStyle(long).textOverflow, clipped: long.scrollWidth > long.clientWidth } };
      });
      assert.ok(geometry.tagsHeight <= (target === dock ? 76 : 104)); assert.ok(geometry.height <= (target === dock ? 107 : geometry.headerHeight + 104 + 20));
      assert.equal(geometry.wrap, 'wrap'); assert.ok(geometry.rows > 1); assert.ok(geometry.scroll); assert.equal(geometry.horizontalOverflow, false);
      assert.equal(geometry.long.textOverflow, 'ellipsis'); assert.ok(geometry.long.clipped);
    }
    await page.screenshot({ path: path.join(evidence, 'main-wrapping.png') }); await dock.screenshot({ path: path.join(evidence, 'dock-wrapping.png') });
  });
  await check('历史点击切换结果浮层，关闭恢复记录，再点同词重新查询，首条选中且不投递', async () => {
    for (const target of [page, dock]) {
      const before = await target.evaluate(() => ({ searches: window.__historyQA.requests.filter(r => r.cmd === 'search_scoped_content').length, deliveries: window.__historyQA.deliveries.length }));
      const history = target.getByRole('region', { name: '搜索记录' }).getByRole('button', { name: 'UPS', exact: true });
      for (let i = 0; i < 2; i++) {
        if (i > 0) await click(target.getByRole('button', { name: target === page ? '关闭搜索' : '关闭底部搜索结果', exact: true }));
        await click(history); await waitResults(target);
        assert.equal(await target.locator('.search-history').count(), 0, '结果浮层替换历史标签');
        await target.waitForFunction(n => window.__historyQA.requests.filter(r => r.cmd === 'search_scoped_content').length === n, before.searches + i + 1);
        assert.equal(await target.locator('.search-bar input').inputValue(), 'UPS');
        assert.equal(await target.locator('.search-bar input').evaluate(el => document.activeElement === el), true);
        assert.equal(await target.locator('.search-panel .content-row,.dock-search-results .content-row').first().getAttribute('aria-selected'), 'true');
      }
      const after = await target.evaluate(() => ({ deliveries: window.__historyQA.deliveries.length, search: window.__historyQA.requests.filter(r => r.cmd === 'search_scoped_content').at(-1).args }));
      assert.equal(after.deliveries, before.deliveries); assert.equal(after.search.scope, 'all');
    }
    await page.locator('.search-panel').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    const tools = await page.locator('.main-floating-tools').boundingBox(), panel = await page.locator('.search-panel').boundingBox(), backdrop = await page.locator('.search-backdrop').boundingBox();
    assert.ok(panel.y + panel.height <= tools.y && tools.y - panel.y - panel.height <= 12, '结果浮层在整个悬浮区上方展开');
    const list = await page.locator('.list-area').boundingBox();
    assert.equal(backdrop.y, list.y); assert.equal(backdrop.y + backdrop.height, list.y + list.height);
    assert.equal(await page.locator('.common-phrases').count(), 0); assert.deepEqual(await page.locator('.search-group-title').allTextContents(), ['话术']);
    const dockPanel = await dock.locator('.dock-result-panel').boundingBox(), dockInput = await dock.locator('.dock-search-bar').boundingBox();
    assert.equal(dockInput.y - dockPanel.y - dockPanel.height, 10, '底部结果尖角位于搜索框上方的间隙内');
    assert.equal(await dock.locator('.dock-result-panel > header').textContent(), '搜索结果×');
    await dock.screenshot({ path: path.join(evidence, 'dock-history-results.png') });
    await page.screenshot({ path: path.join(evidence, 'main-results-compact.png') });
    await page.setViewportSize({ width: 300, height: 720 });
    await page.screenshot({ path: path.join(evidence, 'main-results.png') });
  });
  await check('底部使用结果更新两处记录，内容高度变化通过实际Rust IPC提交', async () => {
    await setInput(dock, 'DNS'); await waitResults(dock); await click(dock.locator('.dock-search-results .row-send').first());
    await click(page.getByRole('button', { name: '清空搜索', exact: true }));
    await click(dock.getByRole('button', { name: '清空底部搜索', exact: true }));
    await page.waitForFunction(() => document.querySelector('.search-history-items button').textContent === 'DNS');
    await dock.waitForFunction(() => document.querySelector('.search-history-items button').textContent === 'DNS');
    await dock.waitForFunction(() => window.__historyQA.heights.at(-1) === Math.ceil(document.querySelector('.common-dock-content').getBoundingClientRect().height));
    const heights = await dock.evaluate(() => window.__historyQA.heights);
    assert.ok(heights.length > 1); assert.ok(new Set(heights).size > 1); assert.ok(heights.every(h => h >= 28 && h <= 420));
  });
  await check('主窗口搜索聚焦时滚轮穿过装饰遮罩，单击列表直接选中且不投递', async () => {
    await page.setViewportSize({ width: 300, height: 400 });
    const current = await invoke('get_library');
    for (let i = 0; i < 15; i++) await invoke('save_phrase', { libraryId, phrase: { ...current.phrases[0], id: '', title: '滚动检查' + i, shortcut: '' }, afterId: null });
    await setInput(page, '');
    await page.locator('.search-history').waitFor();
    const list = page.locator('.content-list');
    await list.evaluate(el => { el.scrollTop = 0; });
    const point = await list.evaluate(el => {
      const r = el.getBoundingClientRect(), x = r.left + 30;
      for (let y = r.top + 3; y < r.bottom; y += 4) {
        if (document.elementFromPoint(x, y)?.closest('.content-row')) return { x, y, reachesList: true };
      }
      return { x, y: r.top + 3, reachesList: false };
    });
    assert.ok(point.reachesList, '历史浮层以外的列表应能命中');
    assert.equal(await page.locator('.search-backdrop').evaluate(el => getComputedStyle(el).pointerEvents), 'none');
    await page.mouse.move(point.x, point.y); await page.mouse.wheel(0, 130);
    await page.waitForFunction(() => document.querySelector('.content-list').scrollTop > 0);
    assert.equal(await page.locator('.search-bar input').evaluate(el => el === document.activeElement), true);
    assert.equal(await page.locator('.search-history').count(), 1, '滚动保留搜索焦点和历史');
    const before = await page.evaluate(() => window.__historyQA.deliveries.length);
    await page.mouse.click(point.x, point.y);
    await page.locator('.search-history').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.content-row')?.getAttribute('aria-selected'), point), 'true');
    assert.equal(await page.evaluate(() => window.__historyQA.deliveries.length), before);
  });
  await check('底部分组、收起恢复、紧凑结果及420 DIP高度预算，按钮始终居中且完整可见', async () => {
    const categoryId = await invoke('save_category', { category: { id: '', name: '本地文件验证', kind: 'file', parentId: null, position: 0, background: '' } });
    const filePath = path.join(evidence, 'UPS说明.txt'); await fs.writeFile(filePath, '隔离布局验证');
    await invoke('add_files', { categoryId, paths: [filePath] });
    for (let i = 0; i < 30; i++) await invoke('save_common_phrase', { libraryId, phrase: { id: '', text: '常用短语' + i, position: i } });
    let current = await invoke('get_library');
    await invoke('save_settings', { settings: { ...current.settings, dockCommon: true, dockCommonRows: 0 } });
    for (let i = 0; i < 10; i++) await invoke('save_phrase', { libraryId, phrase: { ...current.phrases[0], id: '', title: 'UPS多行结果' + i, shortcut: '' }, afterId: null });
    await setInput(dock, 'UPS'); await waitResults(dock);
    const validate = async () => {
      await dock.waitForFunction(() => {
        const el = document.querySelector('.common-dock-content'), upper = document.querySelector('.dock-search-upper'), geometry = window.__historyQA.geometry;
        return geometry?.height === Math.ceil(el.getBoundingClientRect().height) && geometry.aboveHeight === Math.max(0, Math.ceil(upper.getBoundingClientRect().height - document.querySelector('.dock-common-slot').getBoundingClientRect().height));
      });
      const bounds = await dock.evaluate(() => {
        const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom, right: r.right }; };
        const bar = document.querySelector('.dock-search-bar'), result = document.querySelector('.dock-search-results');
        return { content: rect(document.querySelector('.common-dock-content')), bar: rect(bar), buttons: [...bar.querySelectorAll('button')].map(rect), result: rect(result), scroll: result.scrollHeight > result.clientHeight, common: rect(document.querySelector('.common-phrases')), geometry: window.__historyQA.geometry };
      });
      assert.ok(bounds.content.height <= 420); assert.equal(bounds.bar.height, 28); assert.ok(bounds.result.height <= 228);
      assert.ok(bounds.common.bottom <= bounds.content.bottom);
      assert.equal(bounds.geometry.aboveHeight, bounds.bar.y - bounds.common.height);
      for (const button of bounds.buttons) { assert.ok(Math.abs(button.y + button.height / 2 - bounds.bar.y - bounds.bar.height / 2) <= 1); assert.ok(button.x >= 0 && button.right <= bounds.content.right); }
      return bounds;
    };
    await dock.setViewportSize({ width: 300, height: 420 });
    assert.ok((await validate()).scroll, '窄窗口优先压缩结果区并提供滚动'); await dock.screenshot({ path: path.join(evidence, 'dock-search-narrow.png') });
    await dock.setViewportSize({ width: 988, height: 420 });
    await validate(); await dock.screenshot({ path: path.join(evidence, 'dock-search-wide.png') });
    await setInput(dock, 'UPS说明'); await dock.locator('.dock-search-results .file-row').waitFor();
    assert.equal(await dock.locator('.dock-search-results .content-row').count(), 1);
    assert.ok((await validate()).result.height < 80, '单条文件不撑大结果区');
    await dock.screenshot({ path: path.join(evidence, 'dock-search-file.png') });
    await click(dock.getByRole('button', { name: '收起底部搜索' }));
    assert.equal(await dock.locator('.search-bar input').count(), 0); assert.equal(await dock.locator('.search-history').count(), 0);
    assert.equal(await dock.locator('.common-phrases').count(), 1); assert.equal((await invoke('get_library')).settings.dockSearch, true);
    await dock.screenshot({ path: path.join(evidence, 'dock-search-collapsed.png') });
    await click(dock.getByRole('button', { name: '展开底部搜索' })); await waitResults(dock);
    assert.equal(await dock.locator('.search-bar input').inputValue(), 'UPS说明');
    assert.deepEqual(await dock.locator('.search-group-title').allTextContents(), ['文件']);
    await setInput(dock, '不存在的搜索词'); await dock.getByText('没有找到匹配的内容', { exact: true }).waitFor();
    assert.ok((await validate()).result.height < 80);
    await click(dock.getByRole('button', { name: '清空底部搜索' }));
    current = await invoke('get_library'); await invoke('save_settings', { settings: { ...current.settings, dockCommon: false } });
    await invoke('set_common_dock_height', { height: 420, aboveHeight: 421 }, dock).then(() => assert.fail('非法向上高度必须拒绝'), error => assert.match(String(error), /高度无效/));
    await invoke('set_common_dock_height', { height: 50, aboveHeight: 20 }, page).then(() => assert.fail('非底栏窗口必须拒绝'), error => assert.match(String(error), /高度无效/));
  });
  await check('退出并重启实际客户端，记录持久保留并在两处恢复', async () => {
    const before = await read(), id = libraryId;
    await stop(); await start(); assert.equal(libraryId, id); assert.deepEqual(await read(), before);
    for (const target of [page, dock]) { await target.locator('.search-bar input').focus(); await target.waitForFunction(() => document.querySelector('.search-history-items button')?.textContent === 'DNS'); }
  });
  await check('清空搜索不删记录；清空记录不改当前输入结果，两窗口立即刷新', async () => {
    await setInput(page, 'UPS'); await waitResults(page);
    await click(page.getByRole('button', { name: '清空搜索', exact: true }));
    assert.equal(await page.locator('.search-bar input').inputValue(), ''); assert.equal((await read()).length, 10);
    await setInput(page, 'UPS'); await waitResults(page); const count = await page.locator('.search-panel .content-row').count();
    await click(dock.getByRole('button', { name: '清空搜索记录', exact: true }));
    await page.locator('.search-history').waitFor({ state: 'detached' }); await dock.locator('.search-history').waitFor({ state: 'detached' });
    assert.deepEqual(await read(), []); assert.equal(await page.locator('.search-bar input').inputValue(), 'UPS'); assert.equal(await page.locator('.search-panel .content-row').count(), count);
    await invoke('clear_search_history', { libraryId: '错误个人库' }).then(() => assert.fail('旧库操作必须拒绝'), error => assert.match(String(error), /个人库已切换/));
  });
  await check('隐藏搜索同时隐藏记录，不影响保存；客户端窗口始终隐藏', async () => {
    await record('UPS'); const current = await invoke('get_library');
    await invoke('save_settings', { libraryId, settings: { ...current.settings, showSearch: false, dockSearch: false } });
    for (const target of [page, dock]) { await target.locator('.search-history').waitFor({ state: 'detached' }); assert.equal(await invoke('plugin:window|is_visible', {}, target), false); }
    assert.deepEqual(await read(), ['UPS']); await clear();
  });
}

async function mainChecks() {
  await check('主窗历史记录、清空、旧库隔离及短语让位', async () => {
    assert.deepEqual(await read(), []);
    await record('保修说明');
    await page.locator('.search-bar input').focus();
    await page.locator('.search-history-items button[title="保修说明"]').waitFor();
    assert.equal(await page.locator('.short-wrap').count(), 0);
    // 隐藏窗口无法打开原生确认窗，直接调用确认后的清空命令，检查事件回刷。
    await clear();
    await page.locator('.search-history-hint').waitFor();
    assert.deepEqual(await read(), []);
    await assert.rejects(invoke('clear_search_history', { libraryId: '错误个人库' }), /个人库已切换/);
    await page.locator('.content-list').focus();
    await page.locator('.short-wrap').waitFor();
  });
  await check('个人来源、标题排序和超出列表摘要的正文命中', async () => {
    const rootId = await invoke('save_category', { libraryId, category: { id: '', name: '验证分类', kind: 'phrase', parentId: null, position: 0, background: '' } });
    for (const title of ['维修说明', '保修说明', '保修']) {
      const text = '备用😀'.repeat(80) + '保修期限';
      const phrase = { id: '', rootId, groupId: null, title, color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text }] }] };
      await invoke('save_phrase', { libraryId, phrase, afterId: null });
    }
    await setInput(page, '保修');
    const rows = page.locator('#search-results .content-row');
    await rows.nth(2).waitFor();
    assert.match(await rows.first().innerText(), /保修/);
    assert.match(await rows.nth(1).innerText(), /保修说明/);
    assert.match(await rows.nth(2).innerText(), /保修期限/);
    assert.deepEqual(await rows.locator('.search-origin').allTextContents(), ['个人', '个人', '个人']);
    assert.equal(await page.locator('.search-action').textContent(), 'Enter 插入');
  });
  await check('七主题、字号、用户标题色与固定发送列，窄窗长标题和快捷键互不覆盖', async () => {
    await page.locator('.content-list').focus();
    const initial = await invoke('get_library');
    const phrase = initial.phrases.find(p => p.title === '保修说明');
    const title = '售后服务政策与保修期限'.repeat(5);
    await invoke('save_phrase', { libraryId, phrase: { ...phrase, title, color: '#2563eb', shortcut: 'Ctrl+Shift+F11' }, expectedRevision: initial.privateRevisions['phrase:' + phrase.id] });
    const row = page.locator('.content-list .content-row').filter({ hasText: title });
    await row.waitFor();
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      for (const appearance of ['light', 'dark']) {
        for (const [fontSize, width, height] of [[10, 600, 720], [14, 304, 718], [18, 300, 400]]) {
          await page.setViewportSize({ width, height });
          await invoke('save_settings', { libraryId, settings: { ...initial.settings, windowsTheme: false, theme, appearance, fontSize, showNumbers: true } });
          await page.waitForFunction(({ theme, fontSize, appearance }) => document.documentElement.dataset.theme === theme && document.documentElement.dataset.appearance === appearance && getComputedStyle(document.querySelector('.content-list')).fontSize === fontSize + 'px', { theme, fontSize, appearance }, { polling: 50 });
          assert.equal(await page.locator('.main-window').evaluate(el => getComputedStyle(el).backgroundColor), appearance === 'dark' ? 'rgb(28, 35, 44)' : 'rgb(255, 255, 255)');
          const topTab = await page.locator('.main-scope-tabs button.active').evaluate(el => {
            const style = getComputedStyle(el);
            return { background: style.backgroundColor, brand: getComputedStyle(el.closest('.scope-bar')).backgroundColor, color: style.color, shadow: style.boxShadow };
          });
          assert.notEqual(topTab.background, topTab.brand);
          assert.deepEqual([topTab.color, topTab.shadow], ['rgb(255, 255, 255)', 'none']);
          // 从系统强调色切回旧主题时，等待分类的背景与字色过渡结束后再检查最终颜色。
          await page.locator('.category-tabs button.active').evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
          assert.deepEqual(await page.locator('.category-tabs button.active').evaluate(el => {
            const style = getComputedStyle(el);
            return [style.backgroundColor, style.color, style.boxShadow];
          }), [topTab.background, 'rgb(255, 255, 255)', 'none']);
          const layout = await row.evaluate(el => {
            const box = selector => document.querySelector(selector).getBoundingClientRect();
            const title = el.querySelector('.row-title'), key = el.querySelector('.row-shortcut').getBoundingClientRect();
            const send = el.querySelector('.row-send').getBoundingClientRect();
            const slot = el.querySelector('.row-slot').getBoundingClientRect();
            return [send.height, send.x === slot.x, el.querySelector('.row-index').getBoundingClientRect().width <= slot.width, box('.main-titlebar').height, box('.main-footer').height, el.getBoundingClientRect().height, el.querySelector('.row-send').getBoundingClientRect().width,
              title.getBoundingClientRect().right <= key.left, key.right <= innerWidth, getComputedStyle(title).color];
          });
          const rowHeight = Math.max(26, fontSize + 12);
          assert.deepEqual(layout, [rowHeight, true, true, 40, 34, rowHeight, 24, true, true, 'rgb(37, 99, 235)'], theme + ' ' + fontSize + 'px');
          if ((width === 300 || width === 304) && theme === 'default') await page.screenshot({ path: path.join(evidence, theme + '-' + appearance + '-' + width + '.png') });
        }
      }
    }
    await page.setViewportSize(viewport);
    await invoke('save_settings', { libraryId, settings: initial.settings });
  });
  await check('双行话术在左栏和搜索结果中上下对齐，切换显示模式后恢复行高', async () => {
    const { settings } = await invoke('get_library');
    const view = { ...settings, categoryLayout: 'left', doubleLinePhrases: true, showTitle: true, showPreview: true, fontSize: 14 };
    await invoke('save_settings', { libraryId, settings: view });
    const list = page.locator('.content-list[data-double-line]');
    await list.waitFor();
    await setInput(page, '保修');
    const results = page.locator('#search-results .search-result-group[data-double-line]');
    for (const container of [list, results]) {
      const row = container.locator('.content-row').first();
      await row.waitFor();
      assert.deepEqual(await row.evaluate(el => {
        const rect = selector => el.querySelector(selector).getBoundingClientRect();
        const title = rect('.row-title'), preview = rect('.row-preview');
        return [el.offsetHeight, el.querySelector('.row-send').offsetHeight, title.left === preview.left, title.bottom <= preview.top];
      }), [44, 44, true, true]);
    }
    await setInput(page, '');
    await invoke('patch_settings', { patch: { showTitle: false } });
    await list.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.content-list .content-row').first().evaluate(el => el.offsetHeight), 26);
    await invoke('patch_settings', { patch: { showTitle: true } });
    await list.waitFor();
    await invoke('save_settings', { libraryId, settings });
    await list.waitFor({ state: 'detached' });
  });
}

try {
  await start();
  if (mainOnly) await mainChecks();
  else await legacyDockChecks();
  await check('99/100/101 条引用切换与 1000/10000 条 SQLite、IPC 拼音搜索及连续输入', async () => {
    const timings = [], execute = promisify(execFile);
    const root = await invoke('save_category', { libraryId, category: { id: '', name: '性能样本', kind: 'phrase', parentId: null, position: 99, background: '' } });
    const current = await invoke('get_library');
    await invoke('save_settings', { libraryId, settings: { ...current.settings, showSearch: true, searchMode: 'fuzzy' } });
    for (const count of [99, 100, 101, 1000, 10000]) {
      await execute('python', ['-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1]); c.execute('PRAGMA foreign_keys=ON')
with c:
 c.execute('UPDATE sync_control SET capture=0 WHERE id=1')
 for i in range(int(sys.argv[3])):
  c.execute('INSERT OR IGNORE INTO phrases VALUES(?,?,?,?,?,?,?,?)',('perf-'+str(i),sys.argv[2],None,'性能技术手册'+str(i)+' UPS设备2026','','','',i))
 c.execute('UPDATE sync_control SET capture=1 WHERE id=1')`, path.join(current.dataDir, 'shanyu.sqlite3'), root, String(count)], { windowsHide: true });
      if (count <= 101) {
        const hits = await invoke('search_scoped_content', { query: '性能', scope: 'private', summaryLibraryId: libraryId });
        assert.equal(hits.length, count);
        assert.ok(hits.every(hit => Array.isArray(hit) === (count > 100)));
        const ids = hits.map(hit => Array.isArray(hit) ? hit[0] : hit.id);
        assert.equal(new Set(ids).size, count);
        const full = await invoke('search_scoped_content', { query: '性能', scope: 'phrases' });
        assert.deepEqual(full.map(hit => hit.id), ids);
        continue;
      }
      for (const query of ['性能', 'XINGNENGJISHUSHOUCE', 'xn jssc', 'UPSsb2026']) {
        const sample = await page.evaluate(async query => { const start = performance.now(); const hits = await window.__TAURI_INTERNALS__.invoke('search_scoped_content', { query, scope: 'private', teamId: null }); return { ms: performance.now() - start, count: hits.length }; }, query);
        assert.equal(sample.count, count); timings.push({ records: count, query, ...sample });
      }
      if (mainOnly && count === 1000) {
        await invoke('patch_settings', { patch: { doubleLinePhrases: true, fontSize: 14 } });
        await setInput(page, '性能');
        const group = page.locator('#search-results [data-double-line] [data-row-count="1000"]');
        await group.waitFor();
        assert.equal(await group.evaluate(el => el.offsetHeight), 1000 * 48);
        await page.locator('#search-results').evaluate(el => { el.scrollTop = el.scrollHeight; });
        await group.locator('[data-row-index="999"]').waitFor();
        await invoke('patch_settings', { patch: { doubleLinePhrases: false, fontSize: current.settings.fontSize } });
      }
      if (count === 10000) {
        // 同时覆盖全量命中与窄查询。测量本机 IPC 往返，输入防抖及绘制另计。
        const samples = await page.evaluate(async summaryLibraryId => {
          const times = [];
          for (let i = 0; i < 6; i++) {
            for (const query of ['性能', 'XINGNENGJISHUSHOUCE', 'xn jssc', 'UPSsb2026', '手册998', 'jssc77', '性能 956', '手册' + (9800 + i)]) {
              const start = performance.now();
              const hits = await window.__TAURI_INTERNALS__.invoke('search_scoped_content', { query, scope: 'private', summaryLibraryId });
              times.push({ query, count: hits.length, ms: performance.now() - start });
            }
          }
          return times;
        }, libraryId);
        assert.ok(samples.every(sample => sample.count > 0));
        const ordered = samples.map(sample => sample.ms).sort((a, b) => a - b);
        timings.push({ records: count, scope: 'private-summary', p95: ordered[Math.ceil(ordered.length * .95) - 1], samples });
      }
      const final = 'xingnengjishushouce' + (count - 1), started = Date.now();
      for (const value of ['x', 'xi', 'xing', 'xingneng', final]) { await setInput(page, value); await delay(35); }
      await page.waitForFunction(title => { const rows = document.querySelectorAll('.search-panel .content-row'); return rows.length === 1 && rows[0].textContent.includes(title) && document.querySelector('#search-results').getAttribute('aria-busy') === 'false'; }, '性能技术手册' + (count - 1), { timeout: 30000, polling: 50 });
      timings.push({ records: count, continuousInputMs: Date.now() - started, finalQuery: final, finalResults: 1 });
    }
    await fs.writeFile(path.join(evidence, 'performance.json'), JSON.stringify({ build: 'Debug custom-protocol', timings }, null, 2));
  });
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify({ date: new Date().toISOString(), checks, limits: ['真实WebView2、SQLite、IPC和窗口间事件；投递仅模拟成功／失败／中断回执', '300 DIP窄视口和默认视口布局检查，不替代真实系统DPI、企业微信、吸附及安装升级验收'] }, null, 2));
  console.log(JSON.stringify({ evidence, checks: checks.length }, null, 2));
} catch (error) {
  if (page && !page.isClosed()) console.error(await page.evaluate(() => ({
    results: document.querySelectorAll('#search-results .content-row').length,
    busy: document.querySelector('#search-results')?.getAttribute('aria-busy'),
    inputLength: document.querySelector('.search-bar input')?.value.length,
    active: document.activeElement?.className,
    visibility: document.visibilityState,
  })).catch(() => null));
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(evidence, 'failure.png') }).catch(() => {});
  await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify({ checks, error: String(error), stack: error.stack }, null, 2));
  throw error;
} finally { await stop(); }
