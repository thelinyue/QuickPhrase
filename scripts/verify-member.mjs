import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

// 隔离数据下运行 Windows IPC、凭据、HTTP、SSE 与 WebView2；仅向隔离宿主触发候选，缺失素材必须在操作剪贴板前拒绝。
const repo = process.cwd(), evidence = path.join(repo, '.build', `member-${Date.now()}`);
// 微软拼音需要当前交互桌面的 TSF 服务；此选项仍只输入隔离宿主的固定测试内容。
const verifyIme = process.argv.includes('--ime');
const keyboard = process.argv.includes('--keyboard');
const subscriptionsOnly = process.argv.includes('--subscriptions-only');
if (!process.env.SHANYU_TEAM_SERVER_EXE) throw new Error('请通过 SHANYU_TEAM_SERVER_EXE 指定闪云程序。');
await fs.mkdir(evidence, { recursive: true });
const serverExe = path.join(evidence, 'quickphrase-hub.exe');
await fs.copyFile(path.resolve(process.env.SHANYU_TEAM_SERVER_EXE), serverExe);
const port = async () => { const server = net.createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r)); const value = server.address().port; await new Promise(r => server.close(r)); return value; };
const delay = ms => new Promise(r => setTimeout(r, ms));
const until = async (work, accept = v => !!v, timeout = 18000) => { const start = Date.now(); while (Date.now() - start < timeout) { try { const value = await work(); if (accept(value)) return value; } catch {} await delay(80); } throw new Error('等待成员联调结果超时'); };
const apiPort = await port(), base = `http://127.0.0.1:${apiPort}`;
const initial = randomUUID(), password = randomUUID(), tokens = {}, users = {};
let service, app, browser, context, page;
const checks = [], faults = [];
const check = async (label, work) => { await work(); checks.push(label); console.log('通过：' + label); };
const startServer = () => spawn(serverExe, [], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, QUICKPHRASE_DATA_DIR: path.join(evidence, 'server'), QUICKPHRASE_LISTEN: `127.0.0.1:${apiPort}`, QUICKPHRASE_ADMIN_USERNAME: 'qa-admin', QUICKPHRASE_ADMIN_PASSWORD: initial } });
const api = async (who, method, route, body) => { const response = await fetch(`${base}/api/${route}`, { method, headers: { ...(tokens[who] ? { Authorization: 'Bearer ' + tokens[who] } : {}), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); assert.ok(response.ok, `接口返回 ${response.status}`); return response.json(); };
const invoke = (cmd, args = {}, view = page) => view.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
// 该宿主优先处理文件列表。核对同一份剪贴板仍可按纯文本读取正文。
async function assertMemberPaste(result, native) {
  const events = result.events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
  assert.deepEqual(events.map(e => e.kind), ['paste-files']);
  assert.equal(events[0].value.length, 2);
  const [picture, attachment] = events[0].value;
  assert.equal(path.extname(picture), '.png');
  assert.equal(path.basename(attachment), '原附件.txt');
  assert.equal(await fs.readFile(attachment, 'utf8'), 'member-attachment');
  assert.equal((await native(['-ClipboardExpected', '成员联调内容'])).clipboardMatches, true);
}

// 重启回归必须直接按系统键；读取偏好字符串不能证明绑定已进入原生监听表。
async function memberCandidate(expected = true, letters = false, invalidate, deliver = false) {
  const run = promisify(execFile), events = path.join(evidence, 'restart-host.json'), controls = path.join(evidence, 'restart-control.json');
  const ps = args => run('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, encoding: 'utf8' });
  const native = async args => JSON.parse((await ps(['-File', path.join(repo, 'tests/native-driver.ps1'), ...args])).stdout);
  const fixture = path.join(evidence, 'ShanyuDockHost.exe');
  if (!await fs.access(fixture).then(() => true, () => false)) await ps(['-File', path.join(repo, 'tests/build-dock-host.ps1'), '-OutputPath', fixture]);
  await fs.rm(events, { force: true });
  await fs.rm(controls, { force: true });
  const ime = verifyIme && letters;
  const host = spawn(fixture, [events, controls, 'WeWorkWindow', ime ? 'ime' : keyboard && deliver ? 'keyboard' : ''], { windowsHide: true, stdio: 'ignore' });
  const control = async (command, fields = {}) => { await fs.writeFile(controls, JSON.stringify({ command, ...fields, nonce: Date.now() })); await delay(180); };
  const imeSamples = [];
  const imeState = async label => {
    await control('ime-status');
    const value = JSON.parse(await fs.readFile(events, 'utf8')); imeSamples.push({ label, ...value });
    await fs.writeFile(path.join(evidence, 'member-ime.json'), JSON.stringify(imeSamples, null, 2));
    return value.events.filter(e => e.kind === 'ime-status').at(-1).value;
  };
  try {
    const info = await until(async () => JSON.parse(await fs.readFile(events, 'utf8')));
    for (let attempt = 0; attempt < 3; attempt++) {
      await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus'); await delay(350);
      if ((await native(['-Handle', String(info.hwnd)])).foreground === info.hwnd) break;
    }
    assert.equal((await native(['-Handle', String(info.hwnd)])).foreground, info.hwnd);
    if (ime) { await control('focus'); await control('ime-on'); }
    if (letters && !ime) await control('direct-input');
    const key = (...args) => native(['-Handle', String(info.hwnd), '-Action', 'key', ...args]);
    if (letters) await key('-Keys', '89,67');
    else await key('-Key', '122', '-Ctrl', '-Shift');
    if (letters && !ime) {
      await until(async () => JSON.parse(await fs.readFile(events, 'utf8')), state => state.draft === '已有草稿：yc');
    }
    if (!expected) { await delay(250); assert.equal(await invoke('get_shortcut_candidates'), null); return; }
    const payload = await until(() => invoke('get_shortcut_candidates'), Boolean, 6000);
    const members = await invoke('get_member_view');
    assert.deepEqual(payload.phrases.map(p => p.id), [members.phrases[0].id]);
    assert.equal(payload.memberEpoch, members.sessionEpoch);
    assert.equal(payload.target.hwnd, info.hwnd);
    // 候选数据先于 WebView 首帧就绪，等原生窗口实际显示后再核对前台。
    const window = await until(() => native(['-ProcessId', String(app.pid), '-Title', '快捷键候选 · 闪语']), view => view.visible, 6000);
    assert.equal(window.foreground, info.hwnd);
    if (ime) {
      const state = await imeState('重启后未修改设置直接Y+C');
      assert.ok(state.open && (state.conversion & 1) && state.compositionBytes >= 4 && state.focused);
      await native(['-Handle', String(info.hwnd), '-Screenshot', path.join(evidence, 'member-ime-candidates.png')]);
    }
    if (deliver) {
      const report = await invoke('submit_shortcut_candidate', { index: 0, mode: 'insert' });
      assert.equal(report.status, 'submitted', report.error); assert.equal(report.completedBlocks, 3);
      const result = await until(async () => JSON.parse(await fs.readFile(events, 'utf8')), value => value.events.some(e => e.kind === 'paste-files'));
      assert.equal(result.draft, '已有草稿：');
      assert.equal(result.events.filter(e => e.kind === (keyboard ? 'trigger-backspace' : 'trigger-clear')).length, keyboard ? 2 : 1);
      await assertMemberPaste(result, native);
      await fs.writeFile(path.join(evidence, 'member-replacement.json'), JSON.stringify({ report, result }, null, 2));
    } else if (invalidate) {
      await invalidate();
      await until(() => invoke('get_shortcut_candidates'), value => value === null);
    } else await key('-Key', '27');
    if (ime) {
      for (const enabled of [false, true]) {
        await key('-Key', '27');
        const settings = (await invoke('get_library')).settings;
        await invoke('save_settings', { settings: { ...settings, customHotkeys: enabled } });
        await key('-Key', '89');
        const state = await imeState(`自定义快捷键${enabled ? '开启' : '关闭'}单按Y`);
        assert.ok(state.compositionBytes > 0 && state.focused);
        assert.equal(await invoke('get_shortcut_candidates'), null);
      }
      const log = await fs.readFile(path.join(evidence, 'recipient-a/shanyu.log'), 'utf8');
      const triggers = log.split('\n').filter(line => /隔离按键：code=(89|67)，/.test(line));
      assert.ok(triggers.length >= 8 && triggers.every(line => line.includes('吞键=false')));
      assert.ok(imeSamples.every(sample => !sample.events.some(e => e.kind === 'send' || e.kind.startsWith('paste-'))));
    } else if (!deliver) assert.equal((await until(async () => JSON.parse(await fs.readFile(events, 'utf8')))).events.filter(event => !['input-focus', 'input-blur'].includes(event.kind)).length, 0);
  } finally {
    if (deliver && host.exitCode === null) {
      const clipboard = await native([]).catch(() => null);
      if (clipboard?.clipboardOwnerPid === app.pid) await control('adopt', { ownerPid: app.pid, sequence: clipboard.clipboardSequence }).catch(() => {});
      await control('close').catch(() => {});
    }
    if (host.exitCode === null) host.kill();
  }
}
async function hook(view) {
  view.on('pageerror', error => faults.push(String(error)));
  await view.evaluate(() => { const original = window.fetch.bind(window); window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url); if (url.hostname !== 'ipc.localhost') return original(input, init);
    const command = decodeURIComponent(url.pathname.slice(1));
    if (['plugin:window|show', 'plugin:window|set_focus'].includes(command)) return new Response('null', { headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' } });
    if (command === 'plugin:dialog|message') { const args = JSON.parse(init.body); return new Response(JSON.stringify(args.buttons?.OkCancelCustom?.[0] || 'Ok'), { headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' } }); }
    if (command === 'plugin:webview|create_webview_window') { const args = JSON.parse(init.body); args.options = { ...args.options, visible: true, x: -20000, y: -20000, center: false, focus: false, skipTaskbar: true }; return original(input, { ...init, body: JSON.stringify(args) }); }
    return original(input, init);
  }; });
}
async function stopClient() {
  if (page && !page.isClosed()) await invoke('window_action', { action: 'exit' }).catch(() => {});
  await browser?.close().catch(() => {});
  if (app?.exitCode === null) { app.kill(); await until(() => app.exitCode !== null || app.signalCode !== null); }
  page = undefined; browser = undefined;
}
async function startClient(device) {
  await stopClient(); const debugPort = await port();
  app = spawn(path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, SHANYU_TEST_DATA_DIR: path.join(evidence, device), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort}` } });
  browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`)); context = browser.contexts()[0];
  page = await until(() => context.pages().find(p => !new URL(p.url()).hash)); await page.locator('.main-window').waitFor(); await hook(page);
  await page.getByRole('status').evaluateAll(nodes => nodes.forEach(node => node.click()));
}
async function settings(alias = '账号') {
  await invoke('plugin:webview|create_webview_window', { options: { label: 'settings', title: '设置 · 闪语', url: 'index.html#settings?' + new URLSearchParams({ tab: alias }), width: 594, height: 620, decorations: false } });
  const view = await until(() => context.pages().find(p => !p.isClosed() && p.url().includes('#settings')));
  await hook(view); await view.getByRole('heading', { name: '账号与团队', exact: true }).waitFor(); return view;
}
const click = locator => locator.evaluate(el => el.click());
// 关闭原生窗口而非仅销毁调试目标，否则管理窗口仍存在，会按设计暂停业务快捷键。
const closeView = async view => { await invoke('plugin:window|close', {}, view).catch(error => { if (!view.isClosed()) throw error; }); await until(() => view.isClosed()); };
const memberView = accept => until(() => invoke('get_member_view'), accept);
const synced = () => until(() => invoke('get_private_status'), s => s.enabled && s.state === '已同步' && s.pending === 0 && s.lastSuccessfulSyncAt > 0);
const login = username => invoke('team_login', { server: base, username, password });
const category = (name, parentId = null) => invoke('save_category', { category: { id: '', name, kind: 'phrase', parentId, position: 0, background: '' } });
let sourceRoot, secretRoot, group, sourcePhrase, grant, ownId, oldKey, savedPath;
async function editSource(change) {
  const snapshot = await api('source', 'GET', 'me/private/snapshot'); const record = snapshot.records.find(r => r.kind === 'phrase' && r.id === sourcePhrase);
  const value = change(structuredClone(record.value));
  await api('source', 'POST', 'me/private/mutations', { generation: snapshot.generation, requestId: randomUUID(), changes: [{ kind: 'phrase', id: sourcePhrase, expectedVersion: record.version, value }], newAssets: [] });
}
async function verify() {
  service = startServer(); await until(async () => (await fetch(base + '/health')).ok);
  const admin = await api('admin', 'POST', 'login', { username: 'qa-admin', password: initial }); tokens.admin = admin.token;
  await api('admin', 'PUT', 'password', { currentPassword: initial, password });
  for (const [key, username] of [['source', '001'], ['recipient', '002']]) {
    users[key] = await api('admin', 'POST', 'users', { username, password });
    const session = await api(key, 'POST', 'login', { username, password }); tokens[key] = session.token;
    await api(key, 'PUT', 'password', { currentPassword: password, password });
  }
  await startClient('source'); await login('001');
  await check('来源本人同步图文附件，开放共享先选择范围再生效', async () => {
    sourceRoot = await category('常用'); group = await category('二级分类', sourceRoot); secretRoot = await category('不分享');
    const [image] = await invoke('import_images', { paths: [path.join(repo, 'src-tauri/icons/icon.png')] });
    const categoryRecord = (await invoke('get_library')).categories.find(c => c.id === group);
    await invoke('save_category', { category: { ...categoryRecord, background: '#549eff' }, colorSource: 'manual' });
    const external = path.join(evidence, '原附件.txt'); await fs.writeFile(external, 'member-attachment');
    sourcePhrase = await invoke('save_phrase', { phrase: { id: '', rootId: sourceRoot, groupId: group, title: '成员验收话术', color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '成员联调内容' }, image, { kind: 'file', path: external, name: '原附件.txt' }] }] } });
    await invoke('save_common_phrase', { phrase: { id: '', text: '私人短语', position: 0 } });
    const preview = await invoke('preview_private_sync'); await invoke('confirm_private_sync', { request: { previewId: preview.id, choices: {} } }); await synced();
    const account = await invoke('get_team_status'); assert.equal(account.memberPhraseSync, true);
    const view = await settings('账号与同步');
    await until(() => view.getByRole('button', { name: '开启共享', exact: true }).isEnabled()); await click(view.getByRole('button', { name: '开启共享', exact: true }));
    assert.equal(await view.getByRole('radio', { name: '全部分类（包含今后新增分类）' }).isChecked(), true);
    const radios = view.getByRole('radio');
    assert.ok(await radios.evaluateAll(nodes => nodes.every(el => el.getBoundingClientRect().width === 15 && el.getBoundingClientRect().height === 15)));
    assert.ok(await view.locator('.member-root-choices').evaluate(el => el.scrollWidth <= el.clientWidth));
    await view.getByRole('radio', { name: '指定分类', exact: true }).check();
    const root = view.getByRole('checkbox', { name: '常用', exact: true }); await root.waitFor(); assert.equal(await root.isChecked(), false);
    assert.equal(await view.getByRole('checkbox').count(), 2);
    const choice = await root.evaluate(el => { const label = el.closest('label').getBoundingClientRect(), box = el.getBoundingClientRect(); return { direction: getComputedStyle(el.closest('label')).flexDirection, labelLeft: label.left, boxLeft: box.left, labelHeight: label.height }; });
    assert.equal(choice.direction, 'row'); assert.ok(choice.boxLeft - choice.labelLeft < 2); assert.ok(choice.labelHeight < 36);
    await root.check(); assert.equal(await view.getByRole('button', { name: '确认共享', exact: true }).isEnabled(), true);
    await view.screenshot({ path: path.join(evidence, 'share-scope.png') }); await click(view.getByRole('button', { name: '确认共享', exact: true })); await view.locator('dialog').waitFor({ state: 'hidden' });
    const overview = await invoke('get_member_overview', { sessionEpoch: account.sessionEpoch }); grant = overview.sharing; assert.deepEqual(grant.rootIds, [sourceRoot]);
    await closeView(view);
  });
  await startClient('recipient-a'); await login('002');
  await check('接收方不启用本人同步即可使用，分类同名隔离、两级只读且个人库不混入缓存', async () => {
    const root = await category('常用'); ownId = await invoke('save_phrase', { phrase: { id: '', rootId: root, groupId: null, title: '本人保留', color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '本人内容' }] }] } });
    assert.equal((await invoke('get_private_status')).enabled, false);
    const view = await settings('共享话术'); await until(() => view.getByRole('button', { name: '选择成员', exact: true }).isEnabled());
    await click(view.getByRole('button', { name: '选择成员', exact: true }));
    const dialog = view.getByRole('dialog', { name: '管理订阅' });
    await dialog.getByRole('combobox', { name: /001.*订阅状态/ }).selectOption('active');
    const member = await memberView(v => v.phrases.length === 1);
    await dialog.getByRole('button', { name: '关闭弹窗', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    oldKey = member.phrases[0].id;
    assert.equal(member.categories.length, 2); assert.ok(member.categories.every(c => c.readOnly)); assert.ok(!member.phrases[0].shortcut);
    const categories = page.locator('.category-tabs button:not(.add-category)');
    await until(() => categories.count(), n => n === 2);
    assert.deepEqual(await categories.allInnerTexts(), ['常用', '常用']);
    assert.equal(await categories.nth(0).locator('svg').count(), 0);
    assert.equal(await categories.nth(1).locator('svg').count(), 1);
    assert.match(await categories.nth(1).getAttribute('aria-label'), /001.*只读/);
    const sharedTab = categories.nth(1);
    const box = await sharedTab.boundingBox();
    const clientX = Math.floor(box.x + box.width / 2), clientY = Math.floor(box.y + box.height / 2);
    await sharedTab.dispatchEvent('mouseover', { bubbles: true, clientX, clientY });
    const tooltip = page.getByRole('tooltip');
    await tooltip.waitFor();
    assert.match(await tooltip.innerText(), /来自.*001.*只读/);
    const bounds = await tooltip.evaluate(el => ({ x: el.offsetLeft, y: el.offsetTop, height: el.offsetHeight }));
    assert.ok(bounds.height <= box.height, '单行来源提示应比分类按钮紧凑');
    assert.ok(bounds.x > clientX && bounds.x < clientX + 16 && bounds.y > clientY && bounds.y < clientY + 20, '从鼠标停留处展开');
    await sharedTab.dispatchEvent('mouseout', { bubbles: true });
    await tooltip.waitFor({ state: 'hidden' });
    await click(categories.nth(1)); await page.getByRole('button', { name: '二级分类', exact: true }).waitFor(); assert.equal(await page.locator('.group-edit').count(), 0);
    await page.screenshot({ path: path.join(evidence, 'mixed-readonly.png') });
    await page.locator(`[data-row="${oldKey}"]`).dispatchEvent('contextmenu', { clientX: 40, clientY: 160 });
    assert.equal(await page.getByRole('menuitem', { name: '编辑', exact: true }).count(), 0); assert.equal(await page.getByRole('menuitem', { name: '复制到共享话术', exact: true }).count(), 0);
    await page.screenshot({ path: path.join(evidence, 'readonly-actions.png') }); await page.keyboard.press('Escape');
    const own = await invoke('get_library'); assert.equal(own.phrases.length, 1); assert.equal(own.phrases[0].id, ownId); assert.equal(own.categories.length, 1);
    assert.equal(member.categories.find(c => c.parentId).background, '#549eff');
    await assert.rejects(invoke('save_category', { category: { ...member.categories[0], name: '禁止修改' } }));
    await assert.rejects(invoke('save_phrase', { phrase: { ...member.phrases[0], title: '禁止修改' } }));
    const syncLabel = await view.locator('.private-sync-settings .sync-row > strong').evaluate(el => { const range = document.createRange(); range.selectNodeContents(el.firstChild); return { wrap: getComputedStyle(el).whiteSpace, lines: range.getClientRects().length }; });
    assert.equal(syncLabel.wrap, 'nowrap'); assert.equal(syncLabel.lines, 1);
    await view.screenshot({ path: path.join(evidence, 'account-sharing.png') }); await closeView(view);
  });
  if (subscriptionsOnly) {
    await check('多来源同名分类独立，增订保留原素材，隐藏撤下旧引用，取消后只保留原来源', async () => {
      const original = await memberView(v => v.phrases.length === 1 && v.phrases[0].ready);
      const root = randomUUID(), id = randomUUID();
      const snapshot = await api('admin', 'GET', 'me/private/snapshot');
      await api('admin','POST','me/private/mutations', {
        generation:snapshot.generation,requestId:randomUUID(),newAssets:[],changes:[
          {kind:'category', id:root,expectedVersion:0,value:{id:root,name:'常用',parentId:null,position:0,background:''}},
          {kind:'phrase', id,expectedVersion:0,value:{id,rootId:root,groupId:null,title:'成员验收话术',color:'',background:'',shortcut:'',position:0,segments:[{blocks:[{kind:'text',text:'另一个来源'}]}]}},
        ],
      });
      const extra=await api('admin','PUT','me/phrase-sharing',{enabled:true,mode:'all',rootIds:[],expectedVersion:0});
      const view=await settings('共享话术');
      const change = async (mode) => {
        await click(view.getByRole('button',{name:'管理订阅',exact:true}));
        const dialog=view.getByRole('dialog',{name:'管理订阅'});
        const state = dialog.getByRole('combobox',{name:/qa-admin.*订阅状态/});
        await state.selectOption(mode);
        await until(async () => await state.isEnabled() && await state.inputValue() === mode);
        if (mode === 'active') {
          for (const theme of ['default','green','blue','black','pink','lavender','orange','windows']) {
            const fits = await dialog.evaluate((el, theme) => {
              document.documentElement.dataset.theme = theme;
              return [...el.querySelectorAll('.member-sources label')].every(row =>
                row.scrollWidth <= row.clientWidth && row.querySelector('span').clientWidth > row.querySelector('select').clientWidth);
            }, theme);
            assert.ok(fits, theme+' 订阅来源与状态应完整显示');
          }
          await view.evaluate(() => document.documentElement.dataset.theme = 'default');
          await view.screenshot({path:path.join(evidence,'subscriptions.png')});
        }
        await dialog.getByRole('button',{name:'关闭弹窗',exact:true}).click();
        await dialog.waitFor({state:'hidden'});
        // 订阅保存后会再核对目录。等提交保护解除后再进行下一项操作或请求关窗。
        await until(() => view.getByRole('button',{name:'管理订阅',exact:true}).isEnabled());
      };
      await change('active');
      const both=await memberView(v=>v.phrases.length===2);
      assert.equal(new Set(both.categories.filter(c=>!c.parentId).map(c=>c.id)).size,2);
      assert.equal(both.phrases[0].ready,true);
      assert.ok(both.subscription.version > original.subscription.version);
      const hits=await invoke('search_scoped_content',{query:'成员验收',scope:'phrases'});
      assert.equal(hits.length,2);
      assert.equal(new Set(hits.map(hit=>hit.sourceLabel)).size,2);
      await change('hidden');
      await memberView(v=>v.phrases.length===1&&v.phrases[0].contentRef.grantId===grant.id);
      const overview=await api('recipient','GET','me/phrase-grants');
      assert.deepEqual(overview.sources.hiddenIds,[extra.id]);
      await assert.rejects(invoke('save_member_shortcut',{sessionEpoch:both.sessionEpoch,id:both.phrases[1].id,shortcut:'Ctrl+K'}));
      await change('none');
      assert.deepEqual((await api('recipient','GET','me/phrase-grants')).sources.grantIds,[grant.id]);
      await closeView(view);
    });
    return;
  }
  await check('分享话术个人快捷键独立保存，同键候选一次粘贴图文和附件', async () => {
    const epoch = (await invoke('get_team_status')).sessionEpoch;
    const bind = shortcut => invoke('save_member_shortcut', { id: oldKey, shortcut, sessionEpoch: epoch });
    await assert.rejects(invoke('save_member_shortcut', { id: oldKey, shortcut: 'Ctrl+K', sessionEpoch: epoch - 1 }));
    await bind('Control+K');
    assert.equal((await invoke('get_member_view')).phrases[0].shortcut, 'Ctrl+K');
    await assert.rejects(invoke('validate_phrase_shortcut', { id: ownId, shortcut: 'Ctrl+K+Y' }));
    const own = (await invoke('get_library')).phrases.find(p => p.id === ownId);
    await assert.rejects(invoke('save_phrase', { phrase: { ...own, shortcut: 'Ctrl+K+Y' } }));
    await bind(''); assert.equal((await invoke('get_member_view')).phrases[0].shortcut, '');
    await bind('Ctrl+Shift+F11');
    await invoke('save_phrase', { phrase: { ...own, shortcut: 'Ctrl+Shift+F11' } });
    const settings = (await invoke('get_library')).settings;
    await assert.rejects(invoke('save_settings', { settings: { ...settings, sequenceHotkeys: true, sequenceBindings: ['Ctrl+Shift+F11', ...settings.sequenceBindings.slice(1)] } }));
    await invoke('save_settings', { settings: { ...settings, dock: false, dockCommon: false, edgeAutoHide: false, customHotkeys: true, globalPhraseHotkeys: true, sequenceHotkeys: false } });
    const run = promisify(execFile), events = path.join(evidence, 'shortcut-host.json'), controls = path.join(evidence, 'shortcut-control.json');
    const ps = args => run('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, encoding: 'utf8' });
    const native = async args => JSON.parse((await ps(['-File', path.join(repo, 'tests/native-driver.ps1'), ...args])).stdout);
    const fixture = path.join(evidence, 'ShanyuDockHost.exe');
    await ps(['-File', path.join(repo, 'tests/build-dock-host.ps1'), '-OutputPath', fixture]);
    const host = spawn(fixture, [events, controls], { windowsHide: true, stdio: 'ignore' });
    try {
      const info = await until(async () => JSON.parse(await fs.readFile(events, 'utf8')));
      await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await delay(350);
      await native(['-Action', 'key', '-Key', '122', '-Ctrl', '-Shift']);
      const payload = await until(() => invoke('get_shortcut_candidates'));
      assert.equal(payload.memberEpoch, epoch);
      const ownLibrary = await invoke('get_library');
      const ownKey = `private:${ownLibrary.libraryId}:phrase:${ownId}:${ownLibrary.privateRevisions[`phrase:${ownId}`]}`;
      assert.deepEqual(payload.phrases.map(p => p.id).sort(), [ownKey, oldKey].sort());
      const index = payload.phrases.findIndex(p => p.id === oldKey); assert.ok(index >= 0);
      await invoke('submit_shortcut_candidate', { index, mode: 'insert' });
      const result = await until(async () => JSON.parse(await fs.readFile(events, 'utf8')), data => data.events.some(event => event.kind === 'paste-files'));
      await assertMemberPaste(result, native);
      await native(['-Action', 'key', '-Key', '122', '-Ctrl', '-Shift']); await until(() => invoke('get_shortcut_candidates'));
      await bind(''); assert.equal(await invoke('get_shortcut_candidates'), null);
      await bind('Ctrl+Shift+F11');
    } finally { host.kill(); }
    await invoke('save_phrase', { phrase: { ...own, shortcut: '' } });
    const source = await api('source', 'GET', 'me/private/snapshot');
    assert.equal(source.records.find(r => r.kind === 'phrase' && r.id === sourcePhrase).value.shortcut, '');
  });
  await check('本人同步未开启，成员内容未变化，联网重启无需重新设置即可实际唤起候选', async () => {
    await startClient('recipient-a');
    await memberView(v => v.state === '已同步' && v.phrases[0]?.shortcut === 'Ctrl+Shift+F11');
    assert.equal((await invoke('get_private_status')).enabled, false);
    await memberCandidate(true, false, () => invoke('team_logout')); await memberCandidate(false);
    await login('002'); await memberView(v => v.phrases[0]?.shortcut === 'Ctrl+Shift+F11'); await memberCandidate();
  });
  await check(verifyIme ? '成员 Y+C 重启后候选与微软组字共存，开启和关闭快捷键单按 Y 都正常组字' : '成员 Y+C 保存后重启，无需重新设置即可唤起候选且原始字母保留', async () => {
    await invoke('save_member_shortcut', { id: oldKey, shortcut: 'Y+C', sessionEpoch: (await invoke('get_team_status')).sessionEpoch });
    const settings = (await invoke('get_library')).settings;
    await invoke('save_settings', { settings: { ...settings, globalPhraseHotkeys: false } });
    await startClient('recipient-a'); await memberView(v => v.phrases[0]?.shortcut === 'Y+C');
    await memberCandidate(true, true);
    const host = JSON.parse(await fs.readFile(path.join(evidence, 'restart-host.json'), 'utf8'));
    if (!verifyIme) { assert.ok(host.draft.includes('yc')); assert.equal(host.draft.replace('yc', ''), '已有草稿：'); }
    await invoke('save_member_shortcut', { id: oldKey, shortcut: 'Ctrl+Shift+F11', sessionEpoch: (await invoke('get_team_status')).sessionEpoch });
  });
  await check('同步后图片与附件自动缓存，主搜索与全部搜索都保留成员来源', async () => {
    // 重启／注销回归后默认回到本人分类；切回成员分类核对后台缓存后的展示。
    await click(page.locator('.category-tabs').getByRole('button', { name: /001.*只读/ }));
    await memberView(v => v.phrases[0]?.segments[0].blocks.find(b => b.kind === 'image')?.path);
    const ready = await memberView(v => v.phrases[0]?.ready);
    savedPath = ready.phrases[0].segments[0].blocks.find(b => b.kind === 'file').path; assert.equal(await fs.readFile(savedPath, 'utf8'), 'member-attachment');
    for (const scope of ['private', 'all']) { const hits = await invoke('search_scoped_content', { query: '成员验收', scope }); assert.equal(hits.length, 1); assert.equal(hits[0].phrase.contentRef.source, 'member'); assert.match(hits[0].sourceLabel, /001/); }
    await until(() => invoke('get_member_view'), v => v.phrases[0].ready); assert.equal((await invoke('get_library')).phrases.length, 1);
  });
  if (!verifyIme) await check('成员双键候选只清理触发范围，文字图片附件共用一次粘贴', async () => {
    const epoch = (await invoke('get_team_status')).sessionEpoch;
    await invoke('save_member_shortcut', { id: oldKey, shortcut: 'Y+C', sessionEpoch: epoch });
    try { await memberCandidate(true, true, undefined, true); }
    finally { await invoke('save_member_shortcut', { id: oldKey, shortcut: 'Ctrl+Shift+F11', sessionEpoch: epoch }); }
  });
  await startClient('recipient-b'); await login('002');
  await check('同账号第二设备读取使用选择，停止会清除缓存并同步回第一设备', async () => {
    const member = await memberView(v => v.phrases.length === 1); const account = await invoke('get_team_status');
    assert.equal(member.phrases[0].shortcut, '', '个人绑定不应从其他设备同步');
    assert.equal((await api('source', 'GET', 'me/phrase-grants')).users.length, 1);
    await invoke('set_member_subscription', { sessionEpoch: account.sessionEpoch, request: { grantId: null, expectedVersion: member.subscription.version } }); await memberView(v => !v.subscription.grantId && !v.phrases.length);
    assert.equal((await api('source', 'GET', 'me/phrase-grants')).users.length, 0);
    await startClient('recipient-a'); await memberView(v => !v.subscription.grantId && !v.phrases.length);
    const nextAccount = await invoke('get_team_status'), overview = await invoke('get_member_overview', { sessionEpoch: nextAccount.sessionEpoch });
    await invoke('set_member_subscription', { sessionEpoch: nextAccount.sessionEpoch, request: { grantId: grant.id, expectedVersion: overview.subscription.version } });
    const next = await memberView(v => v.phrases.length === 1); oldKey = next.phrases[0].id;
    assert.equal(next.phrases[0].shortcut, 'Ctrl+Shift+F11');
    await invoke('download_member_materials', { ids: [oldKey], attachments: true });
  });
  await check('共享范围和人数同一行，名单排序滚动、Esc关闭及焦点恢复；暂停与离线状态明确', async () => {
    await startClient('source');
    const extra = [];
    for (let n = 3; n <= 14; n++) {
      const username = `m${String(n).padStart(3, '0')}`;
      await api('admin', 'POST', 'users', { username, displayName: n === 3 ? '测试成员' : '', password });
      tokens[username] = (await api(username, 'POST', 'login', { username, password })).token;
      await api(username, 'PUT', 'password', { currentPassword: password, password });
      await api(username, 'PUT', 'me/phrase-subscription', { grantId: grant.id, expectedVersion: 0 }); extra.push(username);
    }
    const view = await settings();
    const count = view.getByRole('button', { name: '13 人使用', exact: true }); await count.waitFor();
    assert.match(await count.locator('..').innerText(), /已选 1 个分类.*13 人使用/s);
    const summaryLayout = () => count.evaluate(el => { const range = el.parentElement.firstElementChild.getBoundingClientRect(); const count = el.getBoundingClientRect(); return { delta: Math.abs(range.top + range.height / 2 - count.top - count.height / 2), left: count.left, right: range.right }; });
    assert.ok((await summaryLayout()).delta < 3);
    assert.ok(await view.locator('.account-user').evaluate(el => { const name = el.querySelector('.account-user-name').getBoundingClientRect(), role = el.querySelector('small').getBoundingClientRect(); return Math.abs(name.top-role.top) < 4 && name.right <= role.left; }));
    const cdp = await context.newCDPSession(view);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 480, height: 620, deviceScaleFactor: 1, mobile: false });
    assert.ok((await summaryLayout()).delta < 3);
    assert.ok(await view.locator('.account-user').evaluate(el => { const name = el.querySelector('.account-user-name').getBoundingClientRect(), role = el.querySelector('small').getBoundingClientRect(); return Math.abs(name.top-role.top) < 4 && name.right <= role.left; }));
    assert.ok(await view.locator('.sync-sharing-settings').evaluateAll(sections => sections.length === 2 && sections.every(el => el.scrollWidth <= el.clientWidth)));
    await view.screenshot({ path: path.join(evidence, 'narrow-sharing.png') });
    await cdp.send('Emulation.clearDeviceMetricsOverride'); await cdp.detach();

    assert.equal(await view.getByRole('button', { name: '重连', exact: true }).count(), 0);
    assert.equal(await view.locator('.sync-sharing-settings').count(), 2);
    assert.equal(await view.locator('.sync-sharing-settings .sync-row').count(), 3);
    assert.ok(await view.locator('.shared-library-settings .sync-row').evaluate(el => { const label = el.querySelector('strong').getBoundingClientRect(), button = el.querySelector('button').getBoundingClientRect(); return Math.abs(label.top + label.height / 2 - button.top - button.height / 2) < 3 && el.scrollWidth <= el.clientWidth; }));
    assert.ok(await view.locator('.sync-sharing-settings').evaluateAll(sections => sections.length === 2 && sections.every(el => el.scrollWidth <= el.clientWidth)));
    await count.focus(); await click(count);
    const dialog = view.getByRole('dialog', { name: '使用成员（13）' }); await dialog.waitFor();
    await until(() => dialog.locator('tbody tr').count(), n => n === 13);
    const names = await dialog.locator('tbody td:first-child').allTextContents();
    assert.equal(names[0], '002'); assert.equal(names[1], '测试成员（m003）'); assert.equal(names.at(-1), 'm014');
    assert.ok((await dialog.locator('tbody td:last-child').allTextContents()).every(text => text === '常用'));
    await dialog.getByRole('columnheader', { name: '使用分类', exact: true }).waitFor();
    assert.ok(await dialog.locator('.account-panel-body').evaluate(el => el.scrollHeight > el.clientHeight));
    // 磨砂主题的表面色可为透明，名单背景应跟随当前主题。
    const colors = await dialog.locator('.account-panel-body').evaluate(el => {
      const surface = document.createElement('span');
      surface.style.backgroundColor = 'var(--theme-surface)';
      el.append(surface);
      const expected = getComputedStyle(surface).backgroundColor;
      surface.remove();
      return { expected, actual: getComputedStyle(el).backgroundColor };
    });
    assert.equal(colors.actual, colors.expected);
    assert.ok(await dialog.evaluate(el => el.querySelector('.account-panel-body').getBoundingClientRect().bottom < el.querySelector('.dialog-actions').getBoundingClientRect().top));
    await view.screenshot({ path: path.join(evidence, 'usage-members.png') });
    await view.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
    assert.equal(await count.evaluate(el => document.activeElement === el), true);
    await click(view.getByRole('button', { name: '暂停同步', exact: true }));
    await view.getByText('同步已暂停，共享保留最后同步内容。').waitFor();
    await view.screenshot({ path: path.join(evidence, 'unified-sharing.png') });
    service.kill(); await until(() => service.exitCode !== null || service.signalCode !== null);
    await assert.rejects(invoke('team_refresh')); await click(count);
    await dialog.getByText('离线数据', { exact: true }).waitFor();
    await view.screenshot({ path: path.join(evidence, 'offline-users.png') });
    await click(dialog.getByRole('button', { name: '关闭', exact: true }));
    await view.getByRole('button', { name: '重连', exact: true }).waitFor();
    service = startServer(); await until(async () => (await fetch(base + '/health')).ok);
    // 后台可能已自动重连并撤下按钮；在同一浏览器任务内查找和点击，避免等待已消失的入口。
    await view.evaluate(() => Array.from(document.querySelectorAll('button')).find(button => button.textContent === '重连')?.click());
    await view.getByRole('button', { name: '重连', exact: true }).waitFor({ state: 'hidden' });
    for (const username of extra) await api(username, 'PUT', 'me/phrase-subscription', { grantId: null, expectedVersion: 1 });
    await until(async () => (await api('source', 'GET', 'me/phrase-grants')).users.length, n => n === 1);
    await closeView(view); await startClient('recipient-a'); await memberView(v => v.phrases[0]?.ready);
  });
  await check('断网与离线重启保留完整缓存，联网后恢复授权核验', async () => {
    service.kill(); await until(() => service.exitCode !== null || service.signalCode !== null);
    await assert.rejects(invoke('team_refresh')); assert.equal((await invoke('get_team_status')).offline, true);
    await startClient('recipient-a'); const cached = await memberView(v => v.state === '离线' && v.phrases[0]?.ready); oldKey = cached.phrases[0].id; assert.equal(cached.phrases[0].shortcut, 'Ctrl+Shift+F11');
    await memberCandidate();
    service = startServer(); await until(async () => (await fetch(base + '/health')).ok); await invoke('team_refresh');
    await memberView(v => v.state === '已同步' && v.phrases.length === 1);
    await memberCandidate();
  });
  await check('来源编辑经 SSE 更新，旧引用拒绝；移出范围撤下正文及素材', async () => {
    await editSource(value => ({ ...value, title: '来源已更新' })); const edited = await memberView(v => v.phrases[0]?.title === '来源已更新');
    assert.notEqual(edited.phrases[0].id, oldKey); assert.equal(edited.phrases[0].shortcut, 'Ctrl+Shift+F11');
    await assert.rejects(invoke('save_member_shortcut', { id: oldKey, shortcut: '', sessionEpoch: (await invoke('get_team_status')).sessionEpoch }));
    await assert.rejects(invoke('show_phrase_preview', { id: oldKey, anchor: { left: 0, top: 0, right: 50, bottom: 50 } }));
    await editSource(value => ({ ...value, rootId: secretRoot, groupId: null })); await memberView(v => v.phrases.length === 0);
    await memberCandidate(false);
    const oldPath = edited.phrases[0].segments[0].blocks.find(b => b.kind === 'file').path; await assert.rejects(fs.access(oldPath));
    await editSource(value => ({ ...value, rootId: sourceRoot, groupId: group })); const restored = await memberView(v => v.phrases.length === 1); oldKey = restored.phrases[0].id;
  });
  await check('来源停止分享立即撤下缓存，重新分享不自动恢复使用，退出清理成员缓存', async () => {
    await memberCandidate(true, false, async () => {
      await api('source', 'PUT', `me/phrase-sharing`, { enabled: false, mode: "selected", rootIds: [], expectedVersion: grant.version });
      await memberView(v => !v.phrases.length && !v.subscription.grantId);
    });
    await memberCandidate(false);
    await assert.rejects(invoke('download_member_materials', { ids: [oldKey], attachments: true }));
    const overview = await api('source', 'GET', 'me/phrase-grants'); grant = overview.sharing;
    await api('source', 'PUT', `me/phrase-sharing`, { enabled: true, mode: "selected", rootIds: [sourceRoot], expectedVersion: grant.version });
    const after = await invoke('get_member_view'); assert.equal(after.subscription.grantId, null); assert.equal(after.phrases.length, 0);
    assert.equal((await invoke('get_library')).phrases[0].id, ownId);
  });
  await check('修改连接预填当前值，认证失败保留原连接；切换账号隔离本人内容', async () => {
    const view = await settings();
    const before = await invoke('get_team_status');
    const trigger = view.getByRole('button', { name: '修改连接', exact: true }); await click(trigger);
    const dialog = view.getByRole('dialog', { name: '修改连接', exact: true }); await dialog.waitFor();
    assert.equal(await dialog.getByLabel('服务地址', { exact: true }).inputValue(), base);
    assert.equal(await dialog.getByLabel('用户名', { exact: true }).inputValue(), '002');
    assert.equal(await dialog.getByLabel('密码', { exact: true }).inputValue(), '');
    await view.screenshot({ path: path.join(evidence, 'modify-connection.png') });
    await dialog.getByLabel('服务地址', { exact: true }).fill(base + '/invalid');
    await dialog.getByLabel('密码', { exact: true }).fill(password);
    await click(dialog.getByRole('button', { name: '连接', exact: true })); await dialog.getByRole('alert').waitFor();
    const failed = await invoke('get_team_status'); assert.equal(failed.sessionEpoch, before.sessionEpoch); assert.equal(failed.user.id, before.user.id);
    await dialog.getByLabel('服务地址', { exact: true }).fill(base);
    await dialog.getByLabel('用户名', { exact: true }).fill('001');
    await dialog.getByLabel('密码', { exact: true }).fill('incorrect-password');
    await click(dialog.getByRole('button', { name: '连接', exact: true }));
    await until(() => dialog.getByRole('alert').innerText(), text => text.includes('用户名') && text.includes('密码'));
    assert.equal((await invoke('get_team_status')).sessionEpoch, before.sessionEpoch);
    await dialog.getByLabel('密码', { exact: true }).fill('');
    await dialog.getByLabel('密码', { exact: true }).fill(password);
    await click(dialog.getByRole('button', { name: '连接', exact: true }));
    await dialog.waitFor({ state: 'hidden' }); await until(() => invoke('get_team_status'), value => value.user?.username === '001');
    assert.ok(!(await invoke('get_library')).phrases.some(p => p.id === ownId));
    await click(trigger); await dialog.waitFor(); await dialog.getByLabel('用户名', { exact: true }).fill('002');
    assert.equal(await dialog.getByLabel('密码', { exact: true }).inputValue(), '');
    await dialog.getByLabel('密码', { exact: true }).fill(password);
    await click(dialog.getByRole('button', { name: '连接', exact: true })); await dialog.waitFor({ state: 'hidden' });
    await until(() => invoke('get_library'), value => value.phrases.some(p => p.id === ownId));
    await closeView(view); await invoke('team_logout'); assert.equal((await invoke('get_member_view')).phrases.length, 0);
  });
}
try {
  await verify();
  assert.deepEqual(faults, []);
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify({ checks, keyboard, clientVersion: await invoke('plugin:app|version'), limits: subscriptionsOnly ? ['仅验证分享与订阅，未执行系统键盘或投递测试'] : ['真实 Windows WebView2、IPC、SQLite、凭据和回环 HTTP/SSE；接收方两个隔离设备轮流运行', '快捷键通过系统按键进入隔离宿主，缺失素材拒绝投递；投递使用系统剪贴板，仅核对宿主固定测试内容；未操作真实企业微信；局域网、代理、DPI和安装升级未验证'] }, null, 2));
  console.log('证据：' + evidence);
} catch (error) {
  await page?.screenshot({ path: path.join(evidence, 'failure.png') }).catch(() => {});
  await context?.pages().find(p => !p.isClosed() && p.url().includes('#settings'))?.screenshot({ path: path.join(evidence, 'failure-settings.png') }).catch(() => {});
  await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify({ checks, error: String(error) }, null, 2)); throw error;
} finally {
  if (page && !page.isClosed()) await invoke('team_logout').catch(() => {});
  await stopClient(); if (service?.exitCode === null) service.kill();
}
