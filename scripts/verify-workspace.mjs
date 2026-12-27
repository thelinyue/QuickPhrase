import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';

// 隔离数据目录、浏览器上下文与回环端口。所有账号仅用于本次验收。
const executable = process.env.SHANYU_TEAM_SERVER_EXE;
if (!executable) throw new Error('请设置 SHANYU_TEAM_SERVER_EXE。');
const dir = path.resolve('.build', 'workspace-' + Date.now());
await mkdir(dir, { recursive: true });
const listener = net.createServer();
await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
const host = '127.0.0.1:' + listener.address().port,
  base = 'http://' + host;
await new Promise((resolve) => listener.close(resolve));
const initial = randomUUID(),
  password = randomUUID(),
  newPassword = randomUUID();
const server = spawn(executable, [], {
  windowsHide: true,
  stdio: 'ignore',
  env: {
    ...process.env,
    QUICKPHRASE_DATA_DIR: path.join(dir, 'data'),
    QUICKPHRASE_LISTEN: host,
    QUICKPHRASE_ADMIN_USERNAME: 'admin',
    QUICKPHRASE_ADMIN_PASSWORD: initial,
  },
});
let browser;
const errors = [];
async function login(username, secret) {
  const page = await browser.newPage({ viewport: { width: 1160, height: 820 } });
  page.setDefaultTimeout(7000);
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('Warning:')) errors.push(msg.text().slice(0, 180));
  });
  await page.goto(base);
  await page.locator('[name=username]').fill(username);
  await page.locator('[name=password]').fill(secret);
  await page.getByRole('button', { name: /登 *录/ }).click();
  await page.locator('[name=current]').fill(secret);
  await page.locator('[name=password]').fill(newPassword);
  await page.locator('[name=repeat]').fill(newPassword);
  await page.getByRole('button', { name: '保存密码' }).click();
  await page.locator('.navigation nav').waitFor();
  return page;
}
try {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(base + '/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await wait(100);
  }
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const admin = await login('admin', initial);
  const button = (p, name) =>
    p
      .locator('button')
      .filter({ hasText: new RegExp('^' + [...name].join(' *') + '$') })
      .or(p.getByRole('button', { name, exact: true }));
  const nav = (name) => admin.locator('.navigation nav').getByText(name, { exact: true });
  async function role(value) {
    await admin.getByLabel('售后支持角色').click();
    await admin
      .locator('.ant-select-item-option-content')
      .getByText(value, { exact: true })
      .or(admin.locator('.ant-select-item-option-content').filter({ hasText: value }))
      .first()
      .click();
  }
  await admin.getByText('近 5 分钟活跃设备').waitFor();
  await admin.screenshot({ path: path.join(dir, 'overview.png') });
  await nav('团队管理').click();
  await button(admin, '创建团队').click();
  await admin.getByLabel('团队名称').fill('售后支持');
  await button(admin, '确定').click();
  await admin.getByRole('heading', { name: '售后支持' }).waitFor();
  await nav('账号与权限').click();
  await button(admin, '创建账号').click();
  await admin.getByLabel('用户名', { exact: true }).fill('worker');
  await admin.getByLabel('初始密码').fill(password);
  await role('查看者');
  await button(admin, '核对变更').click();
  await button(admin, '确认保存').click();
  await admin.locator('.ant-table-row .result-link').filter({ hasText: 'worker' }).waitFor();
  await admin.locator('.ant-message-notice').waitFor({ state: 'detached' });
  await admin.screenshot({ path: path.join(dir, 'accounts.png') });
  await admin.setViewportSize({ width: 360, height: 800 });
  assert(await admin.locator('.view').evaluate((el) => el.scrollWidth <= el.clientWidth));
  await admin.screenshot({ path: path.join(dir, 'account-list-mobile.png'), animations: 'disabled' });
  await admin.getByLabel('搜索账号').fill('work');
  const employee = admin.locator('.ant-table-row .result-link').filter({ hasText: 'worker' });
  await employee.waitFor();
  assert.equal(await admin.locator('.ant-table-row .result-link').count(), 1);
  await employee.click();
  await admin.getByLabel('售后支持角色').waitFor();
  await admin.emulateMedia({ colorScheme: 'dark' });
  await admin.locator('.account-form .form-fields').evaluate((el) => (el.scrollTop = el.scrollHeight));
  assert(
    await admin.locator('.account-form').evaluate((form) => {
      const fields = form.querySelector('.form-fields'),
        actions = form.querySelector('.actions');
      const last = fields.querySelector('[role=switch]');
      return (
        last &&
        last.getBoundingClientRect().bottom <= actions.getBoundingClientRect().top &&
        actions.getBoundingClientRect().bottom <= innerHeight
      );
    }),
  );
  await admin.screenshot({ path: path.join(dir, 'account-mobile.png'), animations: 'disabled' });
  assert(await admin.locator('.ant-drawer-body').evaluate((el) => el.scrollWidth <= el.clientWidth));
  await admin.keyboard.press('Escape');
  await admin.locator('.account-form').waitFor({ state: 'detached' });
  await admin.emulateMedia({ colorScheme: 'light' });
  await admin.setViewportSize({ width: 1160, height: 820 });
  console.log('通过：初始改密、创建团队与原子入职');
  await nav('知识库').click();
  await button(admin, '新建知识').click();
  await admin.getByLabel('文章标题').fill('维修缺少发票');
  await admin.getByLabel('文章目录').fill('服务/保修');
  await admin.locator('.tiptap').fill('请提供购买凭证');
  await admin.getByLabel('内部提醒').fill('交主管复核');
  await admin.getByText('已保存', { exact: true }).waitFor();
  await admin.locator('input[type=file]').setInputFiles({
    name: '保修说明.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('维修服务'),
  });
  await admin.getByText('保修说明.txt', { exact: true }).waitFor();
  await button(admin, '发布文章').click();
  await admin.locator('article').getByText('请提供购买凭证').waitFor();
  const worker = await login('worker', password);
  await worker.locator('.navigation nav').getByText('知识库', { exact: true }).click();
  await worker.getByLabel('搜索标题、目录或正文').fill('购买凭证');
  await worker.locator('article').getByText('请提供购买凭证').waitFor();
  const attachment = worker.waitForEvent('download');
  await worker.getByRole('button', { name: /保修说明/ }).click();
  assert.equal((await attachment).suggestedFilename(), '保修说明.txt');
  await worker.screenshot({ path: path.join(dir, 'knowledge.png') });
  assert.equal(await button(worker, '编辑').count(), 0);
  await button(worker, '纠错').click();
  await worker.locator('textarea').fill('请补充电子凭证流程');
  await button(worker, '提交纠错').click();
  await worker.getByText('已提交纠错建议').waitFor();
  await button(admin, '纠错').click();
  await admin.getByText('请补充电子凭证流程').waitFor();
  await button(admin, '标为已处理').click();
  await admin.getByText('已处理', { exact: true }).waitFor();
  await admin.keyboard.press('Escape');
  await button(admin, '编辑').click();
  await admin.locator('.tiptap').fill('新草稿');
  await button(admin, '保存草稿').click();
  await admin.getByText('已保存', { exact: true }).waitFor();
  await worker.reload();
  await worker.locator('.navigation nav').getByText('知识库', { exact: true }).click();
  await worker.locator('article').getByText('请提供购买凭证').waitFor();
  for (const width of [1440, 1280, 1024]) {
    await worker.setViewportSize({ width, height: 820 });
    await worker.locator('article').getByText('请提供购买凭证').waitFor();
    assert(
      await worker.evaluate(
        () => document.querySelector('.view').scrollWidth <= document.querySelector('.view').clientWidth,
      ),
    );
  }
  await worker.emulateMedia({ colorScheme: 'dark' });
  await worker.waitForFunction(() => {
    const colors = getComputedStyle(document.querySelector('.ant-tree'));
    return (
      Number(colors.backgroundColor.match(/[0-9]+/)[0]) < 90 && Number(colors.color.match(/[0-9]+/)[0]) > 160
    );
  });
  await worker.screenshot({ path: path.join(dir, 'dark.png'), animations: 'disabled' });
  await worker.emulateMedia({ colorScheme: 'light' });
  await worker.setViewportSize({ width: 360, height: 800 });
  await worker.locator('.side').getByText('维修缺少发票').click();
  await worker.locator('article').getByText('请提供购买凭证').waitFor();
  assert(
    await worker.evaluate(
      () => document.querySelector('.view').scrollWidth <= document.querySelector('.view').clientWidth,
    ),
  );
  await worker.setViewportSize({ width: 390, height: 830 });
  await worker.screenshot({ path: path.join(dir, 'mobile.png'), animations: 'disabled' });
  assert(await worker.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log('通过：富文本发布、中文检索、草稿隔离、移动布局');
  await button(admin, '返回').click();
  await nav('账号与权限').click();
  await admin.locator('.ant-table-row .result-link').filter({ hasText: 'worker' }).click();
  await worker.setViewportSize({ width: 1160, height: 820 });
  async function changeRole(name) {
    await role(name);
    await button(admin, '核对变更').click();
    await button(admin, '确认保存').click();
    await admin.locator('.account-form').waitFor({ state: 'detached' });
    await admin
      .locator('.ant-table-row')
      .filter({ hasText: 'worker' })
      .getByText('售后支持 · ' + name)
      .waitFor();
    await employee.click();
  }
  await changeRole('编辑者');
  await button(worker, '编辑').click();
  await worker.locator('.tiptap').getByText('新草稿').waitFor();
  assert.equal(await button(worker, '发布文章').count(), 0);
  await button(worker, '返回').click();
  await changeRole('团队管理员');
  await button(worker, '文章更多操作').click();
  await worker.getByRole('menuitem', { name: '撤回' }).waitFor();
  await worker.keyboard.press('Escape');
  await button(worker, '编辑').click();
  await button(worker, '发布文章').waitFor();
  await worker.context().setOffline(true);
  await worker.getByRole('button', { name: '重试' }).waitFor({ timeout: 12000 });
  assert.equal(await worker.locator('.tiptap').isVisible(), false);
  await worker.context().setOffline(false);
  await worker.locator('.tiptap').getByText('新草稿').waitFor({ timeout: 15000 });
  await button(worker, '返回').click();
  console.log('通过：编辑者和团队管理员在线切换、断网隐藏及重连核权');
  await role('未加入');
  await button(admin, '核对变更').click();
  await button(admin, '确认保存').click();
  await worker.locator('article').waitFor({ state: 'detached', timeout: 14000 });
  await button(admin, '自助注册').click();
  await admin.getByText('审核注册', { exact: true }).click();
  await admin.getByText('待审核 · 0').waitFor();
  const guest = await browser.newPage({ viewport: { width: 390, height: 820 } });
  guest.setDefaultTimeout(8000);
  await guest.goto(base);
  await guest.getByText('注册', { exact: true }).click();
  await guest.locator('[name=username]').fill('申请者');
  await guest.locator('[name=password]').fill(password);
  await guest.locator('[name=repeat]').fill(initial);
  await button(guest, '提交申请').click();
  await guest.getByText('两次输入的密码不一致。').waitFor();
  await guest.locator('[name=repeat]').fill(password);
  await button(guest, '提交申请').click();
  await guest.getByText('申请已提交，管理员通过后即可登录。').waitFor();
  await guest.waitForFunction(() => document.activeElement?.getAttribute('name') === 'password');
  assert.equal(await guest.locator('[name=password]').inputValue(), '');
  assert.equal(await guest.locator('[name=username]').inputValue(), '申请者');
  await button(admin, '刷新注册设置').click();
  await button(admin, '通过').click();
  await admin.getByText('待审核 · 0').waitFor();
  await guest.locator('[name=password]').fill(password);
  await button(guest, '登录').click();
  await button(guest, '打开导航').click();
  await guest.locator('.profile').waitFor();
  await admin.getByText('邀请注册', { exact: true }).click();
  await admin.getByLabel('分配团队').click();
  await admin.locator('.ant-select-item-option-content').getByText('售后支持').first().click();
  await button(admin, '生成邀请').click();
  const link = await admin.getByLabel('邀请链接').inputValue();
  await guest.goto(link);
  await button(guest, '保留当前登录').click();
  await button(guest, '打开导航').waitFor();
  assert.equal(await guest.evaluate(() => location.hash), '');
  await guest.goto(link);
  await button(guest, '退出并注册').click();
  await guest.getByLabel('邀请码').waitFor();
  assert.equal(await guest.getByLabel('邀请码').inputValue(), new URL(link).hash.slice(8));
  assert.equal(await guest.evaluate(() => location.hash), '');
  console.log('通过：已登录账号可保留会话，或退出后带入邀请码');
  const visitor = await browser.newPage();
  visitor.setDefaultTimeout(8000);
  await visitor.goto(link);
  await visitor.getByLabel('邀请码').waitFor();
  assert.equal(await visitor.evaluate(() => location.hash), '');
  assert.equal(await visitor.getByLabel('邀请码').inputValue(), new URL(link).hash.slice(8));
  await visitor.screenshot({
    path: path.join(dir, 'register.png'),
    mask: [visitor.getByLabel('邀请码')],
    maskColor: '#dedede',
  });
  await visitor.locator('[name=username]').fill('邀请成员');
  await visitor.locator('[name=password]').fill(password);
  await visitor.locator('[name=repeat]').fill(password);
  await button(visitor, '注册').click();
  await visitor.getByText('注册成功，请登录。').waitFor();
  await visitor.waitForFunction(() => document.activeElement?.getAttribute('name') === 'password');
  await button(admin, '刷新注册设置').click();
  await admin.locator('.ant-empty-description').waitFor();
  await admin.getByText('开放注册', { exact: true }).click();
  await button(admin, '确定').click();
  await admin.locator('.ant-segmented-item-selected').getByText('开放注册').waitFor();
  await visitor.reload();
  await visitor.getByText('注册', { exact: true }).click();
  await visitor.locator('[name=username]').fill('邀请成员');
  await visitor.locator('[name=password]').fill(password);
  await visitor.locator('[name=repeat]').fill(password);
  await button(visitor, '注册').click();
  await visitor.getByText('这个用户名已经存在，请更换用户名或登录。').waitFor();
  await visitor.locator('[name=username]').fill('普通成员');
  await button(visitor, '注册').click();
  await visitor.getByText('注册成功，请登录。').waitFor();
  await admin.getByText('关闭注册', { exact: true }).click();
  await admin.locator('.ant-segmented-item-selected').getByText('关闭注册').waitFor();
  await visitor.reload();
  await button(visitor, '登录').waitFor();
  assert.equal(await visitor.getByRole('radio', { name: '注册', exact: true }).count(), 0);
  await nav('公共云文件').click();
  await admin
    .locator('input[type=file]')
    .setInputFiles({ name: '验收资料.txt', mimeType: 'text/plain', buffer: Buffer.from('workspace') });
  await admin.getByText('验收资料.txt', { exact: true }).waitFor();
  await nav('团队文件').click();
  await admin
    .locator('input[type=file]')
    .setInputFiles({ name: '内部资料.txt', mimeType: 'text/plain', buffer: Buffer.from('team') });
  await admin.getByText('内部资料.txt', { exact: true }).waitFor();
  await nav('共享话术').click();
  await button(admin, '新建分类').click();
  await admin.getByLabel('一级分类名称').fill('服务');
  await button(admin, '分类背景色').click();
  const categoryGrid = admin.getByRole('group', { name: '分类背景色' });
  await categoryGrid.waitFor();
  assert.equal(await categoryGrid.getByRole('button').count(), 32);
  await button(categoryGrid, '淡雅绿').click();
  await categoryGrid.waitFor({ state: 'hidden' });
  await button(admin, '确定').click();
  await button(admin, '新建话术').click();
  await admin.getByLabel('话术标题').fill('保修流程');
  const warranty = '您好，请提供购买凭证。\n' + '请核对型号、购买日期及序列号。'.repeat(8);
  await admin.getByLabel('正文', { exact: true }).fill(warranty);
  await button(admin, '保存并发布').click();
  await admin.getByText('保修流程', { exact: true }).waitFor();
  await button(admin, '新建话术').click();
  await admin.getByLabel('话术标题').fill('核对设备');
  const inks = admin.getByRole('group', { name: '标题色', exact: true });
  const backgrounds = admin.getByRole('group', { name: '背景色', exact: true });
  await button(admin, '标题色').click();
  await inks.waitFor();
  assert.equal(await inks.getByRole('button').count(), 9);
  await button(inks, '蓝色').click();
  await inks.waitFor({ state: 'hidden' });
  await button(admin, '背景色').click();
  await backgrounds.waitFor();
  assert.equal(await backgrounds.getByRole('button').count(), 8);
  await button(backgrounds, '翠绿').click();
  await backgrounds.waitFor({ state: 'hidden' });
  assert.equal(await button(admin, '标题色').getAttribute('aria-disabled'), 'true');
  const titleStyle = (locator) => locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return [style.color, style.backgroundColor];
  });
  const green = ['rgb(255, 255, 255)', 'rgb(0, 128, 95)'];
  const titleInput = admin.getByLabel('话术标题');
  await admin.waitForFunction(() => getComputedStyle(document.querySelector('#phrase-title')).backgroundColor === 'rgb(0, 128, 95)');
  assert.deepEqual(await titleStyle(titleInput), green);
  await button(admin, '背景色').click();
  await backgrounds.waitFor();
  await admin.screenshot({ path: path.join(dir, 'palette.png'), animations: 'disabled' });
  await admin.keyboard.press('Escape');
  await backgrounds.waitFor({ state: 'hidden' });
  const template = '设备：⟦QP1:{"name":"序列号","kind":"text","fill":"free","empty":"name"}⟧';
  await admin.getByLabel('正文', { exact: true }).fill(template);
  await button(admin, '保存并发布').click();
  const row = admin.locator('.ant-table-row').filter({ hasText: '核对设备' });
  await row.getByText('设备：【序列号】', { exact: true }).waitFor();
  const summary = row.locator('.phrase-summary');
  assert.deepEqual(await titleStyle(summary.locator('strong')), green);
  const fullText = admin.locator('.phrase-list .text:visible');
  const warrantyRow = admin.locator('.phrase-summary').filter({ hasText: '保修流程' });
  assert.ok(await warrantyRow.locator('.phrase-snippet').evaluate(el => el.scrollWidth > el.clientWidth));
  assert.ok((await row.boundingBox()).height <= 46);
  await admin.screenshot({ path: path.join(dir, 'phrases.png'), animations: 'disabled' });
  await admin.emulateMedia({ colorScheme: 'dark' });
  await admin.setViewportSize({ width: 360, height: 800 });
  await admin.getByText('返回列表', { exact: true }).waitFor();
  await warrantyRow.getByRole('button').click();
  assert.equal(await fullText.innerText(), warranty);
  await admin.screenshot({ path: path.join(dir, 'phrases-mobile.png'), animations: 'disabled' });
  assert.ok(await admin.locator('.detail').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await warrantyRow.getByRole('button').click();
  await admin.setViewportSize({ width: 1160, height: 820 });
  await admin.emulateMedia({ colorScheme: 'light' });
  await summary.getByRole('button').click();
  assert.equal(await fullText.innerText(), '设备：【序列号】');
  await summary.getByRole('button').click();
  const side = admin.locator('.workspace-split .side');
  const split = await side.boundingBox();
  assert.ok(Math.abs(split.width - 240) <= 1);
  const splitX = split.x + split.width, splitY = split.y + split.height / 2;
  await admin.mouse.move(splitX, splitY);
  await admin.mouse.down();
  await admin.mouse.move(splitX + 50, splitY, { steps: 6 });
  await admin.mouse.up();
  await admin.waitForFunction(() => Number(localStorage.getItem('shanyun.libraryWidth')) > 270);
  await button(row, '编辑').click();
  await button(admin, '背景色').click();
  await button(admin, '无背景').click();
  await backgrounds.waitFor({ state: 'hidden' });
  assert.equal((await titleStyle(titleInput))[0], 'rgb(22, 133, 255)');
  await button(admin, '标题色').click();
  await inks.waitFor();
  assert.equal(await button(inks, '蓝色').getAttribute('aria-pressed'), 'true');
  await admin.waitForFunction(() => document.activeElement?.matches('.palette-grid [aria-pressed="true"]'));
  await admin.screenshot({ path: path.join(dir, 'title-ink.png'), animations: 'disabled' });
  await admin.getByLabel('话术标题').click();
  const body = admin.getByLabel('正文', { exact: true });
  assert.equal(await body.inputValue(), '设备：');
  assert.equal(await body.isEditable(), true);
  await button(admin, '预览').click();
  await admin.getByRole('dialog').getByText('设备：【序列号】', { exact: true }).waitFor();
  await admin.keyboard.press('Escape');
  await admin.getByLabel('话术标题').fill('核对序列号');
  await button(admin, '保存并发布').click();
  await admin.getByText('核对序列号', { exact: true }).waitFor();
  console.log('通过：共享变量显示名称，修改标题时保护动态正文');
  await nav('我的话术').click();
  await button(admin, '新建分类').waitFor();
  assert.ok((await side.boundingBox()).width > 270);
  await button(admin, '新建分类').click();
  await admin.getByLabel('一级分类名称').fill('我的分类');
  await button(admin, '确定').click();
  await button(admin, '新建话术').click();
  await admin.getByLabel('话术标题').fill('我的模板');
  await admin.getByLabel('正文', { exact: true }).fill('编号');
  await button(admin, '插入变量').click();
  await admin.getByLabel('变量名称').fill('设备编号');
  await button(admin, '确定').click();
  await admin
    .locator('input[type=file]')
    .last()
    .setInputFiles({ name: '个人附件.txt', mimeType: 'text/plain', buffer: Buffer.from('personal') });
  await admin.getByText('个人附件.txt', { exact: true }).waitFor();
  await button(admin, '添加一段').click();
  await admin.getByLabel('正文 2-1').fill('请核对');
  await button(admin, '保存').click();
  await admin.getByText('我的模板', { exact: true }).waitFor();
  await nav('同步与备份').click();
  const personalBackup = admin.waitForEvent('download');
  await button(admin, '下载个人备份').click();
  const savedPersonal = await personalBackup;
  assert.equal(await savedPersonal.failure(), null);
  const backupPath = path.join(dir, 'personal.zip');
  await savedPersonal.saveAs(backupPath);
  await nav('我的话术').click();
  await button(admin, '编辑').click();
  await admin.getByLabel('话术标题').fill('恢复前的版本');
  await button(admin, '保存').click();
  await admin.getByText('恢复前的版本', { exact: true }).waitFor();
  await button(admin, '话术操作').click();
  await admin.getByRole('menuitem', { name: '历史版本' }).click();
  const historyDialog = admin.getByRole('dialog', { name: '历史版本' });
  await historyDialog.getByText('我的模板', { exact: true }).waitFor();
  // 历史记录可能在操作菜单退出、弹窗入场前返回。等浮层切换结束再按 Esc。
  await admin.getByRole('menuitem', { name: '历史版本' }).waitFor({ state: 'hidden' });
  await historyDialog.and(admin.locator(':focus-within')).waitFor();
  await historyDialog.evaluate(async dialog => {
    await Promise.allSettled(dialog.getAnimations().map(animation => animation.finished));
  });
  await admin.keyboard.press('Escape');
  await historyDialog.waitFor({ state: 'hidden' });
  await nav('同步与备份').click();
  await admin.locator('input[type=file]').setInputFiles(backupPath);
  await button(admin, '确认恢复 1 项').click();
  await admin.getByText('已恢复 1 项', { exact: true }).waitFor();
  await nav('我的话术').click();
  await admin.getByText('我的模板', { exact: true }).waitFor();
  await button(admin, '编辑').click();
  await admin.getByText('个人附件.txt', { exact: true }).waitFor();
  await admin.locator('.ant-message-notice').first().waitFor({ state: 'detached' });
  await admin.screenshot({ path: path.join(dir, 'template.png') });
  await button(admin, '取消').click();
  await button(admin, '放弃并离开').click();
  console.log('通过：本人话术、多段、插入变量和个人备份');
  const exportDownload = admin.waitForEvent('download');
  await button(admin, '导出').click();
  const packagePath = path.join(dir, 'phrases.zip');
  await (await exportDownload).saveAs(packagePath);
  await button(admin, '新建子分类').click();
  await admin.getByLabel('二级分类名称').fill('导入目标');
  await button(admin, '确定').click();
  await admin.getByText('导入目标 · 0').waitFor();
  await admin.locator('input[type=file]').setInputFiles(packagePath);
  await button(admin, '确定').click();
  await admin.getByText('导入目标 · 1').waitFor();
  await button(admin, '编辑').click();
  await admin.getByText('个人附件.txt', { exact: true }).waitFor();
  await admin.locator('.ant-btn-dashed').filter({ hasText: '设备编号' }).click();
  await admin.getByText('高级设置', { exact: true }).click();
  await admin.getByLabel('填写方式', { exact: true }).click();
  await admin.locator('.ant-select-item-option-content').getByText('自动留空', { exact: true }).click();
  await admin.getByLabel('未填写时', { exact: true }).click();
  for (const label of ['留空', '【设备编号】', '【请填写】', '自定义文字'])
    await admin.locator('.ant-select-item-option-content').getByText(label, { exact: true }).waitFor();
  await admin.locator('.ant-select-item-option-content').getByText('自定义文字', { exact: true }).click();
  await admin.getByPlaceholder('自定义文字').fill('客户补充');
  await button(admin, '确定').click();
  await button(admin, '保存').click();
  await admin.getByText('导入目标 · 1').waitFor();
  await button(admin, '编辑').click();
  await button(admin, '预览').click();
  await admin
    .getByRole('dialog')
    .getByText(/【客户补充】/)
    .waitFor();
  await admin.keyboard.press('Escape');
  await button(admin, '取消').click();
  await button(admin, '放弃并离开').click();
  await admin.locator('.ant-table-row input[type=checkbox]').first().check();
  await button(admin, '批量复制').click();
  await button(admin, '确定').click();
  await admin.getByText('导入目标 · 2').waitFor();
  await nav('同步与备份').click();
  await button(admin, '添加短语').click();
  await admin.getByLabel('短语内容').fill('辛苦了');
  await button(admin, '确定').click();
  await button(admin, '辛苦了').waitFor();
  console.log('通过：跨分类话术包、附件、四种空值选项、自动留空输出、复制和常用短语');
  await nav('云命令').click();
  await button(admin, '新建命令').click();
  await admin.getByLabel('名称', { exact: true }).fill('应用版本');
  await admin.getByLabel('命令正文').fill('app --version');
  await button(admin, '保存').click();
  await admin.locator('pre').getByText('app --version').waitFor();
  await nav('登录设备').click();
  await admin.getByText('当前设备').waitFor();
  await nav('服务与备份').click();
  await button(admin, '下载备份').waitFor();
  assert.equal(await admin.getByText(/核对公开部署版本|升级说明|版本与更新/).count(), 0);
  await admin.screenshot({ path: path.join(dir, 'backup.png'), animations: 'disabled' });
  const download = admin.waitForEvent('download');
  await button(admin, '下载备份').click();
  assert.equal(await (await download).failure(), null);
  await nav('团队管理').click();
  await admin.getByLabel('用户名', { exact: true }).fill('普通成员');
  await button(admin, '添加成员').click();
  await admin.getByLabel('普通成员角色').waitFor();
  await button(admin, '保存成员').click();
  await admin.getByText('成员已保存').waitFor();
  await button(admin, '删除团队').click();
  await admin.getByRole('dialog').getByRole('button', { name: '删除团队' }).click();
  await admin.getByText('0 个团队').waitFor();
  await button(admin, '回收站').click();
  await button(admin, '恢复团队').click();
  await admin.getByRole('button', { name: '恢复团队' }).waitFor({ state: 'detached' });
  await button(admin, '返回团队').click();
  await admin.getByLabel('普通成员角色').waitFor();
  await nav('知识库').click();
  await admin.locator('article').getByText('新草稿').waitFor();
  await button(admin, '历史').click();
  await button(admin, '恢复为草稿').click();
  await button(admin, '确定').click();
  await admin.locator('article').getByText('请提供购买凭证').waitFor();
  await admin.locator('article').getByText('保修说明.txt').waitFor();
  console.log('通过：网页调整团队成员、团队回收与还原、从历史恢复知识草稿及附件');
  for (const [title, folder] of [
    ['保修期限', '服务/保修'],
    ['新人须知', '培训/入门'],
  ]) {
    await button(admin, '新建知识').click();
    await admin.getByLabel('文章标题').fill(title);
    await admin.getByLabel('文章目录').fill(folder);
    await admin.locator('.tiptap').fill('请阅读' + title);
    await button(admin, '发布文章').click();
    await admin
      .locator('article')
      .getByText('请阅读' + title)
      .waitFor();
  }
  async function reverseSiblings(match) {
    // Edge 下载备份后会打开下载浮层，拖拽需要知识库所在页接收鼠标事件。
    await admin.bringToFront();
    const rows = admin.getByRole('treeitem').filter({ hasText: match });
    const nodes = rows.locator('.ant-tree-title');
    await nodes.nth(1).waitFor();
    const before = await nodes.allTextContents();
    const handles = rows.locator('.ant-tree-draggable-icon');
    const [saved] = await Promise.all([
      admin.waitForResponse((r) => r.request().method() === 'PUT' && r.url().endsWith('/knowledge')),
      handles.nth(1).dragTo(handles.first(), {
        targetPosition: { x: 6, y: 2 },
      }),
    ]);
    assert(saved.ok());
    await admin.reload();
    await nav('知识库').click();
    await nodes.nth(1).waitFor();
    assert.deepEqual(await nodes.allTextContents(), before.reverse());
  }
  await reverseSiblings(/维修缺少发票|保修期限/);
  await reverseSiblings(/^(服务|培训)$/);
  await admin.screenshot({ path: path.join(dir, 'directory.png'), animations: 'disabled' });
  console.log('通过：拖动同级文章和目录，刷新后顺序仍正确');
  console.log('通过：公共与团队文件、共享话术、云命令、设备和共享备份');
  console.log('通过：申请、审核、普通账号登录、邀请链接、关闭注册');
  await nav('团队命令').click();
  await button(admin, '新建命令').click();
  await admin.getByLabel('名称', { exact: true }).fill('保修服务版本');
  await admin.getByLabel('命令正文').fill('service --version');
  await button(admin, '保存').click();
  await admin.locator('pre').getByText('service --version').waitFor();
  await admin.keyboard.press('Control+k');
  await admin.getByPlaceholder('搜索话术、文件、知识或命令').fill('保修');
  await admin.getByRole('dialog').getByText('保修期限', { exact: true }).waitFor();
  await admin.getByRole('dialog').getByText('保修服务版本', { exact: true }).waitFor();
  await admin.screenshot({ path: path.join(dir, 'search.png'), animations: 'disabled' });
  await admin.getByPlaceholder('搜索话术、文件、知识或命令').press('ArrowDown');
  assert.equal(await admin.locator('.search-results tr[aria-selected=true]').count(), 1);
  await admin.getByRole('dialog').getByText('保修期限', { exact: true }).click();
  await admin.locator('article').getByText('请阅读保修期限').waitFor();
  await admin.keyboard.press('Control+k');
  const commandSearch = admin.getByPlaceholder('搜索话术、文件、知识或命令');
  await commandSearch.fill('保修服务');
  await admin.getByRole('dialog').getByText('保修服务版本', { exact: true }).waitFor();
  await commandSearch.press('Enter');
  await admin.locator('pre').getByText('service --version').waitFor();
  await nav('全员知识').click();
  await button(admin, '批量导入').click();
  const word = execFileSync(
    'python',
    [
      '-c',
      `import io,zipfile,sys
b=io.BytesIO()
with zipfile.ZipFile(b,'w') as z:
 z.writestr('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>培训正文</w:t></w:r></w:p></w:body></w:document>')
sys.stdout.buffer.write(b.getvalue())`,
    ],
    { windowsHide: true },
  );
  await admin.locator('input[type=file]').setInputFiles([
    { name: '员工手册.md', mimeType: 'text/markdown', buffer: Buffer.from('## 培训资料') },
    {
      name: '服务培训.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      buffer: word,
    },
  ]);
  await button(admin, '导入为草稿').click();
  await admin.locator('article').getByText('培训资料').waitFor();
  await admin.locator('.side').getByText('服务培训').click();
  await admin.locator('article').getByText('培训正文').waitFor();
  await button(admin, '编辑').click();
  await button(admin, '发布文章').click();
  await worker.locator('.navigation nav').getByText('全员知识', { exact: true }).click();
  await worker.locator('article').getByText('培训正文').waitFor();
  assert.equal(await worker.getByText('员工手册').count(), 0);
  assert.equal(await worker.locator('.navigation nav').getByText('团队命令').count(), 0);
  await nav('账号与权限').click();
  await button(admin, '批量创建').click();
  for (const i of [1, 2]) {
    await admin.getByLabel('用户名 ' + i).fill('同事' + i);
    await admin.getByLabel('初始密码 ' + i).fill(randomUUID());
  }
  await button(admin, '核对变更').click();
  await button(admin, '确认保存').click();
  for (const i of [1, 2]) await admin.getByLabel('选择 同事' + i).check();
  await button(admin, '批量授权').click();
  await admin.getByLabel('批量选择团队').click();
  await admin.locator('.ant-select-item-option-content').getByText('售后支持').first().click();
  await button(admin, '核对变更').click();
  await button(admin, '确认保存').click();
  for (const i of [1, 2])
    await admin
      .locator('.ant-table-row')
      .filter({ hasText: '同事' + i })
      .getByText('售后支持 · 查看者')
      .waitFor();
  await admin.setViewportSize({ width: 1440, height: 900 });
  await admin.locator('.ant-message-notice').first().waitFor({ state: 'detached' });
  await admin.screenshot({ path: path.join(dir, 'directory-users.png'), animations: 'disabled' });
  await button(admin, '收起导航').click();
  await button(admin, '展开导航').click();
  console.log('通过：纠错闭环、全局搜索、团队命令、全员知识、Word 和 Markdown 导入、账号批量创建与授权');
  assert.deepEqual(errors, []);
  console.log('通过：成员撤权后已打开的页面自动撤下正文', dir);
} catch (error) {
  for (const context of browser?.contexts() || [])
    for (const [index, page] of context.pages().entries()) {
      await page
        .screenshot({
          path: path.join(dir, 'failure-' + browser.contexts().indexOf(context) + '-' + index + '.png'),
          mask: [page.locator('input')],
        })
        .catch(() => {});
      console.log(
        '页面状态',
        await page
          .evaluate(() => ({
            route: location.pathname,
            alerts: document.querySelectorAll('[role=alert]').length,
          }))
          .catch(() => null),
      );
    }
  console.log('隔离目录', dir, errors);
  throw error;
} finally {
  await browser?.close();
  server.kill();
}
