import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { open, save } from '@tauri-apps/plugin-dialog';
import { DataTransfer } from './DataTransfer';
import { call, useTeams, useTeamView } from './api';
import type { Library, TeamStatus, TeamView } from './types';

vi.mock('./api', () => ({ call: vi.fn(), useTeams: vi.fn(), useTeamView: vi.fn(), closeWindow: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
const group = { teamId: 'group', name: '售前', version: 3, lifecycleVersion: 1, editable: true, role: 'editor' as const, membershipVersion: 2 };
const category = { id: 'root', name: '欢迎', kind: 'phrase' as const, parentId: null, position: 0, background: '' };
const library: Library = { libraryId: 'library-a', categories: [category], phrases: [], commonPhrases: [], files: [], settings: {} as Library['settings'], dataDir: '' };
let status: TeamStatus, view: TeamView;
const target = { source: 'private', libraryId: library.libraryId, sessionEpoch: 1 };
const preview = { id: 'batch', kind: 'backup', filename: '话术.zip', categories: 1, phrases: 1, commonPhrases: 0, files: 0, images: 1, attachments: 1, recycled: 0, rows: [{ category: '欢迎', title: '示例', text: '正文摘要' }], notes: [], target, targetLabel: '个人话术', merge: false, restoreSettings: false, state: 'ready' };
beforeEach(() => {
  status = { sessionEpoch: 1, server: 'http://server:7823', username: '0001', user: { id: 'user', mustChangePassword: false } as TeamStatus['user'], teams: [group], offline: false };
  view = { team: group, categories: [category], phrases: [], offline: false };
  vi.mocked(useTeams).mockImplementation(() => ({ status, version: 0, loaded: true }));
  vi.mocked(useTeamView).mockImplementation(() => ({ view, error: '' }));
  vi.mocked(call).mockImplementation(async command => command === 'get_import_pending' ? null : command === 'preview_import' ? preview : command === 'confirm_import' ? { state: 'completed', message: '导入完成' } : undefined);
  vi.mocked(open).mockResolvedValue('D:/话术.zip'); vi.mocked(save).mockResolvedValue('D:/backup.zip');
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.open = true; });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const commands = (name: string) => vi.mocked(call).mock.calls.filter(([command]) => command === name);
const enabled = async (name: string) => waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
async function prepare() { fireEvent.click(screen.getByRole('button', { name: '选择文件' })); await enabled('预览导入'); fireEvent.click(screen.getByRole('button', { name: '预览导入' })); await screen.findByRole('dialog'); }

it('默认个人库和独立副本，设置恢复默认关闭，改选项使旧预览失效', async () => {
  render(<DataTransfer mode="import" library={library} />);
  expect((screen.getByLabelText('目标库') as HTMLSelectElement).value).toBe('private');
  expect((screen.getByLabelText('合并同级唯一同名分类') as HTMLInputElement).checked).toBe(false);
  expect((screen.getByLabelText('恢复个人设置') as HTMLInputElement).checked).toBe(false);
  await prepare();
  expect(call).toHaveBeenCalledWith('preview_import', expect.objectContaining({ target, merge: false, restoreSettings: false }));
  expect(commands('confirm_import')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByLabelText('合并同级唯一同名分类'));
  expect(screen.queryByRole('button', { name: '重新预览' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '预览导入' }));
  await waitFor(() => expect(commands('preview_import')).toHaveLength(2));
  expect(commands('preview_import')[1][1]).toEqual(expect.objectContaining({ merge: true, target }));
});
it('重复确认只提交一次，版本冲突保留预览并显示实际原因', async () => {
  let reject!: (reason: Error) => void;
  vi.mocked(call).mockImplementation(async command => command === 'get_import_pending' ? null : command === 'preview_import' ? preview : command === 'confirm_import' ? new Promise((_, r) => { reject = r; }) : undefined);
  render(<DataTransfer mode="import" library={library} />); await prepare();
  const form = screen.getByRole('dialog').querySelector('form')!;
  fireEvent.submit(form); fireEvent.submit(form);
  await waitFor(() => expect(commands('confirm_import')).toHaveLength(1));
  expect(commands('confirm_import')[0][1]).toEqual(expect.objectContaining({ previewId: 'batch', target }));
  await act(async () => reject(new Error('个人库已更新，请重新预览。')));
  expect((await screen.findByRole('alert')).textContent).toContain('个人库已更新');
  expect(screen.getByRole('dialog')).toBeTruthy();
});
it('待确认批次只核对，不自动重发，核对后沿用原预览编号', async () => {
  vi.mocked(call).mockImplementation(async command => command === 'get_import_pending' ? { ...preview, state: 'pending' } : command === 'check_import_result' ? { state: 'ready', message: '尚未提交，可重试。' } : undefined);
  render(<DataTransfer mode="import" library={library} />);
  await screen.findByText('结果待确认');
  expect(call).toHaveBeenCalledWith('get_import_pending', { target, pendingOnly: true });
  expect(commands('discard_import')).toHaveLength(0);
  expect(commands('confirm_import')).toHaveLength(0);
  expect((screen.getByRole('button', { name: '选择文件' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '核对结果' }));
  await enabled('查看预览');
  expect(call).toHaveBeenCalledWith('check_import_result', expect.objectContaining({ previewId: 'batch', target }));
  expect(commands('confirm_import')).toHaveLength(0);
});
it('共享话术入口预选当前组，离线成员能导出完整缓存但不能导入', async () => {
  status = { ...status, offline: true, teams: [{ ...group, editable: false, role: 'member' }] };
  view = { ...view, team: status.teams[0], offline: true };
  const rendered = render(<DataTransfer mode="export" library={library} initialTeamId="group" />);
  expect((screen.getByLabelText('来源库') as HTMLSelectElement).value).toBe('team');
  expect((screen.getByLabelText('选择共享话术') as HTMLSelectElement).value).toBe('group');
  expect(screen.queryByText(/完整备份/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '导出' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('export_data', expect.objectContaining({ target: { source: 'team', teamId: 'group', version: 3, lifecycleVersion: 1, sessionEpoch: 1 }, categoryId: null })));
  rendered.unmount(); render(<DataTransfer mode="import" library={library} initialTeamId="group" />);
  expect((screen.getByRole('button', { name: '选择文件' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByLabelText('恢复个人设置')).toBeNull();
});
it('切号后丢弃旧预览响应并取消旧任务', async () => {
  let deliver!: (value: typeof preview) => void;
  vi.mocked(call).mockImplementation(async command => command === 'get_import_pending' ? null : command === 'preview_import' ? new Promise(r => { deliver = r; }) : undefined);
  const rendered = render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(screen.getByRole('button', { name: '选择文件' })); await enabled('预览导入'); fireEvent.click(screen.getByRole('button', { name: '预览导入' }));
  await waitFor(() => expect(commands('preview_import')).toHaveLength(1));
  status = { ...status, sessionEpoch: 2 };
  rendered.rerender(<DataTransfer mode="import" library={{ ...library, libraryId: 'library-b' }} />);
  await act(async () => deliver(preview));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('话术.zip')).toBeNull();
  expect(commands('cancel_data_transfer').length).toBeGreaterThan(0);
  expect(commands('confirm_import')).toHaveLength(0);
});
it('个人全库与分类范围名称明确，导出使用本机目标且不强制同步', async () => {
  render(<DataTransfer mode="export" library={{ ...library, ownerLabel: '0001' }} />);
  expect((screen.getByRole('option', { name: '个人话术 · 0001' }) as HTMLOptionElement).selected).toBe(true);
  expect(screen.getByText(/导出当前本机版本/)).toBeTruthy();
  expect(screen.getByLabelText('完整备份（含图片、附件）')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('导出分类'), { target: { value: 'root' } });
  expect(screen.getByLabelText('话术包（含图片、附件）')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '导出' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith('export_data', expect.objectContaining({ target, categoryId: 'root' })));
  expect(commands('backup_private_server')).toHaveLength(0);
  expect(commands('confirm_private_sync')).toHaveLength(0);
});

it('旧内容先预览，目标固定为当前个人库，取消不确认也不切库', async () => {
  vi.mocked(call).mockImplementation(async command => command === 'has_legacy_private_content' ? true : command === 'preview_legacy_private_content' ? { ...preview, filename: '旧本机内容' } : null);
  render(<DataTransfer mode="import" library={{ ...library, ownerLabel: '0001' }} />);
  fireEvent.click(await screen.findByRole('button', { name: '找回旧本机内容' }));
  await screen.findByRole('dialog');
  expect(call).toHaveBeenCalledWith('preview_legacy_private_content', expect.objectContaining({ target }));
  expect(commands('confirm_import')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(commands('confirm_import')).toHaveLength(0);
  expect(commands('use_local_private_library')).toHaveLength(0);
});
it('设备部分使用独立目标和设置选项，不能找回历史个人内容', async () => {
  render(<DataTransfer mode="import" library={library} />);
  fireEvent.change(screen.getByLabelText('导入部分'), { target: { value: 'device' } });
  expect(screen.getByLabelText('恢复设备设置')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '找回旧本机内容' })).toBeNull();
  await prepare();
  expect(call).toHaveBeenCalledWith('preview_import', expect.objectContaining({ target: { ...target, devicePart: true }, restoreSettings: false }));
});

it('企微多账号由用户选择，取消预览后可重新读取，确认只用最新批次', async () => {
  let revision = 0;
  vi.mocked(call).mockImplementation(async (command, args) => {
    if (command === 'has_wecom_reply_source') return true;
    if (command === 'wecom_reply_accounts') return ['账号甲', '账号乙'];
    if (command === 'preview_wecom_replies') {
      revision++;
      return { ...preview, id: 'wecom-' + revision, kind: 'wecom', filename: '企业微信 · ' + args?.account,
        rows: [{ category: '问候', title: '', text: '第' + revision + '次内容' }] };
    }
    if (command === 'confirm_import') return { state: 'completed', message: '导入完成' };
    return null;
  });
  render(<DataTransfer mode="import" library={library} />);
  const start = await screen.findByRole('button', { name: '从企业微信导入' });
  for (const n of [1, 2]) {
    fireEvent.click(start);
    const select = await screen.findByLabelText('企业微信账号');
    expect((select as HTMLSelectElement).value).toBe('');
    expect(commands('preview_wecom_replies')).toHaveLength(n - 1);
    fireEvent.change(select, { target: { value: '账号乙' } });
    await screen.findByText('第' + n + '次内容');
    expect(commands('preview_wecom_replies')[n - 1][1]).toMatchObject({ account: '账号乙', target });
    expect(commands('confirm_import')).toHaveLength(0);
    // 预览文字挂载后，弹窗还要通过 showModal 进入可访问树。
    fireEvent.click(await screen.findByRole('button', { name: n === 1 ? '取消' : '确认导入' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    if (n === 1) {
      expect(screen.queryByLabelText('合并同级唯一同名分类')).toBeNull();
      expect(screen.queryByLabelText('恢复个人设置')).toBeNull();
      expect(screen.getByRole('button', { name: '重新读取' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '查看预览' }));
      await screen.findByRole('dialog');
      expect(commands('preview_wecom_replies')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
    }
  }
  expect(commands('confirm_import')[0][1]).toMatchObject({ previewId: 'wecom-2', target });
  expect(open).not.toHaveBeenCalled();
});
it('缺少企微读取端时隐藏入口，打开个人导入页不会枚举来源账号', async () => {
  render(<DataTransfer mode="import" library={library} />);
  await waitFor(() => expect(commands('has_wecom_reply_source')).toHaveLength(1));
  expect(screen.queryByRole('button', { name: '从企业微信导入' })).toBeNull();
  expect(commands('wecom_reply_accounts')).toHaveLength(0);
});

it('导入选项默认收起，空闲页省略路径占位，Excel 禁止恢复设置', async () => {
  render(<DataTransfer mode="import" library={library} />);
  const options = screen.getByRole('button', { name: '导入选项' });
  expect(options.getAttribute('aria-expanded')).toBe('false');
  expect(document.getElementById(options.getAttribute('aria-controls')!)?.hidden).toBe(true);
  expect(screen.queryByText('未选择文件')).toBeNull();
  vi.mocked(open).mockResolvedValue('D:/文字.xlsx');
  fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
  await screen.findByText('D:/文字.xlsx');
  fireEvent.click(options);
  expect(options.getAttribute('aria-expanded')).toBe('true');
  expect(document.getElementById(options.getAttribute('aria-controls')!)?.hidden).toBe(false);
  expect((screen.getByLabelText('恢复个人设置') as HTMLInputElement).disabled).toBe(true);
});

it('企微图文与文件预览显示素材数量，关闭后查看沿用原批次', async () => {
  const media = { ...preview, kind: 'wecom', images: 1, attachments: 2, filename: '企业微信 · 账号甲',
    rows: [{ category: '图文', title: '', text: '图文正文\n[图片] 原图.png\n[文件] 资料.pdf' }],
    notes: ['再次导入可能重复。'] };
  vi.mocked(call).mockImplementation(async command => command === 'has_wecom_reply_source' ? true : command === 'wecom_reply_accounts' ? ['账号甲'] : command === 'preview_wecom_replies' ? media : null);
  render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(await screen.findByRole('button', { name: '从企业微信导入' }));
  await screen.findByRole('dialog');
  expect(screen.getByText('1 个分类 · 1 条话术 · 1 张图片 · 2 个附件')).toBeTruthy();
  expect(screen.getByText('再次导入可能重复。')).toBeTruthy();
  expect(screen.queryByText(/0 条常用短语/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '查看预览' }));
  await screen.findByRole('dialog');
  expect(commands('preview_wecom_replies')).toHaveLength(1);
  expect(commands('confirm_import')).toHaveLength(0);
});

it('成功消息短暂显示，失败消息保留并使用错误语义', async () => {
  vi.useFakeTimers();
  try {
    render(<DataTransfer mode="import" library={library} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '下载文字模板' })); });
    expect(screen.getByText('文字模板已保存').className).toContain('transfer-message--success');
    await act(async () => { vi.advanceTimersByTime(3500); });
    expect(screen.queryByText('文字模板已保存')).toBeNull();
    vi.mocked(call).mockImplementation(async command => { if (command === 'export_template') throw new Error('磁盘空间不足，请释放空间后重试。'); return null; });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '下载文字模板' })); });
    expect(screen.getByRole('alert').textContent).toContain('磁盘空间不足');
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(screen.getByRole('alert').textContent).toContain('磁盘空间不足');
  } finally { vi.useRealTimers(); }
});


