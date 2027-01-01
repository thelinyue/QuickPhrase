import { mainWindow, sessionClosed } from './window-session.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// 在隔离数据目录启动真实 Tauri 客户端。发送只进入本机标准剪贴板宿主，绝不操作聊天会话。
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(repo, '.build', `native-${Date.now()}`);
const executable = path.join(repo, 'src-tauri', 'target', 'debug', 'QuickPhrase.exe');
const run = promisify(execFile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const powershell = args => run('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, encoding: 'utf8' });
const native = async args => JSON.parse((await powershell(['-File', path.join(repo, 'tests', 'native-driver.ps1'), ...args])).stdout.trim());
const results = [];
let host, dockHost, app, browser, page, context, hostInfo, mainHandle;
const eventsPath = path.join(root, 'events.json');
const controlPath = path.join(root, 'control.json');
const clipboardMarker = '闪语本机验收剪贴板';
const dockOnly = process.argv.includes('--dock-only');
const noticesOnly = process.argv.includes('--notices-only');
const filter = process.argv.find(arg => arg.startsWith('--filter='))?.slice(9);
const mainSendOnly = ['MainSend', 'SendRegression', 'SendStress', 'SendNativeStress', 'MixedClipboard', 'DraftRecovery', 'DockedDelivery', 'WecomComposer', 'DelayedRead'].includes(filter);
const read = async filename => {
  for (let i = 0; i < 1000; i++) {
    try { return JSON.parse(await fs.readFile(filename, 'utf8')); }
    catch { await delay(30); }
  }
  throw new Error(`验收宿主没有提供有效记录：${filename}`);
};
const control = async (command, fields = {}, filename = controlPath) => {
  const temporary = `${filename}.tmp`;
  await fs.writeFile(temporary, JSON.stringify({ command, ...fields, nonce: Date.now() }));
  // WinForms 读取期间短暂持有文件句柄；原子替换并重试，避免传输层截断 JSON。
  for (let i = 0; ; i++) {
    try { await fs.rename(temporary, filename); break; }
    catch (error) { if (i >= 50 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error; await delay(10); }
  }
  await delay(130);
};
const invoke = (cmd, args = {}, window = page) => window.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
const transfer = async (cmd, args = {}) => {
  const [library, account] = await Promise.all([invoke('get_library'), invoke('get_team_status')]);
  return invoke(cmd, { merge: false, restoreSettings: false, operationId: randomUUID(), ...args, target: { source: 'private', libraryId: library.libraryId, sessionEpoch: account.sessionEpoch } });
};
const poll = async (check, description, attempts = 75) => {
  for (let i = 0; i < attempts; i++) { if (await check()) return; await delay(40); }
  throw new Error(`等待超时：${description}`);
};
const receipt = () => read(eventsPath);
// 通过已经运行的宿主即时核对清理结果，避免新建 PowerShell 进程期间被外部同步工具改写。
const assertClipboard = async text => {
  const checks = async () => (await receipt()).events.filter(event => event.kind === 'clipboard-check');
  await poll(async () => {
    const before = (await checks()).length;
    await control('inspect-clipboard', { text });
    const results = await checks();
    return results.length > before && results.at(-1).value;
  }, text === undefined ? '发送后清空剪贴板' : '保留剪贴板内容', 8);
};
const sent = async () => (await receipt()).events.filter(e => e.kind === 'send');
const prepare = async (draft = '', ctrlEnter = false, stay = false) => {
  await control('reset', { draft, ctrlEnter });
  await control('copy', { text: clipboardMarker });
  // Windows 的前台切换可能延后处理；只重试激活宿主，绝不重试已经提交的内容。
  let foreground;
  for (let i = 0; i < 3; i++) {
    await native(['-Action', 'focus', '-Handle', String(hostInfo.hwnd)]);
    await control('focus'); // 原生点击取得前台权限后，将光标放回草稿末尾。
    foreground = await native(['-Handle', String(hostInfo.hwnd)]);
    if (foreground.foreground === hostInfo.hwnd && foreground.focus === hostInfo.focus) break;
  }
  assert.equal(foreground.foreground, hostInfo.hwnd, `插入前必须激活独立输入宿主（当前进程 ${foreground.pid}）`);
  assert.equal(foreground.focus, hostInfo.focus, '准备阶段必须聚焦验收输入框');
  if (stay) return;
  await invoke('window_action', { action: 'show' });
  // 页面重载后用非拖动区域的真实点击返回客户端，避免标题栏拖动占用系统鼠标捕获。
  const tab = await page.locator('.main-scope-tabs button.active').boundingBox();
  for (let i = 0; i < 3; i++) {
    foreground = await native(['-Action', 'focus', '-Handle', mainHandle, '-X', String(Math.round(tab.x + tab.width / 2)), '-Y', String(Math.round(tab.y + tab.height / 2))]);
    if (foreground.foreground === Number(mainHandle)) break;
  }
  assert.equal(foreground.foreground, Number(mainHandle), '投递前必须实际激活隔离客户端，不重试投递');
  await delay(140);
  const target = await invoke('get_target');
  assert.equal(target.hwnd, hostInfo.hwnd);
  assert.equal(target.focus, hostInfo.focus);
  return target;
};
const toggleDisplay = async label => {
  await page.getByRole('button', { name: '显示选项' }).click();
  await page.getByRole('menuitemcheckbox', { name: label }).click();
  await page.keyboard.press('Escape');
};
const test = async (name, fn) => {
  if (filter && !name.includes(filter)) return;
  if (dockOnly && !name.startsWith('吸附代表宿主') && !name.startsWith('底部短语')) return;
  if (noticesOnly && !['提示', '剪贴板短暂占用', '剪贴板持续占用', '等待剪贴板期间', '多段投递部分完成'].some(prefix => name.startsWith(prefix))) return;
  try { await fn(); results.push({ name, passed: true }); console.log(`通过：${name}`); }
  catch (error) {
    const messages = page && !page.isClosed() ? await page.locator('[role="status"],[role="alert"]').allTextContents().catch(() => []) : [];
    if (page && !page.isClosed()) await page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
    const notices = page && !page.isClosed() ? await invoke('pending_delivery_notices').catch(() => []) : [];
    results.push({ name, passed: false, error: String(error), messages, notices }); throw error;
  }
};
const deliver = (id, mode, target, kind = 'phrase') => invoke('deliver_content', { id, kind, mode, target });
const row = id => page.locator(`[data-row="${id}"]`).first();
const common = (id, window = page) => window.locator(`[data-common="${id}"]`);
const commonIds = window => window.locator('[data-common]').evaluateAll(rows => rows.map(row => row.dataset.common));
const routeWindow = async route => {
  await poll(async () => context.pages().some(p => p.url().includes(`#${route}`)), `${route} 窗口`);
  const window = context.pages().find(p => p.url().includes(`#${route}`));
  await window.locator(`.${route}`).waitFor(); return window;
};
// 短语菜单是 Windows 原生菜单，按系统提供的菜单项矩形点击，不能用 DOM 菜单替代验收。
const menuSelect = async (index, screenshot) => {
  await poll(async () => (await native(['-ProcessId', String(app.pid), '-WindowClass', '#32768']).catch(() => null))?.visible, '原生短语菜单');
  const menu = await native(['-ProcessId', String(app.pid), '-WindowClass', '#32768', ...(screenshot ? ['-Screenshot', path.join(root, screenshot)] : [])]);
  assert.equal(menu.pid, app.pid, '原生菜单必须属于隔离验收客户端');
  await native(['-Action', 'menu', '-Handle', String(menu.handle), '-MenuIndex', String(index)]);
};
const dragSort = async (window, ids) => {
  const rows = window.locator('[data-sort-id]');
  await rows.nth(0).click(); await rows.nth(2).click({ modifiers: ['Control'] });
  assert.equal(await window.locator('[data-sort-id][aria-selected="true"]').count(), 2);
  const from = await rows.nth(2).boundingBox(); const to = await rows.nth(3).boundingBox();
  await window.mouse.move(from.x + 30, from.y + from.height / 2); await window.mouse.down();
  await window.mouse.move(to.x + 30, to.y + to.height - 2, { steps: 8 }); await window.mouse.up();
  const expected = [ids[1], ids[3], ids[0], ids[2]];
  assert.deepEqual(await rows.evaluateAll(rows => rows.map(row => row.dataset.sortId)), expected);
  return expected;
};

await fs.mkdir(root, { recursive: true });
try {
  if (process.platform !== 'win32') throw new Error('原生验收只能在 Windows 上运行。');
  await fs.access(executable);
  // Debug 的隔离数据模式有独立单实例标识，可以保留用户正在使用的正式客户端。
  const existing = (await powershell(['-Command', `$qaExecutable = '${executable.replace(/'/g, "''")}'; Get-CimInstance Win32_Process -Filter \"Name='QuickPhrase.exe'\" | Where-Object { $_.ExecutablePath -eq $qaExecutable } | Select-Object -ExpandProperty ProcessId`])).stdout.trim();
  if (existing) throw new Error('已有 Debug 验收实例正在运行，请先结束该实例。');
  if (mainSendOnly) {
    const desktop = await native([]);
    assert.match(desktop.desktop, /^ShanyuShortcutsQA-/);
    assert.equal(desktop.desktop, desktop.inputDesktop);
    const fixture = path.join(root, 'ShanyuDockHost.exe');
    await powershell(['-File', path.join(repo, 'tests', 'build-dock-host.ps1'), '-OutputPath', fixture]);
    const targetClass = filter === 'MixedClipboard' ? 'StandardFrame_DingTalk' : 'WeWorkWindow';
    host = spawn(fixture, [eventsPath, controlPath, targetClass], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } else {
    host = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(repo, 'tests', 'native-host.ps1'), '-EventsPath', eventsPath, '-ControlPath', controlPath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  }
  host.stderr.on('data', bytes => console.error(bytes.toString()));
  hostInfo = await read(eventsPath);
  if (filter === 'DraftRecovery') {
    await control('copy', { text: clipboardMarker });
    await assertClipboard(clipboardMarker);
  }
  app = spawn(executable, ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, SHANYU_TEST_DATA_DIR: path.join(root, 'data'), SHANYU_TEST_WECOM_COMPOSER: filter === 'WecomComposer' ? '1' : undefined, WEBVIEW2_USER_DATA_FOLDER: path.join(root,'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9332' } });
  for (let i = 0; i < 60; i++) {
    try { browser = await chromium.connectOverCDP('http://127.0.0.1:9332'); break; }
    catch { await delay(250); }
  }
  if (!browser) throw new Error('无法连接闪语 WebView2 调试端口。');
  context = browser.contexts()[0]; context.setDefaultTimeout(5000); page = await mainWindow(context);
  await page.locator('.main-window').waitFor();
  await invoke('mark_usage_guide_shown');
  const library = await invoke('get_library');
  assert.equal(library.dataDir, path.join(root, 'data'));
  const settings = { ...library.settings, draftPolicy: 'append', dock: false, searchHotkey: '8', windowHotkey: '9', commonHotkey: '0' };
  // 无可吸附目标时主窗口应隐藏，先等待后台服务并关闭吸附，再进入独立窗口验收。
  await poll(async () => {
    try { await invoke('save_settings', { settings }); return true; }
    catch (error) { if (String(error).includes('服务尚未启动')) return false; throw error; }
  }, 'Windows服务启动完成');
  await invoke('window_action', { action: 'show' });
  await poll(async () => {
    const window = await native(['-ProcessId', String(app.pid), '-Title', '闪语']).catch(() => null);
    if (window?.visible) mainHandle = String(window.handle);
    return window?.visible;
  }, '主窗口启动完成');
  // 隔离验收显式准备分类，不依赖产品自动初始化。
  const phraseRoot = await invoke('save_category', { category: { id: '', name: '常用', kind: 'phrase', parentId: null, position: 0, background: '' } });
  const fileRoot = await invoke('save_category', { category: { id: '', name: '默认', kind: 'file', parentId: null, position: 0, background: '' } });
  const phrase = { id: '', rootId: phraseRoot, groupId: null, title: '', color: '#ff5100', background: '', shortcut: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '文字' }] }] };
  const savePhrase = changes => invoke('save_phrase', { phrase: { ...phrase, ...changes }, afterId: null });
  const a = await savePhrase({ title: '选中项 A', segments: [{ blocks: [{ kind: 'text', text: '这是 A' }] }] });
  const b = await savePhrase({ title: '发送项 B', segments: [{ blocks: [{ kind: 'text', text: '这是 B' }] }] });

  const verifyMainSend = async () => {
    const rounds = Number(process.env.SHANYU_TEST_SEND_ROUNDS || 3);
    const image = (await invoke('import_images', { paths: [path.join(repo, 'src-tauri', 'icons', 'icon.png')] }))[0];
    const text = value => ({ kind: 'text', text: value });
    const fixtures = {
      pure: await savePhrase({ title: '验收纯文', segments: [{ blocks: [text('甲')] }] }),
      imageLast: await savePhrase({ title: '验收图片在末尾', segments: [{ blocks: [text('甲'), image] }] }),
      mixed: await savePhrase({ title: '验收图文', segments: [{ blocks: [text('甲'), image, text('乙')] }] }),
      multi: await savePhrase({ title: '验收多段', segments: [{ blocks: [text('甲'), image, text('乙')] }, { blocks: [text('丙')] }] }),
    };
    const cases = [
      ['纯文 Enter', 'pure', ['甲', '发送:草稿甲:Enter']],
      ['文字后接图片', 'imageLast', ['甲', '图:256x256', '发送:草稿甲:Enter'], 'delay'],
      ['图文异步读取', 'mixed', ['甲', '图:256x256', '乙', '发送:草稿甲乙:Enter'], 'delay'],
      ['多段 Ctrl+Enter', 'multi', ['甲', '图:256x256', '乙', '发送:草稿甲乙:Ctrl+Enter', '丙', '发送:丙:Ctrl+Enter'], 'delay', true],
      ['目标忽略粘贴时仍只提交一次发送键', 'pure', ['发送:草稿:Enter'], 'ignore'],
      ['发送前目标输入位置已变化', 'pure', [], 'stale'],
      ['部分执行后新复制', 'multi', ['甲', '图:256x256', '乙', '发送:草稿甲乙:Enter'], 'copy'],
      ['部分执行后输入焦点变化', 'multi', ['甲', '图:256x256', '乙', '发送:草稿甲乙:Enter'], 'blur'],
      ['点击停止', 'pure', [], 'cancel'],
      ['剪贴板释放', 'pure', ['甲', '发送:草稿甲:Enter'], 'release'],
      ['剪贴板超时', 'pure', [], 'timeout'],
    ];
    const output = events => events.flatMap(e => {
      if (e.kind === 'paste-text') return [e.value];
      if (e.kind === 'paste-image') return [`图:${e.value.join('x')}`];
      if (e.kind === 'send') return [`发送:${e.value.text}:${e.value.key}`];
      return [];
    });
    const client = await native(['-Handle', mainHandle]);
    const clickNative = async button => {
      const box = await button.boundingBox();
      assert.ok(box);
      const dpi = client.dpi / 96;
      await native(['-Action', 'focus', '-Handle', mainHandle,
        '-X', String(Math.round(client.clientOrigin.x - client.rect.left + (box.x + box.width / 2) * dpi)),
        '-Y', String(Math.round(client.clientOrigin.y - client.rect.top + (box.y + box.height / 2) * dpi))]);
    };
    await page.evaluate(() => {
      window.qaSendTrace = [];
      document.addEventListener('click', event => {
        if (event.target.closest('.row-send')) window.qaSendTrace.push({ click: Date.now(), trusted: event.isTrusted });
        if (event.target.closest('.stop-delivery')) window.qaSendTrace.push({ stopClick: Date.now(), trusted: event.isTrusted });
      }, true);
      let previous;
      new MutationObserver(() => {
        const footer = document.querySelector('.main-footer');
        const summary = footer?.querySelector('[role=status],[role=alert]')?.textContent;
        const stop = !!footer?.querySelector('.stop-delivery');
        const action = document.querySelector('[data-action]')?.dataset.action;
        const state = JSON.stringify({ summary, stop, action });
        if (state !== previous) window.qaSendTrace.push({ at: Date.now(), summary, stop, action });
        previous = state;
      }).observe(document.querySelector('.main-window'), { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-action'] });
    });
    // 让宿主按自己的格式偏好处理 Ctrl+V。逐次核对剪贴板序号，防止闪语临时改写后又恢复。
    const manualPaste = async (expectedText, repeats = 1) => {
      await assertClipboard(expectedText);
      const before = await receipt();
      await native(['-Action', 'key', '-Handle', String(hostInfo.hwnd), '-Ctrl', '-Key', '86', '-Repeats', String(repeats)]);
      await assertClipboard(expectedText);
      const after = await receipt();
      const events = after.events.slice(before.events.length).filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
      assert.equal(events.length, repeats);
      assert.equal(after.clipboardSequence, before.clipboardSequence);
      for (const event of events) assert.equal(event.sequence, before.clipboardSequence);
      return events;
    };
    if (filter === 'WecomComposer') {
      await control('composer');
      hostInfo = await receipt();
      await native(['-Action', 'move', '-Handle', String(hostInfo.hwnd), '-X', '120', '-Y', '80', '-Width', '600', '-Height', '450']);
      for (const draft of ['', '已有草稿']) {
        await test('WecomComposer 边框缺失仍沿用已有光标 ' + (draft || '空白'), async () => {
          await prepare(draft, false, true);
          const result = await deliver(fixtures.pure, 'send', await invoke('get_target'));
          assert.equal(result.status, 'submitted', JSON.stringify(result));
          await poll(async () => (await sent()).length === 1, '宿主收到发送键');
          assert.deepEqual(output((await receipt()).events), ['甲', '发送:' + draft + '甲:Enter']);
        });
      }
      await test('WecomComposer 在草稿中间插入，原文字保留', async () => {
        await prepare('前后', false, true);
        await control('select', { start: 1 });
        const result = await deliver(fixtures.pure, 'insert', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        const after = await receipt();
        assert.equal(after.draft, '前甲后');
        assert.deepEqual(output(after.events), ['甲']);
      });
      await test('WecomComposer 长文滚动时光标越界也只粘贴和发送一次', async () => {
        const value = '多行内容与标点，换行。\r\n'.repeat(90) + '末行';
        const id = await savePhrase({ title: '长文滚动', segments: [{ blocks: [text(value)] }] });
        await prepare('', false, true);
        await control('paste-caret', { mode: 'scrolling' });
        const result = await deliver(id, 'send', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        await poll(async () => (await sent()).length === 1, '长文发送键');
        const { events } = await receipt();
        assert.ok(events.some(e => e.kind === 'paste-caret' && e.value === 'scrolling'));
        assert.deepEqual(output(events), [value, '发送:' + value + ':Enter']);
      });
      await test('WecomComposer 长文滚动后继续按顺序粘贴图片和末尾文字', async () => {
        const value = '第一部分\r\n'.repeat(90) + '配图';
        const id = await savePhrase({ title: '长文加图', segments: [{ blocks: [text(value), image, text('末行')] }] });
        await prepare('', false, true);
        await control('paste-caret', { mode: 'scrolling' });
        const result = await deliver(id, 'send', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        await poll(async () => (await sent()).length === 1, '图文末尾发送键');
        assert.deepEqual(output((await receipt()).events), [value, '图:256x256', '末行', '发送:' + value + '末行:Enter']);
      });
      await test('WecomComposer 显式插入按原生粘贴替换选区', async () => {
        await prepare('已有草稿', false, true);
        await control('select', { start: 1, length: 2 });
        const result = await deliver(fixtures.pure, 'insert', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        const after = await receipt();
        assert.equal(after.draft, '已甲稿');
        assert.deepEqual(output(after.events), ['甲']);
      });
      await test('WecomComposer 显式发送按原生粘贴替换选区', async () => {
        await prepare('已有草稿', false, true);
        await control('select', { start: 1, length: 2 });
        const result = await deliver(fixtures.pure, 'send', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        await poll(async () => (await sent()).length === 1, '选区替换后提交发送键');
        assert.deepEqual(output((await receipt()).events), ['甲', '发送:已甲稿:Enter']);
      });
      for (const action of ['input-readonly', 'input-password']) {
        await test('WecomComposer 阻止粘贴到受保护的编辑框 ' + action, async () => {
          await prepare('', false, true);
          await control(action, { enabled: true });
          try {
            const result = await deliver(fixtures.pure, 'send', await invoke('get_target')).catch(String);
            assert.match(JSON.stringify(result), /聊天输入框/);
            assert.deepEqual(output((await receipt()).events), []);
            await assertClipboard(clipboardMarker);
          } finally {
            await control(action, { enabled: false });
          }
        });
      }
      await test('WecomComposer 无边框时通过可访问编辑控件识别输入框', async () => {
        await control('composer-uia');
        await prepare('已有草稿', false, true);
        const result = await deliver(fixtures.pure, 'send', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        await poll(async () => (await sent()).length === 1, '宿主收到发送键');
        assert.deepEqual(output((await receipt()).events), ['甲', '发送:已有草稿甲:Enter']);
      });
      await test('WecomComposer 无边框且首次核对时光标消失，恢复后只提交一次', async () => {
        await prepare('草稿', false, true);
        const target = await invoke('get_target');
        await control('composer-refresh');
        const result = await deliver(fixtures.pure, 'send', target);
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        await poll(async () => (await sent()).length === 1, '宿主收到发送键');
        const { events } = await receipt();
        assert.ok(events.some(e => e.kind === 'caret-restored'));
        assert.deepEqual(output(events), ['甲', '发送:草稿甲:Enter']);
      });
      await test('WecomComposer 宿主忽略粘贴时也只提交一次按键，不推断接收结果', async () => {
        await prepare('', false, true);
        await control('ignore-next-paste');
        const result = await deliver(fixtures.pure, 'send', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        await poll(async () => (await sent()).length === 1, '宿主收到一次发送键');
        const after = await receipt();
        assert.equal(after.events.filter(e => e.kind === 'paste-ignored').length, 1);
        assert.deepEqual(output(after.events), ['发送::Enter']);
      });
      await test('WecomComposer 复制图文后 Ctrl+V 由宿主选择纯文字', async () => {
        await prepare('原稿', false, true);
        await invoke('copy_phrase', { id: fixtures.mixed });
        await control('native-text-paste');
        const [pasted] = await manualPaste('甲乙');
        assert.equal(pasted.kind, 'paste-text');
        assert.equal((await receipt()).draft, '原稿甲乙');
      });
      await test('WecomComposer 添加多段图文只粘贴一次，由宿主选择纯文字替换选区', async () => {
        await prepare('前旧后', false, true);
        await control('native-text-paste');
        await control('select', { start: 1, length: 1 });
        const result = await deliver(fixtures.multi, 'insert', await invoke('get_target'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        const after = await receipt();
        assert.deepEqual(after.events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send').map(e => e.kind), ['paste-text']);
        assert.equal(after.draft, '前甲乙\r\n丙后');
        await assertClipboard('甲乙\r\n丙');
      });
      await test('WecomComposer 搜索框有焦点时停止，不粘贴或重定向', async () => {
        await prepare('草稿', false, true); await control('blur');
        await poll(async () => (await invoke('get_target'))?.focus === hostInfo.alternateFocus, '搜索框获得焦点');
        for (const mode of ['insert', 'send']) {
          const result = await deliver(fixtures.pure, mode, await invoke('get_target')).catch(String);
          assert.match(JSON.stringify(result), /聊天输入框/);
        }
        const receiptAfter = await receipt();
        assert.deepEqual(output(receiptAfter.events), []);
        assert.equal(receiptAfter.draft, '草稿');
        await assertClipboard(clipboardMarker);
      });
      return;
    }
    if (filter === 'MixedClipboard') {
      await test('MixedClipboard 右键复制正文和附件后，Ctrl+V 原样交给优先读取文件的宿主', async () => {
        const source = path.join(root, '原附件.txt');
        await fs.writeFile(source, '附件原文');
        const file = { kind: 'file', path: source, name: '资料.txt' };
        const id = await savePhrase({ title: '正文和文件', segments: [{ blocks: [file, text('完整正文')] }] });
        await prepare();
        await row(id).click({ button: 'right' });
        await page.getByRole('menuitem', { name: '复制话术', exact: true }).click();
        await assertClipboard('完整正文');
        await native(['-Action', 'focus', '-Handle', String(hostInfo.hwnd)]);
        await control('focus');
        const [first] = await manualPaste('完整正文');
        assert.equal(first.kind, 'paste-files');
        assert.equal(first.value.length, 1);
        assert.equal(path.basename(first.value[0]), file.name);
        assert.equal(await fs.readFile(first.value[0], 'utf8'), '附件原文');
        const repeats = await manualPaste('完整正文', 3);
        for (const event of repeats) {
          assert.equal(event.kind, first.kind);
          assert.deepEqual(event.value, first.value);
          assert.equal(event.sequence, first.sequence);
        }
        assert.equal((await receipt()).draft, '');
        await control('copy', { text: '新复制' });
        assert.deepEqual(output(await manualPaste('新复制')), ['新复制']);
      });
      await test('MixedClipboard 添加多段图文和附件只提交一次，手动粘贴仍可读取同一份内容', async () => {
        const source = path.join(root, '缓存文件.txt');
        await fs.writeFile(source, '附件原文');
        const file = { kind: 'file', path: source, name: '原名.txt' };
        const segments = [{ blocks: [text('甲'), image, text('乙'), file] }, { blocks: [text('丙')] }];
        const id = await savePhrase({ title: '多段图文含附件', segments });
        const result = await deliver(id, 'insert', await prepare('原稿'));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        const after = await receipt();
        const events = after.events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
        assert.deepEqual(events.map(e => e.kind), ['paste-files']);
        assert.equal(result.completedBlocks, 5);
        assert.equal(result.completedSegments, 2);
        assert.equal(result.touchedSegments, 2);
        assert.equal(result.insertedBreaks, 1);
        assert.equal(after.draft, '原稿');
        const [picture, attachment] = events[0].value;
        assert.deepEqual(await fs.readFile(picture), await fs.readFile(image.path));
        assert.equal(path.basename(attachment), file.name);
        assert.equal(await fs.readFile(attachment, 'utf8'), '附件原文');
        const [again] = await manualPaste('甲乙\r\n丙');
        assert.equal(again.sequence, events[0].sequence);
        assert.deepEqual(again.value, events[0].value);
        // 换成偏好 HTML 的接收端，核对插入保留的图文与主动复制逐字节一致。
        await control('prefer-html', { enabled: true });
        const [html] = await manualPaste('甲乙\r\n丙');
        assert.equal(html.sequence, events[0].sequence);
        assert.equal(html.kind, 'paste-html');
        assert.match(html.value, /甲<img alt="" src="data:image\/png;base64,[^"]+">乙<\/div><div [^>]+>丙/);
        await invoke('copy_phrase', { id });
        const [copied] = await manualPaste('甲乙\r\n丙');
        assert.equal(copied.value, html.value);
        await control('prefer-html', { enabled: false });
      });
      await test('MixedClipboard 宿主忽略插入时不补贴，也不提交发送键', async () => {
        const target = await prepare('原稿');
        await control('ignore-next-paste');
        const result = await deliver(fixtures.multi, 'insert', target);
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        const after = await receipt();
        assert.deepEqual(after.events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send').map(e => e.kind), ['paste-ignored']);
        assert.equal(after.draft, '原稿');
        await assertClipboard('甲乙\r\n丙');
      });
      await test('MixedClipboard 右键添加到输入区把多段正文合并为一次原生粘贴', async () => {
        const segments = [{ blocks: [text('甲\n乙')] }, { blocks: [text('丙')] }];
        const id = await savePhrase({ title: '多段纯文字', segments });
        await prepare('前文');
        await row(id).click({ button: 'right' });
        await page.getByRole('menuitem', { name: '添加到输入区', exact: true }).click();
        await poll(async () => (await receipt()).draft === '前文甲\r\n乙\r\n丙', '多段一次粘贴');
        assert.deepEqual(output((await receipt()).events), ['甲\r\n乙\r\n丙']);
        await assertClipboard('甲\r\n乙\r\n丙');
      });
      await test('MixedClipboard 直接发送多图使用有序位图，复制仍保留图文 HTML', async () => {
        const blocks = [text('甲 <&>\n'), image, text('乙'), image, text('丙')];
        const id = await savePhrase({ title: '图文顺序', segments: [{ blocks }] });
        const result = await deliver(id, 'send', await prepare(''));
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        assert.equal(result.completedBlocks, blocks.length);
        const events = (await receipt()).events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
        assert.deepEqual(events.map(e => e.kind), ['paste-text', 'paste-image', 'paste-text', 'paste-image', 'paste-text', 'send']);
        assert.deepEqual(output(events), ['甲 <&>\r\n', '图:256x256', '乙', '图:256x256', '丙', '发送:甲 <&>\r\n乙丙:Enter']);
        await assertClipboard();
        await control('prefer-html', { enabled: true });
        await invoke('copy_phrase', { id });
        const [copied] = await manualPaste('甲 <&>\r\n乙丙');
        assert.equal(copied.kind, 'paste-html');
        await control('prefer-html', { enabled: false });
        // 真实系统剪贴板由宿主读取。用 WebView2 解码图片，并按 DOM 顺序逐项比较内容。
        const parts = await page.evaluate(async raw => {
          const html = raw.split('<!--StartFragment-->')[1].split('<!--EndFragment-->')[0];
          const container = new DOMParser().parseFromString(html, 'text/html').body.firstElementChild;
          return Promise.all([...container.childNodes].map(async node => {
            if (node.nodeName === 'BR') return '\n';
            if (node.nodeName !== 'IMG') return node.textContent;
            const picture = new Image(); picture.src = node.src; await picture.decode();
            return [picture.naturalWidth, picture.naturalHeight];
          }));
        }, copied.value);
        assert.deepEqual(parts, ['甲 <&>', '\n', [256, 256], '乙', [256, 256], '丙']);
      });
      await test('MixedClipboard 连续附件只写入一个有序文件列表', async () => {
        const paths = ['甲.txt', '乙.txt'].map(name => path.join(root, name));
        for (const file of paths) await fs.writeFile(file, '测试');
        const blocks = paths.map(file => ({ kind: 'file', path: file, name: path.basename(file) }));
        const id = await savePhrase({ title: '多个附件', segments: [{ blocks }] });
        const result = await deliver(id, 'send', await prepare());
        assert.equal(result.status, 'submitted', JSON.stringify(result));
        assert.equal(result.completedBlocks, 2);
        const events = (await receipt()).events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
        assert.deepEqual(events.map(e => e.kind), ['paste-files', 'send']);
        assert.deepEqual(events[0].value, paths);
      });
      return;
    }
    if (filter === 'DelayedRead') {
      const id = await savePhrase({ title: '延时读取', segments: ['首段', '末段'].map(value => ({ blocks: [text(value)] })) });
      for (const interval of [500, 100, 1000]) {
        await test(`DelayedRead 聊天宿主延迟 170 毫秒读取，段间 ${interval} 毫秒`, async () => {
          await invoke('save_settings', { settings: { ...settings, interval } });
          const target = await prepare();
          await control('paste-delay', { milliseconds: 170 });
          const report = await deliver(id, 'send', target);
          assert.equal(report.status, 'submitted', report.error);
          await poll(async () => (await sent()).length === 2, '延时读取完成');
          assert.deepEqual(output((await receipt()).events), ['首段', '发送:首段:Enter', '末段', '发送:末段:Enter']);
          await assertClipboard();
        }).catch(error => { console.error(error); process.exitCode = 1; });
      }
      await test('DelayedRead 输入线程持续阻塞，停止后续段且不清空前文', async () => {
        await invoke('save_settings', { settings: { ...settings, interval: 100 } });
        const target = await prepare();
        await control('paste-delay', { milliseconds: 550 });
        const report = await deliver(id, 'send', target);
        assert.equal(report.status, 'interrupted');
        assert.equal(report.completedSegments, 1);
        assert.match(report.error, /未响应/);
        await poll(async () => (await sent()).length === 1, '宿主只收到第一段');
        assert.deepEqual(output((await receipt()).events), ['首段', '发送:首段:Enter']);
        await assertClipboard('首段');
      });
      await test('DelayedRead 连续两次插入均保留到原线程恢复读取', async () => {
        await prepare('草稿');
        await control('paste-delay', { milliseconds: 170 });
        const target = await invoke('get_target', { forClick: true });
        assert.equal((await deliver(a, 'insert', target)).status, 'submitted');
        assert.equal((await deliver(b, 'insert', target)).status, 'submitted');
        await delay(250);
        assert.deepEqual(output((await receipt()).events), ['这是 A', '这是 B']);
        await assertClipboard('这是 B');
      });
      return;
    }
    if (filter === 'DraftRecovery') {
      await test('DraftRecovery 启动前的剪贴板只能主动填入，临时改写后复制，原话术保持完整', async () => {
        const field = '⟦QP1:{"name":"编号","kind":"clipboard","required":true,"always":true}⟧';
        const segments = [{ blocks: [text('编号 ' + field)] }, { blocks: [text('请确认')] }];
        const id = await savePhrase({ title: '临时复制', segments });
        const copy = async () => {
          const before = context.pages();
          const pending = invoke('copy_phrase', { id }).catch(error => String(error));
          const find = () => context.pages().find(p => !before.includes(p) && p.url().includes('#variables'));
          await poll(find, '复制填写窗口');
          const form = find();
          assert.equal(await form.getByLabel('编号', { exact: true }).inputValue(), '');
          return { form, pending };
        };
        const { form, pending } = await copy();
        await form.getByRole('button', { name: '从剪贴板填入编号' }).click();
        const first = form.getByLabel('第1段第1块预览正文');
        await poll(async () => await first.inputValue() === '编号 ' + clipboardMarker, '主动填入预览');
        await first.press('End');
        await first.press('Enter');
        await first.press('x');
        assert.equal(await first.inputValue(), '编号 ' + clipboardMarker + '\nx');
        await first.press('Control+z');
        assert.ok(!(await first.inputValue()).endsWith('x'));
        await first.fill('临时编号');
        await form.getByLabel('第2段第1块预览正文').fill('请核对');
        await form.setViewportSize({ width: 300, height: 220 });
        for (const theme of ['windows', 'default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
          const fits = await form.evaluate(theme => {
            document.documentElement.dataset.theme = theme;
            return [...document.querySelectorAll('footer button,.fill-clipboard,.variable-preview')].every(el => {
              const rect = el.getBoundingClientRect();
              return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
            });
          }, theme);
          assert.ok(fits, theme);
        }
        await form.screenshot({ path: path.join(root, 'variable-compact.png') });
        await first.press('Control+Enter').catch(error => { if (!form.isClosed()) throw error; });
        assert.equal(await pending, null);
        await assertClipboard('临时编号\r\n请核对');
        const again = await copy();
        assert.equal(await again.form.getByLabel('第2段第1块预览正文').inputValue(), '请确认');
        await again.form.getByLabel('编号', { exact: true }).press('Escape').catch(error => { if (!again.form.isClosed()) throw error; });
        assert.match(await again.pending, /已取消填写/);
      });
      await test('DraftRecovery 预览后恢复原输入区，编辑值仅发送一次，下一次不套用投递正文', async () => {
        const field = '⟦QP1:{"name":"编号","kind":"clipboard","required":true,"always":true}⟧';
        const id = await savePhrase({ title: '确认发送', segments: [{ blocks: [text('编号 ' + field)] }] });
        const open = async mode => {
          const target = await invoke('get_target');
          assert.equal(target.hwnd, hostInfo.hwnd);
          const previous = context.pages();
          const pending = deliver(id, mode, target).catch(error => ({ error: String(error) }));
          const findForm = () => context.pages().find(p => !previous.includes(p) && p.url().includes('#variables'));
          await Promise.race([
            poll(findForm, '打开变量确认窗口'),
            pending.then(result => { throw new Error('填写提前结束 ' + JSON.stringify(result)); }),
          ]);
          const form = findForm();
          const input = form.getByRole('textbox', { name: '编号', exact: true });
          await input.waitFor();
          // 提交即销毁 WebView，按键放开可能晚于销毁。以原生回执和宿主记录核对结果。
          const submit = async key => {
            try {
              if (key) await input.press(key);
              else await form.getByRole('button', { name: '插入', exact: true }).click();
            } catch (error) {
              if (!form.isClosed()) throw error;
            }
            return pending;
          };
          return { form, input, pending, submit };
        };
        await prepare('已有', false, true);
        await control('delay-activation', { milliseconds: 100 });
        const first = await open('send');
        assert.equal(await first.input.inputValue(), clipboardMarker);
        await first.input.fill('A001');
        const preview = first.form.getByLabel('预览正文');
        assert.equal(await preview.inputValue(), '编号 A001');
        await preview.fill('核对编号 A001');
        const sentReport = await first.submit('Enter');
        assert.equal(sentReport.status, 'submitted', JSON.stringify(sentReport));
        await poll(async () => (await sent()).length === 1, '预览发送');
        assert.deepEqual(output((await receipt()).events), ['核对编号 A001', '发送:已有核对编号 A001:Enter']);
        await assertClipboard();
        const second = await open('insert');
        assert.equal(await second.input.inputValue(), '');
        await second.input.fill('B001');
        await second.form.getByLabel('预览正文').fill('编号 B002');
        assert.equal((await second.submit()).status, 'submitted');
        assert.equal((await receipt()).draft, '编号 B002');
        await assertClipboard('编号 B002');
        assert.equal((await sent()).length, 1);

        await prepare('编号 B002', false, true);
        const third = await open('send');
        await control('copy', { text: '验收新复制' });
        assert.match((await third.pending).error, /剪贴板已更新/);
        assert.equal((await sent()).length, 0);
        assert.equal((await receipt()).draft, '编号 B002');

        // 交接超时只允许用户再次明确触发，恢复填写值后取消也不能提交粘贴。
        await prepare('', false, true);
        const timedOut = await open('send');
        await timedOut.input.fill('C003');
        await timedOut.form.getByLabel('预览正文').fill('临时修改 C003');
        await control('delay-activation', { milliseconds: 550 });
        assert.match((await timedOut.submit('Enter')).error, /无法恢复输入焦点/);
        await poll(async () => (await receipt()).events.some(e => e.kind === 'activation-gap'), '延迟激活');
        await poll(async () => (await native(['-Handle', String(hostInfo.hwnd)])).focus === hostInfo.focus, '超时后宿主自行恢复');
        const retry = await open('send');
        assert.equal(await retry.input.inputValue(), 'C003');
        assert.equal(await retry.form.getByLabel('预览正文').inputValue(), '临时修改 C003');
        assert.match((await retry.submit('Escape')).error, /已取消填写/);
        assert.deepEqual(output((await receipt()).events), []);
      });
      await test('DraftRecovery 仅正文文字触发悬停，标题和行尾留白收起预览', async () => {
        await invoke('save_settings', { settings: { ...settings, showPreview: true, showTitle: true } });
        await prepare();
        const item = row(a);
        await item.scrollIntoViewIfNeeded();
        const client = await native(['-Handle', mainHandle]);
        const current = () => {
          const preview = context.pages().find(p => p.url().includes('#phrase-preview'));
          return preview ? invoke('get_phrase_preview', {}, preview) : null;
        };
        const point = async (selector, right = false) => {
          const pos = await item.locator(selector).evaluate((el, right) => {
            const rect = el.getBoundingClientRect();
            return { x: (right ? rect.right - 3 : rect.left + 8) * devicePixelRatio, y: (rect.top + rect.height / 2) * devicePixelRatio };
          }, right);
          await native(['-Action', 'pointer', '-Handle', mainHandle, '-X', String(Math.round(client.clientOrigin.x + pos.x)), '-Y', String(Math.round(client.clientOrigin.y + pos.y))]);
          await delay(400);
        };
        await point('.row-title');
        assert.equal(await current(), null);
        await point('[data-preview-text]');
        await poll(async () => (await current())?.phrase.id === a, '正文悬停预览');
        await point('.row-preview', true);
        await poll(async () => !await current(), '移入行尾空白收起预览');
      });
      await test('DraftRecovery 旧草稿设置不阻止一键发送', async () => {
        const id = await savePhrase({ title: '草稿保护', segments: ['一', '二'].map(value => ({ blocks: [text(value)] })) });
        for (const draftPolicy of ['insert', 'stop']) {
          await invoke('save_settings', { settings: { ...settings, draftPolicy } });
          await prepare('已有');
          const result = await deliver(id, 'send', await invoke('get_target'));
          assert.deepEqual(output((await receipt()).events), ['一', '发送:已有一:Enter', '二', '发送:二:Enter']);
          assert.equal(result.status, 'submitted');
        }
      });
      await test('DraftRecovery 同目标的连续点击只接受前一条自身的剪贴板写入', async () => {
        await prepare();
        const first = await invoke('get_target', { forClick: true });
        const second = await invoke('get_target', { forClick: true });
        assert.ok(Number.isInteger(first.clipboardSequence) && Number.isInteger(first.inputEpoch));
        assert.deepEqual(first, second);
        assert.equal((await deliver(a, 'insert', first)).status, 'submitted');
        assert.equal((await deliver(b, 'insert', second)).status, 'submitted');
        assert.deepEqual(output((await receipt()).events), ['这是 A', '这是 B']);
        await assertClipboard('这是 B');
        await control('copy', { text: '保留用户新复制' });
        await assert.rejects(deliver(a, 'send', second), /剪贴板已变化/);
        await assertClipboard('保留用户新复制');
        assert.deepEqual(output((await receipt()).events), ['这是 A', '这是 B']);
      });
      await test('DraftRecovery 点击后同窗切换再返回，投递前停止', async () => {
        await prepare();
        const target = await invoke('get_target', { forClick: true });
        await control('switch-session');
        await poll(async () => (await invoke('get_target', { forClick: true })).inputEpoch !== target.inputEpoch, '原点击失效');
        await assert.rejects(deliver(b, 'send', target), /会话或输入位置已变化/);
        assert.deepEqual(output((await receipt()).events), []);
        await assertClipboard(clipboardMarker);
      });
      await test('DraftRecovery 同窗切换再返回，后续段停止', async () => {
        await invoke('save_settings', { settings: { ...settings, draftPolicy: 'insert', interval: 1000 } });
        const id = await savePhrase({ title: '同窗切换', segments: ['甲', '乙'].map(value => ({ blocks: [text(value)] })) });
        await prepare('');
        const current = await invoke('get_library');
        const key = 'private:' + current.libraryId + ':phrase:' + id + ':' + current.privateRevisions['phrase:' + id];
        const pending = deliver(key, 'send', await invoke('get_target'));
        await poll(async () => (await sent()).length === 1, '空草稿提交首段');
        await control('switch-session');
        const result = await pending;
        assert.equal(result.status, 'interrupted');
        assert.deepEqual(output((await receipt()).events), ['甲', '发送:甲:Enter']);
        await assertClipboard('甲');
        await invoke('dismiss_delivery_notice', { id: (await invoke('pending_delivery_notices')).find(item => item.remaining === 1).id });
      });
      await test('DraftRecovery 第二段粘贴前附件失效，仍可单独恢复第三段', async () => {
        await invoke('save_settings', { settings: { ...settings, interval: 1000 } });
        const source = path.join(root, '恢复附件.txt');
        await fs.writeFile(source, '临时附件');
        const file = { kind: 'file', path: source, name: path.basename(source) };
        const id = await savePhrase({ title: '文件失效恢复', segments: [text('前文'), file, text('后文')].map(block => ({ blocks: [block] })) });
        const target = await prepare();
        const current = await invoke('get_library');
        const key = 'private:' + current.libraryId + ':phrase:' + id + ':' + current.privateRevisions['phrase:' + id];
        const pending = deliver(key, 'send', target);
        await poll(async () => (await sent()).length === 1, '第一段提交');
        await fs.rename(source, source + '.moved');
        const result = await pending;
        assert.equal(result.status, 'interrupted');
        assert.deepEqual(output((await receipt()).events), ['前文', '发送:前文:Enter']);
        const notice = result.noticeId;
        assert.deepEqual((await invoke('preview_remaining', { notice })).map(([index]) => index), [1, 2]);
        await prepare('原稿');
        await assert.rejects(invoke('insert_remaining', { notice, indices: [1] }), /重新关联/);
        await assertClipboard(clipboardMarker);
        const inserted = await invoke('insert_remaining', { notice, indices: [2] });
        assert.equal(inserted.status, 'submitted', inserted.error);
        assert.equal((await receipt()).draft, '原稿后文');
        assert.deepEqual(output((await receipt()).events), ['后文']);
        await assert.rejects(invoke('insert_remaining', { notice, indices: [2] }));
        await invoke('dismiss_delivery_notice', { id: notice });
      });
      await test('DraftRecovery 第二段已提交后切换会话，只能一次粘贴选中的剩余段', async () => {
        await invoke('save_settings', { settings: { ...settings, interval: 1000 } });
        const id = await savePhrase({ title: '恢复验证', segments: ['一', '二', '三', '四'].map(value => ({ blocks: [text(value)] })) });
        await prepare('');
        const button = row(id).locator('.row-send');
        await button.evaluate(el => el.scrollIntoView({ block: 'center' }));
        await clickNative(button);
        await poll(async () => (await sent()).length === 2, '提交前两段');
        await control('switch-session');
        await poll(async () => !await button.isDisabled(), '第三段前停止');
        const pending = (await invoke('pending_delivery_notices')).find(item => item.remaining === 2);
        assert.ok(pending);
        const notice = pending.id;
        assert.deepEqual((await invoke('preview_remaining', { notice })).map(([index]) => index), [2, 3]);
        await assert.rejects(invoke('insert_remaining', { notice, indices: [1] }));
        await prepare('核对后');
        const inserted = await invoke('insert_remaining', { notice, indices: [2, 3] });
        assert.equal(inserted.mode, 'insert');
        assert.equal(inserted.completedSegments, 2);
        assert.equal((await receipt()).draft, '核对后三\r\n四');
        assert.deepEqual(output((await receipt()).events), ['三\r\n四']);
        await assert.rejects(invoke('insert_remaining', { notice, indices: [2] }));
        await assert.rejects(invoke('insert_remaining', { notice, indices: [3] }));
      });
      return;
    }
    if (['SendRegression', 'SendStress', 'SendNativeStress'].includes(filter)) {
      // 按钮仍在主窗口原位，但宿主移到另一侧，避免用 SetForegroundWindow 冒充真实鼠标点击。
      await native(['-Action','move','-Handle',String(hostInfo.hwnd),'-X',String(client.rect.left > 450 ? 0 : client.rect.right + 10),'-Y','40','-Width','420','-Height','400']);
      const button = row(fixtures.pure).locator('.row-send');
      const click = async (target = button, hold) => {
        const box = await target.boundingBox();
        await control('click-client',{window:Number(mainHandle),hold,x:Math.round(client.clientOrigin.x+(box.x+box.width/2)*client.dpi/96),y:Math.round(client.clientOrigin.y+(box.y+box.height/2)*client.dpi/96)});
      };
      await button.evaluate(el => el.scrollIntoView({block:'nearest'}));
      if (filter === 'SendRegression') {
        await test('SendRegression 还焦时短暂空焦点', async () => {
          await prepare('草稿'); await control('delay-activation',{milliseconds:100}); await click(); await delay(650);
          const {events}=await receipt(); await fs.writeFile(path.join(root,'activation.json'),JSON.stringify({events,notices:await invoke('pending_delivery_notices')}));
          assert.ok(events.some(e=>e.kind==='activation-gap'));
          assert.deepEqual(output(events), ['甲','发送:草稿甲:Enter']);
        }).catch(error=>console.error(error));
        await test('SendRegression 同按钮及其他话术忙时点击', async () => {
          await prepare('草稿',false,true); await control('hold',{milliseconds:1100});
          await click(); await poll(()=>button.isDisabled(),'首条已开始',10); await click(); await click(row(b).locator('.row-send'));
          await delay(1400); const {events}=await receipt();
          assert.deepEqual(output(events), ['甲','发送:草稿甲:Enter']);
          assert.equal(events.filter(e=>e.kind==='input-blur').length,0,'点击不能移走输入焦点');
        });
        await test('SendRegression 外部输入接管和瞬间切换焦点',async()=>{
          for(const fault of ['focus-roundtrip','typing']) {
            await prepare('草稿',false,true); await control('hold',{milliseconds:1800});
            await click(); await poll(()=>button.isDisabled(),'发送中',10);
            if(fault==='typing') await native(['-Action','key','-Key','66']); else await control(fault);
            await poll(async()=>!await button.isDisabled(),'用户接管后停止');
            await poll(async()=>(await receipt()).events.some(e=>e.kind==='clipboard-released'),'释放占用');
            const {events,draft}=await receipt();
            assert.deepEqual(output(events),[]);assert.equal(draft,fault==='typing'?'草稿b':'草稿');
            for(const notice of await invoke('pending_delivery_notices'))await invoke('dismiss_delivery_notice',{id:notice.id});
          }
        });
        await test('SendRegression 按下与松开之间修改话术',async()=>{
          await prepare('原稿',false,true);
          const current=await invoke('get_library');
          const saved=current.phrases.find(p=>p.id===fixtures.pure);
          assert.ok(saved);
          await click(button,1000);
          await invoke('save_phrase',{phrase:{...saved,title:'更新后的话术',segments:[{blocks:[text('更新后的内容')]}]},libraryId:current.libraryId,expectedRevision:current.privateRevisions[`phrase:${saved.id}`]});
          await row(saved.id).getByText('更新后的话术',{exact:true}).waitFor();
          assert.ok(!(await receipt()).events.some(e=>e.kind==='client-release'));
          await poll(async()=>(await receipt()).events.some(e=>e.kind==='client-release'),'已松开鼠标');
          await delay(600);
          const {events,draft}=await receipt();assert.deepEqual(output(events),[]);assert.equal(draft,'原稿');
        });
        await test('SendRegression 常用短语单击只插入，双击只发送一次并保焦',async()=>{
          const id=await invoke('save_common_phrase',{phrase:{id:'',text:'收到',position:0}});
          await common(id).waitFor();await prepare('原稿',false,true);
          await click(common(id));
          await poll(() => common(id).getAttribute('data-submitted'), '单击插入完成反馈');
          const {events,draft}=await receipt();assert.deepEqual(output(events),['收到']);assert.equal(draft,'原稿收到');
          assert.equal(events.filter(e=>e.kind==='input-blur').length,0);
          await poll(async () => !await common(id).getAttribute('data-submitted'), '对勾恢复');
          await prepare('原稿',false,true);
          await click(common(id)); await click(common(id));
          await poll(() => common(id).getAttribute('data-submitted'), '双击发送完成反馈');
          const twice = await receipt();
          assert.deepEqual(output(twice.events), ['收到','发送:原稿收到:Enter']);
          assert.equal(twice.events.filter(e=>e.kind==='input-blur').length,0);
        });
        await test('SendRegression 损坏末图必须早于第一块停止',async()=>{
          await prepare('原稿',false,true);
          assert.ok(path.resolve(image.path).startsWith(path.join(root,'data')+path.sep));
          const original=await fs.readFile(image.path);
          try {
            // 保留有效 PNG 文件头，确保整条插入和直接发送均会在写剪贴板前检查像素数据。
            await fs.writeFile(image.path, original.subarray(0, 16));
            for (const mode of ['insert', 'send']) {
              const result = await deliver(fixtures.imageLast, mode, await invoke('get_target')).catch(String);
              assert.match(String(result), /图片/);
              assert.deepEqual(output((await receipt()).events), []);
            }
            assert.ok((await native(['-ClipboardExpected',clipboardMarker])).clipboardMatches);
          } finally {await fs.writeFile(image.path,original);}
        });
      } else {
        // 保留原有 WinForms OLE 压测，单次 Win32 读取通过独立筛选器做对照。
        if (filter === 'SendNativeStress') await control('native-text-paste');
        await test(filter + ' 连续100次纯文字',async()=>{
          const second=row(b).locator('.row-send');
          await prepare('',false,true); await page.evaluate(()=>{window.qaSendTrace=[];});
          for(let i=1;i<=100;i++) {
            // 交替点击不同话术，逐条核对交替顺序，避免把双击防重当作漏发。
            await click(i%2 ? button : second); await poll(async()=> (await sent()).length>=i && !await button.isDisabled(),`第${i}次提交`,25);
            assert.equal((await sent()).length,i);
          }
          await delay(500);
          const trace=await page.evaluate(()=>window.qaSendTrace), {events}=await receipt();
          const clicks=events.filter(e=>e.kind==='client-click').map(e=>({click:e.at}));
          assert.equal(trace.filter(e=>e.click).length,100);
          assert.equal(clicks.length,100); assert.equal(events.filter(e=>e.kind==='input-blur').length,0);
          assert.deepEqual(output(events),Array(50).fill(['甲','发送:甲:Enter','这是 B','发送:这是 B:Enter']).flat());
          const timing=events.filter(e=>e.kind==='send').map((e,i)=>e.at-clicks[i].click);
          assert.ok(!trace.some(s => s.stop), '快速投递不应出现停止按钮');
          const feedback=clicks.map(e=>trace.find(s=>s.at>=e.click&&s.action==='working')?.at-e.click);
          const enabled = clicks.map((e, index) => {
            const start = trace.find(s => s.at >= e.click && s.action === 'working');
            const end = trace.find(s => s.at >= start?.at && s.action === 'submitted');
            assert.ok(end && (!clicks[index + 1] || end.at <= clicks[index + 1].click), '下一次点击前应结束上一轮忙碌状态');
            return end.at - e.click;
          });
          const p95=timing.slice().sort((a,b)=>a-b)[94], maxFeedback=Math.max(...feedback);
          results.push({name:'100次宿主按键耗时',timing,feedback,enabled,p95,maxFeedback,passed:p95<=200&&maxFeedback<=50});
          console.log({p95,maxFeedback});assert.ok(p95<=200&&maxFeedback<=50);
        });
      }
      if(results.some(r=>!r.passed))process.exitCode=1;
      return;
    }
    for (const [name, fixture, expected, fault, ctrlEnter] of cases) {
      for (let round = 1; round <= rounds; round++) {
        const entry = { name, round };
        try {
          await invoke('save_settings', { settings: { ...settings, enter: ctrlEnter ? 'ctrl-enter' : 'enter', interval: 900 } });
          await prepare('草稿', ctrlEnter);
          if (fault === 'delay') await control('defer-text-paste', { milliseconds: 260 });
          if (fault === 'ignore') await control('ignore-next-paste');
          if (fault === 'stale') await control('blur');
          // 原生发送鼠标驱动有独立进程启动耗时；保持占用直到停止用例触发 WebView 按钮。
          if (['cancel', 'release', 'timeout'].includes(fault)) await control('hold', { milliseconds: fault === 'release' ? 2200 : 4500 });
          const button = row(fixtures[fixture]).locator('.row-send');
          await button.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
          await page.evaluate(() => { window.qaSendTrace = []; });
          await clickNative(button);
          if (fault === 'cancel') {
            const stop = page.getByRole('button', { name: '停止', exact: true });
            await page.getByText('等待剪贴板释放', { exact: true }).waitFor({ timeout: 2000 });
            // 原生按下鼠标会先切走目标焦点，可能在 click 到达前中断；此处单独检验按钮的取消请求。
            await stop.evaluate(button => button.click());
          }
          if (fault === 'copy' || fault === 'blur') {
            await poll(async () => (await sent()).length === 1, '首段已发送');
            await control(fault, fault === 'copy' ? { text: '验收新复制' } : {});
          }
          await poll(async () => !(await button.isDisabled()), '主窗口发送操作结束', 150);
          // 等待可能迟到的目标处理，不能把过早收到回车当作完成。
          await delay(400);
          const observed = await receipt();
          const trace = await page.evaluate(() => window.qaSendTrace);
          const clicks = trace.filter(event => event.click);
          const start = clicks[0]?.click;
          entry.trace = trace;
          entry.events = observed.events;
          entry.draft = observed.draft;
          entry.actual = output(observed.events);
          entry.expected = expected;
          entry.feedbackMs = trace.find(event => event.at >= start && event.action === 'working')?.at - start;
          // 切换目标会清除原话术的行内状态，React 可能将中断和清除合并渲染。
          // 此时以持续展示的部分完成回执计时，仍核对中断段、焦点原因和实际按键。
          const end = trace.find(event => event.at >= start && (fault === 'blur'
            ? !event.stop && event.action !== 'working' && event.summary?.includes('已提交 1/2 段，发送已停止')
            : ['submitted', 'failed', 'interrupted'].includes(event.action)));
          entry.endMs = end?.at - start;
          entry.clipboardWaitMs = trace.find(event => event.at >= start && event.summary === '等待剪贴板释放')?.at - start;
          entry.sendMs = observed.events.filter(e => e.kind === 'send').map(e => e.at - start);
          entry.notices = await invoke('pending_delivery_notices');
          if (fault === 'copy') assert.equal((await native(['-ClipboardExpected', '验收新复制'])).clipboardMatches, true);
          assert.deepEqual(clicks.map(event => event.trusted), [true], '真实按钮仅点击一次');
          if (fault === 'cancel') {
            const stopClicks = trace.filter(event => event.stopClick);
            assert.equal(stopClicks.length, 1, '停止按钮必须收到一次 WebView 点击');
            const released = observed.events.find(e => e.kind === 'clipboard-released');
            assert.ok(!released || stopClicks[0].stopClick < released.at, '停止点击必须先于剪贴板释放');
            assert.match(entry.notices[0]?.message || '', /取消|停止/);
          }
          assert.deepEqual(entry.actual, expected, '宿主收到的内容、顺序与次数');
          const interrupted = ['stale', 'copy', 'blur', 'cancel', 'timeout'].includes(fault);
          const finalSummary = trace.filter(event => event.at >= start && !event.stop && event.summary).at(-1)?.summary;
          if (fault === 'stale') assert.match(finalSummary || '', /请点击聊天输入框后重试/);
          else if (interrupted) assert.match(finalSummary || '', /停止|取消|变化|更新|无法|粘贴|占用|超时|核对|请检查/);
          else {
            assert.ok(trace.some(event => event.action === 'submitted'), '完成后应短暂显示对勾');
            assert.equal(trace.at(-1)?.summary, undefined, '完成后静默恢复目标状态');
          }
          if (interrupted && !['copy', 'blur'].includes(fault)) assert.equal(observed.draft, '草稿');
          if (fault === 'ignore') {
            assert.equal(observed.events.filter(e => e.kind === 'paste-ignored').length, 1);
            assert.equal(entry.notices.length, 0);
          }
          if (!fault || fault === 'ignore') assert.ok(!trace.some(event => event.stop), '普通发送不显示停止按钮');
          if (fault === 'copy' || fault === 'blur') {
            assert.equal(observed.draft, '');
            assert.match(entry.notices[0]?.message || '', fault === 'copy' ? /剪贴板已更新|新的复制/ : /输入焦点/);
          }
          if (fault === 'release' || fault === 'timeout') assert.ok(entry.clipboardWaitMs >= 0 && entry.clipboardWaitMs < 1000);
          assert.ok(entry.feedbackMs >= 0 && entry.feedbackMs <= 250, '点击后应立即显示反馈');
          assert.ok(entry.endMs > 0 && entry.endMs <= 4000, '等待应有界');
          entry.passed = true;
        } catch (error) {
          entry.passed = false;
          entry.error = String(error);
          entry.trace ??= await page.evaluate(() => window.qaSendTrace).catch(() => []);
          await page.screenshot({ path: path.join(root, `failure-${results.length}.png`) }).catch(() => {});
        } finally {
          results.push(entry);
          console.log(`${entry.passed ? '通过' : '失败'}：${name} #${round}${entry.error ? ` ${entry.error}` : ''}`);
          for (let i = 0; i < 150 && (await receipt()).events.some(e => e.kind === 'clipboard-held') && !(await receipt()).events.some(e => e.kind === 'clipboard-released'); i++) await delay(40);
          const pending = await invoke('pending_delivery_notices');
          for (const notice of pending) await invoke('dismiss_delivery_notice', { id: notice.id });
          // 发送前的拒绝直接由主窗显示；独立下一轮前关闭该提示，不改变产品的回执优先级。
          if (fault === 'stale' && !pending.length) {
            const warning = page.locator('.main-footer [role=alert] button');
            if (await warning.count()) {
              await warning.click();
              await page.getByRole('button', { name: '关闭提示' }).click();
            }
          }
        }
      }
    }
    // 真实发送触发进度，最小窗的主题检查不替换页面提示，也不使用聊天会话。
    const themes = ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange'];
    await native(['-Action', 'move', '-Handle', mainHandle, '-X', String(client.rect.left), '-Y', String(client.rect.top),
      '-Width', String(Math.round(300 * client.dpi / 96)), '-Height', String(Math.round(400 * client.dpi / 96))]);
    for (const theme of themes) {
      await test(`MainSend 最小窗口反馈 ${theme}`, async () => {
        await invoke('save_settings', { settings: { ...settings, windowsTheme: false, theme, titleColor: '#652f7b' } });
        await poll(() => page.evaluate(value => document.documentElement.dataset.theme === value, theme), '主题应用');
        await prepare('草稿');
        await control('hold', { milliseconds: 2100 });
        const button = row(fixtures.pure).locator('.row-send');
        await button.evaluate(el => el.scrollIntoView({ block: 'nearest' }));
        await clickNative(button);
        const status = page.locator('.main-footer [role=status]');
        await status.getByText('等待剪贴板释放').waitFor();
        const fits = await status.evaluate(el => {
          const text = el.querySelector('.footer-notice-summary');
          const stop = el.closest('.main-footer').querySelector('.stop-delivery');
          return innerWidth <= 310 && text.scrollWidth <= text.clientWidth &&
            text.getBoundingClientRect().right <= stop.getBoundingClientRect().left &&
            stop.getBoundingClientRect().right <= innerWidth;
        });
        assert.equal(fits, true, '最小窗的等待文字和停止按钮应完整可见');
        if (theme === 'default') await page.screenshot({ path: path.join(root, 'main-send-wait.png') });
        await poll(async () => (await sent()).length === 1 && !(await button.isDisabled()), '等待后只提交一次');
        assert.deepEqual(output((await receipt()).events), ['甲', '发送:草稿甲:Enter']);
      });
    }
    if (results.some(result => !result.passed)) process.exitCode = 1;
  };
  const verifyOtherCases = async () => {

  // 与系统剪贴板同步工具在同一桌面运行，覆盖首条正文晚于下一次发送回写的情况。
  await test('连续发送剪贴板变量只取本次复制，空剪贴板等待填写', async () => {
    const field = '⟦QP1:{"name":"编号","kind":"clipboard","required":true}⟧';
    const id = await savePhrase({ title: '连续取值', segments: [{ blocks: [{ kind: 'text', text: '编号 ' + field + ' 请处理' }] }] });
    const target = await prepare();
    for (const code of ['A001', 'B002']) {
      await control('copy', { text: code });
      const report = await deliver(id, 'send', target);
      assert.equal(report.status, 'submitted', JSON.stringify(report));
      await assertClipboard();
    }
    assert.deepEqual((await sent()).map(e => e.value.text), ['编号 A001 请处理', '编号 B002 请处理']);
    // 给同步工具留出回写时间，再核对本次清理与下一次变量取值。
    await delay(900);
    await assertClipboard();
    const pending = deliver(id, 'send', target).catch(error => String(error));
    const findForm = () => context.pages().find(p => p.url().includes('#variables'));
    await poll(findForm, '空剪贴板时显示填写窗口');
    const form = findForm();
    const input = form.getByLabel('编号');
    assert.equal(await input.inputValue(), '');
    await input.press('Escape').catch(error => { if (!form.isClosed()) throw error; });
    assert.match(await pending, /已取消填写/);
    assert.equal((await sent()).length, 2);
  });

  await test('吸附置顶开关、搜索显示持久化和空白右键菜单', async () => {
    // 回归主线程与跟随线程的循环等待：设置写入期间查询库，连续开关也不能超时。
    for (let i = 0; i < 12; i++) {
      await Promise.all([invoke('save_settings', { settings: { ...settings, pinned: i % 2 === 0 } }), invoke('get_library')]);
    }
    assert.equal(await page.getByRole('button', { name: '默认', exact: true }).count(), 0);
    await page.getByRole('button', { name: '吸附', exact: true }).click();
    await poll(async () => (await invoke('get_library')).settings.dock, '打开吸附');
    assert.equal(await page.getByRole('button', { name: '吸附', exact: true }).getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '吸附', exact: true }).click(); await poll(async () => !(await invoke('get_library')).settings.dock, '关闭吸附');
    await page.getByRole('button', { name: '置顶', exact: true }).click(); await poll(async () => (await native(['-Handle', mainHandle])).topmost, '实际窗口置顶');
    await page.getByRole('button', { name: '置顶', exact: true }).click(); await poll(async () => !(await native(['-Handle', mainHandle])).topmost, '取消置顶');
    await toggleDisplay('搜索框'); await poll(async () => !(await invoke('get_library')).settings.showSearch, '保存搜索隐藏');
    await page.reload(); await page.locator('.main-window').waitFor(); assert.equal(await page.locator('.search-bar').count(), 0);
    await toggleDisplay('搜索框'); await page.locator('.search-bar input').waitFor();
    await page.evaluate(() => document.addEventListener('contextmenu', e => { window.__qaMenuPrevented = e.defaultPrevented; }));
    const list = page.locator('.content-list'); const rect = await list.boundingBox();
    await list.click({ button: 'right', position: { x: 15, y: rect.height - 20 } });
    await page.getByRole('menuitem', { name: '新增话术', exact: true }).waitFor(); assert.equal(await page.evaluate(() => window.__qaMenuPrevented), true);
    assert.deepEqual(await page.getByRole('menuitem').allTextContents(), ['新增话术', '新增二级分类']);
    await native(['-Handle', mainHandle, '-Screenshot', path.join(root, 'blank-menu.png')]);
    await page.getByRole('menuitem', { name: '新增话术', exact: true }).click({ button: 'right' });
    assert.equal(await page.evaluate(() => window.__qaMenuPrevented), true); await page.keyboard.press('Escape');
  });

  await test('话术正文双击只发送一次，悬停文字不跳动', async () => {
    await prepare('已有草稿：');
    const before = await row(b).locator('.row-title').boundingBox(); await row(b).hover();
    assert.equal((await row(b).locator('.row-title').boundingBox()).x, before.x);
    await page.screenshot({ path: path.join(root, 'main-hover.png') });
    await row(b).locator('.row-title').dblclick(); await poll(async () => (await sent()).length > 0, '发送 B');
    await delay(await invoke('double_click_time'));
    assert.equal((await sent()).length, 1); assert.equal((await sent())[0].value.text, '已有草稿：这是 B');
    assert.equal(await row(b).getAttribute('aria-selected'), 'false');
    assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, 1);
    await assertClipboard();
  });
  await test('话术正文单击插入并保留草稿，右键直接发送', async () => {
    await prepare('已有草稿：'); await row(b).locator('.row-title').click(); await poll(async () => (await receipt()).draft === '已有草稿：这是 B', '单击插入');
    assert.equal((await sent()).length, 0);
    assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, 1);
    await poll(async () => await row(b).getAttribute('aria-selected') === 'false', '插入后清除高亮');
    await prepare(); await row(b).click({ button: 'right' }); await page.getByRole('menuitem', { name: '直接发送', exact: true }).click();
    await poll(async () => (await sent()).length === 1, '右键发送'); assert.equal((await sent())[0].value.text, '这是 B');
  });
  let commonDock;
  const waitForDock = async () => {
    await poll(() => !!(commonDock = context.pages().find(p => p.url().includes('#common-dock'))), '按需创建独立底栏');
    await commonDock.locator('.common-dock').waitFor();
    return String((await native(['-ProcessId', String(app.pid), '-Title', '常用短语 · 闪语'])).handle);
  };
  let shortId;
  if (dockOnly) {
    for (const text of ['好的，马上为您处理', '收到，谢谢', '请提供截图', '麻烦输入验证码']) {
      const id = await invoke('save_common_phrase', { phrase: { id: '', text, position: 0 } });
      shortId ||= id;
    }
  }
  await test('独立短语编辑16字限制、单击插入、双击发送和原生菜单新增', async () => {
    await page.getByRole('button', { name: '新增常用短语', exact: true }).click(); const editor = await routeWindow('common-editor');
    const input = editor.getByRole('textbox', { name: '短语内容', exact: true });
    const limit = '字'.repeat(15) + '😀';
    await input.fill(limit + '尾');
    assert.equal(await input.inputValue(), limit + '尾');
    assert.match(await editor.getByRole('alert').innerText(), /超出 1 个字/);
    assert.ok(await editor.getByRole('button', { name: '确定', exact: true }).isDisabled());
    await input.fill(limit);
    assert.ok(await editor.getByRole('button', { name: '确定', exact: true }).isEnabled());
    await input.fill('好的，稍等一下'); await editor.screenshot({ path: path.join(root, 'common-editor.png') });
    await editor.getByRole('button', { name: '确定', exact: true }).click(); await poll(async () => sessionClosed(editor), '保存短语');
    shortId = (await invoke('get_library')).commonPhrases[0].id;
    await assert.rejects(invoke('save_common_phrase', { phrase: { id: '', text: '字'.repeat(17), position: 0 } }), /16/);
    await poll(async () => (await commonIds(page)).includes(shortId), '主窗短语栏同步');
    await prepare('已有草稿：'); await common(shortId).click();
    await poll(async () => (await receipt()).draft === '已有草稿：好的，稍等一下', '常用短语单击插入'); assert.equal((await sent()).length, 0);
    await prepare('已有草稿：'); await common(shortId).dblclick();
    await poll(async () => (await sent()).length === 1, '常用短语双击发送'); assert.equal((await sent())[0].value.text, '已有草稿：好的，稍等一下');
    await prepare('已有草稿：'); await common(shortId).click({ button: 'right' }); await menuSelect(0, 'common-menu.png');
    const added = await routeWindow('common-editor');
    assert.equal(await added.getByRole('textbox', { name: '短语内容', exact: true }).inputValue(), '');
    await invoke('plugin:window|close', { label: 'common-editor' });
    await poll(() => sessionClosed(added), '取消新增短语');
  });
  await test('短语原生菜单修改删除、面板开关和Ctrl多选拖动取消确认', async () => {
    await prepare(); await common(shortId).click({ button: 'right' }); await menuSelect(1); const editor = await routeWindow('common-editor');
    await editor.getByRole('textbox', { name: '短语内容', exact: true }).fill('好的，马上为您处理'); await editor.getByRole('button', { name: '确定', exact: true }).click();
    await poll(async () => sessionClosed(editor), '修改短语'); await poll(async () => await common(shortId, page).innerText() === '好的，马上为您处理', '修改同步');
    const ids = [shortId];
    for (const text of ['收到，谢谢', '请提供截图', '麻烦输入验证码']) ids.push(await invoke('save_common_phrase', { phrase: { id: '', text, position: 0 } }));
    const deleted = await invoke('save_common_phrase', { phrase: { id: '', text: '删除验收', position: 0 } });
    await common(deleted).waitFor(); await common(deleted).click({ button: 'right' }); await menuSelect(2);
    await poll(async () => (await native(['-ProcessId', String(app.pid), '-Title', '删除常用短语']).catch(() => null))?.visible, '短语删除确认');
    await native(['-Action', 'key', '-Key', '13']); await poll(async () => !(await invoke('get_library')).commonPhrases.some(p => p.id === deleted), '删除短语');
    await toggleDisplay('常用短语'); await poll(async () => await page.locator('.common-phrases').count() === 0, '隐藏主面板');
    await native(['-Action', 'key', '-Key', '48', '-Alt']); await page.locator('.common-phrases').waitFor();
    assert.equal(await page.locator('[data-common]').first().evaluate(button => button === document.activeElement), true, '常用短语快捷键聚焦第一个短语');
    await common(shortId).click({ button: 'right' }); await menuSelect(3); let sorting = await routeWindow('common-sort');
    await dragSort(sorting, ids); await sorting.screenshot({ path: path.join(root, 'common-sort.png') });
    await sorting.getByRole('button', { name: '取消', exact: true }).click(); await poll(async () => !context.pages().includes(sorting), '取消排序');
    assert.deepEqual((await invoke('get_library')).commonPhrases.map(p => p.id), ids);
    await common(shortId).click({ button: 'right' }); await menuSelect(3); sorting = await routeWindow('common-sort'); const expected = await dragSort(sorting, ids);
    await sorting.getByRole('button', { name: '确定', exact: true }).click(); await poll(async () => !context.pages().includes(sorting), '确认排序');
    assert.deepEqual((await invoke('get_library')).commonPhrases.map(p => p.id), expected);
    await poll(async () => JSON.stringify(await commonIds(page)) === JSON.stringify(expected), '排序同步');
    await page.reload(); await page.locator('.main-window').waitFor(); assert.deepEqual(await commonIds(page), expected);
    await page.screenshot({ path: path.join(root, 'main-common.png') });
  });
  const filePath = path.join(root, '发送验收.txt'); await fs.writeFile(filePath, '关联源文件应当保留');
  const images = await invoke('import_images', { paths: [path.join(repo, 'src-tauri', 'icons', 'icon.png')] });
  const mixed = await savePhrase({ title: '混合内容', segments: [{ blocks: [{ kind: 'text', text: '开头' }, images[0], { kind: 'text', text: '图片之后' }, { kind: 'file', path: filePath, name: '发送验收.txt' }] }, { blocks: [{ kind: 'text', text: '第二段' }] }] });
  const multi = await savePhrase({ title: '中断验收', segments: [{ blocks: [{ kind: 'text', text: '第一段' }] }, { blocks: [{ kind: 'text', text: '第二段' }] }] });
  await test('原剪贴板文字、图片、文件及无法读取的延迟格式均不阻止插入', async () => {
    for (const source of ['text', 'image', 'files', 'delayed']) {
      const target = await prepare('已有草稿：');
      if (source === 'image') await control('copy-image', { path: path.join(repo, 'src-tauri', 'icons', 'icon.png') });
      if (source === 'files') await control('copy-files', { path: filePath });
      if (source === 'delayed') {
        await control('copy-delayed');
        assert.equal((await receipt()).events.find(e => e.kind === 'test-copy-delayed').value, true);
      }
      const report = await deliver(b, 'insert', target);
      assert.equal(report.status, 'submitted', JSON.stringify(report));
      assert.equal((await receipt()).draft, '已有草稿：这是 B');
      assert.equal((await sent()).length, 0);
      assert.equal((await native(['-ClipboardExpected', '这是 B'])).clipboardMatches, true);
      assert.equal((await receipt()).events.filter(e => e.kind === 'render-request').length, 0, '不得读取原延迟格式');
    }
  });
  await test('普通窗口延迟读取末块后再清空剪贴板', async () => {
    const target = await prepare();
    // 让宿主在发送按键已经入队后才读取 Ctrl+V 的数据。
    await control('paste-delay', { milliseconds: 170 });
    const report = await deliver(b, 'send', target);
    assert.equal(report.status, 'submitted', JSON.stringify(report));
    await poll(async () => (await sent()).length === 1, '宿主完成延迟读取');
    assert.equal((await sent())[0].value.text, '这是 B');
    await assertClipboard();
  });
  await test('单独图片插入保留剪贴板，图片和文件发送后清空', async () => {
    const imageOnly = await savePhrase({ title: '仅图片', segments: [{ blocks: [images[0]] }] });
    const fileOnly = await savePhrase({ title: '仅文件', segments: [{ blocks: [{ kind: 'file', path: filePath, name: '发送验收.txt' }] }] });
    const imageReport = await deliver(imageOnly, 'insert', await prepare());
    assert.equal(imageReport.status, 'submitted', JSON.stringify(imageReport));
    const pastes = (await receipt()).events.filter(e => e.kind.startsWith('paste-'));
    assert.deepEqual(pastes.map(e => e.kind), ['paste-files']);
    assert.deepEqual(await fs.readFile(pastes[0].value[0]), await fs.readFile(images[0].path));
    const snapshot = await native(['-ClipboardImageSnapshot', path.join(root, 'last-written-image.png')]);
    assert.equal(snapshot.clipboardImageRecorded, true);
    assert.deepEqual(snapshot.clipboardImageSize, [256, 256]);
    assert.equal((await sent()).length, 0);
    const imageSend = await deliver(imageOnly, 'send', await prepare());
    assert.equal(imageSend.status, 'submitted', JSON.stringify(imageSend));
    assert.deepEqual((await receipt()).events.find(e => e.kind === 'paste-image').value, [256, 256]);
    await assertClipboard();
    const fileReport = await deliver(fileOnly, 'send', await prepare());
    assert.equal(fileReport.status, 'submitted', JSON.stringify(fileReport));
    assert.deepEqual((await receipt()).events.find(e => e.kind === 'paste-files').value, [filePath]);
    await assertClipboard();
    assert.equal((await sent()).length, 1);
  });
  await test('混合内容按顺序逐段发送；图片和文件使用标准格式', async () => {
    const report = await deliver(mixed, 'send', await prepare()); assert.equal(report.status, 'submitted', JSON.stringify(report)); assert.equal(report.completedSegments, 2);
    await poll(async () => (await sent()).length === 2, '宿主处理两段发送键');
    const events = (await receipt()).events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
    assert.deepEqual(events.map(e => e.kind), ['paste-text', 'paste-image', 'paste-text', 'paste-files', 'send', 'paste-text', 'send']);
    assert.deepEqual(events[1].value, [256, 256]); assert.deepEqual(events[3].value, [filePath]);
    await assertClipboard();
  });
  await test('Ctrl+Enter 发送配置', async () => {
    await invoke('save_settings', { settings: { ...settings, enter: 'ctrl-enter' } });
    assert.equal((await deliver(b, 'send', await prepare('草稿：', true))).status, 'submitted');
    assert.equal((await sent())[0].value.key, 'Ctrl+Enter'); await invoke('save_settings', { settings });
  });
  await test('用户新复制中断，已执行段不重发，新剪贴板保留', async () => {
    const target = await prepare(); const task = deliver(multi, 'send', target);
    await poll(async () => (await sent()).length === 1, '第一段'); await control('copy', { text: '闪语验收新复制内容' });
    const report = await task; assert.equal(report.status, 'interrupted'); assert.equal(report.completedSegments, 1); assert.equal((await sent()).length, 1);
    assert.equal((await native(['-ClipboardExpected', '闪语验收新复制内容'])).clipboardMatches, true);
  });
  await test('提示：真实等待释放后自动收起，停止后不粘贴', async () => {
    for (const cancel of [false, true]) {
      const target = await prepare('等待提示草稿：');
      await control('hold', { milliseconds: cancel ? 2500 : 1600 });
      const task = deliver(b, 'insert', target);
      await page.getByText('等待剪贴板释放', { exact: true }).waitFor();
      if (cancel) await page.locator('.main-footer').getByRole('button', { name: '停止' }).evaluate(button => button.click());
      const report = await task;
      await page.getByText('等待剪贴板释放', { exact: true }).waitFor({ state: 'detached' });
      assert.equal(report.status, cancel ? 'failed' : 'submitted', JSON.stringify(report));
      assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, cancel ? 0 : 1);
      assert.equal((await sent()).length, 0);
      if (cancel) {
        assert.match(report.error, /取消/);
        assert.equal((await receipt()).draft, '等待提示草稿：');
        for (const notice of await invoke('pending_delivery_notices')) await invoke('dismiss_delivery_notice', { id: notice.id });
        await poll(async () => (await invoke('pending_delivery_notices')).length === 0, '确认停止回执');
        await poll(async () => (await receipt()).events.some(e => e.kind === 'clipboard-released'), '释放剪贴板');
      }
    }
  });
  await test('剪贴板短暂占用后自动继续，插入与发送各只提交一次', async () => {
    for (const mode of ['insert', 'send']) {
      const target = await prepare('已有草稿：');
      await control('hold');
      const report = await deliver(b, mode, target);
      assert.equal(report.status, 'submitted', JSON.stringify(report));
      assert.equal(report.completedBlocks, 1);
      const events = (await receipt()).events;
      assert.equal(events.filter(e => e.kind === 'clipboard-released').length, 1);
      assert.equal(events.filter(e => e.kind === 'paste-text').length, 1);
      assert.ok(events.findIndex(e => e.kind === 'clipboard-released') < events.findIndex(e => e.kind === 'paste-text'), '剪贴板释放后才可粘贴');
      assert.equal(events.filter(e => e.kind === 'send').length, mode === 'send' ? 1 : 0);
      if (mode === 'insert') assert.equal((await receipt()).draft, '已有草稿：这是 B');
      else assert.equal((await sent())[0].value.text, '已有草稿：这是 B');
    }
  });
  await test('剪贴板持续占用显示打开程序，而非内容所有者', async () => {
    const target = await prepare('原草稿');
    // 先由客户端成为内容所有者，再由宿主打开剪贴板；不能把所有者误报为占用者。
    await invoke('copy_phrase', { id: b });
    assert.equal((await native([])).clipboardOwnerPid, app.pid);
    await control('hold', { milliseconds: 8000 });
    const start = Date.now();
    const report = await deliver(b, 'insert', target);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 2800 && elapsed < 4200, `应等待约3秒再报告占用，实际 ${elapsed} 毫秒`);
    assert.equal(report.status, 'failed');
    assert.match(report.error, /powershell\.exe/i);
    assert.match(report.error, new RegExp(`PID ${hostInfo.pid}\\b`));
    assert.match(report.error, /系统错误码：0x[0-9A-F]{8}/);
    assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text' || e.kind === 'send').length, 0);
    assert.equal((await receipt()).draft, '原草稿');
    await assert.rejects(invoke('copy_phrase', { id: b }), /占用剪贴板.*系统错误码/);
    await poll(async () => (await receipt()).events.some(e => e.kind === 'clipboard-released'), '释放剪贴板', 150);
  });
  await test('等待剪贴板期间取消、输入、焦点变化和新复制均停止投递', async () => {
    for (const change of ['cancel', 'input', 'blur', 'copy-held']) {
      const target = await prepare('原草稿');
      await control('hold', { milliseconds: change === 'input' ? 2500 : 1500 });
      const task = deliver(b, 'insert', target);
      await delay(200);
      if (change === 'cancel') await invoke('cancel_delivery');
      if (change === 'input') await native(['-Action', 'key', '-Handle', String(hostInfo.hwnd), '-Key', '88']);
      if (change === 'blur') await control('blur');
      if (change === 'copy-held') await control('copy-held', { text: '等待期间的新复制' });
      const report = await task;
      assert.equal(report.status, 'failed', JSON.stringify(report));
      assert.match(report.error, change === 'blur' ? /焦点/ : change === 'copy-held' ? /剪贴板已更新/ : /取消/);
      assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text' || e.kind === 'send').length, 0);
      if (change === 'input') assert.match((await receipt()).draft, /^原草稿[xX]$/);
      else assert.equal((await receipt()).draft, '原草稿');
      await poll(async () => (await receipt()).events.some(e => e.kind === 'clipboard-released'), '释放剪贴板');
      if (change === 'copy-held') assert.equal((await native(['-ClipboardExpected', '等待期间的新复制'])).clipboardMatches, true);
    }
  });
  await test('多段投递部分完成后遇到持续占用，不重发且提示检查', async () => {
    await invoke('save_settings', { settings: { ...settings, interval: 3000 } });
    try {
      const target = await prepare();
      const task = deliver(multi, 'send', target);
      await poll(async () => (await sent()).length === 1, '第一段发送');
      await control('hold', { milliseconds: 7000 });
      const report = await task;
      assert.equal(report.status, 'interrupted', JSON.stringify(report));
      assert.equal(report.completedSegments, 1);
      assert.ok(report.error.startsWith('已提交 1/' + report.totalSegments + ' 段，发送已停止'));
      assert.equal(report.completedBlocks, 1);
      assert.match(report.error, /已提交1块内容，请先检查/);
      assert.equal((await sent()).length, 1);
      assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, 1);
      await poll(async () => (await receipt()).events.some(e => e.kind === 'clipboard-released'), '释放剪贴板', 200);
    } finally {
      await invoke('save_settings', { settings });
    }
  });
  await test('提示：主窗优先，最小化后在短语栏显示紧凑回执', async () => {
    for (const notice of await invoke('pending_delivery_notices')) await invoke('dismiss_delivery_notice', { id: notice.id });
    const dockExe = path.join(root, 'ShanyuDockHost.exe');
    const dockEvents = path.join(root, 'dock-events.json'); const dockControls = path.join(root, 'dock-control.json');
    await powershell(['-File', path.join(repo, 'tests', 'build-dock-host.ps1'), '-OutputPath', dockExe]);
    dockHost = spawn(dockExe, [dockEvents, dockControls], { windowsHide: true, stdio: 'ignore' });
    await poll(async () => (await read(dockEvents)).pid === dockHost.pid, '提示验收宿主');
    const info = await read(dockEvents);
    const dockSettings = { ...settings, windowsTheme: false, dock: false, dockCommon: true };
    await invoke('save_settings', { settings: dockSettings });
    await control('reset', { draft: '底栏提示草稿：' }, dockControls);
    await control('copy', { text: clipboardMarker }, dockControls);
    await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus', {}, dockControls);
    let commonHandle = await waitForDock();
    await poll(async () => (await invoke('get_target', {}, commonDock))?.hwnd === info.hwnd, '提示底栏目标');
    const input = commonDock.locator('.common-phrases');
    const screenY = async () => {
      const state = await native(['-Handle', commonHandle]); const box = await input.boundingBox();
      return { y: state.rect.top + box.y * await commonDock.evaluate(() => window.devicePixelRatio), state };
    };
    const mainProgress = page.locator('.main-footer');
    const mainTarget = await invoke('get_target', {}, commonDock);
    await control('hold', { milliseconds: 6500 });
    const mainTask = invoke('deliver_content', { id: b, kind: 'phrase', mode: 'insert', target: mainTarget }, commonDock);
    await mainProgress.getByText(/等待剪贴板释放/).waitFor({ timeout: 2500 });
    assert.equal(await commonDock.locator('.dock-notice-progress').count(), 0);
    await mainProgress.getByRole('button', { name: '停止' }).evaluate(button => button.click());
    assert.match((await mainTask).error, /取消/);
    await mainProgress.getByText(/取消/).waitFor();
    for (const item of await invoke('pending_delivery_notices')) await invoke('dismiss_delivery_notice', { id: item.id });
    await poll(async () => (await receipt()).events.some(e => e.kind === 'clipboard-released'), '主窗测试释放剪贴板', 200);
    await native(['-Action', 'minimize', '-Handle', mainHandle]);
    await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus', {}, dockControls);
    commonHandle = await waitForDock();
    const before = await screenY();
    assert.equal(before.state.foreground, info.hwnd);
    const target = await invoke('get_target', {}, commonDock);
    await control('hold', { milliseconds: 6500 });
    const task = invoke('deliver_content', { id: b, kind: 'phrase', mode: 'insert', target }, commonDock);
    const progress = commonDock.locator('.dock-notice-progress');
    await progress.getByText('正在等待剪贴板释放…').waitFor({ timeout: 2500 });
    assert.ok((await progress.boundingBox()).width <= 360);
    assert.equal(await commonDock.locator('.common-dock').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    const during = await screenY();
    await progress.getByRole('button', { name: '停止' }).evaluate(button => button.click());
    const report = await task;
    assert.equal(report.status, 'failed', JSON.stringify(report)); assert.match(report.error, /取消/);
    assert.equal((await read(dockEvents)).events.filter(e => e.kind === 'paste-text' || e.kind === 'send').length, 0);
    assert.ok(Math.abs(before.y - during.y) <= 2, `等待提示不应移动常用短语栏：${before.y} -> ${during.y}`);
    assert.equal(during.state.foreground, info.hwnd, '等待提示不抢目标焦点');
    const notice = commonDock.locator('.dock-notice:not(.dock-notice-progress)');
    await notice.getByRole('button', { name: '查看' }).waitFor();
    await notice.getByRole('button', { name: '查看' }).evaluate(button => button.click());
    await notice.locator('.dock-notice-detail').waitFor();
    await delay(250); const expanded = await screenY();
    assert.ok(Math.abs(before.y - expanded.y) <= 2, `展开提示不应移动常用短语栏：${before.y} -> ${expanded.y}`);
    assert.equal(expanded.state.foreground, info.hwnd, '展开提示不抢目标焦点');
    await commonDock.screenshot({ path: path.join(root, 'delivery-dock-notice.png') });
    await native(['-Action', 'restore', '-Handle', mainHandle]);
    await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus', {}, dockControls);
    await page.locator('.footer-notice-line[role=alert]').getByText(/取消/).waitFor();
    await commonDock.locator('.dock-notice-row').getByText(/取消/).waitFor({ state: 'detached' });
    const mainRect = (await native(['-Handle', mainHandle])).rect;
    await native(['-Action', 'move', '-Handle', mainHandle, '-X', String(mainRect.left), '-Y', String(mainRect.top), '-Width', '300', '-Height', '400']);
    await delay(250);
    const trigger = page.locator('.footer-notice-line button');
    const footer = page.locator('.main-footer');
    const geometry = () => footer.evaluate(el => ({
      height: el.getBoundingClientRect().height,
      positions: [...el.querySelectorAll(':scope > button')].map(b => b.getBoundingClientRect().x),
    }));
    const beforeExpand = await geometry();
    assert.equal(beforeExpand.height, 34);
    for (const theme of ['default', 'green', 'blue', 'black', 'pink', 'lavender', 'orange']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await trigger.focus(); await page.keyboard.press('Enter');
      const detail = page.getByRole('region', { name: '提示详情' });
      await detail.waitFor(); assert.match(await detail.textContent(), /取消/);
      const panel = await detail.boundingBox(); const toolbar = await footer.boundingBox();
      assert.ok(panel.x >= 0 && panel.y >= 0 && panel.y + panel.height <= toolbar.y);
      assert.deepEqual(await geometry(), beforeExpand);
      await page.keyboard.press('Escape'); await detail.waitFor({ state: 'detached' });
      assert.ok(await trigger.evaluate(el => document.activeElement === el));
    }
    await page.screenshot({ path: path.join(root, 'delivery-main-compact-notice.png') });
    await trigger.click(); await page.screenshot({ path: path.join(root, 'delivery-main-expanded-notice.png') });
    await page.keyboard.press('Escape');
    await page.evaluate(() => { document.documentElement.dataset.theme = 'default'; });
    for (const containerClass of ['company-content', 'cloud-selection']) {
      const layout = await page.evaluate(containerClass => {
        const container = document.createElement('div'); container.className = containerClass;
        Object.assign(container.style, { position: 'fixed', left: '0', top: '0', width: '300px', height: '400px', zIndex: '100' });
        const notice = document.createElement('div'); notice.className = 'account-notice error';
        const message = document.createElement('span'); message.textContent = '文件处理失败。'.repeat(100);
        const close = document.createElement('button'); close.textContent = '×';
        const action = document.createElement('button'); action.textContent = '操作区';
        notice.append(message, close); container.append(notice, action); document.body.append(container);
        const box = notice.getBoundingClientRect(), button = close.getBoundingClientRect(), actionBox = action.getBoundingClientRect();
        const result = { height: box.height, scroll: notice.scrollHeight > notice.clientHeight, buttonTop: button.top, buttonBottom: button.bottom, noticeTop: box.top, noticeBottom: box.bottom, actionBottom: actionBox.bottom };
        container.remove(); return result;
      }, containerClass);
      assert.ok(layout.height <= 100 && layout.scroll && layout.buttonTop >= layout.noticeTop && layout.buttonBottom <= layout.noticeBottom && layout.actionBottom <= 400, `${containerClass} 长提示不得挤掉操作区或关闭按钮`);
    }
    await trigger.evaluate(button => button.click());
    await page.getByRole('region', { name: '提示详情' }).getByRole('button', { name: '关闭提示' }).evaluate(button => button.click());
    await poll(async () => (await invoke('pending_delivery_notices')).length === 0, '逐条确认回执');
    await poll(async () => (await receipt()).events.some(e => e.kind === 'clipboard-released'), '释放剪贴板', 200);
    const short = await invoke('save_common_phrase', { phrase: { id: '', text: '短语回执验收', position: 0 } });
    await control('reset', { draft: '短语草稿：' }, dockControls);
    await control('focus', {}, dockControls);
    await common(short, commonDock).evaluate(button => button.click());
    await commonDock.locator('[data-common][data-submitted]').waitFor();
    assert.equal(await mainProgress.getByText('已提交插入', { exact: true }).count(), 0);
    assert.equal(await commonDock.locator('.dock-notice-success').count(), 0);
    assert.equal((await read(dockEvents)).events.filter(event => event.kind === 'paste-text').length, 1);
    await invoke('delete_item', { id: short, kind: 'common' });
    await control('close', {}, dockControls); await invoke('save_settings', { settings });
  });
  await test('输入焦点变化中断，取消与后端防重入', async () => {
    let target = await prepare(); let task = deliver(multi, 'send', target); await poll(async () => (await sent()).length === 1, '第一段'); await control('blur');
    let report = await task; assert.equal(report.completedSegments, 1); assert.match(report.error, /焦点/);
    target = await prepare(); task = deliver(multi, 'send', target); await assert.rejects(deliver(multi, 'send', target), /正在处理/);
    await poll(async () => (await sent()).length === 1, '第一段'); await invoke('cancel_delivery'); report = await task;
    assert.equal(report.status, 'interrupted'); assert.equal(report.completedSegments, 1);
  });
  await test('文件库原生图标、双击文件、失效保留和重新关联', async () => {
    await invoke('add_files', { categoryId: fileRoot, paths: [filePath] }); const linked = (await invoke('get_library')).files[0];
    await page.locator('.main-scope-tabs').getByRole('button', { name: '文件', exact: true }).click(); await row(linked.id).locator('img').waitFor();
    await poll(async () => row(linked.id).locator('img').evaluate(img => img.naturalWidth > 0), '文件系统图标');
    await row(linked.id).click(); await page.screenshot({ path: path.join(root, 'files.png') });
    await prepare(); await row(linked.id).locator('.row-title').dblclick();
    await poll(async () => (await receipt()).events.some(e => e.kind === 'paste-files'), '文件粘贴');
    const events = (await receipt()).events.filter(e => e.kind.startsWith('paste-') || e.kind === 'send');
    assert.deepEqual(events.map(e => e.kind), ['paste-files']);
    assert.deepEqual(events[0].value, [filePath]);
    await fs.rename(filePath, `${filePath}.moved`); assert.equal((await invoke('get_library')).files[0].missing, true);
    await assert.rejects(deliver(linked.id, 'insert', await prepare(), 'file'), /本地文件已失效/);
    assert.equal((await receipt()).events.some(e => e.kind.startsWith('paste-') || e.kind === 'send'), false);
    await assertClipboard(clipboardMarker);
    await invoke('relink_file', { id: linked.id, path: `${filePath}.moved`, categoryId: fileRoot }); assert.equal((await invoke('get_library')).files[0].missing, false);
    await invoke('delete_item', { id: linked.id, kind: 'file' }); await fs.access(`${filePath}.moved`); await fs.rename(`${filePath}.moved`, filePath);
    await invoke('add_files', { categoryId: fileRoot, paths: [filePath] }); await page.locator('.main-scope-tabs').getByRole('button', { name: '个人话术', exact: true }).click();
  });
  await test('搜索附件名高亮、上下选择、Enter 插入和 Esc 关闭', async () => {
    await prepare(); const search = page.getByRole('textbox', { name: '搜索话术、文件' }); await search.fill('发送验收');
    await page.locator('.search-panel mark').first().waitFor(); assert.equal(await page.locator('.search-panel .content-row').count(), 2);
    assert.equal(await page.locator('.search-panel mark').count(), 2); await page.screenshot({ path: path.join(root, 'search.png') });
    await search.press('ArrowDown'); await search.press('Enter'); await poll(async () => (await receipt()).events.some(e => e.kind === 'paste-files'), '搜索 Enter 插入');
    assert.equal((await sent()).length, 0); await search.fill('不存在的关键词'); await page.locator('.no-results').waitFor(); await search.press('Escape');
    assert.equal(await page.locator('.search-panel').count(), 0);
  });
  await test('独立编辑窗口、四项工具栏、图片预览和文字限制', async () => {
    await row(mixed).click({ button: 'right' }); await page.screenshot({ path: path.join(root, 'context-menu.png') }); await page.getByRole('menuitem', { name: '编辑', exact: true }).click();
    await poll(async () => context.pages().some(p => p.url().includes('#editor')), '编辑窗口'); const editor = context.pages().find(p => p.url().includes('#editor'));
    await editor.locator('.editor-form').waitFor(); assert.deepEqual(await editor.locator('.editor-toolbar button').allTextContents(), ['日期', '图片', '文件', '分段', '变量']);
    await poll(async () => editor.locator('.media-block img').evaluate(img => img.naturalWidth > 0), '素材预览');
    await editor.screenshot({ path: path.join(root, 'editor.png') }); await editor.locator('#phrase-title').fill('字'.repeat(201)); await editor.getByRole('button', { name: '确定', exact: true }).click();
    await editor.getByRole('alert').waitFor(); assert.match(await editor.getByRole('alert').innerText(), /200/);
    await editor.locator('#phrase-title').fill('混合内容'); const text = editor.getByRole('textbox', { name: '第1段文字', exact: true }); await text.focus(); await text.evaluate(input => { const range = document.createRange(); range.setStart(input.firstChild, 2); range.collapse(true); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true })); });
    await editor.getByRole('button', { name: '日期', exact: true }).click(); assert.match(await text.innerText(), /\d{4}-\d{2}-\d{2}/);
    await editor.getByRole('button', { name: '分段', exact: true }).click(); await editor.getByRole('textbox', { name: '第2段文字', exact: true }).fill('新增段');
    await editor.getByRole('button', { name: '确定', exact: true }).click(); await poll(async () => sessionClosed(editor), '保存并关闭');
    assert.equal((await invoke('get_library')).phrases.find(p => p.id === mixed).segments.length, 3);
  });
  await test('设置八页、完整备份与 Excel、事务回滚和缓存边界', async () => {
    await page.getByRole('button', { name: '设置', exact: true }).click(); await poll(async () => context.pages().some(p => p.url().includes('#settings')), '设置窗口');
    const settingsPage = context.pages().find(p => p.url().includes('#settings')); await settingsPage.locator('.settings-layout').waitFor();
    for (const tab of ['常用设置', '界面设置', '吸附设置', '导入数据', '导出数据', '快捷键', '数据管理', '关于']) { await settingsPage.getByRole('button', { name: tab, exact: true }).click(); assert.equal(await settingsPage.locator('.settings-content').isVisible(), true); }
    await settingsPage.screenshot({ path: path.join(root, 'settings.png') }); await settingsPage.getByRole('button', { name: '关闭窗口', exact: true }).click();
    const backupPath = path.join(root, '备份.zip'); const templatePath = path.join(root, '模板.xlsx');
    await transfer('export_data', { path: backupPath, kind: 'backup', categoryId: null }); await invoke('export_template', { path: templatePath });
    assert.equal((await transfer('preview_import', { path: templatePath })).phrases, 1);
    const before = await invoke('get_library'); const preview = await transfer('preview_import', { path: backupPath, merge: true, restoreSettings: true }); assert.equal(preview.images, 1);
    assert.equal(preview.commonPhrases, before.commonPhrases.length);
    await transfer('confirm_import', { previewId: preview.id }); const restored = await invoke('get_library');
    assert.equal(restored.phrases.length, before.phrases.length * 2); assert.equal(restored.categories.length, before.categories.length);
    assert.equal(restored.commonPhrases.length, before.commonPhrases.length * 2);
    const badPath = path.join(root, '无效备份.zip');
    await run('python', ['-c', "import sys,zipfile,json; z=zipfile.ZipFile(sys.argv[1]); data=json.loads(z.read('library.json')); data['library']['phrases'][0]['segments'][0]['blocks']=[{'kind':'text','text':'文'*5001}]; out=zipfile.ZipFile(sys.argv[2],'w'); [out.writestr(n,json.dumps(data,ensure_ascii=False).encode('utf8') if n=='library.json' else z.read(n)) for n in z.namelist()]; out.close()", backupPath, badPath], { windowsHide: true });
    const invalid = await transfer('preview_import', { path: badPath }); const imageCount = (await fs.readdir(path.join(root, 'data', 'images'))).length;
    await assert.rejects(transfer('confirm_import', { previewId: invalid.id }), /5000/);
    assert.equal((await invoke('get_library')).phrases.length, restored.phrases.length); assert.equal((await invoke('get_library')).categories.length, restored.categories.length);
    assert.equal((await fs.readdir(path.join(root, 'data', 'images'))).length, imageCount);
    await invoke('clear_cache', { kind: 'thumbnails' }); await invoke('clear_cache', { kind: 'temp' }); assert.equal(await invoke('cache_info'), 0);
    assert.equal((await fs.readdir(path.join(root, 'data', 'images'))).length, imageCount); await fs.access(filePath);
  });
  await test('临时搜索插入后按来源恢复窗口，原展开时保持展开', async () => {
    for (const hidden of [true, false]) {
      await invoke('window_action', { action: hidden ? 'hide' : 'show' });
      await poll(async () => (await native(['-Handle', mainHandle])).visible === !hidden, '准备唤起前窗口状态');
      await prepare('已有：', false, true);
      await native(['-Action', 'key', '-Key', '56', '-Alt']);
      const input = page.locator('.search-bar input');
      await poll(async () => (await native(['-Handle', mainHandle])).foreground === Number(mainHandle)
        && await input.evaluate(el => el === document.activeElement), '快捷键定位搜索框');
      const target = await invoke('get_target');
      assert.equal(target?.hwnd, hostInfo.hwnd);
      assert.equal(target?.focus, hostInfo.focus);
      await input.fill('选中项 A');
      await page.locator('.search-panel .content-row').first().waitFor();
      await input.press('Enter');
      await poll(async () => (await receipt()).draft === '已有：这是 A', '只插入一次');
      await poll(async () => (await native(['-Handle', mainHandle])).visible === !hidden, '投递后恢复原状态');
      assert.equal((await sent()).length, 0);
    }
  });
  await test('全局快捷键显示隐藏与搜索定位', async () => {
    await toggleDisplay('搜索框'); await poll(async () => !(await invoke('get_library')).settings.showSearch, '快捷键前隐藏搜索');
    await invoke('window_action', { action: 'hide' }); await native(['-Action', 'key', '-Key', '56', '-Alt']); await delay(200);
    assert.equal((await native(['-Handle', mainHandle])).visible, true); assert.equal(await page.locator('.search-bar input').evaluate(input => input === document.activeElement), true);
    assert.equal((await invoke('get_library')).settings.showSearch, false);
    await native(['-Action', 'key', '-Key', '57', '-Alt']); await delay(150); assert.equal((await native(['-Handle', mainHandle])).visible, false);
    await native(['-Action', 'key', '-Key', '57', '-Alt']); await delay(150); assert.equal((await native(['-Handle', mainHandle])).visible, true);
  });
  await test('吸附代表宿主：左右跟随、移动、最小化、关闭吸附和闲置保持完整宽度', async () => {
    const dockExe = path.join(root, 'ShanyuDockHost.exe'); const dockEvents = path.join(root, 'dock-events.json'); const dockControls = path.join(root, 'dock-control.json');
    await powershell(['-File', path.join(repo, 'tests', 'build-dock-host.ps1'), '-OutputPath', dockExe]);
    dockHost = spawn(dockExe, [dockEvents, dockControls], { windowsHide: true, stdio: 'ignore' }); const info = await read(dockEvents);
    await invoke('save_settings', { settings: { ...settings, dock: true, autoHide: false } }); await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await delay(250);
    let dockRect = (await native(['-Handle', String(info.hwnd)])).frame; let main = await native(['-Handle', mainHandle]); assert.equal(main.frame.left, dockRect.right); assert.equal(main.frame.top, dockRect.top); assert.equal(main.frame.bottom, dockRect.bottom);
    await invoke('save_settings', { settings: { ...settings, dock: true, autoHide: false, dockSide: 'left' } }); await delay(180); main = await native(['-Handle', mainHandle]); assert.equal(main.frame.right, dockRect.left);
    await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', '700', '-Y', '220', '-Width', '600', '-Height', '500']); await delay(180); main = await native(['-Handle', mainHandle]); dockRect = (await native(['-Handle', String(info.hwnd)])).frame; assert.equal(main.frame.right, dockRect.left); assert.equal(main.frame.top, dockRect.top); assert.equal(main.frame.bottom, dockRect.bottom);
    for (const [y, height] of [[320, 400], [100, 550]]) {
      await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', '700', '-Y', String(y), '-Width', '600', '-Height', String(height)]); await delay(180);
      main = await native(['-Handle', mainHandle]); dockRect = (await native(['-Handle', String(info.hwnd)])).frame; assert.equal(main.frame.top, dockRect.top); assert.equal(main.frame.bottom, dockRect.bottom);
    }
    await native(['-Action', 'minimize', '-Handle', String(info.hwnd)]); await delay(150); assert.equal((await native(['-Handle', mainHandle])).visible, false);
    await invoke('save_settings', { settings: { ...settings, dock: false } }); await delay(150); assert.equal((await native(['-Handle', mainHandle])).visible, true);
    await native(['-Action', 'restore', '-Handle', String(info.hwnd)]); await invoke('save_settings', { settings: { ...settings, dock: true, autoHide: true } }); await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await delay(850);
    main = await native(['-Handle', mainHandle]); assert.ok(main.frame.right - main.frame.left >= 286);
    await control('close', {}, dockControls); await delay(200); main = await native(['-Handle', mainHandle]); assert.ok(main.rect.right - main.rect.left >= 300); assert.equal(main.visible, false);
    await invoke('save_settings', { settings });
  });
  await test('底部短语独立跟随、保留草稿插入发送、最小化禁用和关闭隐藏', async () => {
    const dockExe = path.join(root, 'ShanyuDockHost.exe'); const dockEvents = path.join(root, 'dock-events.json'); const dockControls = path.join(root, 'dock-control.json');
    await fs.rm(dockControls, { force: true });
    dockHost = spawn(dockExe, [dockEvents, dockControls], { windowsHide: true, stdio: 'ignore' });
    await poll(async () => (await read(dockEvents)).pid === dockHost.pid, '底部短语验收宿主'); const info = await read(dockEvents);
    await invoke('save_settings', { settings: { ...settings, dock: false, showCommon: false, dockCommon: true } });
    await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus', {}, dockControls);
    let commonHandle = await waitForDock();
    let state = await native(['-Handle', commonHandle]); let targetRect = (await native(['-Handle', String(info.hwnd)])).frame;
    assert.equal(state.foreground, info.hwnd, '横条显示不抢焦点'); assert.equal(state.frame.left, targetRect.left); assert.equal(state.frame.right, targetRect.right); assert.equal(state.frame.top, targetRect.bottom);
    assert.equal(await page.locator('.common-phrases').count(), 0, '主面板和底部横条分别控制');
    await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', '600', '-Y', '200', '-Width', '640', '-Height', '440']);
    targetRect = (await native(['-Handle', String(info.hwnd)])).frame;
    await poll(async () => (await native(['-Handle', commonHandle])).frame.left === targetRect.left, '底部横条跟随移动');
    state = await native(['-Handle', commonHandle]);
    assert.equal(state.frame.top, targetRect.bottom); assert.equal(state.frame.left, targetRect.left); assert.equal(state.frame.right, targetRect.right);
    await native(['-Handle', commonHandle, '-Screenshot', path.join(root, 'common-dock.png')]);
    await commonDock.getByRole('button', { name: '隐藏短语', exact: true }).click();
    await poll(() => commonDock.isClosed(), '隐藏短语后整条原生横条隐藏');
    assert.equal((await invoke('get_library')).settings.dockCommon, false);
    assert.ok(commonDock.isClosed());
    await invoke('save_settings', { settings: { ...settings, dock: false, showCommon: false, dockCommon: true } });
    commonHandle = await waitForDock();
    const short = (await invoke('get_library')).commonPhrases.find(p => p.id === shortId);
    const prepareDock = async draft => {
      await control('reset', { draft }, dockControls); await control('copy', { text: clipboardMarker }, dockControls);
      await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus', {}, dockControls);
      const box = await common(shortId, commonDock).boundingBox();
      await native(['-Action', 'focus', '-Handle', commonHandle, '-X', String(Math.round(box.x + box.width / 2)), '-Y', String(Math.round(box.y + box.height / 2))]); await delay(150);
      assert.equal((await invoke('get_target', {}, commonDock)).hwnd, info.hwnd);
    };
    await prepareDock('底部草稿：'); await common(shortId, commonDock).click(); await poll(async () => (await read(dockEvents)).draft === `底部草稿：${short.text}`, '底部单击插入');
    assert.equal((await read(dockEvents)).events.filter(e => e.kind === 'send').length, 0);
    await prepareDock('底部草稿：'); await common(shortId, commonDock).click({ button: 'right' }); await menuSelect(0, 'common-dock-menu.png');
    const added = await routeWindow('common-editor');
    assert.equal(await added.getByRole('textbox', { name: '短语内容', exact: true }).inputValue(), '');
    await invoke('plugin:window|close', { label: 'common-editor' });
    await poll(() => sessionClosed(added), '取消新增短语');
    await native(['-Action', 'minimize', '-Handle', String(info.hwnd)]); await poll(async () => !(await native(['-Handle', commonHandle])).visible, '目标最小化隐藏横条');
    await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus', {}, dockControls); await poll(async () => (await native(['-Handle', commonHandle])).visible, '还原目标显示横条');
    await invoke('save_settings', { settings: { ...settings, dockCommon: false } }); await poll(() => commonDock.isClosed(), '禁用底部吸附');
    await invoke('save_settings', { settings }); commonHandle = await waitForDock();
    await native(['-Action', 'focus', '-Handle', String(hostInfo.hwnd)]); await poll(async () => !(await native(['-Handle', commonHandle])).visible, '切换其他程序隐藏横条');
    await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await poll(async () => (await native(['-Handle', commonHandle])).visible, '返回目标显示横条');
    await control('close', {}, dockControls); await poll(async () => !(await native(['-Handle', commonHandle])).visible, '关闭目标隐藏横条');
  });
  };
  const verifyDockedDelivery = () => test('DockedDelivery 切换目标后直发，以及吸附常用短语原生单击和双击', async () => {
    const secondEvents = path.join(root, 'dock-events.json');
    const secondControl = path.join(root, 'dock-control.json');
    const exe = path.join(root, 'ShanyuDockHost.exe');
    dockHost = spawn(exe, [secondEvents, secondControl, 'CRMCustomerStandaloneWindow'], { windowsHide: true, stdio: 'ignore' });
    const second = await read(secondEvents);
    const first = hostInfo;
    await control('reset', { draft: '已有草稿：' });
    await control('reset', { draft: '' }, secondControl);
    await control('native-text-paste');
    await control('native-text-paste', {}, secondControl);
    for (const [info, x] of [[first, '340'], [second, '365']]) {
      await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', x, '-Y', '90', '-Width', '440', '-Height', '450']);
    }
    await invoke('save_settings', { settings: { ...settings, dock: true, dockSide: 'left', dockCommon: false } });
    const select = async (info, commands) => {
      await native(['-Action', 'focus', '-Handle', String(info.hwnd)]);
      await control('focus', {}, commands);
      await poll(async () => {
        const main = await native(['-Handle', mainHandle]);
        const target = await native(['-Handle', String(info.hwnd)]);
        return main.visible && main.foreground === info.hwnd && target.focus === info.focus
          && main.frame.right === target.frame.left && main.frame.top === target.frame.top;
      }, '侧栏吸附到本次选择的宿主');
    };
    const click = async (button, commands, handle = mainHandle, options = {}) => {
      const box = await button.boundingBox();
      assert.ok(box);
      const { clientOrigin, dpi } = await native(['-Handle', handle]);
      await control('click-client', {
        window: Number(handle),
        x: Math.round(clientOrigin.x + (box.x + box.width / 2) * dpi / 96),
        y: Math.round(clientOrigin.y + (box.y + box.height / 2) * dpi / 96),
        ...options,
      }, commands);
    };
    const submitted = async file => (await read(file)).events.filter(e => e.kind === 'send').map(e => e.value.text);

    await select(first, controlPath);
    await click(page.locator('.main-scope-tabs button.active'), controlPath);
    await poll(async () => (await native(['-Handle', mainHandle])).foreground === Number(mainHandle), '先激活闪语主窗口');
    await click(row(a).locator('.row-send'), controlPath);
    await poll(async () => (await submitted(eventsPath)).length === 1, '从闪语主窗口直发');
    assert.deepEqual(await submitted(eventsPath), ['已有草稿：这是 A']);

    await select(second, secondControl);
    await click(row(a).locator('.row-send'), secondControl);
    await poll(async () => (await submitted(secondEvents)).length === 1, '切换目标后点击同一个话术箭头');
    assert.deepEqual(await submitted(secondEvents), ['这是 A']);
    assert.deepEqual(await submitted(eventsPath), ['已有草稿：这是 A']);

    const short = await invoke('save_common_phrase', { phrase: { id: '', text: '短语连击验收', position: 0 } });
    await invoke('save_settings', { settings: { ...settings, dock: true, dockSide: 'left', showCommon: true, dockCommon: true } });
    await select(second, secondControl);
    const bottom = await routeWindow('common-dock');
    const bottomHandle = String((await native(['-ProcessId', String(app.pid), '-Title', '常用短语 · 闪语'])).handle);
    await poll(async () => (await native(['-Handle', bottomHandle])).visible, '短语底栏显示');
    await control('reset', { draft: '保留：' }, secondControl);
    await click(common(short), secondControl);
    await poll(async () => (await read(secondEvents)).draft === '保留：短语连击验收', '主窗口短语原生单击插入');
    assert.deepEqual(await submitted(secondEvents), []);
    await control('reset', { draft: '保留：' }, secondControl);
    await click(common(short, bottom), secondControl, bottomHandle, { doubleClick: true });
    await poll(async () => (await submitted(secondEvents)).length === 1, '吸附短语原生双击发送');
    await delay(await invoke('double_click_time'));
    assert.deepEqual(await submitted(secondEvents), ['保留：短语连击验收']);
    assert.deepEqual((await read(secondEvents)).events.filter(event => event.kind === 'paste-text').map(event => event.value), ['短语连击验收']);
    assert.equal((await native(['-Handle', bottomHandle])).foreground, second.hwnd);
    // 另一面板也收到点击会误报位置变化，甚至抢先消费本次凭据。
    for (const panel of [page, bottom]) {
      assert.equal(await panel.getByText(/按钮位置或内容已变化|点击已过期或目标已变化/).count(), 0);
    }

    await control('reset', { draft: '切换：' }, secondControl);
    await click(common(short, bottom), secondControl, bottomHandle, { blurAfter: true });
    await delay(await invoke('double_click_time'));
    const changed = await read(secondEvents);
    assert.ok(changed.events.some(event => event.kind === 'focus-changed'));
    assert.ok(!changed.events.some(event => event.kind.startsWith('paste-') || event.kind === 'send'));
  });
  await (filter === 'DockedDelivery' ? verifyDockedDelivery() : mainSendOnly ? verifyMainSend() : verifyOtherCases());
} catch (error) {
  console.error(error); process.exitCode = 1;
} finally {
  if (dockHost) await control('close', {}, path.join(root, 'dock-control.json')).catch(() => {});
  if (hostInfo) {
    // 只认领隔离客户端当前拥有的序号，不通过正文猜测归属；宿主在锁内再次核对。
    const state = await native([]).catch(() => null);
    if (app && state?.clipboardOwnerPid === app.pid) await control('adopt', { sequence: state.clipboardSequence, ownerPid: app.pid }).catch(() => {});
    await control('close').catch(() => {});
  }
  if (page && !page.isClosed()) { try { await invoke('window_action', { action: 'exit' }); } catch {} }
  for (let i = 0; i < 60 && host?.exitCode === null; i++) await delay(40);
  if (app && app.exitCode === null) app.kill();
  if (host && host.exitCode === null) host.kill();
  if (dockHost && dockHost.exitCode === null) dockHost.kill();
  await fs.writeFile(path.join(root, 'report.json'), JSON.stringify({ date: new Date().toISOString(), scope: mainSendOnly ? 'main-send' : noticesOnly ? 'notices-only' : dockOnly ? 'dock-only' : 'full', results, limits: ['真实企业微信吸附待实机确认；同名验收进程只验证模块行为', 'Windows 10、多显示器与实际 150%/200% DPI、中文输入法仍需系统验收', '第三方软件粘贴支持与实际网络送达不由本宿主证明'] }, null, 2));
  console.log(`原生验收记录：${path.join(root, 'report.json')}`);
}
