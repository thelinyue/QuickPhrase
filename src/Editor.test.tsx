import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { open } from '@tauri-apps/plugin-dialog';
import { Editor, TeamEditor } from './Editor';
import { call, closeWindow } from './api';
import type { Block, Library, Phrase } from './types';

vi.mock('./api', () => ({ call: vi.fn(async () => {}), closeWindow: vi.fn(async () => {}), useTeams: () => ({ status: { companyFiles: false }, version: 0 }) }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ convertFileSrc: (path: string) => path }));
const originalEdit = document.execCommand;
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.useRealTimers(); document.execCommand = originalEdit; });

it('共享素材慢加载期间可以取消，失败重试后关闭不会再读取视图', async () => {
  vi.useFakeTimers();
  let fail!: (reason: Error) => void, finish!: () => void;
  vi.mocked(call).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const page = render(<TeamEditor library={{} as Library} id="p" teamId="team" categoryId="" groupId="" afterId="" />);
  expect(document.querySelector('.skeleton, .validation-error, form')).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(800));
  expect(document.querySelector('.skeleton-form')?.getAttribute('data-phase')).toBe('pulse');
  await act(() => vi.advanceTimersByTimeAsync(1200));
  expect(screen.getByRole('status').className).toBe('loading-status');
  await act(async () => fail(new Error('素材下载失败')));
  expect(screen.getByRole('alert').textContent).toContain('素材下载失败');
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(document.querySelector('.skeleton')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(closeWindow).toHaveBeenCalledOnce();
  page.unmount();
  await act(async () => finish());
  expect(call).not.toHaveBeenCalledWith('get_team_view', expect.anything());
});
const image: Block = { kind: 'image', path: 'C:/images/示例.png', name: '示例.png' };
const phrase = (blocks: Block[]): Phrase => ({ id: 'P', rootId: 'root', groupId: null, title: '图文', color: '', background: '', shortcut: '', position: 0, segments: [{ blocks }] });
function editor(blocks: Block[], creating = false) {
  const library = { settings: { titleColor: '' }, categories: [{ id: 'root', name: '分类', kind: 'phrase', parentId: null, position: 0, background: '' }], phrases: [phrase(blocks)] } as Library;
  render(<Editor library={library} id={creating ? '' : 'P'} afterId="" categoryId="root" groupId="" />);
  return screen.getByRole('textbox', { name: '第1段文字' });
}
function select(input: HTMLElement, start: number, end = start) {
  fireEvent.focus(input); const range = document.createRange(); range.setStart(input.firstChild!, start); range.setEnd(input.firstChild!, end);
  window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range); fireEvent.pointerUp(input);
}
const saved = () => vi.mocked(call).mock.calls.find(([cmd]) => cmd === 'save_phrase')?.[1]?.phrase as Phrase;
const clipboardImage = () => Object.assign(new File([new Uint8Array([1, 2, 3])], '截图.png', { type: 'image/png' }), { arrayBuffer: vi.fn(async () => new Uint8Array([1, 2, 3]).buffer) });

