import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

// 真实 WebView2、Rust IPC 与隔离 Hub；不触碰用户安装、聊天目标或系统剪贴板。
const repo = process.cwd(), evidence = path.join(repo, '.build', `cloud-commands-${Date.now()}`);
if (!process.env.SHANYU_TEAM_SERVER_EXE) throw new Error('请设置 SHANYU_TEAM_SERVER_EXE。');
await fs.mkdir(evidence, { recursive: true });
const executable = path.join(evidence, 'quickphrase-hub.exe'); await fs.copyFile(process.env.SHANYU_TEAM_SERVER_EXE, executable);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function port() { const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value; }
async function until(work) { const end = Date.now() + 25000; while (Date.now() < end) { try { const result = await work(); if (result) return result; } catch {} await delay(80); } throw new Error('等待闪云中心联调超时。'); }
const checks = [], check = async (name, work) => { await work(); checks.push(name); console.log('通过：' + name); };
const initial = randomUUID(), password = randomUUID(), workerPassword = randomUUID();
const base = `http://127.0.0.1:${await port()}`;
const server = spawn(executable, [], { windowsHide: true, stdio: 'ignore', env: { ...process.env, QUICKPHRASE_DATA_DIR: path.join(evidence, 'server'), QUICKPHRASE_LISTEN: new URL(base).host, QUICKPHRASE_ADMIN_USERNAME: 'qa-admin', QUICKPHRASE_ADMIN_PASSWORD: initial } });
let offline = false, holdDetail = false, releaseDetail, held = false, holdUpload = false, uploadHeld = false, releaseUpload, token, worker, app, browser, page, cloud, epoch;
let legacyWorkspace = false, keywordRequests = 0, rejectBatch = false;
const batches = [];
const proxy = http.createServer((req, res) => {
  if (/workspace\/search/.test(req.url) || new URL(req.url,base).searchParams.get('q')) keywordRequests++;
  if (legacyWorkspace && req.url.startsWith('/api/workspace')) { res.writeHead(404); res.end(); return; }
  if (req.url.endsWith('/batch')) {
    const chunks = [];
    req.on('data',chunk => chunks.push(chunk));
    req.on('end',() => batches.push(JSON.parse(Buffer.concat(chunks)).ids));
    if (rejectBatch) { res.writeHead(503); res.end(); return; }
  }
  if (offline) { res.writeHead(503); res.end(); return; }
  if (holdUpload && req.method === 'PUT' && /\/api\/company\/files\/[^/]+\/content/.test(req.url)) {
    holdUpload = false; const chunks = []; req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => { uploadHeld = true; releaseUpload = () => {
      uploadHeld = false; const upstream = http.request(base + req.url, { method: req.method, headers: { ...req.headers, host: new URL(base).host } }, response => { if (!res.destroyed) { res.writeHead(response.statusCode, response.headers); response.pipe(res); } else response.resume(); });
      upstream.on('error', () => res.destroy()); upstream.end(Buffer.concat(chunks));
    }; }); return;
  }
  const hold = holdDetail && req.method === 'GET' && /^\/api\/cloud\/commands\/[^/?]+/.test(req.url);
  if (hold) holdDetail = false;
  const upstream = http.request(base + req.url, { method: req.method, headers: { ...req.headers, host: new URL(base).host } }, response => {
    if (!hold) { res.writeHead(response.statusCode, response.headers); response.pipe(res); return; }
    const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => { held = true; releaseDetail = () => { held = false; if (!res.destroyed) { res.writeHead(response.statusCode, response.headers); res.end(Buffer.concat(chunks)); } }; });
  });
  upstream.on('error', () => { if (!res.destroyed) { res.writeHead(503); res.end(); } }); req.pipe(upstream);
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const clientBase = `http://127.0.0.1:${proxy.address().port}`;
async function api(method, route, data, headers = {}) {
  const response = await fetch(`${base}/api/${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  assert.ok(response.ok, `接口拒绝请求：${response.status}`); return response.json();
}
const invoke = (command, args = {}, view = page) => view.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
async function login(username, secret) { const status = await invoke('team_login', { server: clientBase, username, password: secret }); epoch = status.sessionEpoch; return status; }
async function resize(width, height) {
  const scale = await cloud.evaluate(() => devicePixelRatio), outer = await invoke('plugin:window|outer_size', { label: 'company-files' }), inner = await invoke('plugin:window|inner_size', { label: 'company-files' });
  const driver = spawn('powershell.exe', ['-NoProfile', '-File', 'tests/native-driver.ps1', '-Action', 'move', '-ProcessId', String(app.pid), '-Title', '闪云隔离验收:company-files', '-X', '-20000', '-Y', '-20000', '-Width', String(Math.round(width * scale) + outer.width - inner.width), '-Height', String(Math.round(height * scale) + outer.height - inner.height)], { cwd: repo, windowsHide: true, stdio: 'ignore' });
  assert.equal(await new Promise(resolve => driver.once('exit', resolve)), 0);
  await until(() => cloud.evaluate(({ width, height }) => innerWidth === width && innerHeight === height, { width, height }));
}
const query = { q: '', category: null, recycled: false, offset: 0, limit: 10 };
let command;
async function startClient() {
  const debug = await port();
  app = spawn(path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, SHANYU_TEST_DATA_DIR: path.join(evidence, 'client'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debug}` } });
  browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${debug}`)); page = await until(() => browser.contexts()[0].pages().find(p => !new URL(p.url()).hash));
  await page.locator('.main-window').waitFor();
  if (!offline) await login('qa-admin', password);
  await invoke('plugin:webview|create_webview_window', { options: { label: 'company-files', url: 'index.html#company-files', title: '闪云隔离验收:company-files', width: 1000, height: 650, x: -20000, y: -20000, focus: false, skipTaskbar: true, decorations: false } });
  cloud = await until(() => browser.contexts()[0].pages().find(p => p.url().includes('#company-files')));
  await cloud.getByText('闪云中心', { exact: true }).waitFor();
}
const body = '  curl -fsSL "https://example.test/install?x=1&y=2" | sh \\\n  --path="$HOME"\n';
try {
  await until(() => fetch(`${base}/health`).then(r => r.ok));
  token = (await api('POST', 'login', { username: 'qa-admin', password: initial })).token;
  await api('PUT', 'password', { currentPassword: initial, password });
  worker = await api('POST', 'users', { username: 'qa-worker', password: workerPassword });
  const adminToken = token; token = (await api('POST', 'login', { username: 'qa-worker', password: workerPassword })).token;
  await api('PUT', 'password', { currentPassword: workerPassword, password: workerPassword + '-changed' }); token = adminToken;
  await startClient();
  const release = command => cloud.evaluate(command => {
    const qa = window.__cloudLoadingQA;
    qa.hold.delete(command);
    qa.pending[command]?.forEach(resolve => resolve());
    delete qa.pending[command];
  }, command);
  await check('目录骨架按需显示，切换模块卸载占位，减少动态效果时静止，搜索结束显示真实空态', async () => {
    // 只延迟隔离客户端的真实 IPC 回执，返回内容仍由 Rust 和隔离 Hub 生成。
    await cloud.addInitScript(() => {
      const original = window.fetch.bind(window);
      const qa = window.__cloudLoadingQA = { hold: new Set(['get_company_files', 'get_cloud_commands']), pending: {} };
      window.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.url), command = url.hostname === 'ipc.localhost' ? decodeURIComponent(url.pathname.slice(1)) : '';
        const held = qa.hold.has(command), response = await original(input, init);
        if (held && qa.hold.has(command)) await new Promise(resolve => { (qa.pending[command] ??= []).push(resolve); });
        return response;
      };
    });
    await cloud.reload(); await cloud.getByText('闪云中心', { exact: true }).waitFor();
    await until(() => cloud.evaluate(() => window.__cloudLoadingQA.pending.get_company_files?.length));
    assert.equal(await cloud.evaluate(() => window.__cloudLoadingQA.pending.get_cloud_commands?.length || 0), 0);
    const files = cloud.locator('#cloud-files-panel .skeleton-files');
    const commands = cloud.locator('#cloud-commands-panel .skeleton-records');
    const animation = locator => locator.evaluate(el => getComputedStyle(el).animationName);
    await files.waitFor();
    assert.equal(await cloud.getByRole('status').textContent(), '正在读取文件目录…');
    await until(async () => await animation(files) === 'skeleton-pulse');
    for (const theme of ['default','green','blue','black','pink','lavender','orange']) {
      await cloud.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      assert.ok(await files.evaluate(el => el.clientWidth > 0 && el.scrollWidth === el.clientWidth && el.firstElementChild.clientHeight > 0));
      assert.equal(await commands.count(), 0);
    }
    await cloud.evaluate(() => { document.documentElement.dataset.theme = 'default'; });
    await cloud.screenshot({ path: path.join(evidence, 'files-initial-loading.png') });
    await cloud.getByRole('tab', { name: '云命令', exact: true }).click();
    await commands.waitFor();
    assert.equal(await files.count(), 0);
    assert.equal(await cloud.getByRole('status').textContent(), '正在加载命令…');
    await until(async () => await animation(commands) === 'skeleton-pulse');
    await cloud.emulateMedia({ reducedMotion: 'reduce' });
    await until(async () => await animation(commands) === 'none');
    await cloud.screenshot({ path: path.join(evidence, 'commands-initial-loading-reduced.png') });
    await cloud.emulateMedia({ reducedMotion: 'no-preference' });
    await until(async () => await animation(commands) === 'skeleton-pulse');
    await release('get_cloud_commands');
    await cloud.getByText('暂无云命令', { exact: true }).waitFor();
    assert.equal(await commands.count(), 0);
    await release('get_company_files'); await cloud.getByRole('tab', { name: '云文件', exact: true }).click(); await cloud.getByText('暂无云文件', { exact: true }).waitFor();
    for (const [module, command, search] of [['files', 'get_company_files', '搜索云文件'], ['commands', 'get_cloud_commands', '搜索云命令']]) {
      await cloud.getByRole('tab', { name: module === 'files' ? '云文件' : '云命令', exact: true }).click();
      await cloud.evaluate(command => window.__cloudLoadingQA.hold.add(command), command);
      await cloud.getByRole('textbox', { name: search, exact: true }).fill('加载状态验收');
      await until(() => cloud.evaluate(command => window.__cloudLoadingQA.pending[command]?.length, command));
      await (module === 'files' ? files : commands).waitFor();
      await release(command);
      await cloud.getByText(module === 'files' ? '没有匹配的文件' : '没有匹配的命令', { exact: true }).waitFor();
      await cloud.getByRole('textbox', { name: search, exact: true }).fill('');
    }
    await cloud.getByRole('tab', { name: '云文件', exact: true }).click();
  });
  await cloud.evaluate(() => {
    const original = window.fetch.bind(window); window.__cloudCloseQA = { confirmations: [], cancelNext: false };
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url), qa = window.__cloudCloseQA;
      if (url.hostname === 'ipc.localhost' && decodeURIComponent(url.pathname.slice(1)) === 'plugin:dialog|message') {
        const args = JSON.parse(init.body);
        if (args.message === '放弃未保存的修改？') { qa.confirmations.push(args.message); const cancel = qa.cancelNext; qa.cancelNext = false; return new Response(JSON.stringify(args.buttons.OkCancelCustom[cancel ? 1 : 0]), { headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' } }); }
      }
      return original(input, init);
    };
  });
  await check('真实窗口默认云文件，命令表单通过Rust保存原始正文', async () => {
    assert.equal(await cloud.getByRole('tab', { name: '云文件', exact: true }).getAttribute('aria-selected'), 'true');
    await cloud.getByRole('tab', { name: '云命令', exact: true }).click(); await cloud.getByRole('button', { name: '新建命令', exact: true }).click();
    await cloud.getByRole('textbox', { name: '名称', exact: true }).fill('Linux工具安装'); await cloud.getByLabel('分类', { exact: true }).fill('Linux');
    await cloud.getByRole('textbox', { name: '说明', exact: true }).fill('核对来源与参数\n仅文本示例，不执行'); await cloud.getByRole('textbox', { name: '命令正文', exact: true }).fill(body);
    await cloud.evaluate(() => { window.__cloudLoadingQA.hold.add('get_cloud_command'); });
    await cloud.getByRole('button', { name: '保存命令', exact: true }).click(); await until(async () => await cloud.getByRole('dialog').count() === 0);
    command = (await api('GET', 'cloud/commands')).commands[0]; assert.equal((await api('GET', `cloud/commands/${command.id}`)).body, body);
    await cloud.locator('.command-detail .skeleton-detail').waitFor();
    assert.equal(await cloud.locator('.command-list-row strong').textContent(), 'Linux工具安装');
    assert.equal(await cloud.getByRole('button', { name: '复制命令' }).count(), 0);
    await release('get_cloud_command');
    await until(async () => await cloud.locator('.command-code code').textContent() === body);
  });
  await check('说明支持拖选和快捷键复制选区，详情只保留原有正文复制按钮', async () => {
    const description = cloud.locator('.command-description');
    assert.equal(await description.evaluate(el => getComputedStyle(el).userSelect), 'text');
    assert.equal(await cloud.getByRole('button', { name: '复制说明' }).count(), 0);
    const bounds = await description.evaluate(el => {
      // 只检查浏览器触发的复制事件和选区，避免覆盖系统剪贴板。
      document.addEventListener('copy', event => {
        event.preventDefault();
        window.__cloudLoadingQA.selection = getSelection().toString();
      }, { once: true });
      const range = document.createRange();
      range.setStart(el.firstChild, 2); range.setEnd(el.firstChild, 7);
      const rect = range.getBoundingClientRect();
      return { x: rect.left, end: rect.right, y: rect.top + rect.height / 2 };
    });
    await cloud.mouse.move(bounds.x + 1, bounds.y);
    await cloud.mouse.down();
    await cloud.mouse.move(bounds.end - 1, bounds.y, { steps: 8 });
    await cloud.mouse.up();
    await cloud.keyboard.press('Control+c');
    assert.equal(await cloud.evaluate(() => window.__cloudLoadingQA.selection), '来源与参数');
  });
  await check('云命令弹窗×、取消、Esc和原生关闭共用草稿保护，七主题标题关闭入口完整可见', async () => {
    const trigger = cloud.getByRole('button', { name: '编辑', exact: true }); await trigger.focus(); await trigger.click();
    const modal = cloud.getByRole('dialog'), name = modal.getByRole('textbox', { name: '名称', exact: true }); await name.fill('应保留的草稿');
    for (const [index, action] of ['关闭弹窗', '取消', 'Escape', 'native'].entries()) {
      await cloud.evaluate(() => window.__cloudCloseQA.cancelNext = true);
      if (action === 'Escape') await name.press('Escape');
      else if (action === 'native') await invoke('plugin:window|close', { label: 'company-files' }, cloud);
      else await modal.getByRole('button', { name: action, exact: true }).click();
      await cloud.waitForFunction(count => window.__cloudCloseQA.confirmations.length === count, index + 1);
      assert.equal(cloud.isClosed(), false); assert.equal(await name.inputValue(), '应保留的草稿');
    }
    for (const theme of ['default','green','blue','black','pink','lavender','orange']) {
      await cloud.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const bounds = await modal.boundingBox(), close = await modal.getByRole('button', { name: '关闭弹窗', exact: true }).boundingBox();
      assert.equal(close.width, 32); assert.equal(close.height, 32); assert.ok(close.x >= bounds.x && close.x + close.width <= bounds.x + bounds.width);
      if (theme === 'default') await cloud.screenshot({ path: path.join(evidence, 'commands-dialog-close.png') });
    }
    await cloud.evaluate(() => document.documentElement.dataset.theme = 'default');
    await modal.getByRole('button', { name: '关闭弹窗', exact: true }).click(); await modal.waitFor({ state: 'detached' }); assert.ok(await trigger.evaluate(el => document.activeElement === el));
  });
  await check('闪云真实控件复用统一材料，七种主题焦点可见且不增加外框或改变尺寸', async () => {
    const cdp = await browser.contexts()[0].newCDPSession(cloud);
    await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument');
    const read = selector => cloud.locator(selector).first().evaluate(el => { const s = getComputedStyle(el), r = el.getBoundingClientRect(); return { width: r.width, height: r.height, background: s.backgroundColor, filter: s.filter, outline: s.outlineStyle }; });
    try {
      for (const theme of ['default','green','blue','black','pink','lavender','orange']) {
        await cloud.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
        for (const selector of ['.command-code button:last-child', '.command-list-row.selected', '.command-code pre', '#cloud-commands-panel .cloud-module-more summary']) {
          const normal = await read(selector), { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
          await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['focus', 'focus-visible'] });
          const focused = await read(selector);
          assert.equal(focused.outline, 'none'); assert.deepEqual([focused.width, focused.height], [normal.width, normal.height]);
          assert.ok(focused.filter !== normal.filter || focused.background !== normal.background, theme + '焦点不可辨识：' + selector);
          await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
        }
        assert.equal((await read('.command-code button:last-child')).height, 32);
        assert.ok((await cloud.locator('.cloud-center-navigation [role="tab"]').evaluateAll(tabs => tabs.map(tab => tab.getBoundingClientRect().height))).every(height => height === 28));
      }
      assert.deepEqual(await cloud.locator('button').evaluateAll(buttons => buttons.filter(b => !b.classList.contains('ui-button')).map(b => b.textContent)), []);
    } finally { await cdp.detach(); await cloud.evaluate(() => { document.documentElement.dataset.theme = 'default'; }); }
    await cloud.getByRole('button', { name: '编辑', exact: true }).click();
    const form = cloud.locator('.cloud-command-editor');
    const fields = await form.locator('input').evaluateAll(elements => elements.map(el => el.getBoundingClientRect().height));
    assert.ok(fields.every(height => height === 32));
    assert.equal(await form.getByRole('button', { name: '保存命令', exact: true }).getAttribute('type'), 'submit');
    await form.getByRole('button', { name: '取消', exact: true }).click();
  });
  await check('切换云文件与云命令不停止在途上传，完成后文件目录仍正常刷新', async () => {
    const source = path.join(evidence,'模块切换上传.txt'); await fs.writeFile(source,'isolated-transfer-bytes'); holdUpload = true;
    const records = await invoke('enqueue_company_uploads',{ sessionEpoch: epoch,paths: [source] },cloud); await until(() => uploadHeld);
    await cloud.getByRole('tab',{ name: '云文件',exact: true }).click(); await cloud.getByRole('tab',{ name: '云命令',exact: true }).click(); releaseUpload();
    await until(async () => (await invoke('get_company_transfers',{ sessionEpoch: epoch })).some(task => task.assetId === records[0].assetId && task.status === '已完成'));
    assert.equal(await cloud.getByRole('tab',{ name: '云命令',exact: true }).getAttribute('aria-selected'),'true');
    await cloud.getByRole('tab',{ name: '云文件',exact: true }).click(); await cloud.getByText('模块切换上传.txt',{ exact: true }).waitFor();
    await cloud.getByRole('tab',{ name: '云命令',exact: true }).click();
  });
  await check('默认与最小窗口、七套主题、长正文和滚动表单布局', async () => {
    const longBody = body + 'echo ' + 'x'.repeat(5000) + '\n' + body.repeat(30);
    command = await api('PUT',`cloud/commands/${command.id}`,{ name: '用于验证分栏调整的很长中文命令名称'.repeat(3),category: command.category,description: command.description,body: longBody,expectedRevision: command.revision });
    await until(async () => await cloud.locator('.command-code code').textContent() === longBody);
    assert.ok(await cloud.locator('.command-code pre').evaluate(el => el.scrollWidth > el.clientWidth));
    await resize(1000, 650);
    const separator = cloud.getByRole('separator', { name: '调整命令列表宽度', exact: true });
    const sizes = () => cloud.locator('.commands-workspace').evaluate(el => ({ width: el.clientWidth, list: el.querySelector('.commands-list').getBoundingClientRect().width, detail: el.querySelector('.command-detail').getBoundingClientRect().width }));
    for (const theme of ['default','green','blue','black','pink','lavender','orange']) {
      await cloud.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      const layout = await cloud.locator('.commands-workspace').evaluate(el => ({ columns: getComputedStyle(el).gridTemplateColumns.split(' ').length, overflow: document.documentElement.scrollWidth > innerWidth }));
      assert.equal(layout.columns,2); assert.equal(layout.overflow,false);
      await separator.focus(); await separator.press('Home'); assert.ok(Math.abs((await sizes()).list - 240) < 1);
      await separator.press('End'); assert.ok((await sizes()).detail >= 319.5);
      const focus = await separator.evaluate(el => ({ outline: getComputedStyle(el).outlineStyle, background: getComputedStyle(el).backgroundColor, opacity: getComputedStyle(el.querySelector('svg')).opacity }));
      assert.equal(focus.outline, 'none'); assert.notEqual(focus.background, 'rgba(0, 0, 0, 0)');
      await separator.press('Escape');
    }
    await cloud.evaluate(() => { document.documentElement.dataset.theme = 'default'; });
    let initial = await sizes(); assert.ok(Math.abs(initial.list - initial.width * .34) < 1);
    await separator.press('ArrowRight'); assert.ok(Math.abs((await sizes()).list - initial.list - 16) < 1);
    await separator.press('Shift+ArrowRight'); assert.ok(Math.abs((await sizes()).list - initial.list - 64) < 1);
    const selected = await cloud.locator('.command-list-row.selected').textContent();
    await cloud.getByRole('tab', { name: '云文件', exact: true }).click(); await cloud.getByRole('tab', { name: '云命令', exact: true }).click();
    assert.ok(Math.abs((await sizes()).list - initial.list - 64) < 1); assert.equal(await cloud.locator('.command-list-row.selected').textContent(), selected);
    await separator.dblclick(); initial = await sizes(); assert.ok(Math.abs(initial.list - initial.width * .34) < 1);
    const edge = await separator.boundingBox(), x = edge.x + edge.width / 2, y = edge.y + edge.height / 2;
    await cloud.mouse.move(x, y); await cloud.mouse.down(); await cloud.mouse.move(x + 100, y);
    assert.ok(Math.abs((await sizes()).list - initial.list - 100) < 1);
    await separator.press('Escape'); await cloud.mouse.up(); assert.ok(Math.abs((await sizes()).list - initial.list) < 1);
    await cloud.emulateMedia({ reducedMotion: 'reduce' });
    await cloud.mouse.move(x, y); await cloud.mouse.down(); await cloud.mouse.move(2000, y);
    assert.ok((await sizes()).detail >= 319.5); assert.equal(await separator.locator('path').getAttribute('d'), 'M12 10 Q12 40 12 70');
    await cloud.mouse.up(); await cloud.emulateMedia({ reducedMotion: 'no-preference' }); await separator.focus(); await separator.press('Escape');
    await resize(900, 650); assert.ok(await separator.isVisible());
    const boundary = await separator.boundingBox(); await cloud.mouse.move(boundary.x + 6, boundary.y + boundary.height / 2); await cloud.mouse.down();
    await resize(899, 650); assert.equal(await separator.isVisible(), false); assert.equal(await cloud.locator('.commands-workspace').getAttribute('data-resizing'), null); await cloud.mouse.up();
    await resize(1000, 650); await separator.hover();
    await cloud.screenshot({ path: path.join(evidence,'commands-default.png') }); await resize(760,480);
    await cloud.locator('.command-list-row').first().click(); await cloud.getByRole('button',{ name: '返回列表',exact: true }).waitFor();
    assert.ok(await cloud.locator('.command-detail').isVisible()); assert.equal(await cloud.locator('.commands-list').isVisible(),false);
    await cloud.screenshot({ path: path.join(evidence,'commands-minimum.png') }); await cloud.getByRole('button',{ name: '返回列表',exact: true }).click();
    assert.ok(await cloud.locator('.commands-list').isVisible()); await resize(1000,650);
  });
  await check('云命令勾选立即授权，维护包含使用', async () => {
    await cloud.getByRole('button',{ name: '权限管理',exact: true }).click(); const dialog = cloud.getByRole('dialog',{ name: '权限管理',exact: true });
    await dialog.getByRole('tab',{ name: '云命令',exact: true }).click(); const use = dialog.getByRole('checkbox',{ name: 'qa-worker的使用命令权限' });
    assert.equal(await use.isChecked(),false); await dialog.getByRole('checkbox',{ name: 'qa-worker的维护命令权限' }).check(); assert.ok(await use.isChecked());
    await until(() => use.isEnabled());
    const confirmations = await cloud.evaluate(() => window.__cloudCloseQA.confirmations.length);
    const user = (await api('GET','users')).find(user => user.id === worker); assert.deepEqual(user.cloudCommandPermissions,{ canUse: true,canManage: true,version: 1 });
    assert.equal(user.companyFilePermissions.canUpload,false); await dialog.getByRole('button',{ name: '关闭弹窗' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await cloud.evaluate(() => window.__cloudCloseQA.confirmations.length), confirmations);
    await login('qa-worker',workerPassword + '-changed'); await cloud.getByRole('tab',{ name: '云命令',exact: true }).click(); await cloud.getByRole('button',{ name: '编辑',exact: true }).waitFor();
  });
  await check('复制IPC在线核对修订，冲突或撤权时在剪贴板写入前拒绝', async () => {
    const updated = await api('PUT',`cloud/commands/${command.id}`,{ name: command.name,category: command.category,description: command.description,body: 'echo updated',expectedRevision: command.revision });
    await assert.rejects(invoke('copy_cloud_command',{ sessionEpoch: epoch,id: command.id,expectedRevision: command.revision },cloud),/409|更新/);
    command = updated;
    await api('PUT',`users/${worker}`,{ cloudCommandPermissions: { canUse: false,canManage: false,expectedVersion: 1 } });
    await invoke('team_refresh'); await until(async () => await cloud.getByRole('tab',{ name: '云命令',exact: true }).count() === 0);
    await assert.rejects(invoke('get_cloud_commands',{ sessionEpoch: epoch,query },cloud),/权限/);
    await api('PUT',`users/${worker}`,{ cloudCommandPermissions: { canUse: true,canManage: true,expectedVersion: 2 } }); await invoke('team_refresh');
    await cloud.getByRole('tab',{ name: '云命令',exact: true }).click(); await cloud.getByRole('button',{ name: '编辑',exact: true }).waitFor();
  });
  await check('并发编辑保留草稿，断网可读禁保存，重连核权及退出清草稿', async () => {
    await cloud.getByRole('button',{ name: '编辑',exact: true }).click(); await cloud.getByRole('textbox',{ name: '名称',exact: true }).fill('保留中的草稿');
    await api('PUT',`cloud/commands/${command.id}`,{ name: command.name,category: command.category,description: command.description,body: 'echo newer',expectedRevision: command.revision });
    await cloud.getByRole('button',{ name: '保存命令',exact: true }).click(); await cloud.getByRole('dialog').getByText(/409/).waitFor();
    assert.equal(await cloud.getByRole('textbox',{ name: '名称',exact: true }).inputValue(),'保留中的草稿');
    offline = true; await assert.rejects(invoke('team_refresh')); await until(async () => await cloud.getByRole('button',{ name: '保存命令',exact: true }).isDisabled());
    await cloud.locator('.command-code code').waitFor(); assert.ok(await cloud.locator('.command-list-row').count());
    await resize(760,480); const bounds = await cloud.getByRole('button',{ name: '保存命令',exact: true }).boundingBox(); assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 480);
    assert.ok(await cloud.locator('.cloud-command-editor').evaluate(dialog => {
      const scroll = dialog.querySelector('.command-editor-scroll'), actions = dialog.querySelector('.dialog-actions');
      return scroll.scrollHeight > scroll.clientHeight && scroll.getBoundingClientRect().bottom <= actions.getBoundingClientRect().top && dialog.scrollHeight <= dialog.clientHeight + 1;
    }));
    await cloud.screenshot({ path: path.join(evidence,'commands-editor-offline-minimum.png') });
    offline = false; await invoke('team_refresh'); await until(async () => await cloud.getByRole('button',{ name: '保存命令',exact: true }).isEnabled());
    assert.equal(await cloud.getByRole('textbox',{ name: '名称',exact: true }).inputValue(),'保留中的草稿');
    await invoke('team_logout'); await until(async () => await cloud.getByRole('dialog').count() === 0);
  });
  await check('切号使在途命令详情失效，迟到响应不重新显示旧正文', async () => {
    await login('qa-worker',workerPassword + '-changed'); await delay(500);
    holdDetail = true; const pending = invoke('get_cloud_command',{ sessionEpoch: epoch,id: command.id, recycled:true },cloud).then(() => null,error => error);
    await until(() => held); await invoke('team_logout'); releaseDetail(); assert.ok(await pending);
    await until(async () => await cloud.locator('.command-code code').count() === 0); assert.equal(await cloud.getByRole('tab',{ name: '云命令',exact: true }).count(),0);
  });
  await check('知识库按角色显示已发布内容，支持中文搜索、窄屏阅读、附件另存和撤权', async () => {
    const teamId = await api('POST', 'teams', { name: '售后协作' });
    const pathBase = `teams/${teamId}`;
    const headers = { 'X-Team-Lifecycle': '1', 'X-Shanyun-Workspace': '1' };
    const assign = async members => {
      const current = await api('GET', pathBase + '/members', undefined, headers);
      await api('PUT', pathBase + '/members', { expectedLifecycleVersion: current.lifecycleVersion, expectedMembershipVersion: current.membershipVersion, members }, headers);
    };
    await assign([{ teamId, userId: worker, role: 'member' }]);
    const snapshot = await api('GET', pathBase + '/snapshot', undefined, headers);
    const rootId = randomUUID(), phraseId = randomUUID();
    await api('PUT', pathBase + '/snapshot', {
      expectedVersion: snapshot.version, expectedLifecycleVersion: snapshot.lifecycleVersion,
      categories: [{ id: rootId, name: '售后', parentId: null, position: 0 }],
      phrases: [{ id: phraseId, rootId, groupId: null, revision: 0, position: 0, title: '凭证回复', color: '#6f378e', background: '',
        segments: [{ blocks: [{ kind: 'text', text: '请发一下购买凭证。' }] }] }],
      newAssets: [],
    }, headers);
    const teamCommand = await api('POST',pathBase+'/commands',{name:'售后诊断',category:'售后',description:'供本团队使用',body:'example --version',expectedRevision:null},headers);
    const { id } = await api('POST', pathBase + '/knowledge', { title: '售后流程', body: '请核对 **购买凭证**', folder: '售后/保修', note: '仅供内部阅读', phraseIds: [phraseId], commandIds: [teamCommand.id] }, headers);
    const file = await fetch(`${base}/api/${pathBase}/files?name=internal.txt&revision=1&article=${id}`, {method:'POST',headers:{...headers,Authorization:`Bearer ${token}`},body:'guide'});
    assert.ok(file.ok);
    const asset = await file.json();
    await api('POST', pathBase+'/knowledge/'+id+'/publish', { expectedRevision: 2 }, headers);
    const publicDoc = await api('POST', 'teams/public/knowledge', { title: '服务手册', body: '全员公开指引' }, headers);
    await api('POST', 'teams/public/knowledge/'+publicDoc.id+'/publish', {expectedRevision:1}, headers);

    batches.length = 0;
    await login('qa-worker', workerPassword+'-changed');
    await resize(1000,650);
    const lookup = query => invoke('search_cloud_catalog',{sessionEpoch:epoch,query},cloud);
    await until(async () => (await lookup('售后')).length>=2);
    await check('首次同步按空间获取已授权正文，重复核对不再下载旧版本', async () => {
      const expected = [publicDoc.id, id, teamCommand.id, command.id].sort();
      await until(async () => (await lookup('服务手册')).some(r => r.id === publicDoc.id));
      assert.deepEqual(batches.flat().sort(), expected);
      batches.length = 0;
      await invoke('team_refresh');
    });
    const catalog = await lookup('售后');
    assert.ok(catalog.some(hit=>hit.kind==='knowledge'&&hit.id===id&&hit.teamId===teamId));
    assert.ok(catalog.some(hit=>hit.kind==='command'&&hit.id===teamCommand.id&&hit.teamId===teamId));
    await cloud.getByRole('tab',{name:'云命令'}).click();
    await cloud.getByLabel('命令来源').selectOption(teamId);
    await cloud.locator('.command-code code').filter({hasText:'example --version'}).waitFor();
    assert.equal(await cloud.getByRole('button',{name:'编辑',exact:true}).count(),0);
    await assert.rejects(invoke('get_cloud_command',{sessionEpoch:epoch,id:teamCommand.id},cloud));
    await cloud.screenshot({path:path.join(evidence,'team-command.png')});
    await check('主窗口本地搜索知识和命令，正文、拼音和关联详情不上传关键词', async () => {
      assert.ok(!browser.contexts()[0].pages().some(p => /#(quick-search|search-preload)/.test(p.url())));
      const before = keywordRequests;
      assert.ok((await lookup('购买凭证')).some(r => r.id === id));
      assert.ok((await lookup('仅供内部')).some(r => r.id === id));
      assert.ok((await lookup('shzd')).some(r => r.id === teamCommand.id));
      const input = page.locator('#search-bar input');
      await input.fill('售后');
      const commands = page.getByRole('option',{name:/售后诊断/});
      const articles = page.getByRole('option',{name:/售后流程/});
      await articles.waitFor(); await commands.waitFor();
      assert.equal(await input.getAttribute('placeholder'), '搜索话术、文件、知识、命令');
      await check('最小主窗口七套主题、用户色和三档模拟缩放下，知识命令分组可读且无发送按钮', async () => {
        const cdp = await page.context().newCDPSession(page);
        try {
          for (const deviceScaleFactor of [1, 1.25, 1.5]) {
            await cdp.send('Emulation.setDeviceMetricsOverride', {width:300, height:400, deviceScaleFactor, mobile:false});
            for (const theme of ['default','green','blue','black','pink','lavender','orange']) {
              const layout = await page.evaluate(theme => {
                document.documentElement.dataset.theme = theme;
                document.documentElement.style.setProperty('--phrase-title-color', '#652f7b');
                const list = document.querySelector('#search-results');
                const rows = [...list.querySelectorAll('.search-resource')];
                return {
                  groups: [...list.querySelectorAll('[role=group]')].map(el=>el.getAttribute('aria-label')).slice(-2),
                  fits: rows.length >= 2 && list.scrollWidth <= list.clientWidth && rows.every(row =>
                    row.querySelector('.row-title').clientWidth > 0 && row.querySelector('.row-source').clientWidth > 0 &&
                    !row.querySelector('.row-send') && row.scrollWidth <= row.clientWidth + 1),
                };
              }, theme);
              assert.deepEqual(layout, {groups:['知识','命令'], fits:true}, theme + ' ' + deviceScaleFactor);
            }
          }
        } finally {
          await cdp.send('Emulation.clearDeviceMetricsOverride');
          await cdp.detach();
          await page.evaluate(() => {
            document.documentElement.dataset.theme = 'default';
            document.documentElement.style.removeProperty('--phrase-title-color');
          });
        }
      });
      await commands.evaluate(el=>el.click());
      await cloud.getByRole('button',{name:'全部命令',exact:true}).waitFor();
      await cloud.locator('.command-code code').filter({hasText:'example --version'}).waitFor();
      await input.fill('仅供内部');
      await page.locator('.search-action').getByText('Enter 查看').waitFor();
      await input.press('Enter');
      await cloud.locator('.knowledge-body strong').getByText('购买凭证').waitFor();
      assert.equal(keywordRequests,before);
    });
    await cloud.getByRole('tab', {name:'知识库'}).click();
    await cloud.getByLabel('搜索知识').fill('购买凭证');
    await cloud.locator('.knowledge-body strong').getByText('购买凭证').waitFor();
    await cloud.getByRole('button', { name: '复制话术' }).waitFor();
    await cloud.locator('.knowledge-detail section').getByText('请发一下购买凭证。', { exact: true }).waitFor();
    const related = (await invoke('get_team_view', { teamId }, cloud)).phrases[0];
    assert.equal(related.color, '#6f378e');
    await check('知识关联插入使用当前共享修订和插入模式，模拟投递回执', async () => {
      await cloud.evaluate(() => {
        const original = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.url);
          if (url.hostname === 'ipc.localhost' && decodeURIComponent(url.pathname.slice(1)) === 'deliver_content') {
            window.__knowledgeInsert = JSON.parse(init.body);
            return new Response(JSON.stringify({ status: 'submitted', mode: 'insert' }), {
              headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' },
            });
          }
          return original(input, init);
        };
      });
      await cloud.getByRole('button', { name: '插入输入框', exact: true }).click();
      await cloud.getByText('已提交插入', { exact: true }).waitFor();
      assert.deepEqual(await cloud.evaluate(() => window.__knowledgeInsert), { id: related.id, kind: 'phrase', mode: 'insert' });
    });
    await cloud.screenshot({path:path.join(evidence,'knowledge.png')});
    await cloud.locator('.knowledge-detail').getByRole('button', {name:'售后诊断',exact:true}).click();
    await cloud.locator('.command-code code').filter({hasText:'example --version'}).waitFor();
    await cloud.getByRole('tab',{name:'知识库'}).click();
    const target=path.join(evidence,'saved.txt');
    await invoke('knowledge_file',{ sessionEpoch:epoch, teamId,id:asset.id,size:5,path:target },cloud);
    assert.equal(await fs.readFile(target,'utf8'),'guide');
    await assert.rejects(invoke('knowledge_file',{sessionEpoch:epoch,teamId,id:asset.id,size:5,path:target},cloud),/文件已存在/);
    await resize(760,480);
    await cloud.locator('#knowledge-list button').first().click();
    await cloud.getByText('仅供内部阅读',{exact:true}).waitFor();
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange', 'windows']) {
      for (const appearance of ['light', 'dark']) {
        const fits = await cloud.evaluate(({ theme, appearance }) => {
          Object.assign(document.documentElement.dataset, { theme, appearance });
          const detail = document.querySelector('.knowledge-detail');
          const toolbar = document.querySelector('#knowledge-panel .company-toolbar');
          return detail.scrollWidth <= detail.clientWidth && toolbar.scrollWidth <= toolbar.clientWidth;
        }, { theme, appearance });
        assert.ok(fits, theme + ' ' + appearance + ' 知识正文或工具栏越界');
      }
    }
    await cloud.evaluate(() => Object.assign(document.documentElement.dataset, { theme: 'default', appearance: 'light' }));
    await cloud.screenshot({path:path.join(evidence,'knowledge-minimum.png')});
    await cloud.getByRole('button',{name:'返回列表'}).click();
    await check('断网重启后恢复文章、命令和附件，重连后核对授权', async () => {
      offline = true;
      const previous = app;
      await invoke('window_action',{action:'exit'}).catch(()=>{});
      await until(()=>previous.exitCode != null);
      await browser.close().catch(()=>{});
      await startClient();
      const status = await invoke('get_team_status');
      assert.equal(status.offline,true);
      epoch = status.sessionEpoch;
      assert.equal((await lookup('售后')).filter(r=>r.teamId===teamId).length,2);
      await cloud.getByRole('tab',{name:'云命令'}).click();
      await cloud.getByLabel('命令来源').selectOption(teamId);
      await cloud.locator('.command-code code').filter({hasText:'example --version'}).waitFor();
      await assert.rejects(invoke('copy_cloud_command',{sessionEpoch:epoch,teamId,id:teamCommand.id,expectedRevision:0},cloud),/变化/);
      await cloud.getByRole('tab',{name:'知识库'}).click();
      await cloud.getByLabel('知识库团队').selectOption(teamId);
      await cloud.locator('#knowledge-list button').filter({hasText:'售后流程'}).click();
      await cloud.locator('.knowledge-body strong').getByText('购买凭证').waitFor();
      const copy=path.join(evidence,'offline.txt');
      await invoke('knowledge_file',{sessionEpoch:epoch, teamId,id:asset.id,size:5,path:copy},cloud);
      assert.equal(await fs.readFile(copy,'utf8'),'guide');
      offline=false;
      await invoke('team_refresh');
    });
    await check('多条命令只下载变化项，正文同步失败时仍移除已回收命令', async () => {
      assert.deepEqual(batches, []);
      const added = await api('POST',pathBase+'/commands',{name:'变更测试',category:'运维',description:'检查',body:'sample',expectedRevision:null},headers);
      await until(async () => (await lookup('变更测试')).length === 1);
      assert.deepEqual(batches.flat(),[added.id]);
      batches.length=0;
      const edited = await api('PUT',pathBase+'/commands/'+added.id,{name:'变更完成',category:'运维',description:'检查',body:'sample edited',expectedRevision:added.revision},headers);
      await until(async () => (await lookup('变更完成')).length === 1);
      assert.deepEqual(batches.flat(),[added.id]);
      rejectBatch = true;
      try {
        await api('POST',pathBase+'/commands',{name:'待同步',category:'运维',description:'检查',body:'sample',expectedRevision:null},headers);
        await api('POST',pathBase+'/commands/'+added.id+'/recycle',{expectedRevision:edited.revision},headers);
        await until(async () => !(await lookup('变更完成')).length);
        assert.equal((await lookup('待同步')).length,0);
        assert.ok((await lookup('售后诊断')).some(r => r.id===teamCommand.id));
      } finally { rejectBatch=false; }
      await invoke('team_refresh');
      await until(async () => (await lookup('待同步')).length===1);
    });
    await assign([]);
    await cloud.locator('#knowledge-list button').filter({hasText:'服务手册'}).click();
    await cloud.locator('.knowledge-body').filter({hasText:'全员公开指引'}).waitFor();
    assert.equal(await cloud.getByLabel('知识库团队').inputValue(),'public');
    assert.equal(await cloud.getByLabel('知识库团队').locator('option').count(),1);
    assert.equal(await cloud.getByText('购买凭证',{exact:true}).count(),0);
    assert.equal(await cloud.locator('.command-code code').filter({hasText:'example --version'}).count(),0);
    assert.deepEqual(await invoke('search_cloud_catalog',{sessionEpoch:epoch,kind:'all',query:'售后'},cloud),[]);
    await assert.rejects(invoke('get_cloud_command',{sessionEpoch:epoch,teamId,id:teamCommand.id},cloud));
    await assert.rejects(invoke('get_team_knowledge',{sessionEpoch:epoch,teamId,article:id},cloud));
  });
  await check('模拟旧闪云缺少工作区接口时隐藏网页入口，原云文件仍可用', async () => {
    await invoke('team_logout');
    legacyWorkspace = true;
    await login('qa-admin', password);
    assert.equal(await invoke('cloud_workspace', { sessionEpoch: epoch }, cloud), null);
    const before = keywordRequests;
    assert.deepEqual(await invoke('search_cloud_catalog',{sessionEpoch:epoch,query:'分栏调整'},cloud), []);
    assert.equal(keywordRequests, before);
    const legacy = await until(async () => invoke('get_cloud_commands', {sessionEpoch:epoch, query:{...query,q:'分栏调整'}}, cloud));
    assert.equal(legacy.commands[0].id, command.id);
    assert.ok(keywordRequests > before);
    await cloud.getByRole('button', { name: '权限管理', exact: true }).waitFor();
    await cloud.getByRole('button', { name: '上传新文件', exact: true }).waitFor();
    assert.equal(await cloud.getByRole('tab', { name: '知识库' }).count(), 0);
    assert.equal(await cloud.getByRole('button', { name: '管理后台' }).count(), 0);
  });
  await fs.writeFile(path.join(evidence,'report.json'),JSON.stringify({ checks,limitations: ['未改写系统剪贴板：成功复制仅由前端及Rust测试和源码检查覆盖，真实剪贴板仍待人工验证', '七套主题为真实WebView2 CSS外观检查；未代替Windows 10、多屏DPI、安装升级或生产部署验收'] },null,2));
  console.log('报告：' + evidence);
} finally {
  offline = false; releaseDetail?.(); releaseUpload?.(); if (page) { await invoke('team_logout').catch(() => {}); await invoke('window_action',{ action: 'exit' }).catch(() => {}); }
  await browser?.close().catch(() => {}); app?.kill(); server.kill(); proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve));
}
