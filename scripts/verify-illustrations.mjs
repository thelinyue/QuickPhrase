import { layoutWindow, mainWindow, waitForSessionClose, releaseStandby } from './window-session.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

// 复用本地验收的隔离方式：只启动隐藏的 Debug 客户端，截图与数据库均留在本次目录。
// 系统发送、剪贴板、文件打开及窗口唤起被抑制；界面、SQLite 和素材加载仍使用实际代码。
const repo = process.cwd(), evidence = path.join(repo, '.build', 'illustrations-' + Date.now());
await fs.mkdir(evidence, { recursive: true });
const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port; await new Promise(resolve => server.close(resolve));
const app = spawn(path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, SHANYU_TEST_DATA_DIR: path.join(evidence, 'data'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port } });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, context, page; const views = new Set(), results = [];
const invoke = (cmd, args = {}, view = page) => view.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
const click = async locator => { await locator.waitFor(); for (let i = 0; i < 50 && !await locator.isEnabled(); i++) await delay(50); assert.ok(await locator.isEnabled()); await locator.evaluate(el => el.click()); };
const check = async (label, fn) => { await fn(); results.push(label); console.log('通过：' + label); };
const hook = async view => view.evaluate(() => {
  if (window.__illustrationQA) return;
  const original = window.fetch.bind(window); window.__illustrationQA = { readMode: '', releaseRead: null };
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url); if (url.hostname !== 'ipc.localhost') return original(input, init);
    const cmd = decodeURIComponent(url.pathname.slice(1)); let args = JSON.parse(init.body);
    const response = (value, state = 'ok') => new Response(JSON.stringify(value), { headers: { 'Tauri-Response': state, 'Content-Type': 'application/json' } });
    // 只为设置布局种入长值显示样本，不登录或修改真实服务器及用户目录。
    if (window.__illustrationQA.settingsFixture) {
      const longPath = 'D:\\设置布局验证\\' + '长中文目录名称'.repeat(12);
      if (cmd === 'get_data_directory') return response({ path: longPath, message: '' });
      if (cmd === 'get_mcp_status') return response({ account: '', running: false, error: '', config: { enabled: false, port: 17823, grants: [], roots: [{ id: 'layout-root', path: longPath }] } });
      if (cmd === 'get_team_status') return response({ sessionEpoch: 0, server: 'https://' + 'long-server-'.repeat(8) + '.example.com', username: '长账号'.repeat(16), user: { id: 'layout-only', username: '长账号'.repeat(16), displayName: '长昵称'.repeat(16), admin: false, mustChangePassword: false }, teams: [], offline: true, privateSync: false });
    }
    if (cmd === 'plugin:dialog|message' && args.message === '放弃未保存的修改？') {
      const qa = window.__illustrationQA; (qa.confirmations ||= []).push(args.message); const cancel = qa.cancelNext; qa.cancelNext = false;
      return response(args.buttons.OkCancelCustom[cancel ? 1 : 0]);
    }
    // 暂停一次隔离编辑器提交，模拟失败；关闭事件仍交给真实 Tauri／WebView2。
    if (cmd === 'save_phrase' && window.__illustrationQA.holdPhraseSave) {
      window.__illustrationQA.holdPhraseSave = false; await new Promise(resolve => window.__illustrationQA.releasePhraseSave = resolve);
      return response('模拟保存失败，草稿应保留。', 'error');
    }
    // 仅给底部搜索种入未缓存状态的显示样本，不执行任何投递。
    if (cmd === 'resize_phrase_preview') (window.__illustrationQA.previewSizes ||= []).push(args.height);
    if (cmd === 'search_scoped_content' && window.__illustrationQA.searchFixture) return response(window.__illustrationQA.searchFixture);
    if (['plugin:window|show', 'plugin:window|set_focus', 'plugin:menu|popup', 'copy_phrase', 'copy_linked_files', 'open_linked_file', 'open_directory', 'native_status'].includes(cmd)) return response(null);
    if (['deliver_content', 'get_target'].includes(cmd)) throw new Error('插画验收禁止执行系统发送');
    if (cmd === 'plugin:webview|create_webview_window') args = { ...args, options: { ...args.options, visible: false, focus: false, skipTaskbar: true } };
    if (cmd === 'get_recycle_bin') {
      if (window.__illustrationQA.readMode === 'error') return response('模拟回收站读取失败', 'error');
      if (window.__illustrationQA.readMode === 'wait') await new Promise(resolve => window.__illustrationQA.releaseRead = resolve);
    }
    return original(input, { ...init, body: JSON.stringify(args) });
  };
});
async function view(route, selector) {
  let found;
  for (let i = 0; i < 100; i++) { found = context.pages().find(p => !p.isClosed() && p.url().includes('#' + route)); if (found) break; await delay(50); }
  assert.ok(found, '窗口未创建：' + route); await found.locator(selector).waitFor(); await hook(found); views.add(found); return found;
}
const screenshot = async (view, name) => {
  await view.waitForFunction(() => [...document.images].every(img => img.complete && img.naturalWidth > 0));
  await view.screenshot({ path: path.join(evidence, name + '.png') });
};
// 分组后的长表单允许滚动；先用实际滚动到达控件，再检查其完整边界，不能只检查存在。
const within = async locator => {
  await locator.scrollIntoViewIfNeeded();
  const bounds = await locator.evaluate(el => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, right: b.right, bottom: b.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight }; });
  assert.ok(bounds.width > 0 && bounds.height > 0 && bounds.x >= 0 && bounds.y >= 0 && bounds.right <= bounds.viewportWidth + 1 && bounds.bottom <= bounds.viewportHeight + 1, `${locator} 超出窗口：${JSON.stringify(bounds)}`);
};
const dismiss = async view => {
  for (let i = 0; i < 10; i++) {
    const summary = view.locator('.footer-notice-line button[aria-expanded="false"]');
    if (await summary.count()) await click(summary);
    const close = view.locator('.feedback-close, .footer-notice-actions button').first();
    if (!await close.count()) break;
    await click(close);
    await view.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  }
};
const patchSettings = async patch => { const library = await invoke('get_library'); await invoke('save_settings', { settings: { ...library.settings, ...patch } }); };
async function searchRecycle(recycle, query) { await recycle.getByRole('textbox', { name: '搜索回收站' }).fill(query); await recycle.locator('.recycle-search').evaluate(el => el.requestSubmit()); }
// 样式样板只存在隔离 WebView 内；组件的事件、ref 与提交语义由 ui.test.tsx 验证。
// CDP 强制伪类检查实际 CSS，不把它当成原生键盘或系统 DPI 验收。
async function verifySharedControls() {
  const cdp = await context.newCDPSession(page);
  await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
  await page.evaluate(() => {
    const fixture = document.createElement('section'); fixture.id = 'ui-style-qa';
    Object.assign(fixture.style, { position: 'fixed', inset: '0', zIndex: '9999', background: 'var(--theme-surface)', overflow: 'auto', padding: '12px', display: 'grid', gap: '8px', alignContent: 'start' });
    const button = (id, variant, extra = '') => `<button type="button" id="qa-${id}" class="ui-button ui-button--${variant} ${extra.includes('compact') ? '' : 'ui-button--regular'} ${extra}">${id}</button>`;
    fixture.innerHTML = '<strong>共用控件与键盘反馈</strong>' + ['primary', 'secondary', 'ghost', 'text'].map(variant => button(variant, variant)).join('')
      + button('danger', 'primary', 'ui-button--danger') + button('compact', 'secondary', 'ui-button--compact')
      + '<button type="button" id="qa-icon" aria-label="图标操作" class="ui-button ui-button--ghost ui-icon-button ui-button--compact">×</button>'
      + '<div class="cloud-segments">' + button('selected', 'ghost') + '</div>'
      + '<div id="qa-row" class="content-row selected" role="option" aria-selected="true" tabindex="0">选中话术行</div>'
      + '<div class="category-color-grid"><button type="button" id="qa-black" aria-label="纯黑色块" class="ui-button ui-button--ghost" style="background:#000;color:#fff"></button></div>'
      + ['text', 'password', 'email', 'url', 'number'].map(type => `<input id="qa-field-${type}" type="${type}" aria-label="${type}" placeholder="长中文字段与失败后保留的草稿" />`).join('')
      + '<select id="qa-field-select" aria-label="选项"><option>长中文选项</option></select><textarea id="qa-field-textarea" aria-label="多行正文">中文正文</textarea>';
    fixture.querySelector('#qa-selected').setAttribute('aria-selected', 'true'); document.body.append(fixture);
  });
  const { root } = await cdp.send('DOM.getDocument');
  async function force(id, states) {
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#qa-' + id });
    assert.ok(nodeId, id); await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: states });
  }
  const measure = id => page.locator('#qa-' + id).evaluate(el => {
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    return { width: r.width, height: r.height, color: s.color, background: s.backgroundColor, border: s.borderColor, radius: s.borderRadius, filter: s.filter, opacity: s.opacity, outline: s.outlineStyle, shadow: s.boxShadow };
  });
  try {
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme }); await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      for (const id of ['primary', 'secondary', 'ghost', 'text', 'danger']) {
        const normal = await measure(id); assert.equal(normal.height, 32); assert.equal(normal.radius, '6px'); assert.equal(normal.outline, 'none');
        await force(id, ['hover']); const hovered = await measure(id);
        if (id === 'primary' || id === 'danger') assert.notEqual(hovered.background, normal.background, id + '悬停必须加深');
        if (id === 'danger') assert.equal(hovered.color, 'rgb(255, 255, 255)');
        await force(id, ['focus', 'focus-visible']); const focused = await measure(id);
        assert.notEqual(focused.filter, normal.filter, id + '焦点必须可辨识'); assert.equal(focused.outline, 'none');
        await force(id, ['active']); const active = await measure(id); assert.notEqual(active.filter, normal.filter);
        for (const state of [hovered, focused, active]) { assert.equal(state.width, normal.width); assert.equal(state.height, normal.height); }
        await page.locator('#qa-' + id).evaluate(el => { el.disabled = true; el.setAttribute('aria-busy', 'true'); });
        await force(id, ['hover']); const disabled = await measure(id);
        assert.equal(disabled.background, normal.background); assert.equal(disabled.opacity, '0.5'); assert.equal(disabled.filter, 'none');
        await force(id, []); await page.locator('#qa-' + id).evaluate(el => { el.disabled = false; el.removeAttribute('aria-busy'); });
      }
      for (const id of ['compact', 'icon']) assert.equal((await measure(id)).height, 28);
      assert.equal((await measure('icon')).width, 28);
      const selected = await measure('selected'); await force('selected', ['focus', 'focus-visible']);
      const selectedFocus = await measure('selected'); assert.equal(selectedFocus.background, selected.background); assert.notEqual(selectedFocus.filter, selected.filter);
      assert.equal(selectedFocus.width, selected.width); await force('selected', []);
      const selectedRow = await measure('row'); await force('row', ['focus', 'focus-visible']); const focusedRow = await measure('row');
      assert.equal(focusedRow.background, selectedRow.background); assert.equal(focusedRow.shadow, selectedRow.shadow); assert.equal(focusedRow.outline, 'none');
      assert.notEqual(focusedRow.filter, selectedRow.filter, '选中话术行聚焦后必须仍能辨识键盘位置');
      assert.equal(focusedRow.width, selectedRow.width); assert.equal(focusedRow.height, selectedRow.height); await force('row', []);
      const swatch = await measure('black');
      await force('black', ['focus', 'focus-visible']);
      const focusedSwatch = await measure('black');
      assert.notEqual(focusedSwatch.border, swatch.border);
      assert.equal(focusedSwatch.border, 'rgb(255, 255, 255)');
      assert.equal(focusedSwatch.background, swatch.background);
      assert.equal(focusedSwatch.opacity, '1');
      await force('black', []);
      for (const id of ['field-text', 'field-password', 'field-email', 'field-url', 'field-number', 'field-select', 'field-textarea']) {
        const normal = await measure(id); if (id !== 'field-textarea') assert.equal(normal.height, 32);
        await force(id, ['focus', 'focus-visible']); const focused = await measure(id);
        assert.equal(focused.outline, 'none'); assert.notEqual(focused.background, normal.background); assert.notEqual(focused.border, normal.border);
        assert.equal(focused.width, normal.width); assert.equal(focused.height, normal.height); await force(id, []);
      }
      const ratios = await page.evaluate(() => {
        const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d'), root = getComputedStyle(document.documentElement);
        const luminance = color => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); const v = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4); return v[0] * .2126 + v[1] * .7152 + v[2] * .0722; };
        const pairs = ['primary', 'danger'].map(id => { const s = getComputedStyle(document.getElementById('qa-' + id)); return [s.color, s.backgroundColor]; });
        for (const role of ['text', 'muted', 'accent', 'danger', 'success']) pairs.push([root.getPropertyValue('--theme-' + role), root.getPropertyValue('--theme-surface')]);
        if (document.documentElement.dataset.theme === 'default') pairs.push([root.getPropertyValue('--theme-muted'), root.getPropertyValue('--theme-selection')]);
        return pairs.map(([fg, bg]) => { const a = luminance(fg), b = luminance(bg); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); });
      });
      assert.ok(ratios.every(r => r >= 4.5), theme + '共用控件对比度：' + ratios.join(','));
      if (theme === 'default' || theme === 'pink') await screenshot(page, 'shared-controls-' + theme);
    }
  } finally {
    await page.evaluate(() => document.getElementById('ui-style-qa')?.remove()); await cdp.detach(); await patchSettings({ theme: 'default' });
  }
}
try {
  for (let i = 0; i < 80; i++) { try { browser = await chromium.connectOverCDP('http://127.0.0.1:' + port); break; } catch { if (app.exitCode !== null) throw new Error('隔离客户端提前退出'); await delay(150); } }
  assert.ok(browser); context = browser.contexts()[0]; context.setDefaultTimeout(8000);
  page = await mainWindow(context);
  await page.locator('.main-window').waitFor(); await hook(page); views.add(page);
  const initial = await invoke('get_library'); assert.equal(initial.dataDir, path.join(evidence, 'data'));
  for (let i = 0; ; i++) {
    try { await patchSettings({ windowsTheme: false, dock: false, dockCommon: false, dockSearch: false, pinned: false, customHotkeys: false, searchHotkey: '8', windowHotkey: '9', commonHotkey: '0' }); break; }
    catch (error) { if (i >= 30 || !String(error).includes('服务尚未启动')) throw error; await delay(100); }
  }
  await dismiss(page);
  // 隔离验收显式准备分类，不依赖产品自动初始化。
  const phraseRoot = await invoke('save_category', { category: { id: '', name: '常用', kind: 'phrase', parentId: null, position: 0, background: '' } });
  const fileRoot = await invoke('save_category', { category: { id: '', name: '默认', kind: 'file', parentId: null, position: 0, background: '' } });
  await check('共用按钮与原生表单在七种主题下的尺寸、悬停、按下、焦点、选中叠加、禁用和对比度', verifySharedControls);
  await check('话术空态加载96像素插画，新增入口仍打开正确编辑窗口', async () => {
    await page.setViewportSize({ width: 330, height: 720 }); await page.locator('.empty-illustration').waitFor(); await screenshot(page, 'phrase-empty');
    assert.equal(await page.locator('.empty-illustration').evaluate(el => el.clientWidth), 96); await within(page.getByRole('button', { name: '新增话术', exact: true }));
    await click(page.getByRole('button', { name: '新增话术', exact: true }));
  });
  const editor = await view('editor', '.editor-window');
  await check('快捷键说明展开显示两种按键顺序，收起与取消不保存', async () => {
    await click(editor.getByRole('button', { name: '自定义快捷键', exact: true }));
    const tutorial = editor.getByRole('button', { name: '自定义快捷键使用说明', exact: true }); assert.equal(await tutorial.getAttribute('aria-expanded'), 'false');
    await click(tutorial); assert.equal(await tutorial.getAttribute('aria-expanded'), 'true'); assert.equal(await editor.locator('.shortcut-examples figure').count(), 2);
    assert.equal(await editor.getByRole('button', { name: '打开视频教程', exact: true }).count(), 0);
    await screenshot(editor, 'shortcut-help'); await editor.setViewportSize({ width: 360, height: 360 });
    const dialog = editor.locator('dialog');
    assert.ok(await dialog.evaluate(el => el.scrollHeight > el.clientHeight), '窄窗口说明应可滚动');
    await dialog.locator('.shortcut-help p').last().scrollIntoViewIfNeeded(); await within(dialog.locator('.shortcut-help p').last());
    await dialog.getByRole('button', { name: '确定', exact: true }).scrollIntoViewIfNeeded(); await within(dialog.getByRole('button', { name: '确定', exact: true })); await screenshot(editor, 'shortcut-small');
    await click(tutorial); assert.equal(await editor.locator('.shortcut-examples').count(), 0); assert.equal(await tutorial.getAttribute('aria-expanded'), 'false');
    await click(editor.locator('dialog').getByRole('button', { name: '取消', exact: true })); await click(editor.getByRole('button', { name: '取消', exact: true }));
    assert.equal((await invoke('get_library')).phrases.length, 0);
  });
  await check('弹窗自身×与Esc共用草稿确认，不穿透父编辑器，关闭后恢复入口焦点', async () => {
    await waitForSessionClose(editor);
    await releaseStandby(context, 'editor');
    const query = new URLSearchParams({ libraryId: initial.libraryId, categoryId: phraseRoot });
    await invoke('plugin:webview|create_webview_window', { options: { label: 'editor', url: `index.html#editor?${query}`, title: '关闭规则隔离验收', width: 480, height: 480, decorations: false, visible: false, focus: false, skipTaskbar: true } });
    const target = await view('editor', '.editor-window');
    await target.getByLabel('话术标题（可不填）').fill('保留中的草稿');
    const trigger = target.getByRole('button', { name: '自定义快捷键', exact: true }); await trigger.focus(); await click(trigger);
    const modal = target.getByRole('dialog'), first = modal.getByLabel('第一个按键', { exact: true });
    await modal.getByLabel('功能键', { exact: true }).selectOption('Ctrl'); await first.press('Y');
    await target.evaluate(() => window.__illustrationQA.cancelNext = true); await click(modal.getByRole('button', { name: '关闭弹窗', exact: true }));
    await target.waitForFunction(() => window.__illustrationQA.confirmations?.length === 1); assert.equal(await first.inputValue(), 'Y'); assert.equal(target.isClosed(), false);
    await target.mouse.click(1, 470); await target.evaluate(() => window.dispatchEvent(new Event('blur'))); assert.equal(await modal.count(), 1);
    await target.evaluate(() => window.__illustrationQA.cancelNext = true); await first.press('Escape');
    await target.waitForFunction(() => window.__illustrationQA.confirmations?.length === 2); assert.equal(await modal.count(), 1); assert.equal(target.isClosed(), false);
    await click(modal.getByRole('button', { name: '关闭弹窗', exact: true })); await modal.waitFor({ state: 'detached' });
    assert.ok(await trigger.evaluate(el => document.activeElement === el)); assert.equal(target.isClosed(), false);
    await screenshot(target, 'close-editor-retained');
  });
  await check('动态话术默认可留空，高级设置按需展开，效果预览临时试填', async () => {
    const target = await view('editor', '.editor-window');
    const text = target.getByRole('textbox', { name: '第1段文字' });
    await text.fill('序列号：');
    await text.press('End');
    await click(target.getByRole('button', { name: '变量', exact: true }));
    await click(target.getByRole('button', { name: '新建变量', exact: true }));
    const dialog = target.getByRole('dialog');
    await dialog.getByLabel('变量名称').fill('设备编号');
    assert.equal(await dialog.locator('details').evaluate(el => el.open), false);
    await screenshot(target, 'variable-default');
    await click(dialog.getByText('高级设置', { exact: true }));
    assert.equal(await dialog.getByLabel('填写方式').inputValue(), 'free');
    assert.equal(await dialog.getByLabel('未填写时').inputValue(), '');
    await dialog.getByLabel('未填写时').selectOption('custom');
    await dialog.getByLabel('自定义提示', { exact: true }).fill('请查看设备底部标签');
    await screenshot(target, 'variable-advanced');
    await click(dialog.getByRole('button', { name: '插入', exact: true }));
    await text.locator('.variable-chip').waitFor();
    await click(target.getByRole('button', { name: '效果预览', exact: true }));
    const preview = dialog.locator('.variable-preview');
    assert.equal(await preview.textContent(), '序列号：【请查看设备底部标签】');
    await dialog.getByLabel('设备编号').fill('X0123');
    assert.equal(await preview.textContent(), '序列号：X0123');
    await screenshot(target, 'variable-effect');
    await click(dialog.getByRole('button', { name: '关闭弹窗' }));
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await text.textContent(), '序列号：设备编号');
  });
  await check('原生关窗不能绕过编辑器提交锁，失败保留输入，确认放弃才销毁窗口', async () => {
    const target = await view('editor', '.editor-window');
    await target.evaluate(() => { window.__illustrationQA.confirmations = []; window.__illustrationQA.holdPhraseSave = true; });
    await target.locator('.editor-form').evaluate(form => form.requestSubmit());
    await target.waitForFunction(() => !!window.__illustrationQA.releasePhraseSave);
    await invoke('plugin:window|close', { label: 'editor' }, target); await delay(100); assert.equal(target.isClosed(), false);
    assert.ok(await target.getByRole('button', { name: '取消', exact: true }).isDisabled());
    assert.equal(await target.evaluate(() => window.__illustrationQA.confirmations.length), 0);
    await target.evaluate(() => window.__illustrationQA.releasePhraseSave()); await target.getByText(/模拟保存失败，草稿应保留。/).waitFor();
    assert.equal(await target.getByLabel('话术标题（可不填）').inputValue(), '保留中的草稿');
    await target.evaluate(() => window.__illustrationQA.cancelNext = true); await invoke('plugin:window|close', { label: 'editor' }, target);
    await target.waitForFunction(() => window.__illustrationQA.confirmations.length === 1); assert.equal(target.isClosed(), false);
    const closed = target.waitForEvent('close'); await click(target.getByRole('button', { name: '关闭窗口', exact: true })); await closed;
    assert.equal((await invoke('get_library')).phrases.length, 0);
  });
  await check('文件空态加载96像素插画，新增关联入口保持可用', async () => {
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true })); await screenshot(page, 'files-empty');
    assert.ok((await page.locator('.empty-illustration').getAttribute('src')).endsWith('files-empty.png'));
    await click(page.getByRole('button', { name: '新增关联文件', exact: true })); const fileEditor = await view('file-editor', '.file-association-window');
    await click(fileEditor.getByRole('button', { name: '取消', exact: true })); assert.equal((await invoke('get_library')).files.length, 0);
  });
  await click(page.getByRole('button', { name: '主菜单', exact: true })); await click(page.getByRole('menuitem', { name: '设置', exact: true }));
  const settings = await view('settings', '.settings-window');
  await check('快捷键设置移除视频入口，生效范围与全局开关对齐且提示完整可见', async () => {
    await click(settings.getByRole('button', { name: '快捷键', exact: true }));
    assert.equal(await settings.getByRole('button', { name: '使用教程', exact: true }).count(), 0);
    const scope = settings.getByText('生效范围', { exact: true }), global = settings.getByRole('checkbox', { name: '全局生效', exact: true });
    await within(scope); await within(global);
    const heading = await scope.boundingBox(), checkbox = await global.boundingBox(); assert.ok(checkbox.x > heading.x + heading.width);
    await click(settings.getByRole('button', { name: '快捷键生效范围说明', exact: true }));
    await within(settings.getByRole('region', { name: '快捷键生效范围说明', exact: true }));
    await settings.getByRole('button', { name: '快捷键生效范围说明', exact: true }).press('Escape');
    await screenshot(settings, 'shortcut-settings');
    await click(settings.getByRole('button', { name: '吸附设置', exact: true }));
  });
  await check('左右吸附示意随设置切换，侧栏与聊天窗口真实交换位置', async () => {
    for (const side of ['left', 'right']) {
      await click(settings.getByLabel(side === 'left' ? '聊天窗口左侧' : '聊天窗口右侧', { exact: true })); await settings.waitForFunction(side => document.querySelector('.dock-preview')?.dataset.side === side, side);
      const boxes = await settings.locator('.dock-preview').evaluate(el => [el.querySelector('.dock-preview-sidebar'), el.querySelector('.dock-preview-chat')].map(node => node.getBoundingClientRect().x));
      assert.equal(boxes[0] < boxes[1], side === 'left'); await screenshot(settings, 'dock-' + side);
    }
  });
  await check('仅底部常用短语开关同步到位置示意', async () => {
    for (const dockCommon of [true, false]) {
      await patchSettings({ dockCommon }); await settings.waitForFunction(value => !!document.querySelector('.dock-preview-common') === value, dockCommon);
      assert.equal(await settings.locator('.dock-preview-bottom').count(), dockCommon ? 1 : 0);
      assert.equal(await settings.locator('.dock-preview-search').count(), 0);
    }
    await patchSettings({ dockCommon: true }); await settings.locator('.dock-preview-common').waitFor(); await screenshot(settings, 'dock-bottom');
  });
  await check('关于页显示品牌、版本与可复制的项目地址，数据目录移入数据管理', async () => {
    await click(settings.getByRole('button', { name: '关于', exact: true })); await screenshot(settings, 'about');
    assert.equal(await settings.locator('.about-brand img').evaluate(el => el.clientWidth), 40);
    const project = settings.getByRole('link', { name: 'github.com/thelinyue/QuickPhrase' });
    assert.equal(await project.getAttribute('title'), 'https://github.com/thelinyue/QuickPhrase');
    await within(project);
    await within(settings.getByRole('button', { name: '复制项目地址', exact: true }));
    await click(settings.getByRole('button', { name: '数据管理', exact: true })); await within(settings.getByRole('button', { name: '打开数据文件夹', exact: true }));
  });
  await check('设置全部11栏目在系统及七种主题与默认及最小尺寸可达，长路径与长账号不溢出', async () => {
    const tabs = ['常用设置', '界面设置', '吸附设置', '搜索与发送', '快捷键', '账号与团队', 'AI 连接', '导入数据', '导出数据', '数据管理', '关于'];
    await settings.evaluate(() => window.__illustrationQA.settingsFixture = true);
    const defaultSize = { width: 648, height: 680 };
    for (const size of [defaultSize, { width: 480, height: 480 }]) {
      await settings.setViewportSize(size);
      for (const theme of ['windows', 'default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
        await patchSettings(theme === 'windows' ? { windowsTheme: true } : { windowsTheme: false, theme });
        await settings.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
        for (const tab of tabs) {
          await click(settings.getByRole('button', { name: tab, exact: true }));
          await settings.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.ok(await settings.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${tab} ${theme} ${size.width} 横向溢出`);
          assert.ok(await settings.locator('.settings-content').evaluate(el => [...el.querySelectorAll('.setting-block, .account-section, .settings-row, .settings-section, .hotkey-row, .sequence-settings')].every(node => getComputedStyle(node).borderBottomWidth === '0px' && getComputedStyle(node).borderTopWidth === '0px')), '设置分组不应显示分割线');
          if (tab === '常用设置') {
            assert.ok(await settings.locator('.settings-row').filter({ has: settings.getByLabel('悬浮时贴边自动隐藏') }).evaluate(el => {
              const label = el.querySelector('.settings-label'), help = el.querySelector('.help-trigger');
              const labelBox = label.getBoundingClientRect(), helpBox = help.getBoundingClientRect();
              return label.contains(help) && Math.abs((labelBox.top + labelBox.bottom - helpBox.top - helpBox.bottom) / 2) < 2;
            }), '贴边说明应紧邻标签并垂直居中');
          }
          if (tab === '快捷键') {
            const geometry = await settings.evaluate(() => {
              const fields = [...document.querySelectorAll('.search-shortcut-input')].map(el => el.getBoundingClientRect());
              const row = document.querySelector('.sequence-heading'), title = row.querySelector('strong').getBoundingClientRect();
              return { widths: fields.map(r => r.width), heights: fields.map(r => r.height), sameRow: [...row.querySelectorAll('label')].every(label => { const box = label.getBoundingClientRect(); return Math.abs(box.top + box.height/2 - title.top - title.height/2) < 2; }) };
            });
            assert.equal(geometry.widths[0], geometry.widths[1]); assert.ok(geometry.widths.every(width => width <= 220)); assert.deepEqual(geometry.heights, [32, 32]); assert.equal(geometry.sameRow, true, '两个序号开关与标题同排');
            const bindings = settings.locator('[aria-controls="sequence-bindings"][aria-expanded="false"]');
            if (await bindings.count()) await bindings.click();
            const clear = await settings.locator('.search-shortcut-control .ui-icon-button, .sequence-binding .ui-icon-button').evaluateAll(buttons => buttons.map(el => ({ width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height, icon: !!el.querySelector('svg'), title: el.title, text: el.textContent })));
            assert.equal(clear.length, 12); assert.ok(clear.every(button => button.width === 28 && button.height === 28 && button.icon && button.title === '清除快捷键' && !button.text), '12个快捷键清除入口使用同尺寸图标与提示');
          }
          if (tab === '界面设置') {
            assert.ok(await settings.locator('.panel-options').evaluate(el => {
              const labels = [...el.querySelectorAll('label')];
              return getComputedStyle(el).gridTemplateColumns.split(' ').length === 2 && labels.every(label => {
                const input = label.querySelector('input'), box = input.getBoundingClientRect(), bounds = label.getBoundingClientRect();
                const text = document.createRange(); text.selectNodeContents(label.lastChild);
                const textBox = text.getBoundingClientRect();
                return Math.abs(box.width - 15) < 1 && Math.abs(box.height - 15) < 1 && textBox.left - box.right >= 5.5 && bounds.right <= el.getBoundingClientRect().right + 1;
              }) && labels.every((label, index) => Math.abs(label.getBoundingClientRect().left - labels[index % 2].getBoundingClientRect().left) < 1)
              && labels.every((label, index) => labels.slice(index + 1).every(next => {
                const a = label.getBoundingClientRect(), b = next.getBoundingClientRect();
                return Math.abs(a.top - b.top) > 2 || b.left - a.right >= 15.5;
              }));
            }), '面板选项应按两列对齐，保留15px复选框、6px文字间距和16px选项间距');
          }
          if (tab === '导入数据' || tab === '账号与团队') {
            const toggle = settings.getByRole('button', { name: tab === '导入数据' ? '导入选项' : '同步详情', exact: true });
            assert.ok(await toggle.evaluate(el => {
              const bounds = el.getBoundingClientRect();
              return bounds.width > 0 && bounds.right <= window.innerWidth;
            }), `${tab} 说明入口应与操作按钮同行`);
            if (theme === 'default') {
              const before = await toggle.boundingBox(); await toggle.focus(); await toggle.press('Enter');
              assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
              const after = await toggle.boundingBox(); assert.ok(Math.abs(before.y - after.y) < 2, '展开正文不应把入口挤到下一行');
              assert.ok(await settings.locator('.settings-content').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
              if (tab === '账号与团队') {
                const panel = settings.getByRole('region', { name: '同步详情' });
                assert.ok(await panel.evaluate(el => { const b = el.getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight; }));
                await toggle.press('Escape'); assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
                assert.ok(await toggle.evaluate(el => el === document.activeElement));
                await toggle.press('Enter');
              }
              if (tab === '导入数据') assert.ok(await settings.locator('.transfer-options').evaluate(el => Math.abs(el.children[0].getBoundingClientRect().top - el.children[1].getBoundingClientRect().top) < 2), '导入选项空间足够时应保持一行');
              await screenshot(settings, `settings-expanded-${size.width}-${tabs.indexOf(tab)}`);
              await toggle.press('Enter'); assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
            }
          }
          for (const control of await settings.locator('.settings-content button:visible, .settings-content input:visible, .settings-content select:visible, .settings-content summary:visible').all()) await within(control);
          if (theme === 'default') {
            await settings.locator('.settings-content').evaluate(el => el.scrollTop = 0);
            await screenshot(settings, `settings-${size.width}-${tabs.indexOf(tab)}`);
          }
        }
      }
    }
    await click(settings.getByRole('button', { name: '常用设置', exact: true }));
    const help = settings.getByRole('button', { name: '贴边隐藏说明', exact: true });
    await help.focus(); await help.press('Enter');
    assert.equal(await help.getAttribute('aria-expanded'), 'true');
    await help.press('Escape'); assert.equal(await help.getAttribute('aria-expanded'), 'false');
    assert.ok(await help.evaluate(el => el === document.activeElement));
    await settings.evaluate(() => window.__illustrationQA.settingsFixture = false);
    await settings.setViewportSize(defaultSize); await patchSettings({ theme: 'default' });
  });
  if (!process.argv.includes('--settings-only')) {
  await click(page.getByRole('button', { name: '主菜单', exact: true })); await click(page.getByRole('menuitem', { name: '回收站', exact: true }));
  const recycle = await view('recycle-bin', '.recycle-window');
  await check('未搜索的空回收站显示120像素插画，搜索无结果只显示提示', async () => {
    await recycle.locator('.recycle-empty-illustrated').waitFor(); await screenshot(recycle, 'recycle-empty'); assert.equal(await recycle.locator('.empty-illustration').evaluate(el => el.clientWidth), 120);
    await searchRecycle(recycle, '不存在的记录'); await recycle.getByText('没有匹配的回收记录', { exact: true }).waitFor(); assert.equal(await recycle.locator('.empty-illustration').count(), 0); await screenshot(recycle, 'recycle-no-results');
    await searchRecycle(recycle, ''); await recycle.locator('.recycle-empty-illustrated').waitFor();
  });
  await check('回收站读取中和读取失败均不显示空态插画', async () => {
    await recycle.evaluate(() => window.__illustrationQA.readMode = 'wait'); await patchSettings({}); await recycle.getByText('正在读取回收站…', { exact: true }).waitFor(); assert.equal(await recycle.locator('.empty-illustration').count(), 0);
    await recycle.waitForFunction(() => window.__illustrationQA.releaseRead); await recycle.evaluate(() => { window.__illustrationQA.readMode = ''; window.__illustrationQA.releaseRead(); }); await recycle.locator('.recycle-empty-illustrated').waitFor();
    await recycle.evaluate(() => window.__illustrationQA.readMode = 'error'); await patchSettings({}); await recycle.getByRole('alert').filter({ hasText: '模拟回收站读取失败' }).waitFor(); assert.equal(await recycle.locator('.empty-illustration').count(), 0); assert.equal(await recycle.getByText('回收站为空', { exact: true }).count(), 0);
    await screenshot(recycle, 'recycle-read-error'); await recycle.evaluate(() => window.__illustrationQA.readMode = ''); await patchSettings({}); await recycle.locator('.recycle-empty-illustrated').waitFor(); await dismiss(recycle);
  });
  await check('七种主题下六处界面没有横向溢出，较小窗口内新增按钮可达', async () => {
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true })); await click(page.getByRole('button', { name: '新增话术', exact: true }));
    const themedEditor = await view('editor', '.editor-window'); await click(themedEditor.getByRole('button', { name: '自定义快捷键', exact: true })); await click(themedEditor.getByRole('button', { name: '自定义快捷键使用说明', exact: true }));
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme }); await settings.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      for (const target of [page, recycle, themedEditor]) await target.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true })); await screenshot(page, 'theme-' + theme + '-phrase');
      await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true })); await screenshot(page, 'theme-' + theme + '-files');
      await click(settings.getByRole('button', { name: '吸附设置', exact: true })); await screenshot(settings, 'theme-' + theme + '-dock');
      await click(settings.getByRole('button', { name: '关于', exact: true })); await screenshot(settings, 'theme-' + theme + '-about');
      await screenshot(recycle, 'theme-' + theme + '-recycle'); await screenshot(themedEditor, 'theme-' + theme + '-shortcut');
      for (const target of [page, settings, recycle, themedEditor]) assert.ok(await target.locator('.client-window').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert.ok(await themedEditor.locator('dialog').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    await click(themedEditor.locator('dialog').getByRole('button', { name: '取消', exact: true })); await click(themedEditor.getByRole('button', { name: '取消', exact: true }));
    await patchSettings({ theme: 'default' }); await page.setViewportSize({ width: 300, height: 400 }); await within(page.getByRole('button', { name: '新增关联文件', exact: true })); await screenshot(page, 'files-small');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true })); await within(page.getByRole('button', { name: '新增话术', exact: true })); await screenshot(page, 'phrase-small');
    await click(settings.getByRole('button', { name: '吸附设置', exact: true })); await settings.setViewportSize({ width: 480, height: 480 }); await within(settings.getByLabel('聊天窗口左侧', { exact: true })); await settings.locator('.dock-preview').scrollIntoViewIfNeeded(); await within(settings.locator('.dock-preview')); await screenshot(settings, 'dock-small');
    await click(settings.getByRole('button', { name: '数据管理', exact: true })); await within(settings.getByRole('button', { name: '打开数据文件夹', exact: true })); await screenshot(settings, 'data-management-small');
    await recycle.setViewportSize({ width: 640, height: 400 }); await within(recycle.locator('.empty-illustration')); await screenshot(recycle, 'recycle-small');
  });
  await check('话术、文件与回收站有内容时隐藏插画；普通搜索无结果保持文字提示', async () => {
    await page.setViewportSize({ width: 330, height: 720 });
    const id = await invoke('save_phrase', { phrase: { id: '', rootId: phraseRoot, groupId: null, title: '插画状态验证', color: '#ff5100', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '仅用于隔离界面验收' }] }] }, afterId: null });
    await page.locator('.content-row').waitFor(); assert.equal(await page.locator('.content-list .empty-illustration').count(), 0);
    await page.getByRole('textbox', { name: '搜索话术、文件', exact: true }).fill('不存在的话术'); await page.getByText('没有找到匹配的内容', { exact: true }).waitFor(); assert.equal(await page.locator('.search-panel img').count(), 0); await click(page.getByRole('button', { name: '清空搜索', exact: true }));
    // 清空文字仍会显示搜索历史；明确退出搜索后再检查列表悬停，不能穿透遮罩。
    await page.getByRole('textbox', { name: '搜索话术、文件', exact: true }).press('Escape'); await page.locator('.search-backdrop').waitFor({ state: 'detached' });
    const source = path.join(evidence, '文件关联验证.txt'); await fs.writeFile(source, '隔离验收文件'); await invoke('add_files', { paths: [source], categoryId: fileRoot }); await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true })); await page.locator('.file-row').waitFor(); assert.equal(await page.locator('.content-list .empty-illustration').count(), 0);
    await invoke('delete_item', { id, kind: 'phrase', recycle: true }); await recycle.locator('.recycle-list [role="option"]').waitFor(); assert.equal(await recycle.locator('.empty-illustration').count(), 0);
    for (const target of views) if (!target.isClosed()) assert.equal(await invoke('plugin:window|is_visible', {}, target), false);
  });
  const styles = (target, selector) => target.locator(selector).first().evaluate(el => { const s = getComputedStyle(el); return { color: s.color, background: s.backgroundColor, shadow: s.boxShadow, radius: s.borderRadius }; });
  await page.setViewportSize({ width: 330, height: 720 }); await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
  const title = '雾蓝灰主题验证';
  const id = await invoke('save_phrase', { phrase: { id: '', rootId: phraseRoot, groupId: null, title, color: '#ff5100', background: '', shortcut: 'Ctrl+1', position: 0, segments: [{ blocks: [{ kind: 'text', text: '默认与自定义颜色保持独立' }] }] }, afterId: null });
  await page.getByText(title, { exact: true }).waitFor();
  const row = page.locator(`[data-row="${id}"]`); await click(row); await page.mouse.move(315, 12);
  const preview = context.pages().find(p => p.url().includes('#phrase-preview')), candidates = await layoutWindow(context, 'shortcut-candidates');
  for (const target of [preview, candidates]) { assert.ok(target); await hook(target); views.add(target); }
  const item = (await invoke('get_library')).phrases.find(p => p.id === id);
  const showPreview = (theme, titleColor, fontSize = 14) => invoke('plugin:event|emit', { event: 'phrase-preview', payload: { phrase: item, fontSize, titleColor, theme, maxHeight: 180 } });
  await invoke('plugin:event|emit', { event: 'shortcut-candidates', payload: { sessionId: 'illustration-display-only', layoutKey: 'style-layout', maxWidth: 370, maxHeight: 800, shortcut: 'Ctrl+1', phrases: [item], selectedIndex: 0, target: { hwnd: 0, focus: 0, pid: 0 } } });
  await candidates.locator('[data-candidate]').waitFor();
  await check('七种主题的主题标题栏和浅色底栏、深色话术标题与快捷键跨窗同步', async () => {
    const colors = { default: ['rgb(73, 101, 125)', 'rgb(224, 237, 248)'], green: ['rgb(62, 114, 86)', 'rgb(233, 242, 236)'], blue: ['rgb(48, 105, 126)', 'rgb(232, 240, 244)'], black: ['rgb(69, 81, 91)', 'rgb(237, 240, 242)'], pink: ['rgb(150, 86, 114)', 'rgb(245, 237, 241)'], lavender: ['rgb(104, 98, 148)', 'rgb(240, 238, 246)'], orange: ['rgb(155, 95, 48)', 'rgb(247, 240, 234)'] };
    for (const [theme, [accent, selected]] of Object.entries(colors)) {
      await patchSettings({ theme, titleColor: '#ff5100' });
      for (const target of [page, settings, recycle, candidates]) await target.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      await showPreview(theme, '#ff5100'); await preview.locator('.phrase-preview-content').waitFor();
      await preview.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      assert.equal((await styles(page, '.main-titlebar')).background, accent);
      const panel = (await styles(page, '.group-heading')).background;
      assert.equal((await styles(page, '.main-footer')).background, panel);
      assert.equal((await styles(page, '.main-footer button')).color, 'rgb(83, 103, 121)');
      assert.equal((await styles(page, '.category-tabs .active')).background, selected);
      assert.equal((await styles(page, '.main-scope-tabs .active')).color, 'rgb(255, 255, 255)');
      assert.equal(await row.evaluate(el => el.getBoundingClientRect().height), 32);
      const text = await page.evaluate(() => { const probe = document.createElement('span'); probe.style.color = 'var(--phrase-title-color)'; document.body.append(probe); const color = getComputedStyle(probe).color; probe.remove(); return color; });
      assert.equal((await styles(page, `[data-row="${id}"] .row-title`)).color, text);
      assert.equal((await styles(preview, 'header strong')).color, text);
      assert.equal((await styles(candidates, '.candidate-label')).color, text);
      assert.equal((await styles(page, '.row-copy > .row-shortcut')).background, panel);
      assert.equal((await styles(page, '.row-copy > .row-shortcut')).color, 'rgb(83, 103, 121)');
      assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--theme-hover').trim()), theme === 'default' ? '#eef4f8' : '#f0f3f2');
      assert.equal(text, 'rgb(33, 55, 74)');
      await screenshot(page, 'theme-chrome-' + theme);
      assert.equal((await styles(candidates, '[aria-selected="true"]')).background, selected);
    }
    await patchSettings({ theme: 'default' }); await page.waitForFunction(() => document.documentElement.dataset.theme === 'default');
    await showPreview('default', '#ff5100');
    assert.equal((await styles(page, `[data-row="${id}"]`)).background, 'rgb(224, 237, 248)');
    assert.equal((await styles(page, `[data-row="${id}"]`)).shadow, 'none');
    assert.equal((await styles(page, '.category-tabs .active')).radius, '6px');
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === id).color, '#ff5100');
  });
  await check('全局自定义色覆盖默认标记，单条话术颜色优先，恢复默认不改记录', async () => {
    await patchSettings({ titleColor: '#652f7b' });
    await page.waitForFunction(id => getComputedStyle(document.querySelector(`[data-row="${id}"] .row-title`)).color === 'rgb(101, 47, 123)', id);
    await showPreview('default', '#652f7b'); await preview.waitForFunction(() => getComputedStyle(document.querySelector('header strong')).color === 'rgb(101, 47, 123)');
    const custom = { ...item, color: '#6b4a15', background: '#fff0c7' }; await invoke('save_phrase', { phrase: custom, afterId: null });
    await page.waitForFunction(id => getComputedStyle(document.querySelector(`[data-row="${id}"] .row-title`)).color === 'rgb(107, 74, 21)', id);
    await invoke('plugin:event|emit', { event: 'phrase-preview', payload: { phrase: custom, fontSize: 14, titleColor: '#652f7b', theme: 'default', maxHeight: 180 } });
    await preview.waitForFunction(() => getComputedStyle(document.querySelector('header strong')).color === 'rgb(107, 74, 21)');
    await invoke('save_phrase', { phrase: item, afterId: null }); await patchSettings({ titleColor: '#ff5100' }); await showPreview('default', '#ff5100');
    await page.waitForFunction(id => !document.querySelector(`[data-row="${id}"] .row-title`).style.color, id);
  });
  await check('新库默认14号字体，保存12号后换主题仍保留，10至18号字体不撑高单行', async () => {
    await click(settings.getByRole('button', { name: '界面设置', exact: true }));
    assert.equal((await invoke('get_library')).settings.fontSize, 14);
    await patchSettings({ fontSize: 12, theme: 'blue' }); await patchSettings({ theme: 'default' });
    assert.equal((await invoke('get_library')).settings.fontSize, 12);
    for (let fontSize = 10; fontSize <= 18; fontSize++) {
      await patchSettings({ fontSize });
      await page.waitForFunction(fontSize => getComputedStyle(document.querySelector('.content-list')).fontSize === fontSize + 'px', fontSize);
      await settings.waitForFunction(fontSize => document.querySelector('select[aria-label="话术字体大小"]')?.value === String(fontSize), fontSize);
      assert.equal(await row.evaluate(el => el.getBoundingClientRect().height), 32);
    }
    await patchSettings({ fontSize: 14 });
  });
  await check('本地文件悬停保持选中色，移出恢复且标题与发送列不跳动', async () => {
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    const file = page.locator('.file-row').first(); await click(file); await page.mouse.move(315, 12);
    assert.equal((await styles(page, '.file-row')).background, 'rgb(224, 237, 248)');
    const before = await file.locator('.row-title').boundingBox(); await file.hover();
    assert.equal((await styles(page, '.file-row')).background, 'rgb(224, 237, 248)'); assert.deepEqual(await file.locator('.row-title').boundingBox(), before);
    await page.mouse.move(315, 12); assert.equal((await styles(page, '.file-row')).background, 'rgb(224, 237, 248)');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
  });
  await check('满列表、长标题与多分类在标准及最小视口保持单行，滚动后操作可达', async () => {
    for (const name of ['售前咨询', '订单服务', '名称较长的售后支持分类']) await invoke('save_category', { category: { id: '', name, kind: 'phrase', parentId: null, position: 0, background: '' } });
    const groups = [];
    for (const name of ['咨询与介绍', '跟进与确认']) groups.push(await invoke('save_category', { category: { id: '', name, kind: 'phrase', parentId: phraseRoot, position: 0, background: '' } }));
    const titles = ['欢迎咨询', '产品介绍', '价格说明', '发货时间', '开票说明', '付款方式', '订单查询', '物流查询', '使用指引', '操作步骤', '注意事项', '问题排查', '进度同步', '资料补充', '电话回访', '确认收货', '售后申请', '服务反馈', '感谢支持', '较长的话术标题与正文摘要用于验证最小窗口省略显示'];
    for (let i = 0; i < titles.length; i++) await invoke('save_phrase', { phrase: { ...item, id: '', title: titles[i], groupId: i < 6 ? null : groups[i < 13 ? 0 : 1], segments: [{ blocks: [{ kind: 'text', text: '您好，我们会为您详细说明相关信息，请稍候。' }] }] }, afterId: null });
    for (const text of ['您好', '收到，谢谢', '请稍候']) await invoke('save_common_phrase', { phrase: { id: '', text, position: 0 } });
    await page.waitForFunction(count => document.querySelectorAll('.content-list [data-row]').length === count, titles.length + 1);
    for (const [width, height, fontSize] of [[330, 720, 14], [300, 400, 10], [300, 400, 18]]) {
      await page.setViewportSize({ width, height }); await patchSettings({ fontSize });
      await page.waitForFunction(fontSize => getComputedStyle(document.querySelector('.content-list')).fontSize === fontSize + 'px', fontSize);
      assert.deepEqual(await page.locator('.main-window').evaluate(el => ({ width: el.clientWidth, height: el.clientHeight })), { width, height });
      assert.ok(await page.locator('.content-list').evaluate(el => el.scrollHeight > el.clientHeight));
      const rows = await page.locator('.content-list [data-row]').evaluateAll(elements => elements.map(el => ({ height: el.getBoundingClientRect().height, text: [...el.querySelectorAll('.row-title,.row-preview')].map(span => ({ height: span.getBoundingClientRect().height, whiteSpace: getComputedStyle(span).whiteSpace })) })));
      for (const row of rows) { assert.equal(row.height, 32); assert.ok(row.text.every(span => span.height <= 32 && span.whiteSpace === 'nowrap')); }
      assert.ok(await page.locator('.main-window').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      await within(page.locator('.content-list [data-row]').last()); await within(page.getByRole('button', { name: '设置', exact: true })); await screenshot(page, 'full-list-' + width + '-' + fontSize);
    }
    await page.setViewportSize({ width: 330, height: 720 }); await patchSettings({ fontSize: 14 }); await page.locator('.content-list').evaluate(el => { el.scrollTop = 0; }); await click(row); await page.mouse.move(315, 12);
  });
  await check('七种主题满列表色条铺满、左侧发送列固定对齐且标题与快捷键对比度达标', async () => {
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme }); await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      const geometry = await page.evaluate(() => {
        const list = document.querySelector('.content-list'), group = list.querySelector('.group-heading'), row = list.querySelector('[data-row]');
        const rect = el => el.getBoundingClientRect(), toggle = group.querySelector('.group-toggle');
        const range = document.createRange(); range.selectNodeContents(toggle.querySelector('.group-name'));
        return { listX: rect(list).x, groupX: rect(group).x, groupWidth: rect(group).width, listWidth: list.clientWidth, copyX: rect(row.querySelector('.row-copy')).x - rect(row).x, nameX: range.getBoundingClientRect().x - rect(group).x, sendWidth: rect(row.querySelector('.row-send')).width, groupColor: getComputedStyle(group).backgroundColor, selection: getComputedStyle(document.documentElement).getPropertyValue('--theme-selection').trim() };
      });
      assert.equal(geometry.listX, geometry.groupX); assert.equal(geometry.groupWidth, geometry.listWidth);
      assert.equal(geometry.copyX, 28); assert.equal(geometry.nameX, 30); assert.equal(geometry.sendWidth, 24);
      assert.notEqual(geometry.groupColor, 'rgba(0, 0, 0, 0)');
      const expectedGroup = (await styles(page, '.main-footer')).background;
      assert.equal(geometry.groupColor, expectedGroup);
      const ratios = await page.evaluate(() => {
        const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
        const luminance = color => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); const v = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(n => n / 255).map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4); return v[0] * .2126 + v[1] * .7152 + v[2] * .0722; };
        const root = getComputedStyle(document.documentElement), title = getComputedStyle(document.querySelector('.row-title')).color;
        const pairs = ['.main-titlebar', '.main-footer', '.row-shortcut', '.category-tabs .active'].map(selector => { const s = getComputedStyle(document.querySelector(selector)); return [s.color, s.backgroundColor]; });
        for (const bg of ['surface', 'selection', 'hover']) pairs.push([title, root.getPropertyValue('--theme-' + bg)]);
        return pairs.map(([fg, bg]) => { const a = luminance(fg), b = luminance(bg); return (Math.max(a, b) + .05) / (Math.min(a, b) + .05); });
      });
      assert.ok(ratios.every(ratio => ratio >= 4.5), theme + '对比度：' + ratios.join(','));
      await row.hover(); const before = await row.locator('.row-title').boundingBox(); await page.mouse.move(315, 12); const after = await row.locator('.row-title').boundingBox(); assert.equal(before.x, after.x);
      await screenshot(page, 'theme-aligned-' + theme);
    }
    await patchSettings({ theme: 'default' });
  });
  await check('快捷键浮层不占文字宽度，标题模式与搜索未缓存状态保持可见', async () => {
    const measure = target => target.evaluate(el => {
      const bounds = selector => { const node = el.querySelector(selector); if (!node) return null; const r = node.getBoundingClientRect(); return { x: r.x, width: r.width, right: r.right, center: r.y + r.height / 2, height: r.height }; };
      return { copy: bounds('.row-copy'), title: bounds('.row-title'), preview: bounds('.row-preview'), badge: bounds('.row-shortcut'), status: bounds('.row-status'), source: bounds('.row-source') };
    });
    for (const [width, height, fontSize] of [[330, 720, 14], [300, 400, 10], [300, 400, 18]]) for (const showPreview of [true, false]) {
      await page.setViewportSize({ width, height }); await patchSettings({ fontSize, showPreview, showTitle: true });
      await row.scrollIntoViewIfNeeded(); await page.waitForFunction(({ fontSize, showPreview }) => getComputedStyle(document.querySelector('.content-list')).fontSize === fontSize + 'px' && !!document.querySelector('.content-list .row-preview') === showPreview, { fontSize, showPreview });
      const before = await measure(row); assert.equal(before.copy.right - before.badge.right, 4); assert.equal(before.copy.center, before.badge.center); assert.equal(before.badge.height, 18);
      await invoke('save_phrase', { phrase: { ...item, shortcut: '' }, afterId: null }); await row.locator('.row-shortcut').waitFor({ state: 'detached' });
      const after = await measure(row); assert.deepEqual(before.copy, after.copy); assert.deepEqual(before.title, after.title); assert.deepEqual(before.preview, after.preview);
      await invoke('save_phrase', { phrase: item, afterId: null }); await row.locator('.row-shortcut').waitFor();
      await screenshot(page, 'shortcut-overlay-' + width + '-' + fontSize + '-' + showPreview);
    }
    await patchSettings({ fontSize: 14, showPreview: true, showTitle: true, dockSearch: true });
    await page.getByRole('textbox', { name: '搜索话术、文件', exact: true }).fill(title);
    const searchRow = page.locator('#search-results [data-row]').first(); await searchRow.locator('.row-shortcut').waitFor({ state: 'attached' }); await searchRow.hover(); await searchRow.locator('.row-shortcut').waitFor();
    const search = await measure(searchRow); assert.equal(search.copy.right - search.badge.right, 4);
    await screenshot(page, 'shortcut-overlay-search'); await click(page.getByRole('button', { name: '清空搜索', exact: true }));
    await page.getByRole('textbox', { name: '搜索话术、文件', exact: true }).press('Escape');
    const dock = await layoutWindow(context, 'common-dock'); assert.ok(dock); await hook(dock); views.add(dock);
    await dock.setViewportSize({ width: 330, height: 300 });
    await dock.evaluate(item => { window.__illustrationQA.searchFixture = [{ id: item.id, kind: 'phrase', file: null, sourceLabel: '共享来源', phrase: { ...item, ready: false, shortcut: 'Ctrl+Shift+Alt+1+2' } }]; }, item);
    await dock.locator('input').first().fill(title); const dockRow = dock.locator('[data-row]').first(); await dockRow.locator('.row-shortcut').waitFor({ state: 'attached' }); await dockRow.hover(); await dockRow.locator('.row-shortcut').waitFor();
    const data = await measure(dockRow); assert.equal(data.copy.right - data.badge.right, 4); assert.ok(data.badge.right <= data.status.x); assert.ok(data.badge.width <= 104);
    // 当前搜索行不展示来源标签；不能为了旧脚本假设而改变产品的信息密度。
    assert.equal(data.source, null); assert.equal(await dockRow.locator('.row-status').textContent(), '未缓存');
    assert.equal(await dockRow.locator('.row-shortcut').getAttribute('title'), 'Ctrl+Shift+Alt+1+2');
    await screenshot(dock, 'shortcut-overlay-status'); await dock.locator('input').first().fill(''); await dock.evaluate(() => { delete window.__illustrationQA.searchFixture; });
    await patchSettings({ dockSearch: false }); await page.setViewportSize({ width: 330, height: 720 });
  });
  await check('底部短语与搜索在宽窄窗口、七主题及折叠状态下边缘和显隐图标对齐', async () => {
    for (const text of ['不客气，有问题随时联系我们。', '收到，这边核实后给您回复。', '预计需要十五至二十分钟。']) await invoke('save_common_phrase', { phrase: { id: '', text, position: 0 } });
    await patchSettings({ dockCommon: true, dockSearch: true, dockCommonRows: 0 });
    const dock = await view('common-dock', '.common-dock');
    const measure = () => dock.evaluate(() => {
      const box = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
      return { common: box('.common-phrases'), search: box('.dock-search-bar'), commonEye: box('.common-dock-toggle'), searchEye: box('.dock-search-toggle'), commonIcon: box('.common-dock-toggle svg'), searchIcon: box('.dock-search-toggle svg'), commonBackground: getComputedStyle(document.querySelector('.common-phrases')).backgroundColor, searchBackground: getComputedStyle(document.querySelector('.dock-search-bar')).backgroundColor, overflow: document.querySelector('.common-dock-content').scrollWidth > innerWidth };
    });
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme }); await dock.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      for (const width of [1000, 330]) {
        await dock.setViewportSize({ width, height: 200 });
        const data = await measure();
        assert.equal(data.common.left, data.search.left); assert.equal(data.common.right, data.search.right); assert.equal(data.commonBackground, data.searchBackground);
        assert.equal(data.commonEye.left, data.searchEye.left); assert.equal(data.commonEye.width, data.searchEye.width); assert.equal(data.commonEye.height, data.searchEye.height);
        assert.equal(data.commonIcon.left, data.searchIcon.left); assert.equal(data.commonIcon.width, data.searchIcon.width);
        assert.equal(data.commonEye.top - data.common.top, data.searchEye.top - data.search.top);
        assert.equal(data.common.bottom, data.search.top); assert.equal(data.search.height, 28); assert.equal(data.overflow, false);
        if (width === 330) assert.ok(data.common.height > 28, '窄窗短语应自然换行');
        if (theme === 'default') await screenshot(dock, 'dock-aligned-' + width);
        await click(dock.getByRole('button', { name: '收起底部搜索', exact: true }));
        const collapsed = await measure(); assert.equal(collapsed.searchEye.left, data.commonEye.left); assert.equal(collapsed.search.height, data.search.height);
        assert.equal(await dock.getByRole('textbox', { name: '底部搜索话术、文件' }).count(), 0);
        await click(dock.getByRole('button', { name: '展开底部搜索', exact: true }));
        await dock.getByRole('textbox', { name: '底部搜索话术、文件' }).press('Escape');
      }
    }
    await patchSettings({ theme: 'default', dockCommonRows: 1 });
    await dock.waitForFunction(() => document.querySelector('.common-phrases').getBoundingClientRect().height === 28);
    const limited = await measure(); assert.equal(limited.common.height, limited.search.height);
    assert.ok(await dock.locator('.common-phrases').evaluate(el => el.scrollHeight > el.clientHeight), '限制一行时短语仍可滚动');
    await screenshot(dock, 'dock-aligned-single-row');
    await patchSettings({ dockCommonRows: 0, dockSearch: false });
  });
  await check('一至三位序号在10、14、18号文字和最小视口保持居中', async () => {
    const total = await page.locator('.content-list [data-row]').count();
    for (let i = total; i < 100; i++) await invoke('save_phrase', { phrase: { ...item, id: '', title: '序号与长标题显示验证' + (i + 1), segments: [{ blocks: [{ kind: 'text', text: '用于验证大字号和三位序号的单行布局。' }] }] }, afterId: null });
    await page.waitForFunction(() => document.querySelectorAll('.content-list [data-row]').length === 100);
    for (const [width, height] of [[330, 720], [300, 400]]) for (const fontSize of [10, 14, 18]) {
      await page.setViewportSize({ width, height }); await patchSettings({ fontSize, showNumbers: true });
      await page.waitForFunction(size => getComputedStyle(document.querySelector('.content-list')).fontSize === size + 'px', fontSize);
      for (const index of [0, 9, 99]) {
        const target = page.locator('.content-list [data-row]').nth(index); await within(target);
        const dimensions = await target.evaluate(el => {
          const number = el.querySelector('.row-index'), slot = el.querySelector('.row-slot');
          const rect = node => node.getBoundingClientRect(), center = node => rect(node).y + rect(node).height / 2;
          return { text: number.textContent.trim(), font: getComputedStyle(number).fontSize, centerOffset: Math.abs(center(number) - center(slot)), slotHeight: rect(slot).height, rowHeight: rect(el).height, clipped: number.scrollWidth > number.clientWidth, sendWidth: rect(el.querySelector('.row-send')).width };
        });
        assert.equal(dimensions.text, String(index + 1)); assert.equal(dimensions.font, index === 99 ? '11px' : '12px');
        assert.equal(dimensions.centerOffset, 0); assert.equal(dimensions.slotHeight, 32); assert.equal(dimensions.rowHeight, 32); assert.equal(dimensions.sendWidth, 24); assert.equal(dimensions.clipped, false);
      }
      assert.ok(await page.locator('.content-list').evaluate(el => el.scrollWidth <= el.clientWidth));
      await screenshot(page, 'number-100-' + width + '-' + fontSize);
    }
    await page.setViewportSize({ width: 330, height: 720 }); await patchSettings({ fontSize: 14 }); await row.scrollIntoViewIfNeeded();
  });
  await check('主窗短语与搜索统一悬浮，七主题宽窄窗口显隐不挤占列表且结果、历史和末行可达', async () => {
    await dismiss(page);
    const search = page.getByRole('textbox', { name: '搜索话术、文件', exact: true });
    const historyLibrary = (await invoke('get_library')).libraryId;
    for (const query of ['序号', '文件', '较长的历史关键词用于检查窄窗省略与完整提示']) await invoke('record_search_history', { libraryId: historyLibrary, query });
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme, showSearch: true, fontSize: 14 });
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      for (const [width, height] of [[330, 720], [300, 400]]) for (const showCommon of [true, false]) {
        await page.setViewportSize({ width, height }); await patchSettings({ showCommon, showSearch: true }); await search.waitFor();
        await page.waitForFunction(value => !!document.querySelector('.main-floating-tools .common-phrases') === value, showCommon);
        await page.waitForFunction(() => Number.parseFloat(getComputedStyle(document.querySelector('.list-area')).getPropertyValue('--floating-tools-height')) === document.querySelector('.main-floating-tools').offsetHeight);
        const geometry = await page.evaluate(() => {
          const list = document.querySelector('.list-area'), bar = document.querySelector('#search-bar'), tools = document.querySelector('.main-floating-tools');
          const a = list.getBoundingClientRect(), b = bar.getBoundingClientRect(), c = tools.getBoundingClientRect();
          return { height: a.height, left: b.left - a.left, right: a.right - b.right, bottom: a.bottom - b.bottom, barHeight: b.height, position: getComputedStyle(tools).position, blur: getComputedStyle(bar).backdropFilter, inputBackground: getComputedStyle(bar.querySelector('input')).backgroundColor, toolsTop: c.top };
        });
        assert.equal(geometry.position, 'absolute'); assert.equal(geometry.left, 8); assert.equal(geometry.right, 8); assert.equal(geometry.bottom, 8); assert.equal(geometry.barHeight, 36);
        assert.equal(geometry.blur, 'blur(8px)'); assert.equal(geometry.inputBackground, 'rgba(0, 0, 0, 0)');
        if (showCommon) {
          assert.ok(await page.locator('.main-floating-tools .common-phrases').evaluate(el => {
            const bar = document.querySelector('#search-bar'), a = el.getBoundingClientRect(), b = bar.getBoundingClientRect();
            return b.top - a.bottom === 6 && a.left === b.left && a.right === b.right && getComputedStyle(el).backgroundColor === getComputedStyle(bar).backgroundColor && getComputedStyle(el).backdropFilter === 'blur(8px)';
          }));
          await within(page.locator('.common-phrases .add-common'));
        }
        await page.locator('.content-list').evaluate(el => { el.scrollTop = el.scrollHeight; });
        assert.ok(await page.locator('.content-list [data-row]').last().evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('.main-floating-tools').getBoundingClientRect().top - 7), '最后一条话术应能滚动到整个悬浮区上方');
        await page.locator('.content-list').focus(); await page.keyboard.press('ArrowUp');
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        assert.ok(await page.locator('.content-list .selected').evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('.main-floating-tools').getBoundingClientRect().top), '键盘选中项不能被悬浮区遮住');
        await patchSettings({ showSearch: false }); await search.waitFor({ state: 'detached' });
        assert.equal(await page.locator('.list-area').evaluate(el => el.getBoundingClientRect().height), geometry.height);
        if (showCommon) assert.equal(await page.locator('.main-floating-tools').evaluate(el => el.parentElement.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom), 8);
        else assert.equal(await page.locator('.main-floating-tools').count(), 0);
        await patchSettings({ showSearch: true }); await search.waitFor();
        await search.focus(); await page.locator('.main-search-history').waitFor();
        await page.locator('.main-search-history').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
        assert.ok(await page.locator('.main-search-history').evaluate(el => {
          const history = el.getBoundingClientRect(), search = document.querySelector('#search-bar').getBoundingClientRect(), common = document.querySelector('.main-floating-tools .common-phrases')?.getBoundingClientRect();
          return search.top - history.bottom === 6 && (!common || history.top - common.bottom === 6);
        }));
        assert.ok(await page.locator('.main-search-history .search-history-items').evaluate(el => el.scrollWidth <= el.clientWidth));
        if (theme === 'default' && showCommon) await screenshot(page, `floating-search-history-${width}`);
        await search.fill('序号'); await page.locator('#search-results [data-row]').first().waitFor();
        await page.locator('.search-panel').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
        assert.ok(await page.locator('.search-panel').evaluate(el => el.getBoundingClientRect().height >= 128), '窄窗搜索结果应保留多行阅读空间');
        assert.ok(await page.locator('.search-panel').evaluate(el => { const r = el.getBoundingClientRect(), list = el.parentElement.getBoundingClientRect(); return r.top >= list.top && r.bottom < document.querySelector('.main-floating-tools').getBoundingClientRect().top; }));
        assert.ok(await search.evaluate(el => { const r = el.getBoundingClientRect(); return document.elementFromPoint(r.left + 5, r.top + r.height / 2) === el; }), '输入区域不能被遮罩挡住');
        await page.locator('#search-results').evaluate(el => { el.scrollTop = el.scrollHeight; });
        await within(page.locator('#search-results [data-row]').last());
        if (theme === 'default') await screenshot(page, `floating-search-results-${width}-${showCommon ? 'common' : 'alone'}`);
        await search.press('Escape'); await page.locator('.search-panel').waitFor({ state: 'detached' });
        if (theme === 'default' && showCommon) await screenshot(page, `floating-search-common-${width}`);
      }
    }
    await search.focus(); await page.locator('.main-search-history .search-history-items button').filter({ hasText: /^序号$/ }).press('Enter');
    await page.locator('#search-results [data-row]').first().waitFor(); assert.equal(await search.inputValue(), '序号');
    assert.ok(await search.evaluate(el => document.activeElement === el), '选择历史词后焦点回到输入框');
    await search.press('Escape');
    await page.emulateMedia({ reducedMotion: 'reduce' }); await search.focus();
    assert.equal(await page.locator('.main-search-history').evaluate(el => getComputedStyle(el).animationName), 'none');
    await search.press('Escape'); await page.emulateMedia({ reducedMotion: 'no-preference' });
    await patchSettings({ theme: 'default', showCommon: true });
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }));
    await page.getByRole('listbox', { name: '文件列表', exact: true }).waitFor();
    assert.ok(await search.evaluate(el => el.closest('.list-area') !== null));
    await screenshot(page, 'floating-search-files-minimum');
    await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
    await page.setViewportSize({ width: 330, height: 720 });
  });
  await check('候选1、10和12条快照的32像素行、表头与底栏不裁切，超出10条独立滚动', async () => {
    // 前一组切换过18号字；跨窗设置异步传播，先确认候选窗已恢复14号再验证32px行高。
    await candidates.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--phrase-size').trim() === '14px');
    for (const count of [1, 10, 12]) {
      const phrases = Array.from({ length: count }, (_, i) => ({ ...item, id: item.id + '-' + i, title: i % 2 ? '这是需要省略的很长的候选话术标题' : '候选' + (i + 1), segments: [{ blocks: [{ kind: 'text', text: '您好，感谢您的咨询。\n我们会尽快核实情况并回复您，感谢您的耐心等待。' }] }] }));
      // 使用当前完整快照字段；旧样本缺少 sessionId 等字段会制造与样式无关的 IPC 错误。
      // 底栏沿用20px行高、上下8px内边距及1px分隔线，实际为29px。
      await candidates.setViewportSize({ width: 370, height: 63 + 32 * Math.min(count, 10) });
      await invoke('plugin:event|emit', { event: 'shortcut-candidates', payload: { sessionId: 'illustration-display-only', layoutKey: 'style-layout', maxWidth: 370, maxHeight: 800, shortcut: 'Ctrl+1', phrases, selectedIndex: count - 1, target: { hwnd: 0, focus: 0, pid: 0 } } });
      await candidates.waitForFunction(count => document.querySelectorAll('[data-candidate]').length === count, count);
      await candidates.waitForFunction(() => [...document.querySelectorAll('.candidate-content')].every(el => el.classList.contains('candidate-crowded')));
      assert.equal(await candidates.locator('header').evaluate(el => el.getBoundingClientRect().height), 32);
      assert.equal(await candidates.locator('footer').evaluate(el => el.getBoundingClientRect().height), 29);
      assert.equal(await candidates.locator('[data-candidate]').first().evaluate(el => el.getBoundingClientRect().height), 32);
      await within(candidates.locator('[aria-selected="true"]')); await within(candidates.locator('footer'));
      if (count > 10) assert.ok(await candidates.locator('.shortcut-candidates-list').evaluate(el => el.scrollHeight > el.clientHeight));
      const geometry = await candidates.locator('[data-candidate]').evaluateAll(rows => rows.map(row => {
        const content = row.querySelector('.candidate-content'), title = row.querySelector('.candidate-label'), preview = row.querySelector('.candidate-preview');
        return { width: content.getBoundingClientRect().width, title: title.getBoundingClientRect().width, preview: preview.getBoundingClientRect().width, overflow: preview.scrollWidth > preview.clientWidth, gap: preview.getBoundingClientRect().left - title.getBoundingClientRect().right };
      }));
      for (const rect of geometry) { assert.ok(rect.title <= rect.width * .4 + 1); assert.ok(rect.preview > 0); assert.equal(rect.gap, 8); assert.ok(rect.overflow); }
      if (count > 1) assert.ok(geometry[0].preview > geometry[1].preview, '短标题应给正文留出更多空间');
      await screenshot(candidates, 'candidate-content-' + count);
    }
    await invoke('plugin:event|emit', { event: 'shortcut-candidates', payload: { sessionId: 'illustration-display-only', layoutKey: 'style-layout', maxWidth: 370, maxHeight: 800, shortcut: 'Ctrl+1', phrases: [item], selectedIndex: 0, target: { hwnd: 0, focus: 0, pid: 0 } } });
    await candidates.waitForFunction(() => document.querySelectorAll('[data-candidate]').length === 1);
  });
  await check('三个入口排序控件文字居中，窄窗口保持完整可达', async () => {
    await click(settings.getByRole('button', { name: '界面设置', exact: true }));
    for (const width of [594, 480]) {
      await settings.setViewportSize({ width, height: 520 });
      const controls = settings.locator('.setting-tab-order select'); assert.equal(await controls.count(), 3);
      for (const control of await controls.all()) {
        await within(control);
        assert.deepEqual(await control.evaluate(el => ({ align: getComputedStyle(el).textAlign, last: getComputedStyle(el).textAlignLast, height: el.getBoundingClientRect().height })), { align: 'center', last: 'center', height: 32 });
      }
      await screenshot(settings, 'category-order-centered-' + width);
    }
    const { settings: before } = await invoke('get_library');
    const first = settings.getByRole('combobox', { name: '内容入口第1位', exact: true });
    const value = await first.inputValue() === 'file' ? 'personal' : 'file';
    await first.selectOption(value);
    await page.waitForFunction(tab => document.querySelector('.main-scope-tabs').firstElementChild.dataset.mainTab === tab, value);
    assert.equal((await invoke('get_library')).settings.mainTabOrder[0], value);
    await invoke('save_settings', { settings: before });
  });
  await check('永久删除确认与候选读取错误使用红色，悬停仍保持危险操作配色', async () => {
    await click(recycle.locator('.recycle-list [role="option"]').first()); await recycle.getByRole('button', { name: '永久删除', exact: true }).waitFor();
    // 上一组保存设置会异步刷新回收站；用可操作性等待，避免检查启用后又在刷新中调用无效的DOM click。
    await recycle.getByRole('button', { name: '永久删除', exact: true }).click();
    const danger = recycle.getByRole('dialog', { name: '永久删除', exact: true }), primary = danger.getByRole('button', { name: '确定', exact: true });
    assert.equal(await primary.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(184, 67, 67)'); assert.equal(await primary.evaluate(el => getComputedStyle(el).color), 'rgb(255, 255, 255)');
    await primary.hover(); assert.ok(await primary.evaluate(el => { const rgb = getComputedStyle(el).backgroundColor.match(/[\d.]+/g).map(Number); return rgb[0] > rgb[1] && rgb[0] > rgb[2]; }));
    await screenshot(recycle, 'theme-default-danger'); await recycle.keyboard.press('Escape'); await danger.waitFor({ state: 'detached' });
    // 显示快照没有原生待选状态，实际只读选择命令应返回错误，不触发发送。
    assert.equal(await invoke('get_shortcut_candidates'), null); await click(candidates.locator('[data-candidate]').first()); await candidates.locator('.candidate-error').waitFor();
    assert.equal(await candidates.locator('footer').evaluate(el => getComputedStyle(el).color), 'rgb(184, 67, 67)'); await screenshot(candidates, 'theme-default-candidate-error');
    await invoke('plugin:event|emit', { event: 'shortcut-candidates', payload: { sessionId: 'illustration-display-only', layoutKey: 'style-layout', maxWidth: 370, maxHeight: 800, shortcut: 'Ctrl+1', phrases: [item], selectedIndex: 0, target: { hwnd: 0, focus: 0, pid: 0 } } }); await candidates.locator('.candidate-error').waitFor({ state: 'detached' });
  });
  await check('主题默认正文、标题、提示与七种主题实心按钮白字对比度达到4.5比1', async () => {
    const palette = await page.evaluate(() => { const probe = document.createElement('span'); document.body.append(probe); const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const ctx = canvas.getContext('2d'); const palette = Object.fromEntries(['surface', 'panel', 'text', 'muted', 'title', 'accent', 'selection', 'hover'].map(key => { probe.style.color = 'var(--theme-' + key + ')'; ctx.fillStyle = getComputedStyle(probe).color; ctx.fillRect(0, 0, 1, 1); return [key, '#' + [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => v.toString(16).padStart(2, '0')).join('')]; })); probe.remove(); return palette; });
    const luminance = hex => { const digits = hex.slice(1); const normalized = digits.length === 3 ? [...digits].map(c => c + c).join('') : digits; const values = [0, 2, 4].map(i => parseInt(normalized.slice(i, i + 2), 16) / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return values[0] * .2126 + values[1] * .7152 + values[2] * .0722; };
    for (const [foreground, background] of [[palette.text, palette.surface], [palette.muted, palette.panel], [palette.muted, palette.selection], [palette.title, palette.hover], [palette.title, palette.selection], ...['#49657d', '#3e7256', '#30697e', '#45515b', '#965672', '#686294', '#9b5f30'].map(color => ['#ffffff', color])]) {
      const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
      assert.ok((light + .05) / (dark + .05) >= 4.5, `${foreground} / ${background} 对比度不足`);
    }
    for (const target of [page, preview, candidates]) assert.ok(await target.locator('section').first().evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await dismiss(page); await screenshot(page, 'theme-default-main');
    await preview.setViewportSize({ width: 300, height: 180 }); await screenshot(preview, 'theme-default-preview');
    await candidates.setViewportSize({ width: 370, height: 95 }); await screenshot(candidates, 'theme-default-candidates');
    await settings.setViewportSize({ width: 594, height: 620 }); await click(settings.getByRole('button', { name: '界面设置', exact: true })); await settings.locator('.settings-content').evaluate(el => { el.scrollTop = 0; }); await screenshot(settings, 'theme-default-settings');
  });
  const sizePreview = async (text, maxHeight, title = '自适应预览', { fontSize = 14, theme = 'default', shortcut = item.shortcut } = {}) => {
    await preview.setViewportSize({ width: 300, height: 180 });
    await preview.evaluate(() => window.__illustrationQA.previewSizes = []);
    await invoke('plugin:event|emit', { event: 'phrase-preview', payload: { phrase: { ...item, title, shortcut, segments: [{ blocks: [{ kind: 'text', text }] }] }, fontSize, titleColor: '#ff5100', theme, maxHeight } });
    await preview.waitForFunction(({ text, theme, fontSize }) => document.querySelector('.phrase-preview-content')?.textContent === text && document.documentElement.dataset.theme === theme && getComputedStyle(document.querySelector('.phrase-preview-content')).fontSize === `${fontSize}px` && window.__illustrationQA.previewSizes.length > 0, { text, theme, fontSize });
    // 显示快照不建立原生鼠标会话，以实际测量请求调整视口并检查正文可见范围。
    for (let i = 0; i < 3; i++) {
      const height = await preview.evaluate(() => window.__illustrationQA.previewSizes.at(-1));
      await preview.setViewportSize({ width: 300, height: Math.ceil(height) }); await delay(80);
    }
    return preview.evaluate(() => ({ height: innerHeight, scrolls: document.querySelector('.phrase-preview-body').scrollHeight > document.querySelector('.phrase-preview-body').clientHeight }));
  };
  await check('预览短文贴合、长文可超过480像素、受剩余高度限制且标题换行重测', async () => {
    const short = await sizePreview('简短回复', 800); assert.ok(short.height < 100); assert.equal(short.scrolls, false); await screenshot(preview, 'preview-adaptive-short');
    const medium = await sizePreview(Array.from({ length: 24 }, (_, i) => `第${i + 1}行：排查步骤`).join('\n'), 800); assert.ok(medium.height > 480 && medium.height < 800); assert.equal(medium.scrolls, false); await screenshot(preview, 'preview-adaptive-tall');
    const longText = Array.from({ length: 60 }, (_, i) => `第${i + 1}行：排查步骤`).join('\n');
    const limited = await sizePreview(longText, 310); assert.equal(limited.height, 310); assert.equal(limited.scrolls, true); await screenshot(preview, 'preview-adaptive-limited');
    const wrapped = await sizePreview('简短回复', 800, '较长标题需要换行并计入预览高度'.repeat(4)); assert.ok(wrapped.height > short.height); assert.equal(wrapped.scrolls, false);
  });
  await check('无标题预览在七种主题与10／14／18号字下正文不重复、快捷键靠右且高度贴合', async () => {
    const text = '预计需要15-30分钟。\n有进展我会给您留言。';
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      for (const fontSize of [10, 14, 18]) {
        const untitled = await sizePreview(text, 800, '', { theme, fontSize, shortcut: '' });
        assert.equal(await preview.locator('header').count(), 0);
        assert.equal(await preview.locator('.phrase-preview-window').textContent(), text);
        assert.equal(untitled.scrolls, false);
        assert.ok(await preview.locator('.phrase-preview-body').evaluate(el => Math.abs(el.clientHeight - el.firstElementChild.getBoundingClientRect().height) <= 1), '无标题短文不保留空白标题高度');
        assert.ok(await preview.locator('.phrase-preview-window').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        if (theme === 'default' && fontSize === 14) await screenshot(preview, 'preview-untitled');
        const tagged = await sizePreview(text, 800, ' \t\n', { theme, fontSize, shortcut: 'Y+C' });
        assert.equal(await preview.locator('header strong').count(), 0);
        assert.equal(await preview.locator('header .row-shortcut').textContent(), 'Y,C');
        assert.equal(tagged.scrolls, false); assert.ok(tagged.height > untitled.height);
        assert.ok(await preview.locator('header').evaluate(el => Math.abs(el.getBoundingClientRect().right - parseFloat(getComputedStyle(el).paddingRight) - el.querySelector('.row-shortcut').getBoundingClientRect().right) <= 1), '仅有快捷键时靠右显示');
        if (theme === 'default' && fontSize === 14) await screenshot(preview, 'preview-untitled-shortcut');
      }
    }
    const longText = Array.from({ length: 60 }, (_, i) => `第${i + 1}行：排查步骤`).join('\n');
    const limited = await sizePreview(longText, 310, '', { shortcut: '' });
    assert.equal(limited.height, 310); assert.equal(limited.scrolls, true);
    await preview.locator('.phrase-preview-body').evaluate(el => { el.scrollTop = el.scrollHeight; });
    assert.ok(await preview.locator('.phrase-preview-body').evaluate(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
    await screenshot(preview, 'preview-untitled-long-end');
    await sizePreview('简短回复', 800);
    assert.equal(await preview.locator('header strong').textContent(), '自适应预览');
    assert.equal(await preview.locator('.phrase-preview-body').evaluate(el => el.scrollTop), 0);
  });
  await check('四个按钮保存期间只有当前按钮变淡，其他按钮可继续操作', async () => {
    await patchSettings({ dock: false, pinned: false, showCommon: true, showSearch: true });
    const pin = page.getByRole('button', { name: '置顶', exact: true });
    await page.evaluate(() => {
      const original = window.fetch.bind(window); window.__illustrationQA.holdSave = true;
      window.fetch = async (input, init) => {
        if (window.__illustrationQA.holdSave && new URL(typeof input === 'string' ? input : input.url).pathname.endsWith('/patch_settings')) {
          window.__illustrationQA.holdSave = false;
          await new Promise(resolve => window.__illustrationQA.releaseSave = resolve);
        }
        return original(input, init);
      };
    });
    const selectors = ['.titlebar-actions button[aria-label="吸附"]', '.main-footer button[aria-label="显示选项"]'];
    const before = await Promise.all(selectors.map(selector => styles(page, selector)));
    await click(pin); await page.waitForFunction(() => window.__illustrationQA.releaseSave);
    assert.equal(await pin.isDisabled(), true);
    for (let i = 0; i < selectors.length; i++) { assert.equal(await page.locator(selectors[i]).isEnabled(), true); assert.deepEqual(await styles(page, selectors[i]), before[i]); assert.equal(await page.locator(selectors[i]).evaluate(el => getComputedStyle(el).opacity), '1'); }
    await click(page.getByRole('button', { name: '显示选项' }));
    await click(page.getByRole('menuitemcheckbox', { name: '常用短语' }));
    await page.evaluate(() => window.__illustrationQA.releaseSave());
    await page.waitForFunction(() => document.querySelector('.titlebar-actions button[aria-label="置顶"]').getAttribute('aria-pressed') === 'true' && document.querySelector('.context-menu [role="menuitemcheckbox"]')?.getAttribute('aria-checked') === 'false');
    const saved = await invoke('get_library'); assert.equal(saved.settings.pinned, true); assert.equal(saved.settings.showCommon, false);
    await patchSettings({ pinned: false, showCommon: true });
  });
  await check('全部独立窗口继承主题，七色实时覆盖标题栏、来源栏及辅助表面', async () => {
    await patchSettings({ theme: 'pink' });
    const routes = [['editor', 480, 480], ['file-editor', 450, 230], ['settings', 480, 480], ['user-management', 480, 440], ['team-management', 560, 440], ['company-files', 760, 480], ['usage-guide', 620, 440], ['common-editor', 360, 160], ['common-sort', 380, 350], ['category-sort', 380, 350], ['file-sort', 380, 350], ['recycle-bin', 640, 400], ['delete-confirm', 384, 256]];
    const windows = [];
    for (const [route, width, height] of routes) {
      await releaseStandby(context, route);
      let target = context.pages().find(p => !p.isClosed() && p.url().includes('#' + route));
      if (!target) {
        const query = new URLSearchParams({ libraryId: initial.libraryId, categoryId: phraseRoot });
        await invoke('plugin:webview|create_webview_window', { options: { label: route, url: `index.html#${route}?${query}`, title: route, width, height, decorations: false, visible: false, focus: false, skipTaskbar: true } });
        target = await view(route, '.standard-titlebar');
      }
      await target.setViewportSize({ width, height }); await hook(target); views.add(target); windows.push([route, target]);
      const geometry = await target.locator('.client-window').evaluate(el => { const r = el.getBoundingClientRect(); return { width: r.width, height: r.height, x: r.x, y: r.y, viewportWidth: innerWidth, viewportHeight: innerHeight }; });
      assert.deepEqual([geometry.x, geometry.y, geometry.width, geometry.height], [0, 0, geometry.viewportWidth, geometry.viewportHeight], route + '必须跟随客户区，不能被旧固定尺寸覆盖');
      const nativeButtons = await target.locator('button').evaluateAll(buttons => buttons.filter(b => !b.classList.contains('ui-button')).map(b => b.getAttribute('aria-label') || b.textContent));
      assert.deepEqual(nativeButtons, [], route + '存在未迁移的按钮');
      await target.waitForFunction(() => document.documentElement.dataset.theme === 'pink');
      assert.equal((await styles(target, '.standard-titlebar')).background, 'rgb(150, 86, 114)');
    }
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme }); await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      const accent = (await styles(page, '.main-titlebar')).background;
      await click(page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }));
      assert.equal((await styles(page, '.scope-bar')).background, 'rgb(255, 255, 255)');
      assert.equal((await styles(page, '.scope-name.active')).background, (await styles(page, '.category-tabs .active')).background);
      assert.equal((await styles(page, '.scope-name.active')).color, accent);
      for (const [route, target] of windows) {
        await target.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
        assert.equal((await styles(target, '.standard-titlebar')).background, accent, route);
        assert.equal((await styles(target, '.standard-titlebar')).color, 'rgb(255, 255, 255)', route);
        assert.equal((await styles(target, '.standard-titlebar button')).color, 'rgb(255, 255, 255)', route);
        assert.ok(await target.locator('.client-window').evaluate(el => el.scrollWidth <= el.clientWidth + 1), route);
        if (theme === 'default' || theme === 'pink') await screenshot(target, `all-windows-${theme}-${route}`);
      }
      await candidates.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      assert.equal((await styles(candidates, 'header')).background, accent);
      await preview.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      assert.notEqual((await styles(preview, 'header')).background, 'rgb(255, 255, 255)');
    }
    await patchSettings({ theme: 'default' }); await page.waitForFunction(() => document.documentElement.dataset.theme === 'default');
    await screenshot(page, 'all-windows-default-main');
  });
  await check('最小化悬浮条与独立短语菜单保留专用几何，七种主题共用按钮与焦点材料', async () => {
    const compact = [];
    for (const [route, selector, width, height] of [['minimized-float', '.minimized-float', 80, 36], ['common-menu', '.common-menu-window', 176, 130]]) {
      if (!context.pages().some(p => !p.isClosed() && p.url().includes('#' + route))) await invoke('plugin:webview|create_webview_window', { options: { label: route, url: 'index.html#' + route, title: route, width, height, decorations: false, visible: false, focus: false, skipTaskbar: true } });
      const target = await view(route, selector); await target.setViewportSize({ width, height }); compact.push([route, target]);
    }
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await patchSettings({ theme });
      await invoke('plugin:event|emit', { event: 'common-menu', payload: { requestId: 'style-display-only', libraryId: initial.libraryId, phraseId: 'display-only', canSort: true, theme } });
      for (const [route, target] of compact) {
        await target.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
        const buttons = await target.locator('button').evaluateAll(elements => elements.map(el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return { shared: el.classList.contains('ui-button'), height: r.height, outline: s.outlineStyle }; }));
        assert.ok(buttons.length && buttons.every(b => b.shared && b.outline === 'none'));
        if (route === 'common-menu') { assert.equal((await styles(target, '.common-menu-window')).radius, '0px'); assert.ok(buttons.every(b => b.height === 32)); }
        else assert.deepEqual(await target.locator('.minimized-float').evaluate(el => ({ width: el.clientWidth, height: el.clientHeight })), { width: 80, height: 36 });
        if (theme === 'default' || theme === 'pink') await screenshot(target, 'compact-' + theme + '-' + route);
      }
    }
    await patchSettings({ theme: 'default' });
  });
  await check('整库删除核对分类范围，按一级分类回收，空分类可恢复且永久删除后界面归空', async () => {
    const root = await invoke('save_category', { category: { id: '', name: '空一级分类验证', kind: 'phrase', parentId: null, position: 0, background: '' } });
    await invoke('save_category', { category: { id: '', name: '空二级分组验证', kind: 'phrase', parentId: root, position: 0, background: '' } });
    await click(settings.getByRole('button', { name: '数据管理', exact: true }));
    const remove = settings.getByRole('button', { name: '删除个人话术', exact: true });
    const submit = async () => { await settings.locator('dialog form').evaluate(el => el.requestSubmit()); };
    await click(remove); await click(settings.getByRole('button', { name: '取消', exact: true }));
    await click(remove);
    await invoke('save_category', { category: { id: '', name: '确认期间新增的空分类', kind: 'phrase', parentId: null, position: 0, background: '' } });
    await submit(); await settings.getByText('分类列表已变化，请关闭确认窗口后重新操作。', { exact: false }).waitFor();
    await click(settings.getByRole('button', { name: '取消', exact: true }));
    const before = await invoke('get_library'), oldRecords = await invoke('get_recycle_bin');
    const roots = before.categories.filter(c => c.kind === 'phrase' && !c.parentId);
    const normalize = rows => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    await click(remove); await settings.getByRole('checkbox', { name: '话术和分类移入回收站（可以还原）' }).waitFor();
    await screenshot(settings, 'delete-personal-with-categories'); await submit(); await settings.locator('dialog').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.querySelector('.empty-state')?.textContent.includes('还没有一级分类'));
    const cleared = await invoke('get_library'); assert.equal(cleared.phrases.length, 0); assert.equal(cleared.categories.filter(c => c.kind === 'phrase').length, 0);
    for (const key of ['files', 'commonPhrases']) assert.deepEqual(cleared[key], before[key]);
    const records = (await invoke('get_recycle_bin')).filter(r => !oldRecords.some(old => old.id === r.id));
    assert.equal(records.length, roots.length); assert.ok(records.every(r => r.kind === 'primary-category'));
    await invoke('restore_recycled', { ids: records.map(r => r.id).reverse(), withoutShortcuts: false, libraryId: before.libraryId });
    const restored = await invoke('get_library');
    assert.deepEqual(normalize(restored.phrases), normalize(before.phrases)); assert.deepEqual(normalize(restored.categories), normalize(before.categories));
    await remove.waitFor(); await click(remove); await settings.getByRole('checkbox', { name: '话术和分类移入回收站（可以还原）' }).uncheck();
    await submit(); await settings.locator('dialog').waitFor({ state: 'detached' });
    assert.deepEqual(await invoke('get_recycle_bin'), oldRecords);
    await page.getByText('还没有一级分类', { exact: true }).waitFor(); await screenshot(page, 'deleted-personal-empty');
    const empty = await invoke('save_category', { category: { id: '', name: '仅有空分类', kind: 'phrase', parentId: null, position: 0, background: '' } });
    await settings.waitForFunction(() => !document.querySelector('.cache-settings .ui-button--danger').disabled);
    await click(remove); await settings.getByText('将删除全部 0 条个人话术，请谨慎操作。', { exact: true }).waitFor(); await submit(); await settings.locator('dialog').waitFor({ state: 'detached' });
    const emptyRecord = (await invoke('get_recycle_bin')).find(r => !oldRecords.some(old => old.id === r.id)); assert.equal(emptyRecord.phraseCount, 0);
    await invoke('restore_recycled', { ids: [emptyRecord.id], withoutShortcuts: false, libraryId: before.libraryId });
    assert.ok((await invoke('get_library')).categories.some(c => c.id === empty));
  });
  }
  const settingsOnly = process.argv.includes('--settings-only');
  const report = { date: new Date().toISOString(), scope: settingsOnly ? 'settings-and-shared-controls' : 'illustrations-and-theme', checks: results.length, results, limits: ['真实WebView2与SQLite使用隔离数据，窗口保持隐藏；较小尺寸通过CDP视口验证', settingsOnly ? '设置全部11栏目检查系统与七主题及两种视口，账号和长路径使用显示夹具；原生快捷键另由隔离桌面专项记录，不代替实体键盘、真实应用、系统DPI、多显示器或安装验收' : '七种主题逐一检查六处界面并保存截图；预览与候选种入显示快照，未重验实体快捷键、真实发送、系统DPI、多显示器和安装流程'] };
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify({ evidence, checks: results.length }, null, 2));
} catch (error) {
  for (const target of views) if (!target.isClosed()) await target.screenshot({ path: path.join(evidence, 'failure-' + (target.url().split('#')[1]?.split('?')[0] || 'main') + '.png') }).catch(() => {});
  await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify({ results, error: String(error), stack: error.stack }, null, 2)); throw error;
} finally {
  if (page && !page.isClosed()) await invoke('window_action', { action: 'exit' }).catch(() => {});
  if (browser) await browser.close().catch(() => {});
  for (let i = 0; i < 25 && app.exitCode === null; i++) await delay(40);
  if (app.exitCode === null) app.kill();
}