describe('标题背景色', () => {
  const paletteLibrary = (autoPhraseBackground?: boolean) => ({
    settings: { titleColor: '', autoPhraseBackground },
    categories: [
      { id: 'root', kind: 'phrase', name: '一级', parentId: null },
      { id: 'child', kind: 'phrase', name: '二级', parentId: 'root' },
    ],
    phrases: [{ ...phrase([{ kind: 'text', text: '正文' }]), background: '#ce3540' }],
    phraseColors: [{ id: 'child-title', rootId: 'root', groupId: 'child', background: '#f18138', position: 0 }],
  }) as unknown as Library;
  const swatch = () => document.querySelector<HTMLElement>('.editor-background-swatch')!.style.backgroundColor;
  const titleInput = () => screen.getByLabelText('话术标题（可不填）');
  const submit = () => fireEvent.click(screen.getByRole('button', { name: '确定' }));

  it('旧设置默认关闭，且编辑已有话术保留原背景', async () => {
    const view = render(<Editor library={paletteLibrary()} id="" afterId="" categoryId="root" groupId="" />);
    fireEvent.change(titleInput(), { target: { value: '新话术' } });
    expect(swatch()).toBe('');
    submit(); await waitFor(() => expect(saved()?.background).toBe(''));
    view.unmount(); vi.mocked(call).mockClear();
    render(<Editor library={paletteLibrary(true)} id="P" afterId="" categoryId="root" groupId="" />);
    expect(swatch()).toBe('rgb(206, 53, 64)');
    submit(); await waitFor(() => expect(saved()?.background).toBe('#ce3540'));
  });

  it('自动配色随目标分组变化，手动选无背景后保持为空', async () => {
    render(<Editor library={paletteLibrary(true)} id="" afterId="" categoryId="root" groupId="child" />);
    expect(swatch()).toBe('');
    fireEvent.change(titleInput(), { target: { value: '新话术' } });
    expect(swatch()).toBe('rgb(247, 200, 67)');
    const group = screen.getByLabelText('请选择二级分类（可不选）');
    fireEvent.change(group, { target: { value: '' } });
    expect(swatch()).toBe('rgb(241, 129, 56)');
    fireEvent.click(screen.getByText('标题背景色', { selector: 'summary' }));
    fireEvent.click(screen.getByRole('button', { name: '无背景' }));
    fireEvent.change(group, { target: { value: 'child' } });
    expect(swatch()).toBe('');
    submit(); await waitFor(() => expect(saved()?.background).toBe(''));
  });

  it.each([['已填标题', '#f7c843'], ['只写正文', '']])('开启后持久化有效标题色块：%s', async (mode, expected) => {
    render(<Editor library={paletteLibrary(true)} id="" afterId="" categoryId="root" groupId="child" />);
    if (mode === '已填标题') fireEvent.change(titleInput(), { target: { value: '新话术' } });
    submit(); await waitFor(() => expect(saved()?.background).toBe(expected));
  });
});

it.each(['个人', '共享'])('%s新增话术预选并保存传入的二级分类，切换一级分类清除它', async scope => {
  const library = { categories: [
    { id: 'root', name: '分类', kind: 'phrase', parentId: null },
    { id: 'child', name: '子分类', kind: 'phrase', parentId: 'root' },
    { id: 'other', name: '其他', kind: 'phrase', parentId: null },
  ], settings: { titleColor: '' }, phrases: [] } as unknown as Library;
  render(<Editor library={library} id="" afterId="" categoryId="root" groupId="child" team={scope === '共享' ? { teamId: 'team', name: '小组', version: 1, lifecycleVersion: 1, editable: true } as import('./types').TeamInfo : undefined} />);
  expect((screen.getByLabelText('请选择二级分类（可不选）') as HTMLSelectElement).value).toBe('child');
  fireEvent.click(screen.getByRole('button', { name: '确定' }));
  await waitFor(() => expect(call).toHaveBeenCalledWith(scope === '共享' ? 'save_team_phrase' : 'save_phrase', expect.objectContaining(scope === '共享' ? { draft: expect.objectContaining({ phrase: expect.objectContaining({ rootId: 'root', groupId: 'child' }) }) } : { phrase: expect.objectContaining({ rootId: 'root', groupId: 'child' }) })));
  fireEvent.change(screen.getByLabelText('请选择一级分类'), { target: { value: 'other' } });
  expect((screen.getByLabelText('请选择二级分类（可不选）') as HTMLSelectElement).value).toBe('');
});

