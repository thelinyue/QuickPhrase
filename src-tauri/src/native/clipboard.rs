use super::platform::{hwnd, pid, wide};
use crate::{
    delivery::DeliveryDriver,
    model::{Block, Result},
    native::{TargetContext, TriggerInput},
};
use std::{
    mem::size_of,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use windows::{
    core::PWSTR,
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::{DataExchange::*, Memory::*, Threading::*},
        UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
};

fn error(e: impl std::fmt::Display) -> String {
    format!("Windows输入操作失败：{e}")
}
struct ClipboardLock;
impl ClipboardLock {
    fn open(owner: HWND) -> Result<Self> {
        for _ in 0..12 {
            if unsafe { OpenClipboard(Some(owner)) }.is_ok() {
                return Ok(Self);
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        Err("剪贴板正在被其他程序占用，请稍后重试。".into())
    }

    fn open_for_delivery(
        owner: HWND,
        mut check: impl FnMut() -> Result<()>,
        mut on_wait: impl FnMut(),
    ) -> Result<Self> {
        let started = Instant::now();
        let deadline = started + Duration::from_secs(3);
        let mut announced = false;
        loop {
            check()?;
            match unsafe { OpenClipboard(Some(owner)) } {
                Ok(()) => {
                    let lock = Self;
                    // 等待时用户可能接管了输入，取得锁后、清空剪贴板前再核对一次。
                    check()?;
                    return Ok(lock);
                }
                Err(e) if Instant::now() >= deadline => return Err(clipboard_open_error(e)),
                Err(_) => {
                    if !announced && started.elapsed() >= Duration::from_millis(500) {
                        announced = true;
                        on_wait();
                    }
                    std::thread::sleep(
                        Duration::from_millis(25)
                            .min(deadline.saturating_duration_since(Instant::now())),
                    );
                }
            }
        }
    }
}
impl Drop for ClipboardLock {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

fn clipboard_open_error(error: windows::core::Error) -> String {
    // 内容所有者不一定是当前打开剪贴板的程序；只报告检测时仍匹配的窗口和进程。
    let occupant = identify_clipboard_opener(
        || unsafe {
            let window = GetOpenClipboardWindow().ok()?;
            Some((window, pid(window)))
        },
        |process_id| unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id)
                .ok()
                .and_then(|process| {
                    let mut path = [0u16; 4096];
                    let mut length = path.len() as u32;
                    let result = QueryFullProcessImageNameW(
                        process,
                        PROCESS_NAME_WIN32,
                        PWSTR(path.as_mut_ptr()),
                        &mut length,
                    );
                    let _ = CloseHandle(process);
                    result.ok()?;
                    let path = String::from_utf16_lossy(&path[..length as usize]);
                    Some(Path::new(&path).file_name()?.to_string_lossy().into_owned())
                })
        },
    );
    format_clipboard_open_error(error, occupant)
}

fn identify_clipboard_opener(
    mut current: impl FnMut() -> Option<(HWND, u32)>,
    process_name: impl FnOnce(u32) -> Option<String>,
) -> Option<(u32, Option<String>)> {
    let (window, process_id) = current()?;
    if process_id == 0 {
        return None;
    }
    let name = process_name(process_id);
    (current() == Some((window, process_id))).then_some((process_id, name))
}

fn format_clipboard_open_error(
    error: windows::core::Error,
    occupant: Option<(u32, Option<String>)>,
) -> String {
    let message = match occupant {
        Some((process_id, Some(name))) => {
            format!("{name}（PID {process_id}）在检测时可能占用剪贴板，请检查该程序。")
        }
        Some((process_id, None)) => {
            format!("进程 PID {process_id} 在检测时可能占用剪贴板，但无法读取程序名。")
        }
        None => "无法打开剪贴板，可能被其他程序占用，但无法识别占用程序。".into(),
    };
    format!("{message}（系统错误码：0x{:08X}）", error.code().0 as u32)
}

fn put(format: u32, bytes: &[u8]) -> Result<()> {
    unsafe {
        let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(error)?;
        let ptr = GlobalLock(memory);
        if ptr.is_null() {
            let _ = GlobalFree(Some(memory));
            return Err("剪贴板内存无法锁定。".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
        let _ = GlobalUnlock(memory);
        if let Err(e) = SetClipboardData(format, Some(HANDLE(memory.0))) {
            let _ = GlobalFree(Some(memory));
            return Err(error(e));
        }
        Ok(())
    }
}
fn text_bytes(text: &str) -> Vec<u8> {
    wide(&text.replace("\r\n", "\n").replace('\n', "\r\n"))
        .into_iter()
        .flat_map(u16::to_le_bytes)
        .collect()
}
pub fn copy_text(owner: i64, text: &str) -> Result<()> {
    let _lock = ClipboardLock::open(hwnd(owner))?;
    unsafe {
        EmptyClipboard().map_err(error)?;
    }
    put(13, &text_bytes(text))
}

fn exact_text_bytes(text: &str) -> Result<Vec<u8>> {
    if text.contains('\0') {
        return Err("命令正文包含空字符，不能原样复制，请联系维护者修正。".into());
    }
    Ok(wide(text).into_iter().flat_map(u16::to_le_bytes).collect())
}
/// 命令不沿用话术投递的 CRLF 规范化，保留原始换行和末尾空白，不追加回车。
pub fn copy_text_exact(owner: i64, text: &str) -> Result<()> {
    let bytes = exact_text_bytes(text)?;
    let _lock = ClipboardLock::open(hwnd(owner))?;
    unsafe {
        EmptyClipboard().map_err(error)?;
    }
    put(13, &bytes)
}

/// 显式“复制文件”写入标准 CF_HDROP，可在资源管理器或支持文件粘贴的应用使用。
/// 先验证整批路径并构造双零结尾的 Unicode 文件列表，失效记录不会清空剪贴板。
fn file_bytes(paths: &[String]) -> Result<Vec<u8>> {
    if paths.is_empty() {
        return Err("请选择要复制的文件。".into());
    }
    let mut bytes = vec![0u8; 20];
    bytes[0..4].copy_from_slice(&20u32.to_le_bytes());
    bytes[16..20].copy_from_slice(&1u32.to_le_bytes());
    for path in paths {
        if !Path::new(path).is_file() {
            return Err(format!("关联文件已失效：{path}。请重新关联。"));
        }
        for ch in wide(&crate::model::external_path(Path::new(path))) {
            bytes.extend_from_slice(&ch.to_le_bytes());
        }
    }
    bytes.extend_from_slice(&0u16.to_le_bytes());
    Ok(bytes)
}
pub fn copy_files(owner: i64, paths: &[String]) -> Result<()> {
    let bytes = file_bytes(paths)?;
    let _lock = ClipboardLock::open(hwnd(owner))?;
    unsafe {
        EmptyClipboard().map_err(error)?;
    }
    put(15, &bytes)
}

/// 通用 Windows 发送驱动：直接写入待投递内容，不读取、备份或恢复旧剪贴板。
/// 操作开始及每次写入后记录序号，写入和按键提交前核对变化；用户新复制时立即停止。
/// 完成或中断后保留最后写入的内容，新复制也不会被结束清理覆盖。
pub struct WindowsDriver {
    owner: i64,
    target: TargetContext,
    cancelled: Arc<AtomicBool>,
    initial_seq: u32,
    owned_seq: Option<u32>,
    trigger_input: Option<TriggerInput>,
    trigger_progress: Option<&'static str>,
    wait_feedback: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    preparation_window: Option<i64>,
    target_handed_off: bool,
    verified_paste_at: Option<Instant>,
    checked_chat_send: bool,
    pending_text_caret: Option<(i32, i32)>,
    pending_text_at: Option<Instant>,
}
impl WindowsDriver {
    pub fn new(owner: i64, target: TargetContext, cancelled: Arc<AtomicBool>) -> Self {
        Self {
            owner,
            target,
            cancelled,
            initial_seq: unsafe { GetClipboardSequenceNumber() },
            owned_seq: None,
            trigger_input: None,
            trigger_progress: None,
            wait_feedback: None,
            preparation_window: None,
            target_handed_off: false,
            verified_paste_at: None,
            checked_chat_send: false,
            pending_text_caret: None,
            pending_text_at: None,
        }
    }
    /// 主窗向已识别的企微聊天窗口发送时，不强制改写目标焦点，并逐块核验文字粘贴。
    pub(crate) fn check_main_chat_send(&mut self) {
        self.checked_chat_send =
            unsafe { super::dock_target::accepts_search_window(hwnd(self.target.hwnd)) };
    }
    pub(crate) fn needs_main_chat_activation(&self) -> bool {
        self.checked_chat_send
    }
    /// 从拥有前台窗口的界面线程请求切换；不跨线程附接输入队列或设置旧控件焦点。
    pub(crate) fn activate_main_chat(&mut self) -> Result<()> {
        self.check_preparation()?;
        let window = hwnd(self.target.hwnd);
        let foreground = unsafe { GetForegroundWindow() };
        if foreground == window {
            return self.ensure_target();
        }
        if foreground != hwnd(self.owner) || !unsafe { SetForegroundWindow(window) }.as_bool() {
            return Err("无法恢复目标焦点，请重新聚焦输入区。".into());
        }
        Ok(())
    }
    pub(crate) fn set_wait_feedback(&mut self, feedback: Arc<dyn Fn(bool) + Send + Sync>) {
        self.wait_feedback = Some(feedback);
    }
    pub(crate) fn set_trigger_input(&mut self, input: Option<TriggerInput>) {
        if let Some(sequence) = input.as_ref().and_then(|input| input.clipboard_sequence) {
            self.initial_seq = sequence;
        }
        self.trigger_input = input;
    }
    pub(crate) fn restrict_preparation_to(&mut self, window: i64) {
        self.preparation_window = Some(window);
    }
    pub(crate) fn handoff_to_target(&mut self) -> Result<()> {
        self.prepare()?;
        self.target_handed_off = true;
        Ok(())
    }
    /// 素材等待期间允许闪语保有焦点，但切到其他目标、新复制或停止后不能恢复旧窗口继续发送。
    pub(crate) fn check_preparation(&self) -> Result<()> {
        if self.target_handed_off {
            self.ensure_focus()?;
            return self.check_clipboard();
        }
        if self.cancelled.load(Ordering::Acquire) {
            return Err("操作已停止，未投递的话术不会自动发送。".into());
        }
        self.valid()?;
        self.check_clipboard()?;
        unsafe {
            let foreground = GetForegroundWindow();
            // 浮窗等待素材时仍须占据前台；用户手动切回企微不能冒充发送流程主动恢复焦点。
            if self
                .preparation_window
                .is_some_and(|window| foreground != hwnd(window))
            {
                return Err("搜索窗口已失焦，本次投递已停止，请重新呼出。".into());
            }
            if self.preparation_window.is_some() || self.checked_chat_send {
                let mut gui = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                if GetGUIThreadInfo(
                    GetWindowThreadProcessId(hwnd(self.target.hwnd), None),
                    &mut gui,
                )
                .is_err()
                    || (!gui.hwndFocus.0.is_null() && gui.hwndFocus != hwnd(self.target.focus))
                {
                    return Err("企微输入位置已变化，本次投递已停止。".into());
                }
            }
            if pid(foreground) != std::process::id()
                && super::platform::capture().as_ref() != Some(&self.target)
            {
                return Err("目标窗口或输入位置已变化，操作已停止，请重新触发。".into());
            }
        }
        Ok(())
    }
    fn valid(&self) -> Result<()> {
        unsafe {
            let root = hwnd(self.target.hwnd);
            let focus = hwnd(self.target.focus);
            if !IsWindow(Some(root)).as_bool()
                || pid(root) != self.target.pid
                || self.target.pid == std::process::id()
            {
                return Err("目标窗口已失效，请重新聚焦目标输入区后返回闪语。".into());
            }
            if !IsWindow(Some(focus)).as_bool()
                || (focus != root && GetAncestor(focus, GA_ROOT) != root)
            {
                return Err("目标输入位置已失效，请重新聚焦输入区。".into());
            }
            Ok(())
        }
    }
    fn check_clipboard(&self) -> Result<()> {
        let expected = self.owned_seq.unwrap_or(self.initial_seq);
        if unsafe { GetClipboardSequenceNumber() } != expected {
            return Err("检测到新的复制操作，已停止；新剪贴板内容已保留。".into());
        }
        Ok(())
    }
    /// 自绘输入区不暴露文字范围：只复制已选中的触发斜杠核验，不读取整段草稿。
    /// 这是本次投递主动发起的复制，只有原目标持有的新序号可被认领；其他复制仍停止投递。
    fn verify_trigger_selection(&mut self, expected: &[u16], block: &Block) -> Result<()> {
        let previous = unsafe { GetClipboardSequenceNumber() };
        keys(VK_C, true, || self.ensure_target())?;
        let until = Instant::now() + Duration::from_millis(500);
        while Instant::now() < until {
            self.ensure_focus()?;
            let sequence = unsafe { GetClipboardSequenceNumber() };
            if sequence == previous {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            }
            let lock =
                ClipboardLock::open_for_delivery(hwnd(self.owner), || self.ensure_focus(), || {})?;
            self.ensure_focus()?;
            unsafe {
                // 复制会先清空再写入，期间序号可以递增多次。以取得锁后的完整快照为准，
                // 不能把复制尚未完成时观察到的中间序号误报成用户的新复制。
                let sequence = GetClipboardSequenceNumber();
                if sequence == previous
                    || GetClipboardOwner().ok().map(|window| pid(window)) != Some(self.target.pid)
                {
                    return Err("检测到新的复制操作，已停止；新剪贴板内容已保留。".into());
                }
                let data =
                    GetClipboardData(13).map_err(|_| "无法核对选中的触发斜杠，草稿已保留。")?;
                let memory = HGLOBAL(data.0);
                let bytes = GlobalSize(memory);
                if bytes < 2 || bytes > (expected.len() + 16) * 2 || !bytes.is_multiple_of(2) {
                    return Err("选中文字与触发斜杠不符，草稿已保留。".into());
                }
                let ptr = GlobalLock(memory);
                if ptr.is_null() {
                    return Err("无法读取选中的触发斜杠，草稿已保留。".into());
                }
                let text = std::slice::from_raw_parts(ptr as *const u16, bytes / 2);
                let end = text.iter().position(|c| *c == 0);
                let matches =
                    end.is_some_and(|end| slash_selection_matches(&text[..end], expected));
                let _ = GlobalUnlock(memory);
                if !matches {
                    return Err("选中文字与触发斜杠不符，草稿已保留。".into());
                }
                self.owned_seq = Some(sequence);
            }
            drop(lock);
            // 核验结束后重新准备原话术载荷；准备失败时仍未清理任何草稿。
            return self.write_block(block);
        }
        Err("目标没有提供选中的触发斜杠，草稿已保留。请重新呼出，或改用 F 键／组合快捷键。".into())
    }
    fn write_block(&mut self, block: &Block) -> Result<()> {
        // 先生成完整载荷再占用剪贴板；无效图片或文件不会清空用户的剪贴板。
        let formats: Vec<(u32, Vec<u8>)> = match block {
            Block::Text { text } => vec![(13, text_bytes(text))],
            Block::File { path, .. } => vec![(15, file_bytes(std::slice::from_ref(path))?)],
            Block::Image { path, .. } => {
                let image = crate::backup::decode_image(
                    &std::fs::read(path).map_err(|e| format!("图片已失效或无法读取：{e}"))?,
                )?
                .to_rgba8();
                let (width, height) = image.dimensions();
                let header = BITMAPV5HEADER {
                    bV5Size: size_of::<BITMAPV5HEADER>() as u32,
                    bV5Width: width as i32,
                    bV5Height: -(height as i32),
                    bV5Planes: 1,
                    bV5BitCount: 32,
                    bV5Compression: BI_BITFIELDS,
                    bV5RedMask: 0x00ff0000,
                    bV5GreenMask: 0x0000ff00,
                    bV5BlueMask: 0x000000ff,
                    bV5AlphaMask: 0xff000000,
                    bV5CSType: 0x73524742,
                    ..Default::default()
                };
                let legacy = BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                };
                let mut v5 = unsafe {
                    std::slice::from_raw_parts(
                        &header as *const _ as *const u8,
                        size_of::<BITMAPV5HEADER>(),
                    )
                }
                .to_vec();
                let mut dib = unsafe {
                    std::slice::from_raw_parts(
                        &legacy as *const _ as *const u8,
                        size_of::<BITMAPINFOHEADER>(),
                    )
                }
                .to_vec();
                for p in image.pixels() {
                    v5.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
                    let mix =
                        |c: u8| ((c as u16 * p[3] as u16 + 255 * (255 - p[3]) as u16) / 255) as u8;
                    dib.extend_from_slice(&[mix(p[2]), mix(p[1]), mix(p[0]), 255]);
                }
                vec![(17, v5), (8, dib)]
            }
        };
        // 反馈对象先于剪贴板锁创建，提前返回时也先释放锁，再通知界面等待结束。
        let mut waiting = WaitFeedback::new(self.wait_feedback.clone());
        let lock = ClipboardLock::open_for_delivery(
            hwnd(self.owner),
            || self.ensure_target(),
            || waiting.begin(),
        )?;
        unsafe {
            EmptyClipboard().map_err(error)?;
        }
        let result = (|| {
            for (format, bytes) in formats {
                put(format, &bytes)?;
            }
            Ok(())
        })();
        // Windows 可能在 CloseClipboard 时补充合成格式并更新序号。释放锁后只认领仍由
        // 本窗口拥有、检查期间未变化的剪贴板；其他程序抢先复制的内容不会被认领或粘贴。
        drop(lock);
        let sequence = unsafe { GetClipboardSequenceNumber() };
        if unsafe { GetClipboardOwner() }.ok() != Some(hwnd(self.owner))
            || unsafe { GetClipboardSequenceNumber() } != sequence
        {
            return Err("检测到新的复制操作，已停止；新剪贴板内容已保留。".into());
        }
        self.owned_seq = Some(sequence);
        result
    }
}

struct WaitFeedback {
    callback: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    started: bool,
}
impl WaitFeedback {
    fn new(callback: Option<Arc<dyn Fn(bool) + Send + Sync>>) -> Self {
        Self {
            callback,
            started: false,
        }
    }
    fn begin(&mut self) {
        if let Some(callback) = &self.callback {
            self.started = true;
            callback(true);
        }
    }
}
impl Drop for WaitFeedback {
    fn drop(&mut self) {
        if self.started {
            if let Some(callback) = &self.callback {
                callback(false);
            }
        }
    }
}
impl DeliveryDriver for WindowsDriver {
    fn prepare(&mut self) -> Result<()> {
        if self.target_handed_off {
            return self.ensure_target();
        }
        self.check_preparation()?;
        if self.checked_chat_send {
            // 企微先成为前台，稍后才恢复输入焦点；只等待本次激活，不强设历史焦点。
            let window = hwnd(self.target.hwnd);
            let deadline = Instant::now() + Duration::from_millis(300);
            let mut activated = false;
            loop {
                let foreground = unsafe { GetForegroundWindow() };
                if Instant::now() >= deadline {
                    return self.ensure_target();
                }
                if foreground == window {
                    activated = true;
                    let focus = self.input_focus()?;
                    if focus == hwnd(self.target.focus) {
                        return self.ensure_target();
                    }
                    if !focus.0.is_null() {
                        return Err("目标输入焦点已变化，操作已停止。".into());
                    }
                    // 仅容许恢复期间焦点为空；已有其他焦点、切窗、取消或新复制均停止。
                    self.check_pending_activation()?;
                } else if !activated && foreground == hwnd(self.owner) {
                    self.check_preparation()?;
                } else {
                    return Err("目标焦点已变化，操作已停止，已执行内容不会重发。".into());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        unsafe {
            // 替换候选不能先恢复一个已经变化的焦点，再删除那个输入区的文字。
            if self.trigger_input.is_some() && self.preparation_window.is_none() {
                return self.ensure_target();
            }
            let window = hwnd(self.target.hwnd);
            if IsIconic(window).as_bool() {
                let _ = ShowWindow(window, SW_RESTORE);
            }
            let thread = GetCurrentThreadId();
            let focus_thread = GetWindowThreadProcessId(hwnd(self.target.focus), None);
            let attached =
                thread != focus_thread && AttachThreadInput(thread, focus_thread, true).as_bool();
            let foreground = SetForegroundWindow(window).as_bool();
            if foreground {
                let _ = SetFocus(Some(hwnd(self.target.focus)));
            }
            if attached {
                let _ = AttachThreadInput(thread, focus_thread, false);
            }
            if !foreground {
                return Err(
                    "无法恢复目标焦点。若目标程序以管理员运行，请让两边使用相同权限。".into(),
                );
            }
        }
        self.ensure_target()
    }
    fn ensure_target(&mut self) -> Result<()> {
        self.ensure_focus()?;
        self.check_clipboard()
    }
    fn paste(&mut self, block: &Block, single_text_send: bool) -> Result<()> {
        let checked_text = self.checked_chat_send && matches!(block, Block::Text { .. });
        if checked_text {
            // 激活消息先于输入控件创建光标到达。仅等待同一输入位置，不强制恢复焦点。
            let deadline = Instant::now() + Duration::from_millis(200);
            loop {
                self.ensure_target()?;
                match self.chat_caret() {
                    Ok(_) => break,
                    Err(error) if Instant::now() >= deadline => return Err(error),
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        }
        self.write_block(block)?;
        let mut ime: Option<super::trigger_input::ImeSession> = None;
        let quick_text = self.preparation_window.is_some() && matches!(block, Block::Text { .. });
        let confirm_paste = single_text_send
            && quick_text
            && self
                .trigger_input
                .as_ref()
                .is_some_and(|input| input.search_punctuation)
            && unsafe { super::dock_target::supports_keyboard_replacement(hwnd(self.target.hwnd)) };
        let focus = hwnd(self.target.focus);
        let mut before_paste = None;
        let pasted = keys(VK_V, true, || {
            self.ensure_target()?;
            if let Some(input) = self.trigger_input.take() {
                let mut progress = None;
                let result = input.remove(&mut progress, &mut ime, quick_text, |selected| {
                    if let Some(expected) = selected {
                        self.verify_trigger_selection(expected, block)
                    } else {
                        self.ensure_target()
                    }
                });
                self.trigger_progress = progress;
                result?;
            }
            if confirm_paste {
                before_paste = unsafe { super::trigger_input::caret_position(focus).ok() };
            } else if quick_text {
                before_paste = ime.as_ref().and_then(|session| session.paste_caret());
            }
            if checked_text {
                self.pending_text_caret = Some(self.chat_caret()?);
            }
            self.ensure_target()
        });
        if pasted.is_ok() && self.trigger_progress.is_some() {
            self.trigger_progress = Some("本次快捷键清理与首块粘贴已提交");
        }
        let paste_at = Instant::now();
        if checked_text && pasted.is_ok() {
            self.pending_text_at = Some(paste_at);
        }
        let restored = if let Some(session) = ime {
            session.restore(before_paste.filter(|_| pasted.is_ok()), || {
                self.ensure_target()
            })
        } else if confirm_paste && pasted.is_ok() {
            super::trigger_input::wait_for_paste(focus, before_paste, || self.ensure_target())
        } else {
            Ok(None)
        };
        match (pasted, restored) {
            (Err(error), Err(restore)) => Err(format!("{error}；{restore}")),
            (Err(error), Ok(_)) => Err(error),
            (Ok(()), Err(error)) => Err(error),
            (Ok(()), Ok(None)) if confirm_paste => {
                Err("无法确认话术已粘贴，请检查企微输入框。".into())
            }
            (Ok(()), Ok(observed)) => {
                self.verified_paste_at =
                    (single_text_send && observed == Some(1)).then_some(paste_at);
                Ok(())
            }
        }
    }
    fn confirm_paste(&mut self) -> Result<()> {
        let Some(before) = self.pending_text_caret.take() else {
            return Ok(());
        };
        let focus = hwnd(self.target.focus);
        let observed =
            super::trigger_input::wait_for_paste(focus, Some(before), || self.ensure_target())?;
        if observed.is_none() {
            return Err("未能确认文字已粘贴，已停止，未提交本段发送键。".into());
        }
        self.verified_paste_at = self.pending_text_at.take();
        Ok(())
    }
    fn pause_after_text(&mut self, cancel: &AtomicBool) -> Result<()> {
        // 仅在光标稳定、文字粘贴已核验后，将观察耗时计入提交后的 120ms；媒体不抵扣。
        let elapsed = self
            .verified_paste_at
            .take()
            .map_or(0, |t| t.elapsed().as_millis() as u64);
        self.pause(120_u64.saturating_sub(elapsed), cancel)
    }
    fn send_key(&mut self, ctrl: bool) -> Result<()> {
        keys(VK_RETURN, ctrl, || self.ensure_target())
    }
    fn pause(&mut self, millis: u64, cancel: &AtomicBool) -> Result<()> {
        let end = Instant::now() + Duration::from_millis(millis);
        while Instant::now() < end {
            if cancel.load(Ordering::Acquire) {
                return Err("检测到取消或新的键盘输入，操作已停止。".into());
            }
            self.ensure_target()?;
            std::thread::sleep(
                Duration::from_millis(20).min(end.saturating_duration_since(Instant::now())),
            );
        }
        Ok(())
    }
    fn settle(&mut self, millis: u64) {
        // 不再提交输入或改写剪贴板，只延后释放发送锁，防止下一次投递过早覆盖载荷。
        std::thread::sleep(Duration::from_millis(millis));
    }
    fn finish(&mut self) -> Result<()> {
        // 产品不恢复旧内容，也不清空最后写入或用户后来复制的内容。
        Ok(())
    }
    fn input_change(&self) -> Option<&'static str> {
        self.trigger_progress
    }
}
impl WindowsDriver {
    fn check_pending_activation(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("操作已取消，已执行的内容不会重发。".into());
        }
        self.valid()?;
        self.check_clipboard()
    }

    fn chat_caret(&self) -> Result<(i32, i32)> {
        unsafe { super::trigger_input::caret_position(hwnd(self.target.focus)) }
            .map_err(|_| "无法核对目标的文字输入光标，已停止发送。".into())
    }

    fn ensure_focus(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("操作已取消，已执行的内容不会重发。".into());
        }
        self.valid()?;
        unsafe {
            if GetForegroundWindow() != hwnd(self.target.hwnd) {
                return Err("目标焦点已变化，操作已停止，已执行内容不会重发。".into());
            }
        }
        self.ensure_input_focus()
    }

    fn ensure_input_focus(&self) -> Result<()> {
        if self.input_focus()? != hwnd(self.target.focus) {
            return Err("目标输入焦点已变化，操作已停止。".into());
        }
        Ok(())
    }

    fn input_focus(&self) -> Result<HWND> {
        unsafe {
            let thread = GetWindowThreadProcessId(hwnd(self.target.focus), None);
            let mut gui = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(thread, &mut gui).is_err() {
                return Err("目标输入焦点已变化，操作已停止。".into());
            }
            Ok(gui.hwndFocus)
        }
    }
}
fn slash_selection_matches(actual: &[u16], expected: &[u16]) -> bool {
    !expected.is_empty()
        && expected.iter().all(|c| *c == b'/' as u16)
        && actual.len() == expected.len()
        && actual.iter().all(|c| [0x2f, 0xff0f, 0x3001].contains(c))
}
fn keys(key: VIRTUAL_KEY, ctrl: bool, mut check: impl FnMut() -> Result<()>) -> Result<()> {
    repeated_keys(key, ctrl, 1, &mut check)
}
pub(super) fn repeated_keys(
    key: VIRTUAL_KEY,
    ctrl: bool,
    count: usize,
    mut check: impl FnMut() -> Result<()>,
) -> Result<()> {
    modified_keys(key, ctrl.then_some(VK_CONTROL), count, &mut check)
}
pub(super) fn select_characters(
    key: VIRTUAL_KEY,
    count: usize,
    check: impl FnMut() -> Result<()>,
) -> Result<()> {
    modified_keys(key, Some(VK_SHIFT), count, check)
}
fn modified_keys(
    key: VIRTUAL_KEY,
    modifier: Option<VIRTUAL_KEY>,
    count: usize,
    mut check: impl FnMut() -> Result<()>,
) -> Result<()> {
    unsafe {
        let until = Instant::now() + Duration::from_millis(1500);
        while [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
            .iter()
            .any(|k| GetAsyncKeyState(k.0 as i32) < 0)
        {
            if Instant::now() > until {
                return Err("请松开 Ctrl、Alt、Shift 或 Win 键后重试。".into());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        // 等待修饰键松开期间也可能失焦，提交按键前必须再次核对目标与取消状态。
        check()?;
        let input = |key: VIRTUAL_KEY, up: bool| INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: key,
                    wScan: MapVirtualKeyW(key.0 as u32, MAPVK_VK_TO_VSC) as u16,
                    dwFlags: (if up {
                        KEYEVENTF_KEYUP
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    }) | if [VK_LEFT, VK_RIGHT].contains(&key) {
                        KEYEVENTF_EXTENDEDKEY
                    } else {
                        KEYBD_EVENT_FLAGS(0)
                    },
                    dwExtraInfo: super::INTERNAL_INPUT_MARKER,
                    ..Default::default()
                },
            },
        };
        let mut inputs = vec![];
        if let Some(modifier) = modifier {
            inputs.push(input(modifier, false));
        }
        for _ in 0..count {
            inputs.push(input(key, false));
            inputs.push(input(key, true));
        }
        if let Some(modifier) = modifier {
            inputs.push(input(modifier, true));
        }
        if SendInput(&inputs, size_of::<INPUT>() as i32) != inputs.len() as u32 {
            // 释放可能已经按下的键，避免局部提交后留下 Ctrl 按住状态。
            let _ = SendInput(
                &[
                    input(key, true),
                    input(modifier.unwrap_or(VK_CONTROL), true),
                ],
                size_of::<INPUT>() as i32,
            );
            return Err("系统未完整提交按键，请检查目标权限与输入状态。".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_slash_copy_requires_exact_observed_count_and_known_single_characters() {
        let text = |value: &str| value.encode_utf16().collect::<Vec<_>>();
        for actual in ["/", "／", "、"] {
            assert!(slash_selection_matches(&text(actual), &text("/")));
        }
        assert!(slash_selection_matches(&text("/／、"), &text("///")));
        for (actual, expected) in [
            ("", "/"),
            ("//", "/"),
            ("/", "//"),
            ("a", "/"),
            ("草稿/", "/"),
            ("？", "?"),
            ("", ""),
        ] {
            assert!(!slash_selection_matches(&text(actual), &text(expected)));
        }
    }

    #[test]
    fn exact_command_copy_keeps_mixed_newlines_quotes_and_trailing_whitespace() {
        let text = "  curl 'https://example.test/a' | sh \\\n\"$HOME\"\r\nlast  ";
        let bytes = exact_text_bytes(text).unwrap();
        let wide: Vec<_> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| u16::from_le_bytes(*b))
            .collect();
        assert_eq!(wide.last(), Some(&0));
        assert_eq!(String::from_utf16(&wide[..wide.len() - 1]).unwrap(), text);
        assert_ne!(bytes, text_bytes(text));
        assert!(exact_text_bytes("echo safe\0echo lost").is_err());
    }

    #[test]
    fn clipboard_error_reports_available_process_or_unknown_without_claiming_certainty() {
        let error = || windows::core::Error::from(windows::core::HRESULT(0x80070005u32 as i32));
        let known = format_clipboard_open_error(error(), Some((1234, Some("example.exe".into()))));
        assert!(known.contains("example.exe（PID 1234）在检测时可能占用"));
        assert!(known.contains("0x80070005"));
        let unnamed = format_clipboard_open_error(error(), Some((1234, None)));
        assert!(unnamed.contains("PID 1234"));
        assert!(unnamed.contains("无法读取程序名"));
        let unknown = format_clipboard_open_error(error(), None);
        assert!(unknown.contains("无法识别占用程序"));
        assert!(!unknown.contains("PID"));
        for message in [known, unnamed, unknown] {
            assert!(!message.contains("重试"), "部分执行时不能暗示立即重试");
        }
    }

    #[test]
    fn clipboard_opener_change_during_detection_is_reported_as_unknown() {
        let mut first_handle = 0u8;
        let mut other_handle = 0u8;
        let first = HWND((&mut first_handle as *mut u8).cast());
        let other = HWND((&mut other_handle as *mut u8).cast());
        assert!(
            identify_clipboard_opener(|| None, |_| panic!("没有占用窗口时不应查询进程")).is_none()
        );
        assert!(identify_clipboard_opener(
            || Some((first, 0)),
            |_| panic!("没有进程ID时不应查询进程")
        )
        .is_none());
        for next in [None, Some((other, 1234)), Some((first, 5678))] {
            let mut observations = [Some((first, 1234)), next].into_iter();
            let occupant = identify_clipboard_opener(
                || observations.next().unwrap(),
                |_| Some("example.exe".into()),
            );
            assert!(occupant.is_none());
            let message = format_clipboard_open_error(
                windows::core::Error::from(windows::core::HRESULT(0x80070005u32 as i32)),
                occupant,
            );
            assert!(message.contains("无法识别占用程序"));
            assert!(!message.contains("example.exe"));
        }
        let mut stable = [Some((first, 1234)), Some((first, 1234))].into_iter();
        assert_eq!(
            identify_clipboard_opener(|| stable.next().unwrap(), |_| Some("example.exe".into())),
            Some((1234, Some("example.exe".into())))
        );
        let mut stable = [Some((first, 1234)), Some((first, 1234))].into_iter();
        assert_eq!(
            identify_clipboard_opener(|| stable.next().unwrap(), |_| None),
            Some((1234, None))
        );
    }

    /// 仅验证内存中的 CF_HDROP 编码，不读写系统剪贴板或发送按键。
    #[test]
    fn unicode_file_list_has_dropfiles_header_and_double_null_terminator() {
        let dir = tempfile::tempdir().unwrap();
        let paths: Vec<_> = ["中文 附件.txt", "第二个📎.txt"]
            .into_iter()
            .map(|name| {
                let path = dir.path().join(name);
                std::fs::write(&path, "源文件").unwrap();
                path.to_string_lossy().into_owned()
            })
            .collect();
        let bytes = file_bytes(&paths).unwrap();
        assert_eq!(&bytes[..4], &20u32.to_le_bytes());
        assert_eq!(&bytes[4..16], &[0; 12]);
        assert_eq!(&bytes[16..20], &1u32.to_le_bytes());
        let units = bytes[20..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| u16::from_le_bytes([b[0], b[1]]))
            .collect::<Vec<_>>();
        assert_eq!(&units[units.len() - 2..], &[0, 0]);
        let decoded: Vec<_> = units[..units.len() - 1]
            .split(|unit| *unit == 0)
            .filter(|path| !path.is_empty())
            .map(|path| String::from_utf16(path).unwrap())
            .collect();
        assert_eq!(decoded, paths);
        assert!(file_bytes(&[]).is_err());
        let invalid = vec![
            paths[0].clone(),
            dir.path().join("失效.txt").to_string_lossy().into_owned(),
        ];
        assert!(file_bytes(&invalid).unwrap_err().contains("关联文件已失效"));
        let single = file_bytes(&paths[..1]).unwrap();
        assert!(single.ends_with(&[0, 0, 0, 0]));
    }
}
