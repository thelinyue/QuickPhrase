import assert from 'node:assert/strict';
import { capturePreparation, measureDeliveryEntries } from './measure-delivery-entries.mjs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { chromium } from 'playwright';

// 必须先通过关闭自定义快捷键的真实组字对照；普通文本输入不能算作 IME 验收。
// 所有输入均为隔离宿主内的固定测试内容，不读取真实聊天窗口或组字正文。
const repo = process.cwd(), evidence = path.join(repo, '.build', `ime-${Date.now()}`);
const keyboard = process.argv.includes('--keyboard');
const weType = process.env.SHANYU_TEST_INPUT_METHOD === 'wetype';
const filter = process.argv.find(arg => arg.startsWith('--filter='))?.slice(9);
const events = path.join(evidence, 'events.json'), controls = path.join(evidence, 'control.json');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms)), run = promisify(execFile);
const ps = args => run('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true, encoding: 'utf8' });
const native = async args => JSON.parse((await ps(['-File', path.join(repo, 'tests/native-driver.ps1'), ...args])).stdout);
const until = async (work, accept = Boolean) => { for (let i = 0; i < 100; i++) { const value = await work().catch(() => null); if (value != null && accept(value)) return value; await delay(80); } throw Error('等待输入法验收结果超时'); };
// 宿主仍在记录后续 IME 通知时可能正好截断重写回执；只重读文件，不重试产品操作。
const receipt = async () => {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(await fs.readFile(events, 'utf8')); }
    catch (error) {
      if (attempt >= 20 || !(error instanceof SyntaxError || error.code === 'ENOENT')) throw error;
      await delay(10);
    }
  }
};
const control = async (command, fields = {}) => {
  const temporary = controls + '.tmp'; await fs.writeFile(temporary, JSON.stringify({ command, ...fields, nonce: Date.now() }));
  for (let i = 0; ; i++) { try { await fs.rename(temporary, controls); break; } catch (error) { if (i > 50 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error; await delay(10); } }
  await delay(180);
};
let host, app, browser, page, info, clientVersion;
const checks = [], samples = [];
const invoke = async (cmd, args = {}) => page.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
const settings = async patch => { const library = await invoke('get_library'); await invoke('save_settings', { settings: { ...library.settings, draftPolicy: 'append', ...patch } }); };
const key = (code, extra = []) => native(['-Action', 'key', '-Handle', String(info.hwnd), '-Key', String(code), ...extra]);
const sequence = (keys, extra = []) => key(0, ['-Keys', keys, ...extra]);
const status = async label => { await control('ime-status'); const value = await receipt(); samples.push({ label, ...value }); await fs.writeFile(path.join(evidence, 'samples.json'), JSON.stringify(samples, null, 2)); return value.events.filter(e => e.kind === 'ime-status').at(-1)?.value; };
const check = async (label, work) => { if (filter && !label.includes(filter)) return; await work(); checks.push(label); console.log('通过：' + label); };
const focus = async () => { for (let i = 0; i < 3; i++) { await native(['-Action', 'focus', '-Handle', String(info.hwnd)]); await control('focus'); if ((await native(['-Handle', String(info.hwnd)])).foreground === info.hwnd) return; } throw Error('测试输入框无法取得焦点，未提交测试按键。'); };
const prepare = async enabled => { await focus(); await key(27); await key(27); await settings({ customHotkeys: enabled, globalPhraseHotkeys: false }); await control('reset', { draft: '已有草稿：' }); await control('ime-on'); await delay(300); await focus(); await control('ime-native'); const state = await status('准备中文模式'); assert.equal(state?.open, true); assert.equal(state.conversion & 1, 1); };
try {
  await fs.mkdir(evidence, { recursive: true });
  const fixture = path.join(evidence, 'ShanyuDockHost.exe');
  await ps(['-File', path.join(repo, 'tests/build-dock-host.ps1'), '-OutputPath', fixture]);
  host = spawn(fixture, [events, controls, 'WeWorkWindow', `ime${keyboard ? '-keyboard' : ''}${weType ? '-wetype' : ''}`], { windowsHide: true, stdio: 'inherit' }); info = await until(receipt);
  const socket = net.createServer(); await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve)); const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  app = spawn(process.env.SHANYU_TEST_APP || path.join(repo, 'src-tauri/target/debug/QuickPhrase.exe'), ['--autostart'], { cwd: repo, windowsHide: true, stdio: 'ignore', env: { ...process.env, SHANYU_TEST_DATA_DIR: path.join(evidence, 'data'), WEBVIEW2_USER_DATA_FOLDER: path.join(evidence, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${port}`));
  page = await until(async () => browser.contexts()[0].pages().find(p => !new URL(p.url()).hash)); await page.locator('.main-window').waitFor();
  clientVersion = await invoke('plugin:app|version'); assert.equal(clientVersion, JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8')).version);
  await until(async () => { await settings({ dock: false, dockCommon: false, edgeAutoHide: false, sequenceHotkeys: false, customHotkeys: false, globalPhraseHotkeys: false, searchHotkey: '8', quickSearchHotkey: '', windowHotkey: '9', commonHotkey: '0' }); return true; });
  const rootId = await invoke('save_category', { category: { id: '', name: '输入法验收', kind: 'phrase', parentId: null, position: 0, background: '' } });
  await invoke('save_phrase', { phrase: { id: '', title: '测试话术', rootId, groupId: null, shortcut: 'Y+C', color: '', background: '', position: 0, segments: [{ blocks: [{ kind: 'text', text: '测试话术' }] }] } });
  await invoke('save_phrase', { phrase: { id: '', title: '数字触发话术', rootId, groupId: null, shortcut: '1+1', color: '', background: '', position: 1, segments: [{ blocks: [{ kind: 'text', text: '数字触发话术' }] }] } });
  await check('全局话术发送耗时', () => measureDeliveryEntries({ page, native, appPid: app.pid, rootId, evidence, invoke, settings, key, control, focus, receipt, until, delay, prepare, status }));
  await check('快捷搜索纯文字耗时', async () => {
    await control('buffer-events', { enabled: process.env.SHANYU_TEST_SYNC_EVENTS !== '1' });
    await prepare(false); await key(78);
    assert.ok((await status('耗时测试真实组字对照')).compositionBytes > 0);
    await key(27); await settings({ quickSearchHotkey: 'Slash' });
    const original = await native(['-Handle', String(info.hwnd)]);
    await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', String(original.workArea.left + 100), '-Y', String(original.workArea.top + 380), '-Width', '600', '-Height', '450']);
    await control('selection-caret-end', { enabled: keyboard });
    const timings = [];
    await page.evaluate(async () => {
      const api = window.__TAURI_INTERNALS__;
      await api.invoke('plugin:event|listen', {event:'delivery-busy',target:{kind:'Any'},handler:api.transformCallback(e=>{if(e.payload)window.__acceptedAt=Date.now();})});
    });
    for (let round = 0; round < 30; round++) {
      await control('reset', { draft: '耗时验收：/保留/' }); await focus(); await control('ime-native');
      await key(191);
      const quick = await until(async () => browser.contexts()[0].pages().find(p => p.url().includes('#quick-search')));
      await quick.getByRole('textbox', { name: '搜索话术', exact: true }).fill('测试话术');
      await quick.getByRole('listbox', { name: '搜索结果' }).getByRole('option', { selected: true }).waitFor();
      await quick.evaluate(() => {
        window.__sendEnterAt = 0;
        document.addEventListener('keydown', event => { if (event.key === 'Enter') window.__sendEnterAt ||= Date.now(); }, { capture: true, once: true });
      });
      const visibility = await native(['-Action', 'key', '-Key', '13', '-MeasureHide']);
      const value = await until(receipt, value => value.events.some(e => e.kind === 'send'));
      const entered = await quick.evaluate(() => window.__sendEnterAt);
      assert.ok(entered > 0);
      const sent = value.events.filter(e => e.kind === 'send'), pasted = value.events.filter(e => e.kind === 'paste-text');
      assert.equal(sent.length, 1); assert.equal(pasted.length, 1);
      assert.equal(sent[0].value.text, '耗时验收：/保留/测试话术');
      const focusAt = value.events.find(e => e.kind === 'input-focus' && e.at >= entered)?.at;
      const clearedAt = value.events.find(e => e.kind === 'trigger-backspace' && e.at >= entered)?.at;
      const restoredAt = value.events.find(e => e.kind === 'ime-message' && e.at >= pasted[0].at && e.value.state.open && (e.value.state.conversion & 1))?.at;
      assert.ok(focusAt && clearedAt && restoredAt, '必须记录实际目标恢复、清理与输入法恢复');
      assert.ok(visibility.hiddenAt >= entered, '必须观测到原生浮窗已隐藏');
      const accepted = await page.evaluate(() => window.__acceptedAt);
      assert.ok(accepted >= entered);
      timings.push({ round: round + 1, started: entered, accepted: accepted-entered, hidden: visibility.hiddenAt - entered, focus: focusAt - entered, cleared: clearedAt - entered, pasted: pasted[0].at - entered, imeRestored: restoredAt - entered, sent: sent[0].at - entered, recordingMs: value.recordingMs });
      if (round === 0) await fs.writeFile(path.join(evidence, 'send-event-sample.json'), JSON.stringify(value, null, 2));
      await fs.writeFile(path.join(evidence, 'send-timings.json'), JSON.stringify({ timings }, null, 2));
      await until(async () => !quick.url().includes('#quick-search'));
      console.log(`耗时采样 ${round + 1}/30：${timings.at(-1).sent}ms`);
    }
    const summarize = key => { const sorted = timings.map(t => t[key]).sort((a, b) => a - b); return { median: (sorted[14] + sorted[15]) / 2, p95: sorted[28], min: sorted[0], max: sorted[29] }; };
    await capturePreparation({evidence}, timings);
    await fs.writeFile(path.join(evidence, 'send-timings.json'), JSON.stringify({ timings, summary: Object.fromEntries(['accepted','ready','hidden', 'focus', 'cleared', 'pasted', 'imeRestored', 'sent'].map(key => [key, summarize(key)])) }, null, 2));
    await settings({ searchHotkey: '8', quickSearchHotkey: '' });
    await control('buffer-events', { enabled: false });
  });
  await check('斜杠搜索连续投递与空白粘贴', async () => {
    assert.ok(keyboard, '请使用自绘输入宿主');
    await prepare(false); await key(78);
    assert.ok((await status('真实中文组字对照')).compositionBytes > 0);
    await key(27); await settings({ quickSearchHotkey: 'Slash' });
    const original = await native(['-Handle', String(info.hwnd)]);
    await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', String(original.workArea.left + 100), '-Y', String(original.workArea.top + 380), '-Width', '600', '-Height', '450']);
    for (const ignore of [false, true]) {
      await control('reset', { draft: '' }); await focus(); await control('ime-native');
      await key(191);
      const quick = await until(async () => browser.contexts()[0].pages().find(p => p.url().includes('#quick-search')));
      await quick.getByRole('textbox', { name: '搜索话术', exact: true }).fill('测试话术');
      await quick.getByRole('listbox', { name: '搜索结果' }).getByRole('option', { selected: true }).waitFor();
      if (ignore) await control('ignore-next-paste');
      // 实际交互桌面上可能有其他窗口抢焦点。只允许本轮隔离客户端的搜索窗口接收回车，
      // 原生驱动会在提交按键前再次核对该窗口仍在前台。
      const popup = await native(['-ProcessId', String(app.pid), '-Title', '搜索话术']);
      assert.ok(popup.visible && popup.handle && popup.foreground === popup.handle, '测试搜索窗口已失焦，停止提交回车');
      await native(['-Action', 'key', '-Handle', String(popup.handle), '-Key', '13']);
      await until(receipt, value => value.events.some(e => e.kind === 'send'));
      await until(async () => !quick.url().includes('#quick-search'));
      const value = await receipt();
      const sent = value.events.filter(event => event.kind === 'send');
      assert.deepEqual(sent.map(event => event.value.text), ignore ? [''] : ['测试话术']);
      assert.deepEqual(value.events.filter(e => e.kind.startsWith('paste-')).map(e => e.kind), [ignore ? 'paste-ignored' : 'paste-text']);
      assert.equal((await invoke('pending_delivery_notices')).length, 0);
    }
  });
  await check('快捷搜索粘贴等待与保守恢复', async () => {
    await prepare(false); await key(78);
    assert.ok((await status('等待专项真实组字对照')).compositionBytes > 0);
    await key(27); await settings({ quickSearchHotkey: 'Slash' });
    const original = await native(['-Handle', String(info.hwnd)]);
    await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', String(original.workArea.left + 100), '-Y', String(original.workArea.top + 380), '-Width', '600', '-Height', '450']);
    await invoke('save_phrase', { phrase: { id: '', title: '多行验收', rootId, groupId: null, shortcut: '', color: '', background: '', position: 2, segments: [{ blocks: [{ kind: 'text', text: '第一行\r\n第二行' }] }] } });
    await settings({ interval: 1400 });
    await invoke('save_phrase', { phrase: { id: '', title: '中断专项', rootId, groupId: null, shortcut: '', color: '', background: '', position: 3,
      segments: ['首条', '后续条'].map(text => ({ blocks: [{ kind: 'text', text }] })) } });
    const waits = [];
    for (const mode of ['normal', 'multiline', 'delayed', 'slow-copy', 'blur', 'new-copy', 'cancel', 'unchanged', 'unavailable']) {
      await control('reset', { draft: '等待验收：/原稿/' }); await focus(); await control('ime-native');
      await key(191);
      const quick = await until(async () => browser.contexts()[0].pages().find(p => p.url().includes('#quick-search')));
      const interrupted = ['blur', 'new-copy', 'cancel'].includes(mode);
      const query = interrupted ? '中断专项' : mode === 'multiline' ? '多行验收' : '测试话术';
      await quick.getByRole('textbox', { name: '搜索话术', exact: true }).fill(query);
      await quick.getByRole('listbox', { name: '搜索结果' }).getByRole('option', { selected: true }).waitFor();
      if (mode === 'delayed') await control('paste-delay', { milliseconds: 180 });
      if (mode === 'slow-copy') await control('trigger-copy', { mode: 'slow-valid' });
      if (['unchanged', 'unavailable'].includes(mode)) await control('paste-caret', { mode });
      if (interrupted) {
        // 只在确实还有后续段时接管，首段已经入队的按键不能撤回。
        const delivery = quick.evaluate(async query => {
          const api = window.__TAURI_INTERNALS__;
          const sessionId = new URLSearchParams(location.hash.split('?')[1]).get('sessionId');
          const hits = await api.invoke('search_scoped_content', { query, scope: 'phrases' });
          return api.invoke('deliver_quick_search', { sessionId, id: hits[0].privateKey, query });
        }, query).then(report => ({ report }), error => ({ error }));
        await until(receipt, value => value.events.some(e => e.kind === 'send'));
        if (mode === 'blur') await control('blur');
        if (mode === 'new-copy') await control('copy', { text: '中断验收的新复制' });
        if (mode === 'cancel') await invoke('cancel_delivery');
        const { report, error } = await delivery;
        if (error) throw error;
        assert.equal(report.status, 'interrupted');
        assert.equal(report.completedSegments, 1);
        if (mode === 'new-copy') assert.equal((await native(['-ClipboardExpected', '中断验收的新复制'])).clipboardMatches, true);
        const { libraryId } = await invoke('get_library');
        assert.ok(!(await invoke('get_search_history', { libraryId })).includes(query));
      } else {
        const popup = await native(['-ProcessId', String(app.pid), '-Title', '搜索话术']);
        assert.ok(popup.visible && popup.handle && popup.foreground === popup.handle);
        // 首次按下后闪语主动还焦，长按会跨越两个窗口。仅在隔离桌面模拟重复键。
        if (popup.desktop.startsWith('ShanyuShortcutsQA-') && popup.desktop === popup.inputDesktop) {
          await native(['-Action', 'key', '-Key', '13', '-Repeats', mode === 'normal' ? '30' : '3', '-HoldMilliseconds', mode === 'normal' ? '200' : '80']);
        } else {
          await native(['-Action', 'key', '-Handle', String(popup.handle), '-Key', '13']);
        }
      }
      const value = await until(receipt, value => value.events.some(e => e.kind === 'send'));
      const sent = value.events.filter(e => e.kind === 'send'), pasted = value.events.filter(e => e.kind === 'paste-text');
      assert.equal(sent.length, 1); assert.equal(pasted.length, 1);
      const expected = '等待验收：/原稿/' + (interrupted ? '首条' : mode === 'multiline' ? '第一行\r\n第二行' : '测试话术');
      assert.equal(sent[0].value.text, expected);
      if (['unchanged', 'unavailable'].includes(mode)) assert.ok(value.events.some(e => e.kind === 'paste-caret' && e.value === mode));
      const restored = value.events.find(e => e.kind === 'ime-message' && e.at >= pasted[0].at && e.value.state.open && (e.value.state.conversion & 1));
      assert.ok(restored, '粘贴后恢复中文模式');
      waits.push({ mode, pasteToRestore: restored.at - pasted[0].at, pasteToSend: sent[0].at - pasted[0].at });
      await until(async () => !quick.url().includes('#quick-search'));
    }
    await fs.writeFile(path.join(evidence, 'paste-waits.json'), JSON.stringify(waits, null, 2));
    await settings({ searchHotkey: '8', quickSearchHotkey: '' });
  });
  await check('中文输入法快捷搜索斜杠清理与回车发送', async () => {
    await prepare(false); await key(78);
    assert.ok((await status('输入法真实组字对照')).compositionBytes > 0, '所选输入法必须实际产生中文组字');
    await key(27); await settings({ quickSearchHotkey: 'Slash' });
    const original = await native(['-Handle', String(info.hwnd)]);
    await native(['-Action', 'move', '-Handle', String(info.hwnd), '-X', String(original.workArea.left + 100), '-Y', String(original.workArea.top + 380), '-Width', '600', '-Height', '450']);
    try {
      if (keyboard) await control('selection-caret-end', { enabled: true });
      await control('reset', { draft: '路径：/保留/' }); await focus(); await control('ime-native');
      await key(191);
      const quick = await until(async () => browser.contexts()[0].pages().find(p => p.url().includes('#quick-search')));
      await quick.getByRole('textbox', { name: '搜索话术', exact: true }).waitFor();
      assert.equal((await receipt()).draft, '路径：/保留//');
      await quick.getByRole('textbox', { name: '搜索话术', exact: true }).fill('测试话术');
      await quick.getByRole('listbox', { name: '搜索结果' }).getByRole('option', { selected: true }).waitFor();
      await native(['-Action', 'key', '-Key', '13']);
      await until(receipt, value => value.events.some(e => e.kind === 'send'));
      const value = await receipt();
      assert.equal(value.events.find(e => e.kind === 'send').value.text, '路径：/保留/测试话术');
      assert.equal(value.events.filter(e => e.kind === 'send').length, 1);
      assert.equal(value.events.filter(e => e.kind === 'paste-text').length, 1);
      if (keyboard) assert.ok(value.events.some(e => e.kind === 'selection-caret-end'), '覆盖反向选区仍报告右端系统光标');
      await until(() => status('快捷搜索后恢复输入法'), state => state?.open && (state.conversion & 1) === 1);
      await until(async () => !quick.url().includes('#quick-search'));
      for (const repeated of keyboard ? [false, true] : []) {
        await control('selection-caret-end', { enabled: repeated });
        await control('reset', { draft: '连续斜杠：/原稿/' }); await focus(); await control('ime-native');
        await key(191, repeated ? ['-Repeats', '3', '-HoldMilliseconds', '60'] : []);
        await until(async () => quick.url().includes('#quick-search'));
        const draft = (await receipt()).draft;
        assert.ok(draft.startsWith('连续斜杠：/原稿/'));
        if (repeated) assert.ok(draft.length > '连续斜杠：/原稿//'.length, '确实透传了重复斜杠');
        await quick.getByRole('textbox', { name: '搜索话术', exact: true }).fill('测试话术');
        await quick.getByRole('listbox', { name: '搜索结果' }).getByRole('option', { selected: true }).waitFor();
        await native(['-Action', 'key', '-Key', '13']);
        const value = await until(receipt, value => value.events.some(e => e.kind === 'send'));
        assert.equal(value.events.find(e => e.kind === 'send').value.text, '连续斜杠：/原稿/测试话术');
        assert.equal(value.events.filter(e => e.kind === 'send').length, 1);
        assert.equal(value.events.filter(e => e.kind === 'paste-text').length, 1);
        await until(async () => !quick.url().includes('#quick-search'));
      }
      const latencies = [];
      samples.push({ label: '预加载连续呼出到可输入的延迟', milliseconds: latencies });
      for (let round = 0; round < 3; round++) {
        await control('reset', { draft: '回退：/原稿/' }); await focus(); await control('ime-native');
        const clipboard = (await native([])).clipboardSequence;
        await quick.evaluate(() => {
          window.__quickReadyAt = 0;
          const ready = () => { if (document.hasFocus() && document.activeElement?.getAttribute('aria-label') === '搜索话术') window.__quickReadyAt ||= Date.now(); };
          document.addEventListener('focusin', ready); window.addEventListener('focus', ready);
        });
        await key(191);
        const current = await until(async () => browser.contexts()[0].pages().find(p => p.url().includes('#quick-search')));
        assert.equal(current, quick, '连续呼出复用同一 WebView');
        await until(() => quick.evaluate(() => window.__quickReadyAt));
        latencies.push(await quick.evaluate(() => window.__quickReadyAt) - Date.parse((await receipt()).lastTextChangedAt));
        if (!round) {
          const input = quick.getByRole('textbox', { name: '搜索话术', exact: true });
          await input.fill('关键词'); await native(['-Action', 'key', '-Key', '8']);
          assert.equal(await input.inputValue(), '关键'); assert.equal((await receipt()).draft, '回退：/原稿//');
          await input.fill('');
        }
        await native(['-Action', 'key', '-Key', '8', '-Repeats', '5', '-HoldMilliseconds', '300']);
        await until(receipt, value => value.draft === '回退：/原稿/');
        await until(async () => !quick.url().includes('#quick-search'));
        assert.equal((await native([])).clipboardSequence, clipboard, '空搜索回退不读写剪贴板');
        assert.equal((await receipt()).events.filter(e => e.kind === 'send' || e.kind === 'paste-text').length, 0);
      }
      for (const mode of keyboard ? ['mismatch', 'blur', 'unavailable', 'ignored-backspace'] : []) {
        await control('reset', { draft: '核验失败：/保留/' }); await focus(); await control('ime-native');
        await key(191); await until(async () => quick.url().includes('#quick-search'));
        const sessionId = new URLSearchParams(quick.url().split('?')[1]).get('sessionId');
        await quick.getByRole('textbox', { name: '搜索话术', exact: true }).fill('测试话术');
        await quick.getByRole('listbox', { name: '搜索结果' }).getByRole('option', { selected: true }).waitFor();
        if (mode === 'ignored-backspace') await control('ignore-backspace');
        else await control('trigger-copy', { mode });
        const report = await quick.evaluate(async sessionId => {
          const hits = await window.__TAURI_INTERNALS__.invoke('search_scoped_content', { query: '测试话术', scope: 'phrases' });
          return window.__TAURI_INTERNALS__.invoke('deliver_quick_search', { sessionId, id: hits[0].privateKey, query: '测试话术' });
        }, sessionId);
        assert.notEqual(report.status, 'submitted');
        const value = await receipt();
        assert.equal(value.draft, '核验失败：/保留//');
        assert.equal(value.events.filter(e => ['send', 'paste-text', 'trigger-backspace'].includes(e.kind)).length, 0);
        assert.equal(value.events.filter(e => e.kind === (mode === 'ignored-backspace' ? 'trigger-backspace-ignored' : 'trigger-copy-test')).length, 1);
        if (mode === 'mismatch') assert.equal((await native(['-ClipboardExpected', 'x'])).clipboardMatches, true, '失败不得覆盖新复制的内容');
        await until(async () => !quick.url().includes('#quick-search'));
      }
      for (const mode of keyboard ? ['start', 'end'] : []) {
        await control('reset', { draft: '位置不符：/保留/' }); await focus(); await control('ime-native');
        await key(191); await until(async () => quick.url().includes('#quick-search'));
        const sessionId = new URLSearchParams(quick.url().split('?')[1]).get('sessionId');
        await control('collapsed-caret-fault', { mode });
        const report = await quick.evaluate(async sessionId => {
          const hits = await window.__TAURI_INTERNALS__.invoke('search_scoped_content', { query: '测试话术', scope: 'phrases' });
          return window.__TAURI_INTERNALS__.invoke('deliver_quick_search', { sessionId, id: hits[0].privateKey, query: '测试话术' });
        }, sessionId);
        assert.notEqual(report.status, 'submitted');
        const value = await receipt();
        assert.equal(value.draft, '位置不符：/保留//');
        assert.ok(value.events.some(e => e.kind === 'collapsed-caret-fault'));
        assert.equal(value.events.filter(e => ['send', 'paste-text', 'trigger-backspace'].includes(e.kind)).length, 0);
        await control('collapsed-caret-fault', { mode: null });
        await until(async () => !quick.url().includes('#quick-search'));
      }
    } finally {
      const quick = browser.contexts()[0].pages().find(p => p.url().includes('#quick-search'));
      if (quick) await quick.evaluate(() => window.__TAURI_INTERNALS__.invoke('close_quick_search', { sessionId: new URLSearchParams(location.hash.split('?')[1]).get('sessionId') })).catch(() => {});
      await settings({ searchHotkey: '8', quickSearchHotkey: '' });
    }
  });
  await check('关闭自定义快捷键：微软拼音单按 Y 产生真实组字消息', async () => {
    await prepare(false); await key(89); const state = await status('关闭快捷键单按Y');
    await native(['-Handle', String(info.hwnd), '-Screenshot', path.join(evidence, 'ime-disabled-y.png')]);
    assert.ok(state.compositionBytes > 0, '关闭快捷键时也没有微软拼音组字，当前环境不能作为输入法验收');
    assert.ok((await receipt()).events.some(e => e.kind === 'ime-message' && e.value.message === 0x10f));
  });
  await check('开启自定义快捷键：单按 Y 不吞按下松开且正常组字', async () => {
    await prepare(true); await key(89); const state = await status('开启快捷键单按Y');
    assert.ok(state.compositionBytes > 0); assert.equal(await invoke('get_shortcut_candidates'), null);
  });
  await check('Y+C 后组字保留、候选可见、目标焦点不变，继续输入不丢字', async () => {
    await prepare(true); await sequence('89,67');
    await until(() => invoke('get_shortcut_candidates'));
    const state = await status('完成Y+C'); assert.ok(state.compositionBytes >= 4); assert.equal(state.focused, true);
    const candidate = await native(['-ProcessId', String(app.pid), '-Title', '快捷键候选 · 闪语', '-Screenshot', path.join(evidence, 'ime-with-candidate.png')]);
    assert.equal(candidate.visible, true); assert.equal(candidate.foreground, info.hwnd);
    await native(['-Handle', String(info.hwnd), '-Screenshot', path.join(evidence, 'ime-host-with-candidate.png')]);
    await key(65); assert.ok((await status('继续输入A')).compositionBytes > state.compositionBytes);
    const log = await fs.readFile(path.join(evidence, 'data/shanyu.log'), 'utf8');
    for (const code of [89, 67]) for (const down of [true, false]) assert.ok(log.includes(`code=${code}，down=${down}，吞键=false`));
    assert.ok(!/隔离按键：code=(89|67)，down=(true|false)，吞键=true/.test(log));
  });
  await check('中文模式数字双键长按不会误选或重复投递', async () => {
    // 宿主逐条记录 IME 消息；控制在双键的一秒匹配期内，大次数清理由键盘专项覆盖。
    await prepare(true); await sequence('49,49', ['-Repeats', '3', '-HoldMilliseconds', '80']);
    await until(() => invoke('get_shortcut_candidates'));
    const value = await receipt(); assert.equal(value.events.filter(e => e.kind === 'paste-text' || e.kind === 'send').length, 0);
    await status('数字双键长按');
  });
  // 独立对照：关闭快捷键后在新测试草稿中按标准 Ctrl+V，不重试任何产品投递。
  await prepare(false); await control('copy', { text: '标准粘贴对照' });
  await sequence('89,67'); await key(86, ['-Ctrl']);
  await status('组字期间标准扫描码Ctrl+V对照');
  await check('中文组字选择后仅替换触发输入，话术插入一次并恢复中文模式', async () => {
    await prepare(true); await sequence('89,67'); await until(() => invoke('get_shortcut_candidates'));
    const before = await status('选择前的中文组字');
    assert.ok(before.compositionBytes > 0);
    const report = await invoke('submit_shortcut_candidate', { index: 0, mode: 'insert' });
    assert.equal(report.status, 'submitted', JSON.stringify(report)); assert.equal(report.completedBlocks, 1);
    const state = await status('替换后中文模式'), result = await receipt();
    assert.equal(state.compositionBytes, 0); assert.equal(result.draft, '已有草稿：测试话术');
    assert.equal(state.open, true); assert.equal(state.conversion & ~0x400, before.conversion & ~0x400);
    assert.equal(result.events.filter(e => e.kind === 'paste-text').length, 1);
    if (keyboard) assert.equal(result.events.filter(e => e.kind === 'ime-message' && e.value.message === 0x100 && e.value.code === 8).length, 2);
    await assert.rejects(invoke('submit_shortcut_candidate', { index: 0, mode: 'insert' }), /候选已关闭/);
  });
  await check('此前拼音上屏但内容保留，光标后文字保留，空格只插入一次', async () => {
    await prepare(true); await control('reset', { draft: '已有草稿：后文' }); await control('select', { start: 5 });
    await sequence('78,73'); const previous = await status('此前未完成拼音'); assert.ok(previous.compositionBytes > 0);
    await sequence('89,67'); await until(() => invoke('get_shortcut_candidates'));
    const before = await status('此前拼音加快捷键'); assert.ok(before.compositionBytes > previous.compositionBytes);
    await key(32); await until(receipt, value => value.draft === '已有草稿：ni测试话术后文');
    const after = await until(() => status('此前拼音已上屏'), state => state?.open && (state.conversion & ~0x400) === (before.conversion & ~0x400)), value = await receipt();
    assert.equal(after.compositionBytes, 0); assert.equal(after.open, true); assert.equal(after.conversion & ~0x400, before.conversion & ~0x400);
    assert.equal(value.events.filter(e => e.kind === 'paste-text').length, 1); assert.equal(value.events.filter(e => e.kind === 'send').length, 0);
  });
  await check('字母长按按实际透传次数清理，数字选择与Enter发送不重复', async () => {
    await prepare(true); await sequence('89,67', ['-Repeats', '3', '-Overlap']); await until(() => invoke('get_shortcut_candidates'));
    await key(49); await until(receipt, value => value.draft === '已有草稿：测试话术');
    await until(() => status('长按替换后恢复中文'), state => state?.open && (state.conversion & 1) === 1);
    assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, 1);
    if (keyboard) assert.equal((await receipt()).events.filter(e => e.kind === 'ime-message' && e.value.message === 0x100 && e.value.code === 8).length, 6);
    await prepare(true); await sequence('89,67'); await until(() => invoke('get_shortcut_candidates')); await key(13, ['-Repeats', '3']);
    await until(receipt, value => value.events.some(e => e.kind === 'send'));
    const value = await receipt(); assert.equal(value.events.filter(e => e.kind === 'paste-text').length, 1); assert.equal(value.events.filter(e => e.kind === 'send').length, 1);
    assert.equal(value.events.find(e => e.kind === 'send').value.text, '已有草稿：测试话术');
  });
  await check('取消保留真实组字，此前拼音加数字触发不会误删', async () => {
    await prepare(true); await sequence('89,67'); await until(() => invoke('get_shortcut_candidates'));
    const before = await status('取消前'); await key(27); assert.equal((await status('取消后')).compositionBytes, before.compositionBytes);
    await prepare(true); await sequence('78,73'); assert.ok((await status('数字前拼音')).compositionBytes > 0);
    await sequence('49,49'); await until(() => invoke('get_shortcut_candidates'));
    const draft = (await receipt()).draft;
    const report = await invoke('submit_shortcut_candidate', { index: 0, mode: 'insert' });
    assert.notEqual(report.status, 'submitted'); assert.equal(report.completedBlocks, 0);
    assert.equal((await receipt()).draft, draft); assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, 0);
  });
  await check('中文全角数字按真实文字核对，自绘区无法核对时保留输入', async () => {
    await prepare(true); await control('ime-fullwidth'); assert.equal((await status('全角数字准备')).conversion & 8, 8);
    await sequence('49,49'); await until(() => invoke('get_shortcut_candidates'));
    const draft = (await receipt()).draft;
    const report = await invoke('submit_shortcut_candidate', { index: 0, mode: 'insert' });
    if (keyboard) { assert.equal(report.status, 'failed'); assert.equal((await receipt()).draft, draft); }
    else { assert.equal(report.status, 'submitted', JSON.stringify(report)); assert.equal((await receipt()).draft, '已有草稿：数字触发话术'); }
    assert.equal((await receipt()).events.filter(e => e.kind === 'paste-text').length, keyboard ? 0 : 1);
  });
  await fs.writeFile(path.join(evidence, 'report.json'), JSON.stringify({ checks, keyboard, inputMethod: weType ? 'WeType' : 'MicrosoftPinyin', clientVersion, limits: ['真实输入法组件与固定测试宿主，输入为标记 SendInput；实体键盘和真实企业微信单独记录'] }, null, 2));
} catch (error) {
  await status('失败状态').catch(() => {});
  await fs.writeFile(path.join(evidence, 'failure.json'), JSON.stringify({ checks, error: String(error) }, null, 2)); throw error;
} finally {
  const log = await fs.readFile(path.join(evidence, 'data/shanyu.log'), 'utf8').catch(() => '');
  const triggerEvents = log.split('\n').filter(line => /隔离按键：code=(89|67)，/.test(line));
  await fs.writeFile(path.join(evidence, 'trigger-events.json'), JSON.stringify({ events: triggerEvents, allPassedThrough: triggerEvents.length > 0 && triggerEvents.every(line => line.includes('吞键=false')) }, null, 2));
  // 产品保留最后投递剪贴板；测试仅认领本次隔离客户端写入的序号再由宿主恢复。
  if (app && host?.exitCode === null) { const clipboard = await native([]).catch(() => null); if (clipboard) await control('adopt', { ownerPid: app.pid, sequence: clipboard.clipboardSequence }).catch(() => {}); }
  await invoke('window_action', { action: 'exit' }).catch(() => {}); await browser?.close().catch(() => {});
  if (app?.exitCode === null) app.kill(); await control('close').catch(() => {}); if (host?.exitCode === null) host.kill(); console.log('证据：' + evidence);
}