describe('行内图片编辑', () => {
  it.each(['新增', '编辑'])('%s话术粘贴图片替换原选区，移动光标不改变插入位置，保存保留图文顺序', async mode => {
    const input = editor([{ kind: 'text', text: '前文替换后文' }], mode === '新增');
    input.textContent = '前文替换后文'; fireEvent.input(input); select(input, 2, 4);
    const file = clipboardImage(); vi.mocked(call).mockResolvedValue([image]);
    fireEvent.paste(input, { clipboardData: { files: [file], getData: () => '图片的文字描述' } });
    select(input, 6); await screen.findByAltText('示例.png');
    expect(input.textContent).toBe('前文×后文');
    expect(call).toHaveBeenCalledWith('import_pasted_images', { images: [[1, 2, 3]] });
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(saved()?.segments[0].blocks).toEqual([{ kind: 'text', text: '前文' }, image, { kind: 'text', text: '后文' }]));
  });
  it('粘贴图片达到9张上限时不读取文件或导入，原内容保留', async () => {
    const input = editor(Array.from({ length: 9 }, () => ({ ...image }))); const file = clipboardImage();
    fireEvent.paste(input, { clipboardData: { files: [file], getData: () => '' } });
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Error: 每条话术最多9张图片。');
    expect(file.arrayBuffer).not.toHaveBeenCalled(); expect(call).not.toHaveBeenCalled(); expect(screen.getAllByAltText('示例.png')).toHaveLength(9);
  });
  it('图片导入失败保留文字与选区，连续粘贴不会重入，失败后可以重试', async () => {
    const input = editor([{ kind: 'text', text: '前后' }]); select(input, 1);
    vi.mocked(call).mockRejectedValueOnce(new Error('图片无法读取或尺寸过大。'));
    const clipboardData = { files: [clipboardImage()], getData: () => '' };
    fireEvent.paste(input, { clipboardData }); fireEvent.paste(input, { clipboardData });
    await screen.findByRole('alert'); expect(input.textContent).toBe('前后'); expect(call).toHaveBeenCalledTimes(1);
    vi.mocked(call).mockResolvedValueOnce([image]); fireEvent.paste(input, { clipboardData });
    await screen.findByAltText('示例.png'); expect(input.textContent).toBe('前×后');
  });
  it('浏览器已经插入但返回false时不再次插入附件', async () => {
    const input = editor([{ kind: 'text', text: '前后' }]); select(input, 1);
    document.execCommand = vi.fn((_command, _ui, html) => {
      const range = window.getSelection()!.getRangeAt(0); const fragment = range.createContextualFragment(html!); const last = fragment.lastChild!;
      range.deleteContents(); range.insertNode(fragment); range.setStartAfter(last); range.collapse(true); return false;
    });
    vi.mocked(open).mockResolvedValue(['C:/附件.txt']);
    fireEvent.click(screen.getByRole('button', { name: '文件' }));
    fireEvent.click(screen.getByRole('button', { name: '本机文件' }));
    await screen.findByRole('button', { name: '删除附件 附件.txt' });
    expect(input.querySelectorAll('[data-block-kind="file"]')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(saved()?.segments[0].blocks.map(b => b.kind)).toEqual(['text', 'file', 'text']));
  });
  it('在选区插入图片，保存前文、图片、后文的原顺序，删除图片后两侧文字保留', async () => {
    const input = editor([{ kind: 'text', text: '前文替换后文' }]); select(input, 2, 4);
    vi.mocked(open).mockResolvedValue(['C:/选取.png']); vi.mocked(call).mockResolvedValue([image]);
    fireEvent.click(screen.getByRole('button', { name: '图片' }));
    await screen.findByAltText('示例.png');
    expect(input.textContent).toBe('前文×后文');
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(saved()?.segments[0].blocks).toEqual([{ kind: 'text', text: '前文' }, image, { kind: 'text', text: '后文' }]));
    fireEvent.click(screen.getByRole('button', { name: '删除附件 示例.png' }));
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(vi.mocked(call).mock.calls.filter(([cmd]) => cmd === 'save_phrase')).toHaveLength(2));
    const last = vi.mocked(call).mock.calls.filter(([cmd]) => cmd === 'save_phrase').at(-1)![1]!.phrase as Phrase;
    expect(last.segments[0].blocks).toEqual([{ kind: 'text', text: '前文后文' }]);
  });
  it('已含9张图片时拒绝新增，不导入图片或改变原内容', async () => {
    editor(Array.from({ length: 9 }, () => ({ ...image })));
    vi.mocked(open).mockResolvedValue(['C:/第十张.png']);
    fireEvent.click(screen.getByRole('button', { name: '图片' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Error: 每条话术最多9张图片。');
    expect(call).not.toHaveBeenCalled(); expect(screen.getAllByAltText('示例.png')).toHaveLength(9);
  });
  it('粘贴只插入纯文字；中文、表情和空行输入不重建正在编辑的DOM', async () => {
    const input = editor([{ kind: 'text', text: '前后' }]); select(input, 1);
    fireEvent.paste(input, { clipboardData: { getData: (format: string) => format === 'text/plain' ? '<测试>\n中文' : '<img src="恶意路径">' } });
    expect(input.textContent).toBe('前<测试>\n中文后'); expect(input.querySelector('img')).toBeNull();
    input.innerHTML = '欢迎<div>中文📎</div><div><br></div><div>下一行</div>'; const composingNode = input.childNodes[1];
    fireEvent.compositionStart(input); fireEvent.input(input, { inputType: 'insertCompositionText', isComposing: true });
    expect(input.childNodes[1]).toBe(composingNode); fireEvent.compositionEnd(input);
    fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(saved()?.segments[0].blocks).toEqual([{ kind: 'text', text: '欢迎\n中文📎\n\n下一行' }]));
  });
});

