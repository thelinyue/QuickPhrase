use super::platform::{hwnd, pid, wide};
use crate::{
    delivery::{DeliveryDriver, Mode},
    delivery_feedback::Phase,
    model::{Block, Result, Segment},
    native::{TargetContext, TriggerInput},
};
use std::{
    collections::HashMap,
    mem::size_of,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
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

#[path = "clipboard_phrase.rs"]
mod phrase_copy;
pub(crate) use phrase_copy::copy_phrase;
pub(crate) fn clipboard_sequence() -> u32 {
    unsafe { GetClipboardSequenceNumber() }
}

// 只记录主窗口收到的剪贴板更新。启动时已有的内容和闪语生成的正文都不能自动取用。
struct ClipboardChange {
    sequence: u32,
    copied: Option<Instant>,
}

impl ClipboardChange {
    fn update(&mut self, sequence: u32, copied: Option<Instant>) {
        if sequence != self.sequence {
            self.sequence = sequence;
            self.copied = copied;
        }
    }

    fn fresh(&self, sequence: u32, now: Instant) -> bool {
        sequence != 0
            && sequence == self.sequence
            && self
                .copied
                .is_some_and(|time| now.duration_since(time) < Duration::from_secs(60))
    }

    fn consume(&mut self, sequence: u32) {
        if self.sequence == sequence {
            self.copied = None;
        }
    }
}

static CHANGE: Mutex<ClipboardChange> = Mutex::new(ClipboardChange {
    sequence: 0,
    copied: None,
});

pub(super) fn listen_for_copies(window: HWND) {
    let mut change = CHANGE.lock().unwrap();
    change.sequence = clipboard_sequence();
    change.copied = None;
    if let Err(error) = unsafe { AddClipboardFormatListener(window) } {
        log::warn!("无法监听复制操作，请在填写话术时手动填入剪贴板。{error}");
    }
}

pub(super) fn clipboard_changed(window: HWND) {
    let sequence = clipboard_sequence();
    let external = unsafe { GetClipboardOwner() }.ok() != Some(window);
    CHANGE
        .lock()
        .unwrap()
        .update(sequence, external.then(Instant::now));
}

pub(crate) fn fresh_copy(sequence: u32) -> bool {
    CHANGE.lock().unwrap().fresh(sequence, Instant::now())
}

pub(crate) fn consume_copy(sequence: u32) {
    CHANGE.lock().unwrap().consume(sequence);
}

// 该格式随文本被系统一起替换，插入和中断时也能排除本次投递正文。
fn delivery_format() -> u32 {
    unsafe { RegisterClipboardFormatW(windows::core::w!("QuickPhrase.Delivery")) }
}

pub(crate) fn variable_text(owner: i64, automatic: bool) -> Option<String> {
    let lock = ClipboardLock::open(hwnd(owner)).ok()?;
    if automatic && !fresh_copy(clipboard_sequence()) {
        return None;
    }
    let text = read_text(&lock)?;
    // 同步软件回写和下一次触发可能同时到达，取值也需要排除这段正文。
    if recently_sent(&text) && relay_owns_text() {
        return None;
    }
    Some(text)
}

fn read_text(_lock: &ClipboardLock) -> Option<String> {
    unsafe {
        if IsClipboardFormatAvailable(delivery_format()).is_ok() {
            return None;
        }
        let memory = HGLOBAL(GetClipboardData(13).ok()?.0);
        let size = GlobalSize(memory);
        if !(2..=20004).contains(&size) || !size.is_multiple_of(2) {
            return None;
        }
        let ptr = GlobalLock(memory);
        if ptr.is_null() {
            return None;
        }
        let data = std::slice::from_raw_parts(ptr.cast::<u16>(), size / 2);
        let value = data
            .iter()
            .position(|c| *c == 0)
            .and_then(|end| String::from_utf16(&data[..end]).ok());
        let _ = GlobalUnlock(memory);
        value
    }
}

// 远控软件可能延迟约半秒回写纯文本并去掉投递标记。快速连发时第一条回写
// 甚至晚于第二条发送，短暂保留这段时间内的已发送末块即可，退出或超时丢弃。
struct SentText {
    text: String,
    until: Instant,
}
static SENT_TEXTS: Mutex<Vec<SentText>> = Mutex::new(Vec::new());

fn recently_sent(text: &str) -> bool {
    let now = Instant::now();
    let normalized = text.replace("\r\n", "\n");
    SENT_TEXTS
        .lock()
        .unwrap()
        .iter()
        .any(|s| now < s.until && s.text == normalized)
}

fn relay_owns_text() -> bool {
    unsafe {
        let Ok(owner) = GetClipboardOwner() else {
            return false;
        };
        let Some(name) = process_name(pid(owner)) else {
            return false;
        };
        if !name.eq_ignore_ascii_case("ChatterflyCloud.exe")
            && !name.eq_ignore_ascii_case("GameViewer.exe")
        {
            return false;
        }
        // 仅允许 Windows 纯文本和语言格式。富文本、文件以及其他应用格式均受保护。
        let mut format = EnumClipboardFormats(0);
        while format != 0 {
            if !matches!(format, 1 | 7 | 13 | 16) {
                return false;
            }
            format = EnumClipboardFormats(format);
        }
        IsClipboardFormatAvailable(13).is_ok()
    }
}

fn clear_relay_echo(owner: i64, observed: u32) {
    let Ok(lock) = ClipboardLock::open(hwnd(owner)) else {
        return;
    };
    if clipboard_sequence() != observed || !relay_owns_text() {
        return;
    }
    if read_text(&lock).is_some_and(|value| recently_sent(&value))
        && clipboard_sequence() == observed
    {
        if let Err(error) = unsafe { EmptyClipboard() } {
            log::warn!("清理同步回写的已发送文字失败：{error}");
        }
    }
}

fn watch_sent_text(owner: i64, mut sequence: u32, text: String) {
    let mut pending = SENT_TEXTS.lock().unwrap();
    pending.push(SentText {
        text,
        until: Instant::now() + Duration::from_millis(1500),
    });
    if pending.len() > 1 {
        return;
    }
    // 所有紧邻的发送共用一次短时观察，仅序号变化时才检查来源。等待不占用投递锁。
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(25)).await;
            {
                let now = Instant::now();
                let mut pending = SENT_TEXTS.lock().unwrap();
                pending.retain(|s| now < s.until);
                if pending.is_empty() {
                    return;
                }
            }
            let observed = clipboard_sequence();
            if observed != sequence {
                sequence = observed;
                let _ =
                    tauri::async_runtime::spawn_blocking(move || clear_relay_echo(owner, observed))
                        .await;
            }
        }
    });
}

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

pub(super) fn process_name(process_id: u32) -> Option<String> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, process_id).ok()?;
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
    }
}