it.each(['读取失败', '取消'])('企微重读%s后保留上次批次，读取时禁止确认，成功后替换', async outcome => {
  let attempt = 0, fail!: (reason: string) => void;
  const original = { ...preview, kind: 'wecom', id: 'old-wecom', filename: '企业微信 · 账号甲' };
  vi.mocked(call).mockImplementation(async command => {
    if (command === 'has_wecom_reply_source') return true;
    if (command === 'wecom_reply_accounts') return ['账号甲'];
    if (command === 'preview_wecom_replies') {
      attempt++;
      if (attempt === 2) return new Promise((_, reject) => { fail = reject; });
      return { ...original, id: attempt === 1 ? original.id : 'new-wecom' };
    }
    if (command === 'cancel_data_transfer') fail('读取已取消');
    if (command === 'confirm_import') return { state: 'completed', message: '导入完成' };
    return null;
  });
  render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(await screen.findByRole('button', { name: '从企业微信导入' }));
  await screen.findByRole('dialog'); fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  await waitFor(() => expect(attempt).toBe(2));
  expect((screen.getByRole('button', { name: '查看预览' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/上次结果/)).toBeTruthy();
  if (outcome === '取消') fireEvent.click(screen.getByRole('button', { name: '取消' }));
  else await act(async () => fail('无法读取，请重新登录企业微信后重试。'));
  await enabled('查看预览'); fireEvent.click(screen.getByRole('button', { name: '查看预览' }));
  await screen.findByRole('dialog'); expect(commands('confirm_import')).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '重新读取' })); await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(commands('confirm_import')[0][1]).toMatchObject({ previewId: 'new-wecom' }));
});

