import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

// 真实 WebView2、Rust IPC 和隔离 Hub；不使用用户数据、聊天投递、剪贴板或实体键鼠。
const repo = process.cwd(), evidence = path.join(repo, '.build', `registration-${Date.now()}`);
if (!process.env.SHANYU_TEAM_SERVER_EXE) throw new Error('请设置 SHANYU_TEAM_SERVER_EXE。');
await fs.mkdir(evidence, { recursive: true });
const executable = path.join(evidence, 'quickphrase-hub.exe');
await fs.copyFile(process.env.SHANYU_TEAM_SERVER_EXE, executable);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function port() {
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value;
}
async function until(work) {
  const end = Date.now() + 30000;
  while (Date.now() < end) { try { const result = await work(); if (result) return result; } catch {} await delay(80); }
  throw new Error('等待注册联调超时。');
}
const checks = [], check = async (name, work) => { await work(); checks.push(name); console.log('通过：' + name); };
const initial = randomUUID(), password = randomUUID(), userPassword = randomUUID();
const base = `http://127.0.0.1:${await port()}`, debug = await port();
let server, app, browser, main, settings, management, token;
const invoke = (view, command, args = {}) => view.evaluate(({ command, args }) => window.__TAURI_INTERNALS__.invoke(command, args), { command, args });
const api = async (method, route, body) => {
  const response = await fetch(`${base}/api/${route}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  assert.ok(response.ok, `隔离接口拒绝请求：${response.status}`); return response.json();
};
async function window(route, width, height, tab = '') {
  await invoke(main, 'plugin:webview|create_webview_window', { options: { label: route, url: `index.html#${route}?tab=${encodeURIComponent(tab)}`, title: `注册隔离验收:${route}`, width, height, x: -20000, y: -20000, focus: false, skipTaskbar: true, decorations: false, generalAutofillEnabled: false } });
  return until(() => browser.contexts()[0].pages().find(p => p.url().includes(`#${route}`)));
}
async function resize(view, label, width, height) {
  const scale = await view.evaluate(() => devicePixelRatio);
  const outer = await invoke(view, 'plugin:window|outer_size', { label }), inner = await invoke(view, 'plugin:window|inner_size', { label });
  const title = await invoke(view, 'plugin:window|title', { label });
  const driver = spawn('powershell.exe', ['-NoProfile', '-File', 'tests/native-driver.ps1', '-Action', 'move', '-ProcessId', String(app.pid), '-Title', title, '-X', '-20000', '-Y', '-20000', '-Width', String(Math.round(width * scale) + outer.width - inner.width), '-Height', String(Math.round(height * scale) + outer.height - inner.height)], { cwd: repo, windowsHide: true, stdio: 'ignore' });
  assert.equal(await new Promise(resolve => driver.once('exit', resolve)), 0);
  await until(() => view.evaluate(({ width, height }) => innerWidth === width && innerHeight === height, { width, height }));
}
async function layout(view) {
  assert.ok(await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '窗口出现横向溢出');
  const visible = await view.locator('dialog[open]').count();
  if (visible) assert.ok(await view.locator('dialog[open]').evaluate(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; }), '弹窗越出窗口');
}
const themes = ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange', 'windows'];
const legacy = http.createServer((req, res) => { res.writeHead(404); res.end(); });
await new Promise(resolve => legacy.listen(0, '127.0.0.1', resolve));
try {
  server = spawn(executable, [], { windowsHide: true, stdio: 'ignore', env: { ...process.env, QUICKPHRASE_DATA_DIR: path.join(evidence, 'server'), QUICKPHRASE_LISTEN: new URL(base).host, QUICKPHRASE_ADMIN_USERNAME: 'qa-admin', QUICKPHRASE_ADMIN_PASSWORD: initial } });
  await until(() => fetch(`${base}/health`).then(r => r.ok));
  token = (await api('POST', 'login', { username: 'qa-admin', password: initial })).token;
  await api('PUT', 'password', { currentPassword: initial, password });
  app = spawn(path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, SHANYU_TEST_DATA_DIR: path.join(evidence, 'client'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debug}` } });
  browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${debug}`));
  main = await until(() => browser.contexts()[0].pages().find(p => !new URL(p.url()).hash));
  await main.locator('.main-window').waitFor();
  settings = await window('settings', 594, 620, '账号');
  await settings.getByRole('button', { name: '注册账号', exact: true }).waitFor();
  await check('匿名查询、旧版本和地址错误不影响现有账号状态', async () => {
    assert.equal((await invoke(settings, 'team_registration', { server: base })).enabled, false);
    await assert.rejects(() => invoke(settings, 'team_registration', { server: `http://127.0.0.1:${legacy.address().port}` }), /升级服务端/);
    await assert.rejects(() => invoke(settings, 'team_registration', { server: 'file:///invalid' }), /HTTP/);
    assert.equal((await invoke(main, 'get_team_status')).user, null);
    await settings.getByLabel('服务地址', { exact: true }).fill(base);
    await settings.getByRole('button', { name: '注册账号', exact: true }).click();
    await settings.getByText('Error: 该闪云未开放自助注册。', { exact: true }).waitFor();
  });
  await check('管理员真实开关写入与公开查询一致', async () => {
    await invoke(main, 'team_login', { server: base, username: 'qa-admin', password });
    management = await window('user-management', 620, 620);
    const toggle = management.getByRole('switch', { name: '允许自助注册' });
    await until(() => toggle.isEnabled()); assert.equal(await toggle.isChecked(), false);
    await toggle.click(); await until(() => toggle.isEnabled()); await until(() => toggle.isChecked());
    assert.equal((await api('GET', 'registration')).enabled, true);
    await management.screenshot({ path: path.join(evidence, 'management-default.png') });
    await resize(management, 'user-management', 480, 440);
    for (const theme of themes) { await management.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme); await layout(management); }
    await management.screenshot({ path: path.join(evidence, 'management-minimum.png') });
  });
  await check('注册弹窗七套主题和 Windows 主题、最小窗口、密码校验、真实注册回填并登录', async () => {
    await invoke(main, 'team_logout');
    await settings.getByRole('button', { name: '注册账号', exact: true }).waitFor();
    await settings.getByLabel('服务地址', { exact: true }).fill(base);
    await settings.getByRole('button', { name: '注册账号', exact: true }).click();
    const dialog = settings.getByRole('dialog', { name: '注册账号' }); await dialog.waitFor();
    await resize(settings, 'settings', 480, 480);
    for (const theme of themes) { await settings.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme); await layout(settings); }
    await settings.screenshot({ path: path.join(evidence, 'registration-minimum.png') });
    await dialog.getByLabel('注册用户名').fill('qa-registered');
    await dialog.getByLabel('注册密码', { exact: true }).fill(userPassword);
    await dialog.getByLabel('确认密码', { exact: true }).fill('different-password');
    await dialog.getByRole('button', { name: '注册', exact: true }).click();
    await dialog.getByText('Error: 两次密码不一致。', { exact: true }).waitFor();
    await dialog.getByLabel('确认密码', { exact: true }).fill(userPassword);
    await dialog.getByRole('button', { name: '注册', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await settings.getByLabel('用户名', { exact: true }).inputValue(), 'qa-registered');
    assert.equal(await settings.getByLabel('密码', { exact: true }).inputValue(), '');
    assert.equal((await invoke(main, 'get_team_status')).user, null);
    await settings.getByLabel('密码', { exact: true }).fill(userPassword);
    await settings.getByRole('button', { name: '登录', exact: true }).click();
    await until(async () => (await invoke(main, 'get_team_status')).user?.username === 'qa-registered');
    const status = await invoke(main, 'get_team_status');
    assert.equal(status.user.admin, false); assert.equal(status.user.mustChangePassword, false); assert.deepEqual(status.teams, []);
    assert.equal(await settings.getByRole('button', { name: '账号管理', exact: true }).count(), 0);
  });
  await check('邀请与审核模式按服务端要求显示字段，经真实 IPC 提交并在审核通过后登录', async () => {
    await invoke(main, 'team_logout');
    const teamId = await api('POST', 'teams', { name: '自动分配验收' });
    const target = { teamId, role: 'editor', lifecycleVersion: 1 };
    for (const mode of ['invite', 'review']) {
      const { version } = await api('GET', 'workspace/registration');
      await api('PUT', 'workspace/registration', { mode, version });
      await settings.getByLabel('服务地址', { exact: true }).fill(base);
      await settings.getByRole('button', { name: '注册账号', exact: true }).click();
      const dialog = settings.getByRole('dialog', { name: '注册账号' });
      await dialog.waitFor();
      await layout(settings);
      assert.ok(await dialog.locator('button[type=submit]').evaluate(button => {
        const box = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
      }), '注册操作被滚动内容遮挡');
      if (mode === 'invite') {
        assert.ok(await dialog.getByLabel('确认密码', { exact: true }).evaluate(input => {
          const area = input.closest('.dialog-fields-scroll');
          return input.getBoundingClientRect().bottom <= area.getBoundingClientRect().bottom;
        }), '最小窗口未完整展示确认密码');
        await settings.screenshot({ path: path.join(evidence, 'invitation-minimum.png') });
        const { code } = await api('POST', 'workspace/invitations', { hours: 1, uses: 1, target });
        await dialog.getByLabel('邀请码').fill(code);
      } else assert.equal(await dialog.getByLabel('邀请码').count(), 0);
      const username = 'qa-' + mode;
      await dialog.getByLabel('注册用户名').fill(username);
      await dialog.getByLabel('注册密码', { exact: true }).fill(userPassword);
      await dialog.getByLabel('确认密码', { exact: true }).fill(userPassword);
      await dialog.getByRole('button', { name: mode === 'review' ? '提交申请' : '注册', exact: true }).click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(await settings.getByLabel('密码', { exact: true }).inputValue(), '');
      assert.equal((await invoke(main, 'get_team_status')).user, null);
      const policy = await api('GET', 'workspace/registration');
      if (mode === 'invite') assert.equal(policy.invites.length, 0);
      else {
        await settings.getByText('申请已提交，管理员通过后即可登录。', { exact: true }).waitFor();
        assert.equal(policy.pending[0].username, username);
        await api('POST', 'workspace/reviews', { ids: [policy.pending[0].id], decision: 'approve', target });
      }
    }
    await settings.getByLabel('密码', { exact: true }).fill(userPassword);
    await settings.getByRole('button', { name: '登录', exact: true }).click();
    await until(async () => (await invoke(main, 'get_team_status')).user?.username === 'qa-review');
    await until(async () => (await invoke(main,'get_team_status')).teams.some(item => item.teamId === teamId && item.role === 'editor'));
    await until(async () => (await api('GET','workspace/devices')).some(d => d.username === 'qa-review' && d.version && d.success && d.state === 'team'));
  });
  await check('当前一级分类一键折叠、逐组展开、切分类保留与七主题紧凑布局', async () => {
    const roots = [];
    for (let i = 0; i < 2; i++) {
      const root = await invoke(main, 'save_category', { category: { id: '', name: `折叠验收${i + 1}`, kind: 'phrase', parentId: null, position: i, background: '' } }); roots.push(root);
      for (let j = 0; j < 2; j++) {
        const groupId = await invoke(main, 'save_category', { category: { id: '', name: `二级${i + 1}-${j + 1}`, kind: 'phrase', parentId: root, position: j, background: '' } });
        await invoke(main, 'save_phrase', { phrase: { id: '', rootId: root, groupId, title: `验收话术${i + 1}-${j + 1}`, color: '', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '隔离测试内容' }] }] } });
      }
    }
    await main.getByRole('button', { name: '折叠验收1', exact: true }).click();
    await resize(main, 'main', 300, 400);
    const initialHeight = await main.locator('.scope-bar').evaluate(el => el.getBoundingClientRect().height);
    for (const theme of themes) {
      await main.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await main.getByRole('button', { name: '全部折叠', exact: true }).click();
      assert.equal(await main.locator('.content-list [data-row]').count(), 0);
      await main.getByRole('button', { name: '全部展开', exact: true }).click();
      assert.equal(await main.locator('.content-list [data-row]').count(), 2); await layout(main);
      assert.equal(await main.locator('.scope-bar').evaluate(el => el.getBoundingClientRect().height), initialHeight);
      const position = await main.locator('.scope-actions').evaluate(el => {
        const bar = el.closest('.scope-bar');
        const style = getComputedStyle(bar);
        const right = bar.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
        const [collapse, menu] = [...el.children].map(button => button.getBoundingClientRect());
        return { gap: menu.left - collapse.right, right, edge: menu.right, width: innerWidth, equal: collapse.width === menu.width };
      });
      assert.ok(position.gap >= 0 && position.gap <= 4 && Math.abs(position.edge - position.right) < 1 && position.edge <= position.width && position.equal,
        '分类操作按钮没有在右侧紧邻对齐：' + JSON.stringify(position));
    }
    await main.getByRole('button', { name: '全部折叠', exact: true }).click();
    await main.getByRole('button', { name: '二级1-1', exact: true }).click();
    assert.equal(await main.locator('.content-list [data-row]').count(), 1);
    await main.getByRole('button', { name: '全部折叠', exact: true }).click();
    await main.getByRole('button', { name: '折叠验收2', exact: true }).click();
    assert.equal(await main.locator('.content-list [data-row]').count(), 2);
    await main.getByRole('button', { name: '折叠验收1', exact: true }).click();
    assert.equal(await main.locator('.content-list [data-row]').count(), 0);
    await main.screenshot({ path: path.join(evidence, 'collapse-minimum.png') });
  });
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify({ checks, themes, limits: ['隔离回环服务；不代表生产部署、真实局域网、系统 DPI 或安装升级验收'] }, null, 2));
  console.log('证据：' + evidence);
} finally {
  // 先走产品退出，清除本次隔离账号的 Windows 凭据，再关闭自己的进程。
  if (main && !main.isClosed()) await invoke(main, 'team_logout').catch(() => {});
  await browser?.close().catch(() => {});
  for (const process of [app, server]) {
    if (process && process.exitCode === null) { const exited = new Promise(resolve => process.once('exit', resolve)); process.kill(); await exited; }
  }
  await new Promise(resolve => legacy.close(resolve));
}