fn clipboard_open_error(error: windows::core::Error) -> String {
    // 内容所有者不一定是当前打开剪贴板的程序；只报告检测时仍匹配的窗口和进程。
    let occupant = identify_clipboard_opener(
        || unsafe {
            let window = GetOpenClipboardWindow().ok()?;
            Some((window, pid(window)))
        },
        process_name,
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

struct ClipboardMemory(HGLOBAL);
impl ClipboardMemory {
    fn new(bytes: &[u8]) -> Result<Self> {
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(error)?;
            let memory = Self(memory);
            let ptr = GlobalLock(memory.0);
            if ptr.is_null() {
                return Err("剪贴板内存无法锁定。".into());
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr as *mut u8, bytes.len());
            let _ = GlobalUnlock(memory.0);
            Ok(memory)
        }
    }
    fn publish(self, format: u32) -> Result<()> {
        let memory = self.0;
        unsafe { SetClipboardData(format, Some(HANDLE(memory.0))) }.map_err(error)?;
        std::mem::forget(self); // Windows 接管成功写入的块。
        Ok(())
    }
}
impl Drop for ClipboardMemory {
    fn drop(&mut self) {
        unsafe {
            let _ = GlobalFree(Some(self.0));
        }
    }
}

// 先分配所有格式，缩短占用系统剪贴板的时间。写入途中失败时仍持有锁，
// 清掉不完整的载荷，避免后续 Ctrl+V 只粘贴到其中一部分。
struct ClipboardPayload(Vec<(u32, ClipboardMemory)>);

impl ClipboardPayload {
    fn new(formats: &Formats) -> Result<Self> {
        formats
            .iter()
            .map(|(format, bytes)| Ok((*format, ClipboardMemory::new(bytes)?)))
            .collect::<Result<Vec<_>>>()
            .map(Self)
    }

    fn publish(self, _lock: &ClipboardLock) -> Result<()> {
        unsafe { EmptyClipboard().map_err(error)? };
        for (format, data) in self.0 {
            if let Err(error) = data.publish(format) {
                unsafe {
                    let _ = EmptyClipboard();
                }
                return Err(format!("写入话术剪贴板失败，请重试。{error}"));
            }
        }
        Ok(())
    }
}

fn put(format: u32, bytes: &[u8]) -> Result<()> {
    ClipboardMemory::new(bytes)?.publish(format)
}
fn text_bytes(text: &str) -> Vec<u8> {
    wide(&text.replace("\r\n", "\n").replace('\n', "\r\n"))
        .into_iter()
        .flat_map(u16::to_le_bytes)
        .collect()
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

type Formats = Vec<(u32, Vec<u8>)>;
const IMAGE_BUDGET: usize = 128 * 1024 * 1024;

fn needs_session_check(chat: bool, downloaded: bool, elapsed: Duration) -> bool {
    chat && (downloaded || elapsed >= Duration::from_secs(2))
}

fn session_observable(class: Option<&str>, qt_chat: bool, observes_focus: bool) -> bool {
    observes_focus
        && !qt_chat
        && !matches!(
            class,
            None | Some("WeWorkWindow" | "StandardFrame_DingTalk")
        )
}

/// 通用 Windows 发送驱动：直接写入待投递内容，不读取、备份或恢复旧剪贴板。
/// 操作开始及每次写入后记录序号，写入和按键提交前核对变化；用户新复制时立即停止。
/// 只有完整发送才清理本次写入，插入、中断或用户新复制的内容都保留。
pub struct WindowsDriver {
    owner: i64,
    target: TargetContext,
    cancelled: Arc<AtomicBool>,
    initial_seq: u32,
    owned_seq: Option<u32>,
    last_text: Option<String>,
    last_media: bool,
    trigger_input: Option<TriggerInput>,
    trigger_progress: Option<&'static str>,
    preparation_window: Option<i64>,
    target_handed_off: bool,
    chat: bool,
    ding_talk: bool,
    wecom: bool,
    editor: Option<super::wecom::Editor>,
    wecom_diagnostic: super::wecom::Diagnostic,
    qt_chat: Option<super::ding_talk::Chat>,
    // 只在本次操作内比对顶层标题。相同标题不能证明仍在同一会话。
    chat_title: Option<Vec<u16>>,
    source: Option<i64>,
    activation: Option<Instant>,
    watch: Option<(Arc<super::NativeState>, u64)>,
    insert: Option<phrase_copy::PreparedPhrase>,
    insert_mode: bool,
    grouped_insert: bool,
    send_files: Option<tempfile::TempDir>,
    images: HashMap<String, Arc<Formats>>,
    rich_format: Option<phrase_copy::RichFormat>,
    rich_images: HashMap<String, phrase_copy::LocalImage>,
    returning_from_dialog: Option<i64>,
    progress: Option<crate::delivery_feedback::Progress>,
    origin_label: &'static str,
    last_formats: String,
}
impl WindowsDriver {
    pub fn new(owner: i64, target: TargetContext, cancelled: Arc<AtomicBool>) -> Self {
        Self {
            owner,
            target,
            cancelled,
            initial_seq: unsafe { GetClipboardSequenceNumber() },
            owned_seq: None,
            last_text: None,
            last_media: false,
            trigger_input: None,
            trigger_progress: None,
            preparation_window: None,
            target_handed_off: false,
            chat: false,
            ding_talk: false,
            wecom: false,
            editor: None,
            wecom_diagnostic: Default::default(),
            qt_chat: None,
            chat_title: None,
            source: None,
            activation: None,
            watch: None,
            insert: None,
            insert_mode: false,
            grouped_insert: false,
            send_files: None,
            images: HashMap::new(),
            rich_format: None,
            rich_images: HashMap::new(),
            returning_from_dialog: None,
            progress: None,
            origin_label: "未知",
            last_formats: String::new(),
        }
    }
    pub(crate) fn set_origin(&mut self, origin: &'static str) {
        self.origin_label = origin;
    }
    pub(crate) fn written_sequence(&self) -> Option<u32> {
        self.owned_seq
    }
    pub(crate) fn initial_sequence(&self) -> u32 {
        self.initial_seq
    }
    pub(crate) fn diagnostic_context(&self) -> String {
        let target_kind = if self.wecom {
            "企微"
        } else if self.ding_talk {
            if self.qt_chat.is_some() {
                "钉钉9"
            } else {
                "钉钉"
            }
        } else {
            "通用"
        };
        let rich = match self.rich_format {
            Some(phrase_copy::RichFormat::WeCom) => "WeCom",
            Some(phrase_copy::RichFormat::DingTalk) => "DingTalk",
            None => "None",
        };
        let formats = if self.last_formats.is_empty() {
            "未写入"
        } else {
            self.last_formats.as_str()
        };
        format!(
            "入口={}，目标={target_kind}，图文适配={rich}，剪贴板格式={formats}，操作编号={}",
            self.origin_label,
            self.watch.as_ref().map_or(0, |(_, id)| *id)
        )
    }
    /// 先锁定原窗口和会话。Qt 的聊天框与搜索框可能共用窗口句柄，仍需核对控件身份。
    pub(crate) fn configure_chat(
        &mut self,
        docked: bool,
        source: Option<i64>,
        native: Arc<super::NativeState>,
        operation: u64,
    ) -> Result<()> {
        self.watch = Some((native.clone(), operation));
        let window = hwnd(self.target.hwnd);
        let target = unsafe { super::dock_target::candidate(window) };
        self.ding_talk = target.is_some_and(|target| target.ding_talk);
        self.wecom = target.is_some_and(|t| {
            !t.ding_talk
                && (!t.fixture
                    || (cfg!(debug_assertions)
                        && (std::env::var_os("QUICKPHRASE_TEST_WECOM_COMPOSER").is_some()
                            || std::env::var_os("SHANYU_TEST_WECOM_COMPOSER").is_some())))
        });
        self.chat = docked || target.is_some();
        if unsafe { super::dock_target::window_class(window) }
            .is_some_and(|class| super::ding_talk::qt_class(&class))
        {
            if self.ding_talk {
                self.qt_chat = Some(unsafe { super::ding_talk::Chat::capture(&self.target)? });
            } else if process_name(self.target.pid)
                .is_some_and(|name| name.eq_ignore_ascii_case("DingTalk.exe"))
            {
                return Err("请切换到钉钉聊天窗口后重试。".into());
            }
        }
        self.rich_format = if self.qt_chat.is_some() {
            Some(phrase_copy::RichFormat::DingTalk)
        } else if self.wecom && target.is_some_and(|t| !t.fixture) {
            Some(phrase_copy::RichFormat::WeCom)
        } else {
            None
        };
        self.source = source;
        if self.chat {
            self.chat_title = Some(self.window_title());
            let start = unsafe { windows::Win32::System::SystemInformation::GetTickCount() };
            *native.session_watch.lock().unwrap() = Some((operation, self.target.hwnd, start));
        }
        if unsafe { GetForegroundWindow() } == hwnd(self.target.hwnd) {
            self.target_handed_off = true;
            self.watch_focus();
        }
        Ok(())
    }
    pub(crate) fn bind_click(&mut self, clipboard: u32) -> Result<()> {
        if !self.target_handed_off || !self.chat || self.initial_seq != clipboard {
            return Err("点击后的目标或剪贴板已变化。".into());
        }
        self.ensure_target()
    }
    fn watch_focus(&self) {
        if let Some((native, operation)) = &self.watch {
            let start = unsafe { windows::Win32::System::SystemInformation::GetTickCount() };
            *native.delivery_focus.lock().unwrap() = Some(super::DeliveryFocus {
                operation: *operation,
                start,
                target: self.target.clone(),
                file_paste: None,
            });
        }
    }
    pub(crate) fn needs_chat_activation(&self) -> bool {
        self.chat && !self.target_handed_off
    }

    /// 填写窗只负责交出前台。目标始终来自本次吸附或触发时锁定的会话，
    /// 不能先回到闪语再按最近前台重新选一次。原有输入、会话与剪贴板监听全程有效。
    pub(crate) async fn resume_from_form(
        &mut self,
        app: &tauri::AppHandle,
        form: i64,
    ) -> Result<()> {
        self.check_pending_activation()?;
        let target = self.target.clone();
        let cancelled = self.cancelled.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        let deadline = Instant::now() + Duration::from_millis(500);
        app.run_on_main_thread(move || unsafe {
            if tx.is_closed() || Instant::now() >= deadline || cancelled.load(Ordering::Acquire) {
                return;
            }
            let window = hwnd(target.hwnd);
            let result = if GetForegroundWindow() != hwnd(form) || pid(window) != target.pid {
                Err("填写窗口或聊天目标已变化，已停止投递。")
            } else {
                // 跨输入队列时按实际前台和输入控件判断交接结果。只请求一次，
                // 系统拒绝激活且原窗口未恢复时，由下方的限时核验停止本次投递。
                let _ = SetForegroundWindow(window);
                Ok(Instant::now())
            };
            let _ = tx.send(result);
        })
        .map_err(|_| "无法请求恢复聊天窗口。")?;
        let start = tokio::time::timeout(Duration::from_millis(500), rx)
            .await
            .ok()
            .and_then(|r| r.ok())
            .ok_or("恢复聊天窗口超时或已取消。")??;
        self.source = Some(form);
        let mut activated = false;
        // 跨线程激活是异步的。填写很快时，原编辑器可能还没处理失活，
        // GetGUIThreadInfo 读到的仍是旧焦点。先让原输入线程处理交接，再核对真实焦点。
        let target = self.target.clone();
        if !tauri::async_runtime::spawn_blocking(move || Self::input_responsive(&target))
            .await
            .unwrap_or(false)
        {
            return Err("原输入区未响应，已停止投递。请核对输入框后重新选择。".into());
        }
        while !self.activation_ready(start, &mut activated, Duration::from_millis(500))? {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // 自绘输入区恢复焦点后可能稍晚才重建系统光标。透传双键必须等原光标可核验，
        // 否则后续范围检查会把瞬时缺失永久标成候选失效。等待期间不写剪贴板。
        while self
            .trigger_input
            .as_ref()
            .is_some_and(|input| !input.caret_restored())
        {
            self.ensure_target()?;
            if start.elapsed() >= Duration::from_millis(500) {
                return Err("无法恢复原输入光标，请点击聊天输入框后重试。".into());
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.target_handed_off = true;
        self.ensure_target()
    }
    /// 从拥有前台窗口的界面线程请求切换；不跨线程附接输入队列或设置旧控件焦点。
    pub(crate) fn activate_chat(&mut self) -> Result<()> {
        self.check_preparation()?;
        let window = hwnd(self.target.hwnd);
        let foreground = unsafe { GetForegroundWindow() };
        if foreground == window {
            return self.ensure_target();
        }
        if self.source != Some(foreground.0 as i64)
            || !unsafe { SetForegroundWindow(window) }.as_bool()
        {
            return Err("无法恢复目标焦点，请重新聚焦输入区。".into());
        }
        self.activation = Some(Instant::now());
        Ok(())
    }
    pub(crate) fn set_progress(&mut self, progress: crate::delivery_feedback::Progress) {
        self.progress = Some(progress);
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
        if self.target_handed_off {
            return Err("搜索窗口已失焦，请重新呼出。".into());
        }
        if self.chat {
            self.source = self.preparation_window;
            self.activate_chat()?;
        }
        self.prepare()?;
        self.target_handed_off = true;
        Ok(())
    }
    /// 素材等待期间允许闪语保有焦点，但切到其他目标、新复制或停止后不能恢复旧窗口继续发送。
    pub(crate) fn check_preparation(&self) -> Result<()> {
        // 打开表单时，Windows 可能先清空前台，再交给 WebView。只在本次填写窗
        // 存活时容许该过渡，提交仍由 resume_from_form 核对真正的前台和原控件。
        self.valid()?;
        let foreground = unsafe { GetForegroundWindow() };
        if self.watch.as_ref().is_some_and(|(native, _)| {
            let form = native.variable_window.load(Ordering::Acquire);
            form != 0 && (foreground.0.is_null() || foreground == hwnd(form))
        }) {
            self.check_clipboard()?;
            let focus = self.input_focus()?;
            if self.cancelled.load(Ordering::Acquire)
                || (!focus.0.is_null() && focus != hwnd(self.target.focus))
            {
                return Err("填写期间原输入位置已变化，请重新触发话术。".into());
            }
            return Ok(());
        }
        if self.target_handed_off {
            self.ensure_focus_at(foreground)?;
            return self.check_clipboard();
        }
        if self.cancelled.load(Ordering::Acquire) {
            return Err("操作已停止，未投递的话术不会自动发送。".into());
        }
        self.check_clipboard()?;
        unsafe {
            // 浮窗等待素材时仍须占据前台；用户手动切回企微不能冒充发送流程主动恢复焦点。
            if self
                .preparation_window
                .is_some_and(|window| foreground != hwnd(window))
            {
                return Err("搜索窗口已失焦，本次投递已停止，请重新呼出。".into());
            }
            if self.chat
                && self.preparation_window.is_none()
                && self.source != Some(foreground.0 as i64)
            {
                return Err("发送来源已失焦，本次投递已停止。".into());
            }
            if self.preparation_window.is_some() || self.chat {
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
                    return Err("聊天输入位置已变化，本次投递已停止。".into());
                }
            }
            if pid(foreground) != std::process::id()
                && super::platform::capture_focused().as_ref() != Some(&self.target)
            {
                return Err("目标窗口或输入位置已变化，操作已停止，请重新触发。".into());
            }
        }
        Ok(())
    }
    /// 主聊天窗口可在同一控件上更换会话。长等待后，即使标题相同也不能当成原会话。
    pub(crate) fn check_after_wait(&self, downloaded: bool, elapsed: Duration) -> Result<()> {
        if needs_session_check(self.chat, downloaded, elapsed) {
            let class = unsafe { super::dock_target::window_class(hwnd(self.target.hwnd)) };
            if !session_observable(
                class.as_deref(),
                self.qt_chat.is_some(),
                super::observes_focus_changes(),
            ) {
                return Err(if downloaded {
                    "素材已就绪，但无法确认仍在原会话。请核对聊天窗口后重新选择话术。"
                } else {
                    "等待后无法确认仍在原会话，请核对目标并重新选择未执行内容。"
                }
                .into());
            }
        }
        Ok(())
    }
    fn window_title(&self) -> Vec<u16> {
        let mut title = vec![0; 512];
        let len = unsafe { GetWindowTextW(hwnd(self.target.hwnd), &mut title) };
        title.truncate(len as usize);
        title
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
            if self
                .chat_title
                .as_ref()
                .is_some_and(|title| *title != self.window_title())
            {
                return Err("会话已切换，已停止投递。".into());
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
            return Err("剪贴板已更新，已停止投递。".into());
        }
        Ok(())
    }
    /// 短间隔结束时，输入线程可能仍阻塞在上一组 Ctrl+V 的处理里。仅用空消息
    /// 等它恢复响应，不读取草稿、不补发按键，也不把响应当成目标已经接收的证明。
    fn input_responsive(target: &TargetContext) -> bool {
        let focus = hwnd(target.focus);
        unsafe {
            pid(focus) == target.pid
                && SendMessageTimeoutW(
                    focus,
                    WM_NULL,
                    WPARAM(0),
                    LPARAM(0),
                    SMTO_ABORTIFHUNG | SMTO_BLOCK,
                    200,
                    None,
                )
                .0 != 0
        }
    }
    /// 自绘输入区不暴露文字范围：只复制已选中的触发斜杠核验，不读取整段草稿。
    /// 这是本次投递主动发起的复制，只有原目标持有的新序号可被认领；其他复制仍停止投递。
    fn verify_trigger_selection(&mut self, expected: &[u16], formats: &Formats) -> Result<()> {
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
            return self.write_formats(formats);
        }
        Err("目标没有提供选中的触发斜杠，草稿已保留。请重新呼出，或改用 F 键／组合快捷键。".into())
    }
    /// 在首个系统输入前完整预检。图文按组准备本地副本，单图仍复用系统位图。
    pub(crate) fn prepare_assets(
        &mut self,
        segments: &mut [Segment],
        mode: Mode,
        app: &tauri::AppHandle,
    ) -> Result<()> {
        self.insert_mode = mode == Mode::Insert;
        self.grouped_insert = false;
        if mode == Mode::Insert {
            if self.rich_format == Some(phrase_copy::RichFormat::WeCom)
                && phrase_copy::needs_grouped_wecom_insert(segments)
            {
                self.grouped_insert = true;
            } else {
                let mut phrase = phrase_copy::prepare_insert_formats(
                    segments,
                    self.rich_format,
                    &crate::clipboard_dir(app)?,
                    &self.cancelled,
                    self.progress.as_ref(),
                    || self.check_preparation(),
                )?;
                // 标记只供变量填写排除上次插入的正文，交给接收端的标准格式与目标适配一致。
                let marker = delivery_format();
                if phrase.formats.iter().any(|(format, _)| *format == 13)
                    && !phrase.formats.iter().any(|(format, _)| *format == marker)
                {
                    phrase.formats.push((marker, vec![1]));
                }
                self.insert = Some(phrase);
                return Ok(());
            }
        }
        let total = segments
            .iter()
            .flat_map(|s| &s.blocks)
            .filter(|b| matches!(b, Block::Image { .. }))
            .count();
        let mut count = 0;
        let mut remaining = IMAGE_BUDGET;
        for (index, block) in segments
            .iter_mut()
            .flat_map(|segment| &mut segment.blocks)
            .enumerate()
        {
            match block {
                Block::Text { text } => {
                    if text.contains('\0') {
                        return Err("话术含无法粘贴的空字符，已停止投递。".into());
                    }
                    continue;
                }
                Block::File { path, name } => {
                    // 文件列表按路径取名。只改动本次投递快照，避免共享和成员附件带出缓存编号。
                    *path = phrase_copy::attachment(
                        path,
                        name,
                        &mut self.send_files,
                        &crate::clipboard_dir(app)?,
                        index,
                    )?;
                }
                Block::Image { .. } => continue,
            }
            self.check_preparation()?;
        }
        let rich = self.rich_paste();
        let merged = if self.grouped_insert {
            Some(crate::delivery::merged_insert_blocks(segments))
        } else {
            None
        };
        let groups: Vec<&[Block]> = match &merged {
            Some(blocks) => crate::delivery::paste_groups(blocks, rich).collect(),
            None => segments
                .iter()
                .flat_map(|s| crate::delivery::paste_groups(&s.blocks, rich))
                .collect(),
        };
        for group in groups {
            let mixed = crate::delivery::mixed_images(group);
            for block in group {
                let Block::Image { path, .. } = block else {
                    continue;
                };
                count += 1;
                if let Some(progress) = &self.progress {
                    progress.stage(Phase::Image, count, total);
                }
                if mixed {
                    if !self.rich_images.contains_key(path) {
                        let image = phrase_copy::local_image(
                            path,
                            &mut self.send_files,
                            &crate::clipboard_dir(app)?,
                            count,
                            &mut remaining,
                        )?;
                        self.rich_images.insert(path.clone(), image);
                    }
                } else if !self.images.contains_key(path) {
                    let formats = Self::image_formats(path, &mut remaining, &self.cancelled)?;
                    self.images.insert(path.clone(), Arc::new(formats));
                }
                self.check_preparation()?;
            }
        }
        Ok(())
    }
    fn readable_file(path: &str) -> Result<std::fs::File> {
        if !Path::new(path).is_file() {
            return Err("附件已失效，请重新关联。".into());
        }
        std::fs::File::open(path).map_err(|_| "无法读取附件，请检查文件及访问权限。".to_owned())
    }
    fn read_image(path: &str) -> Result<Vec<u8>> {
        use std::io::Read;
        let mut bytes = Vec::new();
        Self::readable_file(path)?
            .take(IMAGE_BUDGET as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "无法读取图片。")?;
        if bytes.len() > IMAGE_BUDGET {
            return Err("图片过大，请压缩后再发送。".into());
        }
        Ok(bytes)
    }
    fn image_formats(path: &str, remaining: &mut usize, cancelled: &AtomicBool) -> Result<Formats> {
        let decoded = crate::backup::decode_image(&Self::read_image(path)?)?;
        Self::bitmap_formats(decoded, remaining, cancelled)
    }
    fn reserve_image(decoded: &image::DynamicImage, remaining: &mut usize) -> Result<()> {
        let size = decoded.width() as usize * decoded.height() as usize * 4;
        *remaining = remaining
            .checked_sub(size * 2 + size_of::<BITMAPV5HEADER>() + size_of::<BITMAPINFOHEADER>())
            .ok_or("话术图片展开后超过 128 MiB，请压缩或分开发送。")?;
        Ok(())
    }
    fn bitmap_formats(
        decoded: image::DynamicImage,
        remaining: &mut usize,
        cancelled: &AtomicBool,
    ) -> Result<Formats> {
        Self::reserve_image(&decoded, remaining)?;
        let image = decoded.into_rgba8();
        let (width, height) = image.dimensions();
        let size = image.len();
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
        v5.reserve_exact(size);
        dib.reserve_exact(size);
        for (i, p) in image.pixels().enumerate() {
            if i.is_multiple_of(65536) && cancelled.load(Ordering::Acquire) {
                return Err("已停止准备图片。".into());
            }
            v5.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
            if p[3] == 255 {
                dib.extend_from_slice(&[p[2], p[1], p[0], 255]);
                continue;
            }
            let mix = |c: u8| ((c as u16 * p[3] as u16 + 255 * (255 - p[3]) as u16) / 255) as u8;
            dib.extend_from_slice(&[mix(p[2]), mix(p[1]), mix(p[0]), 255]);
        }
        Ok(vec![(17, v5), (8, dib)])
    }
    // CloseClipboard 异步唤醒历史记录等监听者。立即探锁会抢在它们之前成功，
    // 随后的 Ctrl+V 反而会遇到占用。先让监听者开始读取，再仅等待实际占用的锁。
    fn await_clipboard_reader(&mut self) -> Result<()> {
        let mut waiting = WaitFeedback::new(self.progress.clone());
        std::thread::sleep(Duration::from_millis(10));
        ClipboardLock::open_for_delivery(
            hwnd(self.owner),
            || self.ensure_target(),
            || waiting.begin(),
        )
        .map(drop)
    }
    fn paste_formats(&mut self, blocks: &[Block]) -> Result<Arc<Formats>> {
        self.last_text = None;
        self.last_media = false;
        if let Some(kind) = self
            .rich_format
            .filter(|_| crate::delivery::mixed_images(blocks))
        {
            self.last_media = true;
            let plain: String = blocks
                .iter()
                .filter_map(|block| match block {
                    Block::Text { text } if !text.is_empty() => Some(text.replace("\r\n", "\n")),
                    _ => None,
                })
                .collect();
            if !plain.is_empty() {
                self.last_text = Some(plain);
            }
            return phrase_copy::rich_formats(kind, blocks, &self.rich_images).map(Arc::new);
        }
        match &blocks[0] {
            Block::Text { .. } => {
                let mut merged = String::new();
                for block in blocks {
                    let Block::Text { text } = block else {
                        return Err("文字话术格式异常。".into());
                    };
                    merged.push_str(text);
                }
                let bytes = text_bytes(&merged);
                self.last_text = Some(merged.replace("\r\n", "\n"));
                Ok(Arc::new(vec![(13, bytes), (delivery_format(), vec![1])]))
            }
            Block::File { .. } => {
                self.last_media = true;
                let mut paths = Vec::with_capacity(blocks.len());
                for block in blocks {
                    if matches!(block, Block::Text { text } if text.is_empty()) {
                        continue;
                    }
                    let Block::File { path, .. } = block else {
                        return Err("附件列表格式异常。".into());
                    };
                    Self::readable_file(path)?;
                    paths.push(path.clone());
                }
                Ok(Arc::new(vec![(15, file_bytes(&paths)?)]))
            }
            Block::Image { path, .. } => {
                self.last_media = true;
                self.images
                    .get(path)
                    .cloned()
                    .ok_or_else(|| "图片尚未准备好。".into())
            }
        }
    }
    fn write_formats(&mut self, formats: &Formats) -> Result<()> {
        self.last_formats = describe_formats(formats);
        let payload = ClipboardPayload::new(formats)?;
        // 反馈对象先于剪贴板锁创建，提前返回时也先释放锁，再通知界面等待结束。
        let mut waiting = WaitFeedback::new(self.progress.clone());
        let lock = ClipboardLock::open_for_delivery(
            hwnd(self.owner),
            || self.ensure_target(),
            || waiting.begin(),
        )?;
        payload.publish(&lock)?;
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
        Ok(())
    }
}

struct WaitFeedback {
    callback: Option<crate::delivery_feedback::Progress>,
    started: bool,
}
impl WaitFeedback {
    fn new(callback: Option<crate::delivery_feedback::Progress>) -> Self {
        Self {
            callback,
            started: false,
        }
    }
    fn begin(&mut self) {
        if let Some(callback) = &self.callback {
            self.started = true;
            callback.clipboard(true);
        }
    }
}
impl Drop for WaitFeedback {
    fn drop(&mut self) {
        if self.started {
            if let Some(callback) = &self.callback {
                callback.clipboard(false);
            }
        }
    }
}
impl Drop for WindowsDriver {
    fn drop(&mut self) {
        if let Some((native, operation)) = &self.watch {
            let mut session = native.session_watch.lock().unwrap();
            if session.as_ref().is_some_and(|(id, _, _)| id == operation) {
                *session = None;
            }
            drop(session);
            let mut watch = native.delivery_focus.lock().unwrap();
            if watch.as_ref().is_some_and(|w| w.operation == *operation) {
                *watch = None;
            }
        }
    }
}
impl DeliveryDriver for WindowsDriver {
    fn segment(&self, current: usize, total: usize) {
        if let Some(progress) = &self.progress {
            progress.stage(Phase::Segment, current, total);
        }
    }
    fn interval(&self, completed: usize, total: usize) {
        if let Some(progress) = &self.progress {
            progress.stage(Phase::Interval, completed, total);
        }
    }
    fn prepare(&mut self) -> Result<()> {
        self.prepare_focus()?;
        // 插入只还给原输入位置，不能为粘贴另点一个输入框或改选编辑器。
        if self.wecom {
            let editor = super::wecom::Editor::prepare(
                self.editor.take(),
                self.insert_mode,
                self.trigger_input.is_some(),
                |activate| {
                    wait_modifiers(|| self.ensure_target())?;
                    let window = hwnd(self.target.hwnd);
                    let mut diagnostic = super::wecom::Diagnostic::default();
                    let editor = unsafe {
                        super::wecom::Editor::locate(
                            window,
                            hwnd(self.target.focus),
                            self.target.pid,
                            activate,
                            &mut diagnostic,
                            || self.ensure_target(),
                        )
                    };
                    self.wecom_diagnostic = diagnostic;
                    editor
                },
            )?;
            self.editor = Some(editor);
            self.ensure_target()?;
        }
        if let Some(chat) = &self.qt_chat {
            let activate_editor = !self.insert_mode && self.trigger_input.is_none();
            unsafe { chat.check(&self.target, activate_editor)? };
            self.ensure_target()?;
        }
        Ok(())
    }
    fn ensure_target(&mut self) -> Result<()> {
        if let Some(dialog) = self.returning_from_dialog.take() {
            self.resume_after_dialog(hwnd(dialog))?;
        }
        self.ensure_focus()?;
        self.check_clipboard()
    }
    fn insert(&mut self, submitted: &mut bool) -> Result<()> {
        let phrase = self.insert.take().ok_or("待插入的话术尚未准备好。")?;
        let result = self.paste_formats_once(&phrase.formats, submitted, false);
        // 写入后即使焦点改变或输入法恢复失败，用户也可能继续手动粘贴。
        if self.owned_seq.is_some() {
            phrase_copy::keep_files(phrase.staging);
        }
        result
    }
    fn grouped_insert(&self) -> bool {
        self.grouped_insert
    }
    fn finish_insert(&mut self) -> Result<()> {
        std::thread::sleep(Duration::from_millis(120));
        if !Self::input_responsive(&self.target) {
            return Err("目标输入区仍未响应，请先核对已提交的插入内容。".into());
        }
        Ok(())
    }
    fn files_in_dialog(&self) -> bool {
        self.qt_chat.is_some()
    }
    fn rich_paste(&self) -> bool {
        self.rich_format.is_some()
    }
    fn paste(&mut self, blocks: &[Block], submitted: &mut bool) -> Result<()> {
        let formats = self.paste_formats(blocks)?;
        let files = matches!(blocks[0], Block::File { .. });
        let previous = self.owned_seq;
        let result = self.paste_formats_once(&formats, submitted, files && self.files_in_dialog());
        if (files || crate::delivery::mixed_images(blocks)) && self.owned_seq != previous {
            phrase_copy::keep_files(self.send_files.take());
        }
        result
    }
    fn confirm_files(&mut self, submitted: &mut bool) -> Result<()> {
        let chat = self.qt_chat.as_ref().ok_or("未找到钉钉会话。")?;
        let (native, _) = self.watch.as_ref().ok_or("无法核对钉钉窗口。")?;
        self.returning_from_dialog = Some(unsafe {
            chat.confirm_files(native, &self.target, submitted, || {
                self.check_pending_activation()
            })?
        });
        Ok(())
    }
    fn send_key(&mut self, ctrl: bool, submitted: &mut bool) -> Result<()> {
        let result = modified_keys(VK_RETURN, ctrl.then_some(VK_CONTROL), 1, submitted, || {
            if let Some(chat) = &self.qt_chat {
                unsafe { chat.check(&self.target, false)? };
            }
            self.ensure_target()
        });
        self.wecom_diagnostic.send |= *submitted;
        result
    }
    fn pause(&mut self, millis: u64, _cancel: &AtomicBool) -> Result<()> {
        let end = Instant::now() + Duration::from_millis(millis);
        while Instant::now() < end {
            // ensure_target 同时检查取消标志；实际焦点变化要优先于笼统的取消提示。
            self.ensure_target()?;
            std::thread::sleep(
                Duration::from_millis(20).min(end.saturating_duration_since(Instant::now())),
            );
        }
        if millis < 240 && !Self::input_responsive(&self.target) {
            return Err("目标输入区仍未响应，已停止后续分段。请核对输入框和已发送内容。".into());
        }
        self.check_after_wait(false, Duration::from_millis(millis))
    }
    fn clear_sent_clipboard(&mut self) {
        let Some(sequence) = self.owned_seq else {
            return;
        };
        // Ctrl+V 和发送键都已入队。此时保留一小段读取时间，只约束清理和下一次改写，
        // 不在两个按键之间等待，也不使用目标光标、正文或界面渲染来判断接收结果。
        let millis = if self.last_media || self.last_text.is_none() {
            350
        } else if self.chat {
            120
        } else {
            240
        };
        std::thread::sleep(Duration::from_millis(millis));
        if millis < 240 && !Self::input_responsive(&self.target) {
            // 操作已提交，但后续排队点击不能再认领这次写入并覆盖它。
            self.owned_seq = None;
            log::warn!("发送已提交，目标输入区仍未响应，已保留剪贴板。");
            return;
        }
        let owner = hwnd(self.owner);
        // 已完成各块的读取等待和发送键提交。在投递锁内短暂等待剪贴板，
        // 拿到系统锁后再查序号与所有者，避免清掉等待期间用户的新复制。
        let Ok(_lock) = ClipboardLock::open(owner) else {
            log::warn!("发送已提交，剪贴板仍被占用，已跳过清理。");
            return;
        };
        unsafe {
            if GetClipboardSequenceNumber() != sequence || GetClipboardOwner().ok() != Some(owner) {
                return;
            }
            if let Err(error) = EmptyClipboard() {
                log::warn!("发送已提交，清理剪贴板失败：{error}");
                return;
            }
            self.owned_seq = Some(clipboard_sequence());
            if let Some(text) = self.last_text.take() {
                watch_sent_text(self.owner, clipboard_sequence(), text);
            }
        }
    }
    fn failure_context(&self) -> String {
        if self.wecom {
            self.wecom_diagnostic.log(
                hwnd(self.target.hwnd),
                self.target.pid,
                self.input_focus().ok() == Some(hwnd(self.target.focus)),
            );
        }
        self.diagnostic_context()
    }
    fn input_change(&self) -> Option<&'static str> {
        self.trigger_progress
    }
}
impl WindowsDriver {
    // 顶层窗口先成为前台，输入控件随后恢复。仅允许本次激活期间的空焦点，
    // 若出现其他控件或窗口，立即中止，避免把话术粘贴到搜索框或其他会话。
    fn activation_ready(
        &self,
        start: Instant,
        activated: &mut bool,
        timeout: Duration,
    ) -> Result<bool> {
        let foreground = unsafe { GetForegroundWindow() };
        self.check_pending_activation()?;
        if foreground == hwnd(self.target.hwnd) {
            *activated = true;
            let focus = self.input_focus()?;
            if focus == hwnd(self.target.focus) {
                self.watch_focus();
                return Ok(true);
            }
            if !focus.0.is_null() {
                return Err("输入位置已变化，请重新点击聊天输入框。".into());
            }
        } else if *activated
            || (!foreground.0.is_null() && self.source != Some(foreground.0 as i64))
        {
            return Err("目标焦点已变化，操作已停止，已执行内容不会重发。".into());
        }
        if start.elapsed() >= timeout {
            return Err("无法恢复输入焦点，请重新点击聊天输入框。".into());
        }
        Ok(false)
    }

    fn prepare_focus(&mut self) -> Result<()> {
        if self.target_handed_off {
            return self.ensure_target();
        }
        if let Some(start) = self.activation.take() {
            let mut activated = false;
            while !self.activation_ready(start, &mut activated, Duration::from_millis(300))? {
                std::thread::sleep(Duration::from_millis(10));
            }
            return self.ensure_target();
        }
        self.check_preparation()?;
        if self.chat || unsafe { GetForegroundWindow() } == hwnd(self.target.hwnd) {
            return self.ensure_target();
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
        self.watch_focus();
        self.ensure_target()
    }
    fn check_wecom_editor(&self, first: bool) -> Result<()> {
        if !self.wecom {
            return Ok(());
        }
        let editor = self
            .editor
            .as_ref()
            .ok_or("无法核对企微消息输入框，已停止投递。")?;
        unsafe {
            editor.check_before_input(
                hwnd(self.target.hwnd),
                hwnd(self.target.focus),
                self.target.pid,
                first,
            )
        }
    }
    fn paste_formats_once(
        &mut self,
        formats: &Formats,
        submitted: &mut bool,
        file_dialog: bool,
    ) -> Result<()> {
        let first = self.owned_seq.is_none();
        wait_modifiers(|| self.ensure_target())?;
        if let Some(input) = &self.trigger_input {
            input.check_search_range()?;
        }
        self.write_formats(formats)?;
        let mut ime = None;
        let focus = hwnd(self.target.focus);
        let pasted = (|| -> Result<()> {
            self.ensure_target()?;
            if let Some(input) = self.trigger_input.take() {
                // 首组写剪贴板可能已等待数秒。清理触发字符前和提交 Ctrl+V 前分别核对原编辑器。
                self.check_wecom_editor(true)?;
                let mut progress = None;
                let result = input.remove(&mut progress, &mut ime, self.chat, |selected| {
                    if let Some(expected) = selected {
                        self.verify_trigger_selection(expected, formats)
                    } else {
                        self.ensure_target()
                    }
                });
                self.trigger_progress = progress;
                result?;
            }
            if self.chat {
                self.await_clipboard_reader()?;
            }
            modified_keys(VK_V, Some(VK_CONTROL), 1, submitted, || {
                self.ensure_target()?;
                if let Some(chat) = &self.qt_chat {
                    unsafe { chat.check(&self.target, false)? };
                } else if first
                    && self.ding_talk
                    && unsafe { super::dock_target::window_class(focus) }.as_deref()
                        == Some("DingChatWnd")
                {
                    unsafe { super::draft::check_ding_caret(focus)? };
                } else {
                    self.check_wecom_editor(first)?;
                }
                self.ensure_target()?;
                if file_dialog {
                    self.set_file_paste(Some(super::ding_talk::FilePaste::new()))?;
                }
                Ok(())
            })
        })();
        self.wecom_diagnostic.paste |= *submitted;
        if pasted.is_ok() && self.trigger_progress.is_some() {
            self.trigger_progress = Some("本次快捷键清理与粘贴已提交");
        }
        if let Some(session) = ime {
            if let Err(restore) = session.restore(|| self.ensure_target()) {
                return Err(match pasted {
                    Err(error) => format!("{error}；{restore}"),
                    Ok(()) => restore,
                });
            }
        }
        pasted
    }
    fn set_file_paste(&self, paste: Option<super::ding_talk::FilePaste>) -> Result<()> {
        let (native, operation) = self.watch.as_ref().ok_or("无法核对钉钉窗口。")?;
        let mut watch = native.delivery_focus.lock().unwrap();
        let current = watch
            .as_mut()
            .filter(|w| w.operation == *operation)
            .ok_or("钉钉投递已中断。")?;
        current.file_paste = paste;
        Ok(())
    }
    // 只有还有后续操作才需要交还焦点。末组附件调用按钮后即结束，不读取会话结果。
    fn resume_after_dialog(&self, dialog: HWND) -> Result<()> {
        let until = Instant::now() + Duration::from_millis(800);
        while Instant::now() < until {
            self.check_pending_activation()?;
            let foreground = unsafe { GetForegroundWindow() };
            if foreground == hwnd(self.target.hwnd) {
                if self.input_focus()? == hwnd(self.target.focus) {
                    self.set_file_paste(None)?;
                    return Ok(());
                }
            } else if foreground != dialog && !foreground.0.is_null() {
                return Err("钉钉文件确认后目标焦点已变化，已停止投递。".into());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err("钉钉文件确认后未回到原输入框，请检查会话。".into())
    }
    fn check_pending_activation(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("操作已取消，已执行的内容不会重发。".into());
        }
        self.valid()?;
        self.check_clipboard()
    }

    fn ensure_focus(&self) -> Result<()> {
        self.valid()?;
        self.ensure_focus_at(unsafe { GetForegroundWindow() })
    }
    fn ensure_focus_at(&self, foreground: HWND) -> Result<()> {
        if foreground != hwnd(self.target.hwnd) {
            return Err("目标焦点已变化，操作已停止，已执行内容不会重发。".into());
        }
        self.ensure_input_focus()?;
        if self.cancelled.load(Ordering::Acquire) {
            return Err("操作已取消或检测到输入接管，已执行的内容不会重发。".into());
        }
        Ok(())
    }

    fn ensure_input_focus(&self) -> Result<()> {
        let start = Instant::now();
        loop {
            let focus = self.input_focus()?;
            if focus == hwnd(self.target.focus) {
                return Ok(());
            }
            if !self.wecom || !focus.0.is_null() || start.elapsed() >= Duration::from_millis(60) {
                return Err("目标输入焦点已变化，操作已停止。".into());
            }
            std::thread::sleep(Duration::from_millis(10));
            self.valid()?;
            if self.cancelled.load(Ordering::Acquire)
                || unsafe { GetForegroundWindow() } != hwnd(self.target.hwnd)
            {
                return Err("目标焦点已变化，操作已停止。".into());
            }
        }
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
fn describe_formats(formats: &Formats) -> String {
    let html = unsafe { RegisterClipboardFormatW(windows::core::w!("HTML Format")) };
    let json = unsafe { RegisterClipboardFormatW(windows::core::w!("json")) };
    let marker = delivery_format();
    let labels: Vec<&'static str> = formats
        .iter()
        .map(|(format, _)| match *format {
            13 => "text",
            15 => "hdrop",
            17 => "dibv5",
            8 => "dib",
            f if f != 0 && f == html => "html",
            f if f != 0 && f == json => "json",
            f if f != 0 && f == marker => "marker",
            _ => "other",
        })
        .collect();
    labels.join("+")
}

pub(super) fn slash_selection_matches(actual: &[u16], expected: &[u16]) -> bool {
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
    modified_keys(
        key,
        ctrl.then_some(VK_CONTROL),
        count,
        &mut false,
        &mut check,
    )
}
pub(super) fn select_characters(
    key: VIRTUAL_KEY,
    count: usize,
    check: impl FnMut() -> Result<()>,
) -> Result<()> {
    modified_keys(key, Some(VK_SHIFT), count, &mut false, check)
}
fn wait_modifiers(mut check: impl FnMut() -> Result<()>) -> Result<()> {
    unsafe {
        let until = Instant::now() + Duration::from_millis(1500);
        while [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN]
            .iter()
            .any(|k| GetAsyncKeyState(k.0 as i32) < 0)
        {
            check()?;
            if Instant::now() > until {
                return Err("请松开 Ctrl、Alt、Shift 或 Win 键后重试。".into());
            }
            std::thread::sleep(Duration::from_millis(8));
        }
    }
    Ok(())
}
fn modified_keys(
    key: VIRTUAL_KEY,
    modifier: Option<VIRTUAL_KEY>,
    count: usize,
    submitted: &mut bool,
    mut check: impl FnMut() -> Result<()>,
) -> Result<()> {
    wait_modifiers(&mut check)?;
    unsafe {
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
        let sent = SendInput(&inputs, size_of::<INPUT>() as i32);
        // 修饰键可能单独进入队列。只有业务键按下已提交，才需要用户核对结果。
        *submitted = sent > u32::from(modifier.is_some());
        if sent != inputs.len() as u32 {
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
    fn session_protection_covers_fast_downloads_and_legacy_long_intervals() {
        for ms in [100, 500, 1000, 1999] {
            assert!(!needs_session_check(true, false, Duration::from_millis(ms)));
        }
        assert!(needs_session_check(
            true,
            false,
            Duration::from_millis(2000)
        ));
        assert!(needs_session_check(true, true, Duration::ZERO));
        assert!(!needs_session_check(false, true, Duration::from_secs(10)));
        let separate = Some("WwStandaloneConversationWnd");
        assert!(session_observable(separate, false, true));
        assert!(!session_observable(separate, false, false));
        assert!(!session_observable(None, false, true));
        assert!(!session_observable(Some("WeWorkWindow"), false, true));
        assert!(!session_observable(
            Some("StandardFrame_DingTalk"),
            false,
            true
        ));
        assert!(!session_observable(Some("Qt"), true, true));
    }

    #[test]
    fn copy_expires_and_duplicate_notifications_do_not_reset_it() {
        let now = Instant::now();
        let mut change = ClipboardChange {
            sequence: 1,
            copied: None,
        };
        change.update(1, Some(now));
        assert!(!change.fresh(1, now));
        change.update(2, Some(now));
        assert!(change.fresh(2, now + Duration::from_secs(59)));
        assert!(!change.fresh(2, now + Duration::from_secs(60)));
        change.consume(2);
        change.update(2, Some(now));
        assert!(!change.fresh(2, now));
        change.update(3, Some(now));
        change.consume(2);
        assert!(change.fresh(3, now));
        change.update(4, None);
        assert!(!change.fresh(4, now));
    }

    #[test]
    fn image_preflight_enforces_combined_dib_budget_and_cancellation() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/icons/icon.png");
        let mut budget = IMAGE_BUDGET;
        let stop = AtomicBool::new(false);
        let formats = WindowsDriver::image_formats(path, &mut budget, &stop).unwrap();
        let used = formats.iter().map(|(_, data)| data.len()).sum::<usize>();
        assert_eq!(IMAGE_BUDGET - budget, used);
        assert_eq!(
            formats
                .iter()
                .map(|(format, _)| *format)
                .collect::<Vec<_>>(),
            [17, 8]
        );
        budget = used - 1;
        assert!(WindowsDriver::image_formats(path, &mut budget, &stop).is_err());
        budget = IMAGE_BUDGET;
        stop.store(true, Ordering::Release);
        assert!(WindowsDriver::image_formats(path, &mut budget, &stop).is_err());
    }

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