it('导入选项按 Esc 恢复入口焦点，外部点击收起且保留选项', () => {
  render(<DataTransfer mode="import" library={library} />);
  const trigger = screen.getByRole('button', { name: '导入选项' });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByLabelText('合并同级唯一同名分类'));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(trigger.getAttribute('aria-expanded')).toBe('false'); expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  expect((screen.getByLabelText('合并同级唯一同名分类') as HTMLInputElement).checked).toBe(true);
  fireEvent.pointerDown(document.body); expect(trigger.getAttribute('aria-expanded')).toBe('false');
});

const partialPreview = {
  ...preview, id: 'partial-wecom', kind: 'wecom', filename: '企业微信 · 账号甲', images: 0, attachments: 0,
  wecom: { available: { ...preview, phrases: 2, images: 1, rows: [...preview.rows, { category: '欢迎', title: '', text: '可用文字', partial: true }] }, attachments: 1, skipped: 1, partial: 1,
    issues: [{ group: '欢迎', ordinal: 2, material: '未缓存.png', reason: '素材尚未缓存' }, { group: '欢迎', ordinal: 3, material: null, reason: '正文超过长度限制' }] },
};
function mockPartial(value = partialPreview) {
  vi.mocked(call).mockImplementation(async command => command === 'has_wecom_reply_source' ? true : command === 'wecom_reply_accounts' ? ['账号甲'] : command === 'preview_wecom_replies' ? value : command === 'confirm_import' ? { state: 'completed', message: '导入完成' } : null);
}
it('企微默认跳过不完整话术，切换只更新冻结预览，关闭重开保留选择并确认最新模式', async () => {
  mockPartial(); render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(await screen.findByRole('button', { name: '从企业微信导入' })); await screen.findByRole('dialog');
  expect((screen.getByLabelText('保留不完整话术的可用内容') as HTMLInputElement).checked).toBe(false);
  expect(screen.getByText('已跳过 2 条话术')).toBeTruthy();
  expect(screen.getByText('查看详情').closest('details')).toHaveProperty('open', false);
  fireEvent.click(screen.getByLabelText('保留不完整话术的可用内容'));
  expect(screen.getByText('1 个分类 · 2 条话术 · 1 张图片 · 1 个附件')).toBeTruthy();
  expect(screen.getByText('部分内容')).toBeTruthy();
  expect(screen.getByRole('list', { name: '话术样例' })).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText('无标题')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '查看预览' })); await screen.findByRole('dialog');
  expect((screen.getByLabelText('保留不完整话术的可用内容') as HTMLInputElement).checked).toBe(true);
  expect(commands('preview_wecom_replies')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(commands('confirm_import')[0][1]).toMatchObject({ previewId: 'partial-wecom', includePartial: true }));
});
it('企微零条默认禁止确认，保留可用内容后才能提交，提交失败可保留选择重试', async () => {
  mockPartial({ ...partialPreview, phrases: 0, rows: [] });
  const base = vi.mocked(call).getMockImplementation()!; let attempts = 0;
  vi.mocked(call).mockImplementation(async (command, args) => {
    if (command === 'confirm_import' && ++attempts === 1) throw new Error('事务失败，请重试');
    return base(command, args);
  });
  render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(await screen.findByRole('button', { name: '从企业微信导入' })); await screen.findByRole('dialog');
  expect(screen.getByRole('button', { name: '确认导入' })).toHaveProperty('disabled', true);
  fireEvent.submit(screen.getByRole('dialog').querySelector('form')!); expect(commands('confirm_import')).toHaveLength(0);
  fireEvent.click(screen.getByLabelText('保留不完整话术的可用内容'));
  fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
  await screen.findByText(/事务失败，请重试/);
  expect(screen.getByLabelText('保留不完整话术的可用内容')).toHaveProperty('checked', true);
  fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(commands('confirm_import')).toHaveLength(2);
  expect(commands('confirm_import').every(([, args]) => args?.includePartial === true)).toBe(true);
});
it('企微全部不可用仍显示问题报告，禁止空批次且无保留选项', async () => {
  mockPartial({ ...partialPreview, phrases: 0, rows: [], wecom: { ...partialPreview.wecom, partial: 0, skipped: 2 } });
  render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(await screen.findByRole('button', { name: '从企业微信导入' })); await screen.findByRole('dialog');
  expect(screen.queryByLabelText('保留不完整话术的可用内容')).toBeNull();
  expect(screen.getByText('当前选择没有可导入的话术。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '确认导入' })).toHaveProperty('disabled', true);
  fireEvent.submit(screen.getByRole('dialog').querySelector('form')!); expect(commands('confirm_import')).toHaveLength(0);
});

it('企微重读失败保留部分导入选择，新快照重置选择，重开页面清除普通预览', async () => {
  mockPartial(); const base = vi.mocked(call).getMockImplementation()!; let reads = 0;
  vi.mocked(call).mockImplementation(async (command, args) => {
    if (command === 'preview_wecom_replies') {
      if (++reads === 2) throw new Error('读取已取消');
      return { ...partialPreview, id: 'partial-' + reads };
    }
    return base(command, args);
  });
  const rendered = render(<DataTransfer mode="import" library={library} />);
  fireEvent.click(await screen.findByRole('button', { name: '从企业微信导入' })); await screen.findByRole('dialog');
  fireEvent.click(screen.getByLabelText('保留不完整话术的可用内容'));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '重新读取' })); await enabled('查看预览');
  fireEvent.click(screen.getByRole('button', { name: '查看预览' })); await screen.findByRole('dialog');
  expect(screen.getByLabelText('保留不完整话术的可用内容')).toHaveProperty('checked', true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '重新读取' })); await screen.findByRole('dialog');
  expect(screen.getByLabelText('保留不完整话术的可用内容')).toHaveProperty('checked', false);
  fireEvent.click(screen.getByLabelText('保留不完整话术的可用内容')); rendered.unmount();
  vi.mocked(call).mockImplementation(async command => command === 'get_import_pending' ? partialPreview : command === 'has_wecom_reply_source' ? true : null);
  render(<DataTransfer mode="import" library={library} />);
  await waitFor(() => expect(call).toHaveBeenCalledWith('discard_import', { target: partialPreview.target, previewId: partialPreview.id }));
  expect(screen.queryByRole('button', { name: '查看预览' })).toBeNull();
  expect(screen.queryByText('已恢复上次预览')).toBeNull();
  expect(screen.getByRole('button', { name: '预览导入' })).toHaveProperty('disabled', true);
});