it('云文件解析完成前不能保存，完成后保留目标分类和附件引用，保存失败保留草稿', async () => {
  const previousHash = location.hash; location.hash = '#editor?tab=cloud:7:asset';
  let resolve!: (view: unknown) => void;
  vi.mocked(call).mockImplementation(async command => command === 'get_company_files' ? new Promise(done => { resolve = done; }) : command === 'save_company_private_phrase' ? Promise.reject(new Error('云文件已回收')) : undefined);
  const library = { libraryId: 'private', settings: { titleColor: '' }, categories: [{ id: 'root', name: '分类', kind: 'phrase', parentId: null }, { id: 'group', name: '分组', kind: 'phrase', parentId: 'root' }], phrases: [] } as unknown as Library;
  try {
    render(<Editor library={library} id="" afterId="" categoryId="root" groupId="group" />);
    expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true);
    resolve({ files: [{ assetId: 'asset', name: '价格表.xlsx' }] }); await screen.findByRole('button', { name: '删除附件 价格表.xlsx' });
    fireEvent.change(screen.getByLabelText('话术标题（可不填）'), { target: { value: '产品价格' } }); fireEvent.click(screen.getByRole('button', { name: '确定' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('save_company_private_phrase', expect.objectContaining({ libraryId: 'private', phrase: expect.objectContaining({ title: '产品价格', rootId: 'root', groupId: 'group' }), companyFiles: [{ segment: 0, block: 1, assetId: 'asset', sessionEpoch: 7 }] })));
    await screen.findByRole('alert'); expect((screen.getByLabelText('话术标题（可不填）') as HTMLInputElement).value).toBe('产品价格'); expect(screen.getByRole('button', { name: '删除附件 价格表.xlsx' })).toBeTruthy();
  } finally { location.hash = previousHash; }
});
it('云文件不存在时不能保存空附件话术，修改标题也保留加载错误', async () => {
  const previousHash = location.hash; location.hash = '#editor?tab=cloud:7:missing'; vi.mocked(call).mockResolvedValue({ files: [] });
  try {
    editor([{ kind: 'text', text: '' }], true); await screen.findByRole('alert');
    fireEvent.change(screen.getByLabelText('话术标题（可不填）'), { target: { value: '新的标题' } }); expect(screen.getByRole('alert').textContent).toContain('云文件已回收或不存在');
    expect((screen.getByRole('button', { name: '确定' }) as HTMLButtonElement).disabled).toBe(true); expect(saved()).toBeUndefined();
  } finally { location.hash = previousHash; }
});
