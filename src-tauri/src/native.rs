use crate::model::{Library, Phrase, Result, Settings};
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex, OnceLock, RwLock,
};
use tauri::{AppHandle, Emitter, Manager};

#[path = "native/shortcuts.rs"]
mod shortcuts;
pub use shortcuts::{parse_shortcut, Shortcut};
#[path = "native/candidates.rs"]
mod candidates;
pub use candidates::CandidatePayload;
#[path = "native/trigger_input.rs"]
mod trigger_input;
pub(crate) use trigger_input::TriggerInput;
#[cfg(windows)]
#[path = "native/ding_talk.rs"]
mod ding_talk;
#[cfg(windows)]
pub(crate) use ding_talk::{qt_class, SearchCaret};
#[cfg(windows)]
#[path = "native/dock_target.rs"]
pub(crate) mod dock_target;
#[cfg(windows)]
#[path = "native/docking.rs"]
mod docking;
#[cfg(windows)]
#[path = "native/draft.rs"]
mod draft;
#[cfg(windows)]
#[path = "native/edge_hide.rs"]
mod edge_hide;
#[cfg(windows)]
#[path = "native/edge_strip.rs"]
mod edge_strip;
#[cfg(windows)]
#[path = "native/minimized_float.rs"]
mod minimized_float;
#[path = "native/popups.rs"]
mod popups;
#[path = "native/preview.rs"]
mod preview;
#[cfg(windows)]
#[path = "native/standalone.rs"]
mod standalone;
#[cfg(windows)]
#[path = "native/wecom.rs"]
mod wecom;
pub use preview::{PreviewAnchor, PreviewPayload};

static EDGE_COLOR: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0x7d6549);

#[tauri::command]
pub(crate) fn set_edge_color(rgb: [u8; 3]) {
    let [r, g, b] = rgb;
    EDGE_COLOR.store(u32::from_le_bytes([r, g, b, 0]), Ordering::Release);
}

pub(crate) fn prepare_common_menu(handle: i64) -> Result<()> {
    unsafe { platform::background_window(platform::hwnd(handle)) }
}
/// 自身回放与发送带独立标记，WebView2 的原生回调也能识别，避免把回放重新当作快捷键。
pub(crate) const INTERNAL_INPUT_MARKER: usize = 0x53594E41;

/// 快捷搜索与正文预览由 DWM 裁剪圆角，主窗口及编辑器沿用直角。
/// Windows 10 本身为直角且不支持该 DWM 属性，忽略其 E_INVALIDARG；其他失败记录中文日志。
#[cfg(windows)]
pub fn apply_window_corners(window: &tauri::Window) {
    use windows::Win32::{
        Foundation::E_INVALIDARG,
        Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUND,
        },
    };
    let handle = match window.hwnd() {
        Ok(handle) => handle,
        Err(error) => {
            log::warn!("无法获取窗口句柄，窗口边角设置未应用：{error}");
            return;
        }
    };
    let preference = match window.label() {
        "phrase-preview" | "quick-search" => DWMWCP_ROUND,
        _ => DWMWCP_DONOTROUND,
    };
    let result = unsafe {
        DwmSetWindowAttribute(
            platform::hwnd(handle.0 as i64),
            DWMWA_WINDOW_CORNER_PREFERENCE,
            std::ptr::from_ref(&preference).cast(),
            std::mem::size_of_val(&preference) as u32,
        )
    };
    if let Err(error) = result {
        if error.code() != E_INVALIDARG {
            log::warn!("无法设置 {} 窗口边角：{error}", window.label());
        }
    }
}

pub fn startup_error(message: &str) {
    log::error!("{message}");
    #[cfg(windows)]
    unsafe {
        use windows::{
            core::PCWSTR,
            Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK},
        };
        let body = platform::wide(message);
        let title = platform::wide("闪语启动失败");
        MessageBoxW(
            None,
            PCWSTR(body.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TargetContext {
    pub hwnd: i64,
    pub focus: i64,
    pub pid: u32,
}

/// 每个常驻投递窗口只保留最后一帧按钮区域。尺寸不符、遮挡或抢锁时按普通点击处理。
#[derive(Default, Deserialize)]
pub(crate) struct DeliveryButtons {
    version: u64,
    width: i32,
    height: i32,
    rects: Vec<[i32; 4]>,
    #[serde(default, rename = "dragIndices")]
    drag_indices: Vec<usize>,
    #[serde(default, rename = "commonIndices")]
    common_indices: Vec<usize>,
}
impl DeliveryButtons {
    fn hit(&self, width: i32, height: i32, x: i32, y: i32) -> Option<usize> {
        if width.abs_diff(self.width) > 1 || height.abs_diff(self.height) > 1 {
            return None;
        }
        self.rects.iter().position(|&[left, top, right, bottom]| {
            left <= x && x < right && top <= y && y < bottom
        })
    }
}
/// 初始模式为自动跟随，随后处理手动启动意图；不能等同于用户主动隐藏。
/// 独立显示由手动启动、托盘或快捷键唤起；重新使用目标后回到跟随，手动隐藏则必须再次唤起。
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
enum DisplayMode {
    #[default]
    Automatic,
    Standalone,
    Hidden,
}
impl DisplayMode {
    fn update(&mut self, dock: bool, available: bool, target_active: bool) -> bool {
        if *self == Self::Hidden {
            return false;
        }
        if dock && target_active {
            *self = Self::Automatic;
        }
        *self == Self::Standalone || (dock && available)
    }
}
/// 焦点记录、全局快捷键和吸附共享一个轻量后台线程；发送另用独立线程，避免分段等待阻塞窗口跟随。
/// 全局鼠标钩子使用独立消息线程，不能等吸附轮询休眠或窗口查询完成后才放行系统鼠标事件。
/// target 只在外部窗口进入闪语时冻结；切到其他软件不会扩大话术快捷键的默认生效范围。
/// 管理窗口可独立开关；不使用单一“最后打开窗口”句柄，避免关掉一个就提前解除暂停。
#[derive(Default)]
pub struct ManagementWindows {
    /// 文件选择可由多个编辑窗口打开，按窗口身份记录，关闭其中一个不能解除其他窗口的暂停。
    pub file_windows: Mutex<std::collections::HashSet<String>>,
    /// 自定义短语菜单需要与系统菜单一样暂停快捷键和贴边收起。
    pub common_menu: std::sync::atomic::AtomicI64,
    pub search_history_confirm: std::sync::atomic::AtomicI64,
    pub quick_search: std::sync::atomic::AtomicI64,
    pub settings: std::sync::atomic::AtomicI64,
    pub teams: std::sync::atomic::AtomicI64,
    pub users: std::sync::atomic::AtomicI64,
    pub company: std::sync::atomic::AtomicI64,
}
impl ManagementWindows {
    /// 设置是独立窗口，不阻止主窗口贴边收起；其他管理窗口保持原有保护。
    pub(crate) fn blocks_edge_hide(&self) -> bool {
        !self.file_windows.lock().unwrap().is_empty()
            || self.common_menu.load(Ordering::Acquire) != 0
            || self.search_history_confirm.load(Ordering::Acquire) != 0
            || self.quick_search.load(Ordering::Acquire) != 0
            || self.teams.load(Ordering::Acquire) != 0
            || self.users.load(Ordering::Acquire) != 0
            || self.company.load(Ordering::Acquire) != 0
    }
    pub(crate) fn is_open(&self) -> bool {
        // 设置可长期打开；其输入安全由前台窗口上下文保证，不暂停其他目标上的快捷键。
        // 其他管理窗口及文件选择仍维持整个操作期间的暂停边界。
        self.blocks_edge_hide()
    }
}

/// 匹配表、候选内容与账号世代一次替换，避免刷新中读取到不同批次。
#[derive(Clone, Default)]
pub struct ShortcutBindings {
    generation: u64,
    keys: Vec<(String, Shortcut)>,
    phrases: Vec<Phrase>,
    member_epoch: Option<u64>,
}
#[cfg(windows)]
struct DeliveryFocus {
    operation: u64,
    start: u32,
    target: TargetContext,
    file_paste: Option<ding_talk::FilePaste>,
}

pub struct NativeState {
    // 仅在本次变量表单存活时允许它接收键鼠输入，其他窗口仍触发投递取消。
    pub variable_window: std::sync::atomic::AtomicI64,
    pub quick_search: Mutex<crate::quick_search::QuickSearchState>,
    pub common_menu: Mutex<crate::common_menu::MenuState>,
    pub search_history_confirm: Mutex<Option<crate::search_history_confirm::Session>>,
    pub target: Mutex<Option<TargetContext>>,
    /// 底栏可预览前台程序，但不得把所有外部程序写成快捷键投递目标。
    target_status: Mutex<String>,
    main_dock_delivery: Mutex<Option<(i64, u32)>>,
    pub(crate) delivery_buttons: [RwLock<DeliveryButtons>; 2],
    pub(crate) session_watch: Mutex<Option<(u64, i64, u32)>>,
    #[cfg(windows)]
    delivery_focus: Mutex<Option<DeliveryFocus>>,
    pub settings: RwLock<Settings>,
    // 拖动期间只影响窗口材质，预览值不能进入持久化设置和同步数据。
    blur_preview: Mutex<Option<u8>>,
    pub(crate) main_frame_ready: AtomicBool,
    // 低级键盘回调只克隆引用，候选正文由同一不可变快照持有。
    pub bindings: RwLock<Arc<ShortcutBindings>>,
    pub candidates: Mutex<candidates::CandidateState>,
    trigger_input: Mutex<Option<TriggerInput>>,
    candidate_check_queued: AtomicBool,
    /// 只由主窗口同步绘制结果；文件槽位为空，隐藏窗口继续沿用最后快照。
    pub sequence_map: RwLock<(Vec<Option<String>>, bool)>,
    /// 当前正在编辑或录入快捷键的客户端窗口。输入框与模态框中不触发话术，避免抢走录入按键。
    pub shortcut_input: std::sync::atomic::AtomicI64,
    pub search_input: std::sync::atomic::AtomicI64,
    /// 设置、用户名与共享话术各自记录句柄，最后一个管理窗口关闭后才恢复业务快捷键。
    pub management_windows: ManagementWindows,
    /// 总高度与向上展开高度必须来自同一次布局，避免跟随线程读到半次更新而移动输入行。
    pub common_geometry: Mutex<(i32, i32)>,
    pub error: Mutex<Option<String>>,
    display_mode: Mutex<DisplayMode>,
    /// 只有主窗口主动最小化才能置位，自动隐藏和贴边收起不创建恢复小条。
    minimized: AtomicBool,
    /// 仅抑制当前一次最小化的小条，重新打开主窗口再最小化时清除。
    float_dismissed: AtomicBool,
    #[cfg(windows)]
    float_window: OnceLock<i64>,
    #[cfg(windows)]
    float_position: Mutex<Option<minimized_float::Position>>,
    pub running: AtomicBool,
    pub window_size: Mutex<crate::window_size::WindowSize>,
    pub busy: Arc<AtomicBool>,
    pub cancelled: Arc<AtomicBool>,
    /// 常驻窗口的句柄在启动时读取。后台不调用 Tauri 的同步句柄查询，
    /// 避免主线程等待设置回执、后台线程等待主线程处理句柄查询而互相阻塞。
    #[cfg(windows)]
    windows: OnceLock<(i64, std::sync::atomic::AtomicI64, i64)>,
    #[cfg(windows)]
    candidate_window: OnceLock<i64>,
    #[cfg(windows)]
    pub preview: Mutex<preview::PreviewState>,
    app: OnceLock<AppHandle>,
    control: Mutex<Option<mpsc::Sender<Control>>>,
}
enum Control {
    Settings(Box<Settings>, mpsc::SyncSender<Result<()>>),
    Show(String),
    Hide,
    Minimize,
    HideFloat,
    MoveSide(bool),
    FinishSearch(u64),
}
impl NativeState {
    /// 只记录首个中断事件的类别。窗口观察携带原操作编号，迟到的事件不能打断下一条。
    #[cfg(windows)]
    fn interrupt_delivery(&self, operation: Option<u64>, reason: &'static str) {
        if let Some(id) = operation {
            if let Some(app) = self.app.get() {
                app.state::<crate::AppState>()
                    .delivery
                    .cancel_from(Some(id), reason);
            }
        } else if !self.cancelled.swap(true, Ordering::AcqRel) {
            log::info!("投递中断来源={reason}");
        }
    }
    pub(crate) fn glass(&self, saved: u8) -> crate::windows_theme::Glass {
        crate::windows_theme::Glass::new(self.blur_preview.lock().unwrap().unwrap_or(saved))
    }

    fn broadcast_glass(&self, app: &AppHandle) {
        let glass = self.glass(self.settings.read().unwrap().main_blur);
        let _ = app.emit("window-glass", glass);
    }

    pub(crate) fn preview_blur(&self, app: &AppHandle, level: Option<u8>) {
        let previous = std::mem::replace(&mut *self.blur_preview.lock().unwrap(), level);
        if previous != level {
            self.repaint_popups();
            self.broadcast_glass(app);
        }
    }

    fn repaint_popups(&self) {
        #[cfg(windows)]
        for handle in [self.float_window.get(), self.candidate_window.get()]
            .into_iter()
            .flatten()
        {
            unsafe {
                let _ = windows::Win32::Graphics::Gdi::InvalidateRect(
                    Some(platform::hwnd(*handle)),
                    None,
                    false,
                );
            }
        }
    }

    pub(crate) fn filling_at(&self, window: i64) -> bool {
        window != 0 && self.variable_window.load(Ordering::Acquire) == window
    }

    fn invalidate_trigger_input(&self) {
        if let Some(input) = self.trigger_input.lock().unwrap().take() {
            input.invalidate();
        }
    }
    pub fn new(settings: Settings, busy: Arc<AtomicBool>, cancelled: Arc<AtomicBool>) -> Self {
        Self {
            quick_search: Mutex::new(crate::quick_search::QuickSearchState::default()),
            target: Mutex::new(None),
            target_status: Mutex::new(String::new()),
            main_dock_delivery: Mutex::new(None),
            delivery_buttons: Default::default(),
            session_watch: Mutex::new(None),
            variable_window: Default::default(),
            #[cfg(windows)]
            delivery_focus: Mutex::new(None),
            settings: RwLock::new(settings),
            blur_preview: Mutex::default(),
            main_frame_ready: AtomicBool::new(false),
            bindings: RwLock::default(),
            candidates: Mutex::new(candidates::CandidateState::default()),
            trigger_input: Mutex::new(None),
            candidate_check_queued: AtomicBool::new(false),
            sequence_map: RwLock::new((vec![], true)),
            common_menu: Mutex::new(crate::common_menu::MenuState::default()),
            search_history_confirm: Mutex::new(None),
            shortcut_input: std::sync::atomic::AtomicI64::new(0),
            search_input: std::sync::atomic::AtomicI64::new(0),
            management_windows: ManagementWindows::default(),
            common_geometry: Mutex::new((34, 0)),
            error: Mutex::new(None),
            display_mode: Mutex::new(DisplayMode::default()),
            minimized: AtomicBool::new(false),
            float_dismissed: AtomicBool::new(false),
            #[cfg(windows)]
            float_window: OnceLock::new(),
            #[cfg(windows)]
            float_position: Mutex::new(None),
            running: AtomicBool::new(true),
            window_size: Mutex::new(crate::window_size::WindowSize::default()),
            busy,
            cancelled,
            #[cfg(windows)]
            windows: OnceLock::new(),
            #[cfg(windows)]
            candidate_window: OnceLock::new(),
            #[cfg(windows)]
            preview: Mutex::new(preview::PreviewState::default()),
            app: OnceLock::new(),
            control: Mutex::new(None),
        }
    }
    pub(crate) fn delivery_target_status(&self) -> String {
        self.target_status.lock().unwrap().clone()
    }
    fn describe_target(
        binding: Option<(i64, u32)>,
        target: Option<TargetContext>,
        valid: bool,
    ) -> String {
        if let Some((window, _)) = binding {
            return if unsafe { dock_target::is_ding_talk(platform::hwnd(window)) } {
                "钉钉 · 已吸附"
            } else {
                "企微 · 已吸附"
            }
            .into();
        }
        if !valid {
            return "目标已切换，请重新选择".into();
        }
        if let Some(target) = target {
            let window = platform::hwnd(target.hwnd);
            unsafe {
                if platform::pid(window) == target.pid
                    && platform::pid(platform::hwnd(target.focus)) == target.pid
                {
                    if let Some(chat) = dock_target::candidate(window) {
                        return if chat.ding_talk {
                            "目标 · 钉钉"
                        } else {
                            "目标 · 企微"
                        }
                        .into();
                    }
                    if let Some(name) = clipboard::process_name(target.pid) {
                        let name = name.trim_end_matches(".exe");
                        let label = match name.to_ascii_lowercase().as_str() {
                            "weixin" | "wechat" => "微信",
                            "notepad" => "记事本",
                            "chrome" => "Chrome",
                            "msedge" => "Edge",
                            "qq" => "QQ",
                            _ => name,
                        };
                        return format!("目标 · {label}");
                    }
                    return "已定位输入窗口".into();
                }
            }
        }
        "请先点击输入框".into()
    }
    /// 非激活点击不会触发“进入闪语”的巡检。此时只接受当前已识别的企微实焦点，
    /// 不把其他前台应用加入默认快捷键范围，也不把空焦点降级成整窗。
    pub(crate) fn delivery_target(&self) -> Option<TargetContext> {
        unsafe {
            use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
            let front = GetForegroundWindow();
            if platform::pid(front) != std::process::id() {
                let live = platform::capture_focused()?;
                if front != platform::hwnd(live.hwnd) {
                    return None;
                }
                if dock_target::accepts_search_window(front) {
                    *self.target.lock().unwrap() = Some(live.clone());
                    return Some(live);
                }
                return self
                    .target
                    .lock()
                    .unwrap()
                    .clone()
                    .filter(|old| old == &live);
            }
        }
        self.target.lock().unwrap().clone()
    }
    pub(crate) fn delivery_source(&self) -> Option<i64> {
        let w = self.windows.get()?;
        let foreground =
            unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }.0 as i64;
        [w.0, w.1.load(Ordering::Acquire)]
            .contains(&foreground)
            .then_some(foreground)
    }
    /// 这里只使用主窗口当前的吸附关系，不能借用独立底栏或上一个前台聊天窗口。
    pub(crate) fn main_dock_binding(&self) -> Result<Option<(i64, u32)>> {
        use windows::Win32::UI::WindowsAndMessaging::*;
        let binding = *self.main_dock_delivery.lock().unwrap();
        let Some((window, pid)) = binding else {
            return Ok(None);
        };
        let main = platform::hwnd(self.windows.get().ok_or("主窗口已关闭。")?.0);
        unsafe {
            let target = platform::hwnd(window);
            let front = GetForegroundWindow();
            if !self.settings.read().unwrap().dock_active()
                || self.minimized.load(Ordering::Acquire)
                || (front != target && front != main)
                || !IsWindowVisible(main).as_bool()
                || IsIconic(main).as_bool()
                || !IsWindowVisible(target).as_bool()
                || IsIconic(target).as_bool()
                || platform::pid(target) != pid
            {
                return Err("主窗口吸附目标已变化，请切回聊天会话后重试。".into());
            }
        }
        Ok(binding)
    }
    pub(crate) fn main_dock_focus(&self, binding: (i64, u32)) -> Result<TargetContext> {
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let window = platform::hwnd(binding.0);
        // 目标只取吸附窗口。闪语在前台时，企微和新版钉钉可能暂时没有活动控件，
        // 此时用它们的顶层输入宿主发起激活，真正写入前再核验编辑器与光标。
        let focus = unsafe {
            platform::capture_window(window, true).or_else(|| {
                if GetForegroundWindow() == window {
                    return None;
                }
                if dock_target::window_class(window)
                    .is_some_and(|class| class == "WeWorkWindow" || ding_talk::qt_class(&class))
                {
                    return platform::capture_window(window, false);
                }
                self.target.lock().unwrap().clone()
            })
        };
        focus
            .filter(|target| {
                // 钉钉主框架与 DingChatWnd 共用线程。其他顶层窗口的焦点不能借给当前会话。
                let focus = platform::hwnd(target.focus);
                (target.hwnd, target.pid) == binding
                    && unsafe {
                        focus == window
                            || windows::Win32::UI::WindowsAndMessaging::IsChild(window, focus)
                                .as_bool()
                    }
            })
            .ok_or_else(|| "当前聊天会话没有可用的输入焦点，请打开聊天后重试。".into())
    }
    pub fn start(self: &Arc<Self>, app: &AppHandle) -> Result<()> {
        let _ = self.app.set(app.clone());
        #[cfg(windows)]
        {
            let handle = |label: &str| -> Result<i64> {
                app.get_webview_window(label)
                    .ok_or("闪语窗口尚未创建。")?
                    .hwnd()
                    .map(|handle| handle.0 as i64)
                    .map_err(|e| format!("无法获取闪语窗口句柄：{e}"))
            };
            let windows = (
                handle("main")?,
                std::sync::atomic::AtomicI64::new(0),
                handle("phrase-preview")?,
            );
            for window in [windows.0, windows.2] {
                unsafe {
                    platform::background_window(platform::hwnd(window))?;
                }
            }
            self.windows
                .set(windows)
                .map_err(|_| "Windows服务已经启动。".to_string())?;
            let (floating, candidate) = popups::create(app)?;
            let _ = self.candidate_window.set(candidate);
            let _ = self.float_window.set(floating);
            match minimized_float::read_position(
                &app.state::<crate::AppState>().device_store.lock().unwrap(),
            ) {
                Ok(position) => *self.float_position.lock().unwrap() = position,
                Err(error) => log::warn!("{error}"),
            }
            *self.target.lock().unwrap() = unsafe { platform::capture() };
        }
        let (tx, rx) = mpsc::channel();
        *self.control.lock().unwrap() = Some(tx);
        let this = self.clone();
        std::thread::spawn(move || platform::monitor(this, rx));
        Ok(())
    }
    /// 只保存正常主窗口的客户区尺寸；贴边裁剪只改变区域，不会把细条宽度记入下次启动。
    pub fn remember_main_size(&self, flush: bool) {
        #[cfg(windows)]
        unsafe {
            use windows::Win32::{
                Foundation::RECT,
                UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
            };
            let Some(windows) = self.windows.get() else {
                return;
            };
            let main = platform::hwnd(windows.0);
            let mut size = self.window_size.lock().unwrap();
            if !platform::is_docked()
                && IsWindowVisible(main).as_bool()
                && !IsIconic(main).as_bool()
                && !IsZoomed(main).as_bool()
                && !self.minimized.load(Ordering::Acquire)
            {
                let mut client = RECT::default();
                if GetClientRect(main, &mut client).is_ok() {
                    if size.restore_pending {
                        if let Some(saved) = size.current {
                            // 无边框 WebView 首次显示前可能仍带30DIP系统标题栏测量值。
                            // 显示后按实际客户区补差，不能将初始化产生的高度反写成用户尺寸。
                            let scale = f64::from(GetDpiForWindow(main).max(96)) / 96.0;
                            let width = (saved.width * scale).round() as i32;
                            let height = (saved.height * scale).round() as i32;
                            if client.right != width || client.bottom != height {
                                let mut outer = RECT::default();
                                if GetWindowRect(main, &mut outer).is_ok() {
                                    let _ = SetWindowPos(
                                        main,
                                        None,
                                        0,
                                        0,
                                        outer.right - outer.left + width - client.right,
                                        outer.bottom - outer.top + height - client.bottom,
                                        SWP_NOMOVE
                                            | SWP_NOZORDER
                                            | SWP_NOACTIVATE
                                            | SWP_ASYNCWINDOWPOS,
                                    );
                                }
                                return;
                            }
                        }
                        size.restore_pending = false;
                    }
                    if let Some(current) = crate::window_size::Size::from_physical(
                        client.right - client.left,
                        client.bottom - client.top,
                        GetDpiForWindow(main),
                    ) {
                        size.observe(current, std::time::Instant::now());
                    }
                }
            }
            if flush || size.due(std::time::Instant::now()) {
                if let Err(error) = size.persist() {
                    log::warn!("{error}");
                }
            }
        }
    }
    pub fn apply_settings(&self, settings: &Settings) -> Result<()> {
        settings.validate()?;
        let previous = self.settings.read().unwrap().clone();
        self.configure_background(settings)?;
        if let Some(window) = self
            .app
            .get()
            .and_then(|app| app.get_webview_window("main"))
        {
            if let Err(error) = if previous.pinned != settings.pinned {
                window.set_always_on_top(settings.pinned)
            } else {
                Ok(())
            } {
                let _ = self.configure_background(&previous);
                return Err(format!("置顶设置失败：{error}"));
            }
            if let Err(error) = if previous.free_resize != settings.free_resize {
                window.set_resizable(settings.free_resize)
            } else {
                Ok(())
            } {
                let _ = window.set_always_on_top(previous.pinned);
                let _ = self.configure_background(&previous);
                return Err(format!("窗口拉宽设置失败：{error}"));
            }
        }
        if previous.main_blur != settings.main_blur {
            if let Some(app) = self.app.get() {
                self.broadcast_glass(app);
            }
        }
        Ok(())
    }
    fn configure_background(&self, settings: &Settings) -> Result<()> {
        let (tx, rx) = mpsc::sync_channel(1);
        self.control
            .lock()
            .unwrap()
            .as_ref()
            .ok_or("Windows服务尚未启动。")?
            .send(Control::Settings(Box::new(settings.clone()), tx))
            .map_err(|_| "Windows服务已停止。")?;
        #[cfg(windows)]
        platform::wake_monitor();
        rx.recv_timeout(std::time::Duration::from_secs(3))
            .map_err(|_| "Windows设置更新超时，请稍后重试。".to_string())?
    }
    pub fn update_bindings(&self, library: &Library, member_epoch: Option<u64>) -> Result<()> {
        let settings = self.settings.read().unwrap();
        let mut phrases = vec![];
        for root in library
            .categories
            .iter()
            .filter(|c| c.kind == "phrase" && c.parent_id.is_none())
        {
            for group in std::iter::once(None).chain(
                library
                    .categories
                    .iter()
                    .filter(|c| c.parent_id.as_deref() == Some(&root.id))
                    .map(|c| Some(c.id.as_str())),
            ) {
                phrases.extend(
                    library
                        .phrases
                        .iter()
                        .filter(|p| p.root_id == root.id && p.group_id.as_deref() == group)
                        .cloned(),
                );
            }
        }
        let mut bindings = vec![];
        for p in phrases.iter().filter(|p| !p.shortcut.is_empty()) {
            let shortcut = parse_shortcut(&p.shortcut)?;
            if settings.shortcut_reserved(&shortcut) {
                return Err("话术快捷键与导航或序号快捷键冲突。".into());
            }
            let canonical = shortcut.canonical();
            if !bindings.iter().any(|(key, _)| key == &canonical) {
                bindings.push((canonical, shortcut));
            }
        }
        let mut current = self.bindings.write().unwrap();
        if current.keys != bindings
            || current.phrases != phrases
            || current.member_epoch != member_epoch
        {
            *current = Arc::new(ShortcutBindings {
                generation: current.generation.wrapping_add(1),
                keys: bindings,
                phrases,
                member_epoch,
            });
        }
        Ok(())
    }
    pub fn show(&self, action: &str) {
        self.send_control(Control::Show(action.into()));
    }
    pub fn hide(&self) {
        self.send_control(Control::Hide);
    }
    pub fn minimize(&self) {
        self.send_control(Control::Minimize);
    }
    pub fn hide_float(&self) {
        self.send_control(Control::HideFloat);
    }
    /// 正常退出时补存最后坐标，不能让工作池中的位置写入被进程退出截断。
    pub fn persist_float_position(&self) {
        #[cfg(windows)]
        if let Some(app) = self.app.get() {
            if let Err(error) = minimized_float::persist_position(app) {
                log::warn!("悬浮窗位置未能保存：{error}");
            }
        }
    }
    /// 窗口动作与设置按同一队列顺序处理，先定位再显示，避免主线程唤起与后台隐藏相互覆盖。
    fn send_control(&self, action: Control) {
        let sent = self
            .control
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|tx| tx.send(action).is_ok());
        #[cfg(windows)]
        if sent {
            platform::wake_monitor();
        }
        if !sent {
            self.notify_error("窗口操作无法完成，Windows服务尚未启动或已经停止。".into());
        }
    }
    pub fn toggle(&self) {
        #[cfg(windows)]
        let visible = self.windows.get().is_some_and(|windows| unsafe {
            use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};
            let main = platform::hwnd(windows.0);
            IsWindowVisible(main).as_bool() && !IsIconic(main).as_bool()
        });
        #[cfg(not(windows))]
        let visible = self
            .app
            .get()
            .and_then(|a| a.get_webview_window("main"))
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        if visible {
            self.hide();
        } else {
            self.show("show");
        }
    }
    pub fn move_side(&self, left: bool) {
        self.send_control(Control::MoveSide(left));
    }
    pub fn finish_search(&self, id: u64) {
        self.send_control(Control::FinishSearch(id));
    }
    fn notify_error(&self, message: String) {
        let mut previous = self.error.lock().unwrap();
        if previous.as_ref() != Some(&message) {
            log::error!("{message}");
            if let Some(app) = self.app.get() {
                let _ = app.emit("native-error", &message);
            }
            *previous = Some(message);
        }
    }
}

#[cfg(windows)]
#[path = "native/clipboard.rs"]
mod clipboard;
pub(crate) use clipboard::{
    clipboard_sequence, consume_copy, copy_phrase, fresh_copy, variable_text,
};
#[path = "native/delivery_click.rs"]
pub(crate) mod delivery_click;
#[cfg(windows)]
pub use clipboard::{copy_files, copy_text_exact, WindowsDriver};
pub(crate) use platform::observes_focus_changes;
#[cfg(windows)]
pub use platform::{consume_delivery_key, file_icon, install_webview_shortcuts, open_file};
#[cfg(windows)]
mod platform {
    use super::docking::{DockDrag, FollowPosition, FollowQueue};
    use super::shortcuts::{KeyAction, KeyEvent, ShortcutMatcher};
    use super::*;
    use std::{
        mem::size_of,
        path::Path,
        time::{Duration, Instant},
    };
    use windows::{
        core::PCWSTR,
        Win32::{
            Foundation::*,
            Graphics::{
                Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
                Gdi::*,
            },
            System::{LibraryLoader::GetModuleHandleW, Registry::*},
            UI::{
                HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI},
                Input::{
                    GetCurrentInputMessageSource, KeyboardAndMouse::*, IMO_INJECTED,
                    INPUT_MESSAGE_SOURCE,
                },
                WindowsAndMessaging::*,
            },
        },
    };
    static MONITOR_THREAD: OnceLock<std::thread::Thread> = OnceLock::new();
    static FOLLOW_TARGET: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(0);
    static FRAME_CHANGED: AtomicBool = AtomicBool::new(false);
    pub(super) fn wake_monitor() {
        if let Some(thread) = MONITOR_THREAD.get() {
            thread.unpark();
        }
    }
    static HOOK_STATE: OnceLock<Arc<NativeState>> = OnceLock::new();
    static FOCUS_HOOKS_READY: AtomicBool = AtomicBool::new(false);
    pub(crate) fn observes_focus_changes() -> bool {
        FOCUS_HOOKS_READY.load(Ordering::Acquire)
    }
    static MATCHER: OnceLock<Mutex<ShortcutMatcher>> = OnceLock::new();
    // 仅表示主窗口已经进入目标吸附；开关开启但独立显示时仍可自由拖动。
    // 子类回调只读原子状态，不等待跟随线程或设置锁，避免系统移动消息相互阻塞。
    pub(super) fn is_docked() -> bool {
        MAIN_DOCKED.load(Ordering::Acquire)
    }
    static MAIN_DOCKED: AtomicBool = AtomicBool::new(false);
    static STANDALONE_MOVED: AtomicBool = AtomicBool::new(false);
    static CUSTOM_DOCK_HEIGHT: AtomicBool = AtomicBool::new(false);
    // 原生移动循环中让系统持有矩形，松手后再由跟随线程读取最终结果，避免轮询抢回旧位置。
    static DOCK_LEFT: AtomicBool = AtomicBool::new(false);
    static DOCK_WIDTH_CHANGED: AtomicBool = AtomicBool::new(false);
    thread_local! {
        static DOCK_DRAG: std::cell::Cell<Option<DockDrag>> = const { std::cell::Cell::new(None) };
    }
    pub(super) fn dock_drag_pending() -> bool {
        DOCK_DRAGGING.load(Ordering::Acquire)
            || DOCK_ADJUSTED.load(Ordering::Acquire)
            || DOCK_WIDTH_CHANGED.load(Ordering::Acquire)
    }
    static DOCK_DRAGGING: AtomicBool = AtomicBool::new(false);
    static DOCK_ADJUSTED: AtomicBool = AtomicBool::new(false);
    pub fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }
    pub fn hwnd(value: i64) -> HWND {
        HWND(value as usize as *mut std::ffi::c_void)
    }
    /// Tauri 的跳过任务栏还会调用 Shell 接口；跟随线程直接显示原生窗口时也必须保留此样式。
    /// 工具窗口不加入任务栏或 Alt+Tab，但仍允许用户通过托盘／快捷键主动激活。
    pub(super) unsafe fn background_window(window: HWND) -> Result<()> {
        let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
        if style & WS_EX_APPWINDOW.0 as isize == 0 && style & WS_EX_TOOLWINDOW.0 as isize != 0 {
            return Ok(());
        }
        SetLastError(WIN32_ERROR(0));
        if SetWindowLongPtrW(
            window,
            GWL_EXSTYLE,
            (style & !(WS_EX_APPWINDOW.0 as isize)) | WS_EX_TOOLWINDOW.0 as isize,
        ) == 0
            && GetLastError().0 != 0
        {
            return Err(format!(
                "无法设置后台窗口的任务栏行为：{}",
                GetLastError().0
            ));
        }
        SetWindowPos(
            window,
            None,
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED
                | SWP_NOMOVE
                | SWP_NOSIZE
                | SWP_NOZORDER
                | SWP_NOACTIVATE
                | SWP_ASYNCWINDOWPOS,
        )
        .map_err(|error| format!("无法应用后台窗口的任务栏行为：{error}"))
    }
    pub unsafe fn pid(hwnd: HWND) -> u32 {
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid
    }
    pub(super) unsafe fn capture() -> Option<TargetContext> {
        capture_target(false)
    }
    pub(super) unsafe fn capture_focused() -> Option<TargetContext> {
        capture_target(true)
    }
    unsafe fn capture_target(require_focus: bool) -> Option<TargetContext> {
        let window = GetForegroundWindow();
        if window.0.is_null() || pid(window) == std::process::id() {
            return None;
        }
        let mut name = [0u16; 128];
        let len = GetClassNameW(window, &mut name);
        let name = String::from_utf16_lossy(&name[..len.max(0) as usize]);
        if [
            "Shell_TrayWnd",
            "Shell_SecondaryTrayWnd",
            "Progman",
            "WorkerW",
        ]
        .contains(&name.as_str())
        {
            return None;
        }
        capture_window(window, require_focus)
    }
    pub(super) unsafe fn capture_window(
        window: HWND,
        require_focus: bool,
    ) -> Option<TargetContext> {
        let thread = GetWindowThreadProcessId(window, None);
        if thread == 0 {
            return None;
        }
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let focus = if GetGUIThreadInfo(thread, &mut gui).is_ok() && !gui.hwndFocus.0.is_null() {
            gui.hwndFocus
        } else if require_focus {
            return None;
        } else {
            window
        };
        Some(TargetContext {
            hwnd: window.0 as i64,
            focus: focus.0 as i64,
            pid: pid(window),
        })
    }
    pub(super) fn hotkey_modifiers(modifiers: u32) -> HOT_KEY_MODIFIERS {
        // 内部匹配器沿用 Ctrl=1／Alt=2，Windows 的 MOD_* 位值相反。
        HOT_KEY_MODIFIERS(((modifiers & 1) << 1) | ((modifiers & 2) >> 1) | (modifiers & (4 | 8)))
    }
    unsafe fn register(settings: &Settings, keep_available: bool) -> Result<()> {
        let mut failure = None;
        for (i, value) in [
            &settings.search_hotkey,
            &settings.window_hotkey,
            &settings.common_hotkey,
        ]
        .into_iter()
        .enumerate()
        {
            if value.is_empty() {
                continue;
            }
            let key = shanyu_team_model::search_shortcut::parse(value)?;
            if let Err(e) = RegisterHotKey(
                None,
                i as i32 + 1,
                hotkey_modifiers(key.modifiers) | MOD_NOREPEAT,
                key.key,
            ) {
                let message = format!("{}快捷键被占用，无法注册：{e}", key.canonical());
                if !keep_available {
                    for id in 1..=3 {
                        let _ = UnregisterHotKey(None, id);
                    }
                    return Err(message);
                }
                failure.get_or_insert(message);
            }
        }
        failure.map_or(Ok(()), Err)
    }
    unsafe fn shortcut_context(state: &NativeState) -> Option<(i64, i64)> {
        let foreground = GetForegroundWindow();
        let window = foreground.0 as i64;
        let settings = state.settings.read().unwrap();
        let owned = pid(foreground) == std::process::id();
        let active = if owned {
            state
                .windows
                .get()
                .is_some_and(|w| window == w.0 || window == w.1.load(Ordering::Acquire))
                && (state.shortcut_input.load(Ordering::Acquire) != window
                    || state.search_input.load(Ordering::Acquire) == window)
        } else {
            settings.global_phrase_hotkeys
                || state
                    .target
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|t| t.hwnd == window)
        };
        if (!settings.custom_hotkeys && !settings.sequence_hotkeys)
            || !active
            || state.busy.load(Ordering::Acquire)
            || state.management_windows.is_open()
        {
            return None;
        }
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(GetWindowThreadProcessId(foreground, None), &mut gui).is_err()
            || gui.hwndFocus.0.is_null()
        {
            return None;
        }
        Some((window, gui.hwndFocus.0 as i64))
    }
    unsafe fn modifiers() -> u32 {
        [
            (VK_CONTROL, 1),
            (VK_MENU, 2),
            (VK_SHIFT, 4),
            (VK_LWIN, 8),
            (VK_RWIN, 8),
        ]
        .iter()
        .fold(0, |mods, (key, bit)| {
            mods | if GetAsyncKeyState(key.0 as i32) < 0 {
                *bit
            } else {
                0
            }
        })
    }
    fn modifier_key(key: u32) -> bool {
        [
            0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5,
        ]
        .contains(&key)
    }
    unsafe fn apply_key_action(state: &NativeState, action: KeyAction) {
        if action.discarded {
            log::info!("快捷键序列已取消：窗口、输入位置或录入状态发生变化，未向新焦点写入按键。");
        }
        if !action.replay.is_empty() {
            let input = |event: &KeyEvent| INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(event.key as u16),
                        dwFlags: (if event.down {
                            KEYBD_EVENT_FLAGS(0)
                        } else {
                            KEYEVENTF_KEYUP
                        }) | if event.extended {
                            KEYEVENTF_EXTENDEDKEY
                        } else {
                            KEYBD_EVENT_FLAGS(0)
                        },
                        dwExtraInfo: INTERNAL_INPUT_MARKER,
                        ..Default::default()
                    },
                },
            };
            let inputs = action.replay.iter().map(input).collect::<Vec<_>>();
            let submitted = SendInput(&inputs, size_of::<INPUT>() as i32) as usize;
            if submitted != inputs.len() {
                let release = action
                    .replay
                    .iter()
                    .take(submitted)
                    .filter(|e| e.down)
                    .map(|e| input(&KeyEvent { down: false, ..*e }))
                    .collect::<Vec<_>>();
                if !release.is_empty() {
                    let _ = SendInput(&release, size_of::<INPUT>() as i32);
                }
                state.notify_error(
                    "快捷键未完成，但系统无法完整还原普通按键，请检查目标权限。".into(),
                );
            }
        }
    }
    /// 界面提交／回退会将焦点移回目标；松键前仍消费原键，避免长按发送或删除草稿。
    pub fn consume_delivery_key(key: Option<u32>) {
        unsafe {
            if let Some(key) = key.filter(|key| [0x08, 0x0D].contains(key)) {
                if GetAsyncKeyState(key as i32) >= 0 {
                    return;
                }
                MATCHER
                    .get_or_init(|| Mutex::new(ShortcutMatcher::default()))
                    .lock()
                    .unwrap()
                    .consume(key);
            }
        }
    }
    unsafe fn dock_work_area(rect: &RECT) -> Option<RECT> {
        let monitor = MonitorFromRect(rect, MONITOR_DEFAULTTONEAREST);
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        GetMonitorInfoW(monitor, &mut info)
            .as_bool()
            .then_some(info.rcWork)
    }

    unsafe fn begin_dock_drag(window: HWND, left: bool, custom: bool) {
        let mut start = RECT::default();
        if GetWindowRect(window, &mut start).is_err() {
            return;
        }
        let (Ok(frame), Some(work)) = (Dock::frame(window), dock_work_area(&start)) else {
            return;
        };
        let limits = super::docking::window_bounds_for_frame(&work, &start, &frame);
        DOCK_DRAG.set(Some(DockDrag {
            start,
            limits,
            left,
            custom,
        }));
        DOCK_DRAGGING.store(true, Ordering::Release);
    }

    /// Alt 导航键由 RegisterHotKey 消费，窗口仍可能收到 Alt 松键并进入隐式系统菜单状态。
    /// 跟随高度时禁止系统移动和纵向调整；自定义高度只在用户实际拖动时记录纵向位置。
    /// 独立模式及其他窗口沿用原系统操作；Alt+空格、Alt+F4等显式菜单操作继续放行。
    /// 此子类只安装在主窗口和短语横条的所属 UI 线程，窗口销毁时移除，不修改全局键盘状态。
    unsafe extern "system" fn navigation_system_menu(
        window: HWND,
        message: u32,
        w: WPARAM,
        l: LPARAM,
        id: usize,
        main_window: usize,
    ) -> LRESULT {
        use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
        if main_window != 0 && message == WM_CLIPBOARDUPDATE {
            clipboard::clipboard_changed(window);
        }
        if main_window != 0
            && message == WM_POWERBROADCAST
            && w.0 == PBT_APMRESUMEAUTOMATIC as usize
        {
            if let Some(app) = HOOK_STATE.get().and_then(|native| native.app.get()) {
                app.state::<crate::AppState>().updater.wake();
            }
        }
        if message == WM_SYSCOMMAND && w.0 & 0xFFF0 == SC_KEYMENU as usize && l.0 == 0 {
            return LRESULT(0);
        }
        let docked = main_window != 0 && MAIN_DOCKED.load(Ordering::Acquire);
        if main_window != 0 && !docked && message == WM_EXITSIZEMOVE {
            STANDALONE_MOVED.store(true, Ordering::Release);
            wake_monitor();
        }
        let custom = docked && CUSTOM_DOCK_HEIGHT.load(Ordering::Acquire);
        let left = DOCK_LEFT.load(Ordering::Acquire);
        if docked && message == WM_SYSCOMMAND {
            let command = w.0 & 0xFFF0;
            // SC_SIZE 低四位使用 WMSZ_* 方向，键盘和系统菜单也必须遵守固定边。
            let edge = (w.0 & 0xf) as u32;
            let outer = if left { WMSZ_LEFT } else { WMSZ_RIGHT };
            let outer_corner = if left {
                matches!(edge, WMSZ_TOPLEFT | WMSZ_BOTTOMLEFT)
            } else {
                matches!(edge, WMSZ_TOPRIGHT | WMSZ_BOTTOMRIGHT)
            };
            let allowed = edge == outer
                || (custom && (outer_corner || matches!(edge, WMSZ_TOP | WMSZ_BOTTOM)));
            if (!custom && command == SC_MOVE as usize) || (command == SC_SIZE as usize && !allowed)
            {
                return LRESULT(0);
            }
        }
        if docked && message == WM_ENTERSIZEMOVE {
            begin_dock_drag(window, left, custom);
        }
        if message == WM_NCDESTROY {
            if main_window != 0 {
                let _ = windows::Win32::System::DataExchange::RemoveClipboardFormatListener(window);
            }
            let _ = RemoveWindowSubclass(window, Some(navigation_system_menu), id);
        }
        let result = DefSubclassProc(window, message, w, l);
        if docked && matches!(message, WM_MOVING | WM_SIZING) {
            // WM_MOVING / WM_SIZING 的 lParam 为系统提供的可写外框。
            if let (Some(drag), Some(rect)) = (DOCK_DRAG.get(), (l.0 as *mut RECT).as_mut()) {
                drag.constrain(rect, message == WM_MOVING);
                return LRESULT(1);
            }
        }
        if main_window != 0 && message == WM_EXITSIZEMOVE {
            if let Some(drag) = DOCK_DRAG.take() {
                // Esc 由系统恢复原矩形。只提交真正改变的维度，避免纵向操作覆盖宽度偏好。
                let mut end = RECT::default();
                if docked && GetWindowRect(window, &mut end).is_ok() {
                    let start = drag.start;
                    if end.right - end.left != start.right - start.left {
                        DOCK_WIDTH_CHANGED.store(true, Ordering::Release);
                    }
                    if custom && (end.top, end.bottom) != (start.top, start.bottom) {
                        DOCK_ADJUSTED.store(true, Ordering::Release);
                    }
                }
                DOCK_DRAGGING.store(false, Ordering::Release);
                wake_monitor();
            }
        }
        if docked && message == WM_NCHITTEST {
            return LRESULT(
                super::docking::dock_hit(result.0 as u32, left, custom) as i32 as isize,
            );
        }
        result
    }

    /// WebView2 的组合键回调也走原生匹配器，搜索输入不依赖全局钩子是否转发客户端按键。
    /// 已被全局钩子消费的键不会进入 WebView；普通键的重复通知仍由匹配器的按住状态处理。
    pub fn install_webview_shortcuts(
        window: &tauri::WebviewWindow,
        state: Arc<NativeState>,
    ) -> Result<()> {
        use webview2_com::{AcceleratorKeyPressedEventHandler, Microsoft::Web::WebView2::Win32::*};
        let handle = window
            .hwnd()
            .map_err(|e| format!("无法获取导航窗口句柄：{e}"))?
            .0 as i64;
        let main_window = usize::from(window.label() == "main");
        window
            .with_webview(move |webview| unsafe {
                if !windows::Win32::UI::Shell::SetWindowSubclass(
                    hwnd(handle),
                    Some(navigation_system_menu),
                    0,
                    main_window,
                )
                .as_bool()
                {
                    log::error!("无法接入窗口导航保护，Alt键可能唤起系统菜单。");
                } else if main_window != 0 {
                    clipboard::listen_for_copies(hwnd(handle));
                }
                let mut token = 0;
                let result = webview.controller().add_AcceleratorKeyPressed(
                    &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else {
                            return Ok(());
                        };
                        let mut source = INPUT_MESSAGE_SOURCE::default();
                        let _ = GetCurrentInputMessageSource(&mut source);
                        let extra = GetMessageExtraInfo().0 as usize;
                        if extra == INTERNAL_INPUT_MARKER {
                            return Ok(());
                        }
                        let test_key = cfg!(debug_assertions)
                            && crate::test_data_dir().is_some()
                            && extra == 0x53595141;
                        if source.originId == IMO_INJECTED && !test_key {
                            return Ok(());
                        }
                        let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                        let mut key = 0;
                        let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                        args.KeyEventKind(&mut kind)?;
                        args.VirtualKey(&mut key)?;
                        args.PhysicalKeyStatus(&mut status)?;
                        let event = KeyEvent {
                            key,
                            down: kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                                || kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
                            extended: status.IsExtendedKey.as_bool(),
                        };
                        if shortcut_event(&state, event) {
                            args.SetHandled(true)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                );
                if let Err(error) = result {
                    log::error!("无法接入窗口快捷键监听：{error}");
                }
            })
            .map_err(|e| format!("无法接入窗口快捷键监听：{e}"))
    }
    unsafe fn shortcut_event(state: &NativeState, event: KeyEvent) -> bool {
        let context = shortcut_context(state);
        let current_modifiers = modifiers();
        let (candidate_active, candidate_action) = {
            let mut candidates = state.candidates.lock().unwrap();
            let active = candidates.payload.is_some();
            (active, candidates.event(event, context, current_modifiers))
        };
        if candidate_action.changed {
            state.publish_candidates();
        }
        if let Some((index, mode)) = candidate_action.submit {
            if let Some(app) = state.app.get() {
                crate::queue_candidate_delivery(app.clone(), index, mode);
            }
        }
        let search = context.is_some_and(|c| state.search_input.load(Ordering::Acquire) == c.0);
        let snapshot = state.bindings.read().unwrap().clone();
        let mut matcher = MATCHER
            .get_or_init(|| Mutex::new(ShortcutMatcher::default()))
            .lock()
            .unwrap();
        let previous = matcher.rebind(snapshot.generation, context);
        // 搜索只放行序号组合键。借用不可变绑定，避免每个按键复制整张表。
        let settings = state.settings.read().unwrap();
        let custom = if settings.custom_hotkeys && !search {
            snapshot.keys.as_slice()
        } else {
            &[]
        };
        let sequence: Vec<_> = settings
            .sequence_bindings
            .iter()
            .take(if settings.sequence_hotkeys { 10 } else { 0 })
            .filter_map(|value| parse_shortcut(value).ok().map(|key| (key.canonical(), key)))
            .collect();
        drop(settings);
        let mut action = matcher.event(
            event,
            if candidate_active || candidate_action.swallowed {
                None
            } else {
                context
            },
            current_modifiers,
            custom.iter().chain(&sequence),
            Instant::now(),
        );
        drop(matcher);
        if action.input_started {
            state.invalidate_trigger_input();
            if let Some(context) = context {
                *state.trigger_input.lock().unwrap() =
                    Some(TriggerInput::capture(context, current_modifiers));
            }
        }
        if action.discarded
            || (event.down
                && !modifier_key(event.key)
                && !action.input_started
                && !action.observing_input
                && action.passed_input.is_none()
                && !action.swallowed
                && !candidate_action.swallowed
                && !candidate_action.passed_trigger)
        {
            state.invalidate_trigger_input();
        }
        if !previous.replay.is_empty() {
            let mut events = previous.replay;
            events.append(&mut action.replay);
            action.replay = events;
        }
        // SendInput 会排队；同时回放当前事件并吞掉原事件，保持“首键、后续普通键”的顺序。
        if !action.replay.is_empty() && !action.swallowed {
            action.replay.push(event);
            action.swallowed = true;
        }
        if event.down
            && !action.swallowed
            && !candidate_action.swallowed
            && state.busy.load(Ordering::Acquire)
            && !modifier_key(event.key)
        {
            state.interrupt_delivery(None, "键盘输入");
        }
        if let Some(id) = action.fired.take() {
            let replacement = action.passed_input.take().map(|events| {
                let mut stored = state.trigger_input.lock().unwrap();
                let input = stored.get_or_insert_with(|| {
                    TriggerInput::capture(context.unwrap(), current_modifiers)
                });
                input.events = events;
                input.matched_at = Instant::now();
                input.clone()
            });
            state.fire_shortcut(&id, &snapshot, replacement);
        }
        let swallowed = action.swallowed || candidate_action.swallowed;
        apply_key_action(state, action);
        swallowed
    }
    unsafe extern "system" fn keyboard_hook(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code >= 0 {
            if let Some(state) = HOOK_STATE.get() {
                if state.filling_at(GetForegroundWindow().0 as i64) {
                    return CallNextHookEx(None, code, w, l);
                }
                let key = &*(l.0 as *const KBDLLHOOKSTRUCT);
                let message = w.0 as u32;
                if key.dwExtraInfo != INTERNAL_INPUT_MARKER
                    && [WM_KEYDOWN, WM_SYSKEYDOWN].contains(&message)
                {
                    delivery_click::invalidate();
                    delivery_click::invalidate_rows();
                }
                // 正式输入与自身回放仍忽略合成事件；隔离 Debug 验收仅接受带专用标记的宿主按键。
                let test_key = cfg!(debug_assertions)
                    && crate::test_data_dir().is_some()
                    && key.dwExtraInfo == 0x53595141;
                if (!key.flags.contains(LLKHF_INJECTED) || test_key)
                    && [WM_KEYDOWN, WM_SYSKEYDOWN, WM_KEYUP, WM_SYSKEYUP].contains(&message)
                {
                    let event = KeyEvent {
                        key: key.vkCode,
                        down: message == WM_KEYDOWN || message == WM_SYSKEYDOWN,
                        extended: key.flags.contains(LLKHF_EXTENDED),
                    };
                    if crate::quick_search::observe_key(state, event.key, event.down, modifiers()) {
                        return LRESULT(1);
                    }
                    let swallowed = shortcut_event(state, event);
                    let result = if swallowed {
                        LRESULT(1)
                    } else {
                        CallNextHookEx(None, code, w, l)
                    };
                    // 仅追踪隔离 Debug 宿主明确标记的合成按键，不记录真实用户的键盘输入。
                    // 同时区分本程序拦截与后续钩子的最终返回，不能把“本程序放行”当成输入已送达。
                    #[cfg(debug_assertions)]
                    if test_key {
                        log::info!(
                            "隔离按键：code={}，down={}，吞键={}，本程序拦截={}。",
                            event.key,
                            event.down,
                            result.0 != 0,
                            swallowed
                        );
                    }
                    return result;
                }
                if key.dwExtraInfo != INTERNAL_INPUT_MARKER
                    && [WM_KEYDOWN, WM_SYSKEYDOWN].contains(&message)
                    && !modifier_key(key.vkCode)
                {
                    // 外部合成输入不触发快捷键，但仍可能改变输入区，不能继续沿用旧替换范围。
                    if state.busy.load(Ordering::Acquire) {
                        state.interrupt_delivery(None, "外部合成输入");
                    }
                    state.invalidate_trigger_input();
                    state.cancel_candidates();
                }
            }
        }
        CallNextHookEx(None, code, w, l)
    }

    unsafe extern "system" fn mouse_hook(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
        if code >= 0 && w.0 as u32 == WM_MOUSEMOVE {
            delivery_click::moved((*(l.0 as *const MSLLHOOKSTRUCT)).pt);
        }
        if code >= 0
            && w.0 as u32 == WM_LBUTTONUP
            && HOOK_STATE
                .get()
                .is_some_and(|s| delivery_click::release(s, (*(l.0 as *const MSLLHOOKSTRUCT)).pt))
        {
            return LRESULT(1);
        }
        if code >= 0
            && [
                WM_LBUTTONDOWN,
                WM_RBUTTONDOWN,
                WM_MBUTTONDOWN,
                WM_XBUTTONDOWN,
            ]
            .contains(&(w.0 as u32))
        {
            if let Some(state) = HOOK_STATE.get() {
                if state.variable_window.load(Ordering::Acquire) != 0 {
                    let hit = WindowFromPoint((*(l.0 as *const MSLLHOOKSTRUCT)).pt);
                    if state.filling_at(GetAncestor(hit, GA_ROOTOWNER).0 as i64) {
                        return CallNextHookEx(None, code, w, l);
                    }
                }
                if w.0 as u32 == WM_LBUTTONDOWN
                    && delivery_click::press(state, (*(l.0 as *const MSLLHOOKSTRUCT)).pt)
                {
                    if !state.busy.load(Ordering::Acquire) {
                        state.cancel_candidates();
                    }
                    return LRESULT(1);
                }
                delivery_click::invalidate();
                if pid(WindowFromPoint((*(l.0 as *const MSLLHOOKSTRUCT)).pt)) != std::process::id()
                {
                    delivery_click::invalidate_rows();
                }
                // 搜索浮窗的触发凭据独立保存；投递期间用户点击也必须中断，
                // 不能把同一企微进程中随后通过菜单发起的复制认作本次范围核验。
                if state.busy.load(Ordering::Acquire) {
                    state.interrupt_delivery(None, "鼠标点击");
                }
                if state.candidates.lock().unwrap().payload.is_some()
                    || state.trigger_input.lock().unwrap().is_some()
                {
                    let pointer = (*(l.0 as *const MSLLHOOKSTRUCT)).pt;
                    let mut rect = RECT::default();
                    let inside = state.candidate_window.get().is_some_and(|window| {
                        GetWindowRect(hwnd(*window), &mut rect).is_ok()
                            && pointer.x >= rect.left
                            && pointer.x < rect.right
                            && pointer.y >= rect.top
                            && pointer.y < rect.bottom
                    });
                    if !inside {
                        state.invalidate_trigger_input();
                        state.cancel_candidates();
                    }
                }
            }
        }
        CallNextHookEx(None, code, w, l)
    }
    /// 低级鼠标钩子会同步调用安装它的线程，即使移动事件直接放行也必须及时泵消息。
    /// 单独等待输入消息，消息到达即唤醒；50ms超时只用于退出检查，不是鼠标处理间隔。
    /// 点击取消候选仍走原有检查，不能为了响应速度去掉外部交互的发送保护。
    fn listen_mouse(state: Arc<NativeState>) {
        unsafe {
            use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent};
            let module = GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0));
            let Ok(mouse) = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0) else {
                state.notify_error("无法安装候选外部点击监听，请检查系统权限。".into());
                return;
            };
            let focus_hooks = [
                EVENT_SYSTEM_FOREGROUND,
                EVENT_OBJECT_FOCUS,
                EVENT_OBJECT_SELECTION,
                EVENT_OBJECT_SELECTIONWITHIN,
                EVENT_OBJECT_NAMECHANGE,
            ]
            .map(|event| {
                SetWinEventHook(
                    event,
                    event,
                    None,
                    Some(focus_event),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                )
            });
            // 最小化事件只唤醒跟随线程，不参与投递的会话校验或焦点判断。
            let minimize_hook = SetWinEventHook(
                EVENT_SYSTEM_MINIMIZESTART,
                EVENT_SYSTEM_MINIMIZEEND,
                None,
                Some(focus_event),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            );
            let frame_hooks = [
                (EVENT_OBJECT_LOCATIONCHANGE, EVENT_OBJECT_LOCATIONCHANGE),
                (EVENT_SYSTEM_MOVESIZESTART, EVENT_SYSTEM_MOVESIZEEND),
            ]
            .map(|(start, end)| {
                SetWinEventHook(
                    start,
                    end,
                    None,
                    Some(frame_event),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                )
            });
            FOCUS_HOOKS_READY.store(
                focus_hooks.iter().all(|h| !h.is_invalid()),
                Ordering::Release,
            );
            let mut msg = MSG::default();
            while state.running.load(Ordering::Acquire) {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                MsgWaitForMultipleObjectsEx(None, 50, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            }
            FOCUS_HOOKS_READY.store(false, Ordering::Release);
            if !minimize_hook.is_invalid() {
                let _ = UnhookWinEvent(minimize_hook);
            }
            for hook in focus_hooks
                .into_iter()
                .chain(frame_hooks)
                .filter(|hook| !hook.is_invalid())
            {
                let _ = UnhookWinEvent(hook);
            }
            let _ = UnhookWindowsHookEx(mouse);
        }
    }
    // 只唤醒已核验目标的跟随线程，忽略子控件、光标和自身移动；回调不查询窗口几何。
    unsafe extern "system" fn frame_event(
        _: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
        _: u32,
        window: HWND,
        object: i32,
        child: i32,
        _: u32,
        _: u32,
    ) {
        if object == 0
            && child == 0
            && !window.0.is_null()
            && FOLLOW_TARGET.load(Ordering::Acquire) == window.0 as i64
            && !FRAME_CHANGED.swap(true, Ordering::AcqRel)
        {
            wake_monitor();
        }
    }
    unsafe extern "system" fn focus_event(
        _: windows::Win32::UI::Accessibility::HWINEVENTHOOK,
        event: u32,
        window: HWND,
        _: i32,
        _: i32,
        _: u32,
        time: u32,
    ) {
        if matches!(
            event,
            EVENT_SYSTEM_FOREGROUND | EVENT_SYSTEM_MINIMIZESTART | EVENT_SYSTEM_MINIMIZEEND
        ) {
            if let Some(monitor) = MONITOR_THREAD.get() {
                monitor.unpark();
            }
            if event != EVENT_SYSTEM_FOREGROUND {
                return;
            }
        }
        // 会话列表的选择变化可能完全复用原窗口和输入控件。忽略输入框内部选区及其他应用。
        if matches!(
            event,
            EVENT_OBJECT_SELECTION | EVENT_OBJECT_SELECTIONWITHIN | EVENT_OBJECT_NAMECHANGE
        ) {
            if let Some(state) = HOOK_STATE.get() {
                let root = GetAncestor(window, GA_ROOT);
                let relevant = if event == EVENT_OBJECT_NAMECHANGE {
                    window == root
                } else {
                    state
                        .delivery_focus
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_none_or(|watch| window != hwnd(watch.target.focus))
                };
                if relevant && !root.0.is_null() {
                    // 会话切换可能复用同一个 HWND。撤销两个入口待处理的点击，保留中断回执。
                    let current = state.target.lock().unwrap().as_ref().is_some_and(|target| {
                        hwnd(target.hwnd) == root
                            && (hwnd(target.focus) != window || event == EVENT_OBJECT_NAMECHANGE)
                    });
                    let docked = state
                        .main_dock_delivery
                        .lock()
                        .unwrap()
                        .is_some_and(|(id, _)| hwnd(id) == root);
                    if current || docked {
                        delivery_click::invalidate_rows();
                        delivery_click::invalidate();
                        if let Some(app) = state.app.get() {
                            let _ = app.emit("delivery-session-changed", ());
                        }
                    }
                    let session = *state.session_watch.lock().unwrap();
                    if let Some((operation, _, _)) = session.filter(|&(_, id, start)| {
                        hwnd(id) == root && time.wrapping_sub(start) as i32 >= 0
                    }) {
                        state.interrupt_delivery(
                            Some(operation),
                            if event == EVENT_OBJECT_NAMECHANGE {
                                "会话标题变化"
                            } else {
                                "会话选择变化"
                            },
                        );
                    }
                }
            }
            return;
        }
        // 从按下到 IPC 受理之间也不能允许焦点切走又切回。
        delivery_click::invalidate();
        if let Some(state) = HOOK_STATE.get().filter(|s| s.busy.load(Ordering::Acquire)) {
            if event == EVENT_SYSTEM_FOREGROUND && state.filling_at(window.0 as i64) {
                return;
            }
            // 只在已交还原输入位置后监听，排除交接前的迟到事件。即使瞬间切回也不续发。
            if let Some(watch) = state.delivery_focus.lock().unwrap().as_mut() {
                let target = &watch.target;
                // 只允许本次钉钉附件粘贴产生的一个从属窗口接手前台。钩子只核对
                // Win32 身份，实际调用按钮前由投递线程核对 UIA 会话和控件。
                if event == EVENT_SYSTEM_FOREGROUND
                    && watch
                        .file_paste
                        .as_mut()
                        .is_some_and(|paste| paste.observe(target, window, time))
                {
                    return;
                }
                // 子编辑器失活时，Windows 会先向其顶层窗口报告焦点事件。
                // 只放行交给本次填写窗的过渡，其他输入控件仍视为用户接管。
                if event == EVENT_OBJECT_FOCUS
                    && window == hwnd(target.hwnd)
                    && state.filling_at(GetForegroundWindow().0 as i64)
                {
                    return;
                }
                if (time.wrapping_sub(watch.start) as i32) >= 0
                    && ((event == EVENT_SYSTEM_FOREGROUND && window != hwnd(target.hwnd))
                        || (event == EVENT_OBJECT_FOCUS
                            && window != hwnd(target.focus)
                            && GetAncestor(window, GA_ROOT) == hwnd(target.hwnd)))
                {
                    state.interrupt_delivery(
                        Some(watch.operation),
                        if event == EVENT_SYSTEM_FOREGROUND {
                            "切换前台"
                        } else if window == hwnd(target.hwnd)
                            && state.variable_window.load(Ordering::Acquire) != 0
                        {
                            match GetForegroundWindow() {
                                w if w == window => "填写交接时焦点回到目标顶层",
                                w if w.0.is_null() => "填写交接时暂时无前台",
                                _ => "填写交接时前台变化",
                            }
                        } else {
                            "输入焦点变化"
                        },
                    );
                }
            }
            if let Some(id) =
                crate::quick_search::focus_cancel_operation(state, event, window, time)
            {
                state.interrupt_delivery(Some(id), "快捷搜索交接后焦点变化");
            }
        }
    }
    /// 与鼠标监听相同，键盘钩子独占消息泵，避免窗口巡检／定位阻塞每一个按键。
    /// 回调仍只处理原有轻量状态；RegisterHotKey 和窗口管理继续由 monitor 负责。
    fn listen_keyboard(state: Arc<NativeState>) {
        unsafe {
            let module = GetModuleHandleW(None).ok().map(|m| HINSTANCE(m.0));
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0).ok();
            let Some(hook) = hook else {
                state.notify_error("无法安装话术快捷键监听，请检查系统权限。".into());
                return;
            };
            let mut msg = MSG::default();
            while state.running.load(Ordering::Acquire) {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                MsgWaitForMultipleObjectsEx(None, 50, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            }
            let _ = UnhookWindowsHookEx(hook);
        }
    }
    pub fn monitor(state: Arc<NativeState>, rx: mpsc::Receiver<Control>) {
        unsafe {
            let _ = HOOK_STATE.set(state.clone());
            let _ = MONITOR_THREAD.set(std::thread::current());
            let mut last_external = state.target.lock().unwrap().clone().or_else(|| capture());
            let mut was_owned = false;
            let mut msg = MSG::default();
            let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
            // 启动时保留未冲突的快捷键，并将持久化的启动设置应用到当前程序路径，
            // 保证重装或更换安装目录后，勾选“开机启动”仍与实际注册一致。
            if let Err(e) = set_startup(state.settings.read().unwrap().startup) {
                state.notify_error(e);
            }
            if let Err(e) = register(&state.settings.read().unwrap(), true) {
                state.notify_error(e);
            }
            let keyboard_state = state.clone();
            let keyboard = std::thread::spawn(move || listen_keyboard(keyboard_state));
            let mouse_state = state.clone();
            let mouse = std::thread::spawn(move || listen_mouse(mouse_state));
            let mut dock = Dock::default();
            let mut last_delivery_target = None;
            let mut last_move = None;
            while state.running.load(Ordering::Acquire) {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    if msg.message == WM_HOTKEY {
                        let foreground = GetForegroundWindow().0 as i64;
                        // RegisterHotKey 先于 WebView 消费已绑定按键，录入时转交设置页，不能误唤起主窗。
                        if foreground != 0
                            && foreground
                                == state.management_windows.settings.load(Ordering::Acquire)
                        {
                            if let Some(app) = state.app.get() {
                                let settings = state.settings.read().unwrap();
                                let keys = [
                                    &settings.search_hotkey,
                                    &settings.window_hotkey,
                                    &settings.common_hotkey,
                                ];
                                if let Some(value) =
                                    msg.wParam.0.checked_sub(1).and_then(|id| keys.get(id))
                                {
                                    if let Ok(key) =
                                        shanyu_team_model::search_shortcut::parse(value)
                                    {
                                        let _ = app.emit_to(
                                            "settings",
                                            "search-shortcut-recorded",
                                            key.canonical(),
                                        );
                                    }
                                }
                            }
                            continue;
                        }
                        // 设置的原生弹窗同属本进程，不能把录入按键当作全局导航。
                        if pid(GetForegroundWindow()) == std::process::id()
                            && !state.windows.get().is_some_and(|windows| {
                                foreground == windows.0
                                    || foreground == windows.1.load(Ordering::Acquire)
                            })
                        {
                            continue;
                        }
                        if state.management_windows.common_menu.load(Ordering::Acquire) != 0
                            || state
                                .management_windows
                                .quick_search
                                .load(Ordering::Acquire)
                                != 0
                            || state
                                .management_windows
                                .search_history_confirm
                                .load(Ordering::Acquire)
                                != 0
                        {
                            continue;
                        }
                        if let Some(external) = capture() {
                            *state.target.lock().unwrap() = Some(external.clone());
                            last_external = Some(external);
                        }
                        match msg.wParam.0 {
                            1 => state.show("search"),
                            2 => {
                                if let Some(windows) = state.windows.get() {
                                    let main = hwnd(windows.0);
                                    // 被遮挡或仅剩边条时，Windows 仍报告可见。仅展开且在前台时才隐藏独立窗。
                                    if IsWindowVisible(main).as_bool()
                                        && !IsIconic(main).as_bool()
                                        && !dock.edge.collapsed()
                                        && (is_docked() || foreground == windows.0)
                                    {
                                        state.hide();
                                    } else {
                                        state.show("show");
                                    }
                                }
                            }
                            3 => state.show("common"),
                            _ => {}
                        }
                    } else {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
                while let Ok(control) = rx.try_recv() {
                    let (next, ack) = match control {
                        Control::Settings(next, ack) => (*next, ack),
                        Control::MoveSide(left) => {
                            if !is_docked() {
                                dock.move_side = Some(left);
                                dock.search_return = None;
                            }
                            continue;
                        }
                        Control::FinishSearch(id) => {
                            if dock.search_id == id && dock.show_action.is_none() && !is_docked() {
                                match dock.search_return.take() {
                                    Some(SearchReturn::Hidden) => state.hide(),
                                    Some(SearchReturn::Minimized(dismissed)) => {
                                        state.float_dismissed.store(dismissed, Ordering::Release);
                                        state.minimized.store(true, Ordering::Release);
                                        let tray = state.settings.read().unwrap().tray;
                                        dock.minimize = Some(tray);
                                        if tray {
                                            *state.display_mode.lock().unwrap() =
                                                DisplayMode::Hidden;
                                        }
                                        state.hide_preview(None);
                                        state.cancel_candidates();
                                    }
                                    Some(SearchReturn::Edge) => dock.edge.collapse(),
                                    None => {}
                                }
                            }
                            continue;
                        }
                        Control::Show(action) => {
                            if action == "settings" {
                                if let Some(app) = state.app.get() {
                                    if dock.suspended {
                                        crate::window_sessions::main_visibility(app, true, false);
                                        dock.suspended = false;
                                        dock.main_hidden = Some(Instant::now());
                                    }
                                    let _ = app.emit("ui-action", &action);
                                }
                            } else {
                                if let Some(external) = capture() {
                                    *state.target.lock().unwrap() = Some(external.clone());
                                    last_external = Some(external);
                                }
                                dock.refresh_target(&state, GetForegroundWindow());
                                // 记录本次搜索的来源。旧投递异步返回时不能收起后来主动打开的窗口。
                                if action == "search" {
                                    dock.search_id += 1;
                                    if dock.search_return.is_none() {
                                        dock.search_return = dock.before_search(&state);
                                    }
                                } else {
                                    dock.search_return = None;
                                }
                                // 等待已排队的贴边／最小化动作结束，再真正显示并激活。
                                if action != "common" {
                                    state.minimized.store(false, Ordering::Release);
                                    dock.minimize = None;
                                }
                                dock.show_action = Some(action);
                            }
                            continue;
                        }
                        Control::Hide => {
                            dock.search_return = None;
                            dock.move_side = None;
                            state.minimized.store(false, Ordering::Release);
                            dock.minimize = None;
                            dock.show_action = None;
                            *state.display_mode.lock().unwrap() = DisplayMode::Hidden;
                            state.hide_preview(None);
                            state.cancel_candidates();
                            continue;
                        }
                        Control::HideFloat => {
                            state.float_dismissed.store(true, Ordering::Release);
                            continue;
                        }
                        Control::Minimize => {
                            dock.search_return = None;
                            dock.move_side = None;
                            let tray = state.settings.read().unwrap().tray;
                            if !state.minimized.swap(true, Ordering::AcqRel) {
                                state.float_dismissed.store(false, Ordering::Release);
                            }
                            dock.minimize = Some(tray);
                            dock.show_action = None;
                            if tray {
                                *state.display_mode.lock().unwrap() = DisplayMode::Hidden;
                            }
                            state.hide_preview(None);
                            state.cancel_candidates();
                            continue;
                        }
                    };
                    let previous = state.settings.read().unwrap().clone();
                    // 置顶、吸附和面板开关不重注册快捷键；启动时部分按键被占用，
                    // 也不能阻止用户切换这些无关功能。仅修改按键时严格注册并回滚。
                    let hotkeys_changed = next.search_hotkey != previous.search_hotkey
                        || next.window_hotkey != previous.window_hotkey
                        || next.common_hotkey != previous.common_hotkey;
                    if hotkeys_changed {
                        for id in 1..=3 {
                            let _ = UnregisterHotKey(None, id);
                        }
                    }
                    let result: Result<()> = (|| {
                        if hotkeys_changed {
                            register(&next, false)?;
                        }
                        if next.startup != previous.startup {
                            set_startup(next.startup)?;
                        }
                        Ok(())
                    })();
                    match result {
                        Ok(()) => {
                            // 取消最后一个目标时恢复独立主窗，保留侧栏和底栏的开关偏好。
                            if !next.dock_wecom
                                && !next.dock_ding_talk
                                && (previous.dock_wecom || previous.dock_ding_talk)
                            {
                                let mut mode = state.display_mode.lock().unwrap();
                                if *mode == DisplayMode::Automatic {
                                    *mode = DisplayMode::Standalone;
                                }
                            } else if (next.dock || next.dock_common)
                                && ((next.dock && !previous.dock)
                                    || (next.dock_common && !previous.dock_common)
                                    || next.dock_wecom != previous.dock_wecom
                                    || next.dock_ding_talk != previous.dock_ding_talk)
                            {
                                dock.reconnect(&state, GetForegroundWindow(), &previous, &next);
                            }
                            *state.settings.write().unwrap() = next;
                            state.repaint_popups();
                            if hotkeys_changed {
                                *state.error.lock().unwrap() = None;
                            }
                            let _ = ack.send(Ok(()));
                        }
                        Err(e) => {
                            if hotkeys_changed {
                                for id in 1..=3 {
                                    let _ = UnregisterHotKey(None, id);
                                }
                                let _ = register(&previous, true);
                            }
                            if next.startup != previous.startup {
                                let _ = set_startup(previous.startup);
                            }
                            let _ = ack.send(Err(e));
                        }
                    }
                }
                let foreground = GetForegroundWindow();
                let owned = pid(foreground) == std::process::id();
                if FRAME_CHANGED.swap(false, Ordering::AcqRel) {
                    last_move = Some(Instant::now());
                }
                dock.refresh_target(&state, foreground);
                FOLLOW_TARGET.store(dock.target.map_or(0, |h| h.0 as i64), Ordering::Release);
                delivery_click::set_chat(dock.target.map_or(0, |h| h.0 as i64));
                // 快捷搜索在显示前已核验并固定目标，不能用上一轮巡检的外部窗口覆盖它。
                if owned
                    && !state.filling_at(foreground.0 as i64)
                    && !was_owned
                    && state
                        .management_windows
                        .quick_search
                        .load(Ordering::Acquire)
                        == 0
                {
                    *state.target.lock().unwrap() = last_external.clone();
                }
                if let Some(external) = capture() {
                    // 自动识别聊天窗口后同步快捷键目标，不能等用户点击闪语才更新。
                    // 识别与吸附开关无关；仅接受仍在前台的已确认窗口，不能把所有外部
                    // 窗口都变成目标，否则会绕过“全局生效”开关。切窗后的旧捕获也不能沿用。
                    if dock.visible_target(foreground).is_some_and(|target| {
                        target == foreground && external.hwnd == target.0 as i64
                    }) {
                        *state.target.lock().unwrap() = Some(external.clone());
                    }
                    last_external = Some(external);
                } else if !owned && !foreground.0.is_null() && GetForegroundWindow() == foreground {
                    // 桌面、任务栏等没有输入目标。保留快捷键自身的范围判断，
                    // 但下次返回独立主窗时不能再把更早的输入框当成当前目标。
                    last_external = None;
                }
                was_owned = owned;
                // 被钩子消费的键不会可靠更新异步键态；必须等实际 KeyUp 才能解除消费。
                let current_context = shortcut_context(&state);
                {
                    let mut trigger = state.trigger_input.lock().unwrap();
                    if let Some(input) = trigger.as_ref() {
                        let context = candidates::input_context();
                        let form = state.variable_window.load(Ordering::Acquire);
                        if !input.accepts_focus(context, GetForegroundWindow().0 as i64, form) {
                            input.invalidate();
                            *trigger = None;
                        }
                    }
                }
                let timed = {
                    let mut matcher = MATCHER
                        .get_or_init(|| Mutex::new(ShortcutMatcher::default()))
                        .lock()
                        .unwrap();
                    // 发送／回退也会注入 Enter／Backspace，合成松键会改变异步键态。
                    // 必须等原键实际 KeyUp；快速发送可能早于用户松键，不能放行后续长按。
                    matcher.release_submit_key(|key| {
                        [0x08, 0x0D].contains(&key) || GetAsyncKeyState(key as i32) < 0
                    });
                    let previous =
                        matcher.rebind(state.bindings.read().unwrap().generation, current_context);
                    let mut timed = matcher.tick(current_context, Instant::now());
                    if !previous.replay.is_empty() {
                        timed.replay = previous.replay;
                    }
                    timed
                };
                apply_key_action(&state, timed);
                state.schedule_candidate_check();
                if let Some(app) = state.app.get() {
                    crate::quick_search::poll(app, &state);
                    crate::common_menu::poll(&state, foreground);
                    crate::search_history_confirm::poll(app, &state);
                }
                if let Some(windows) = state.windows.get() {
                    let mut preview = state.preview.lock().unwrap();
                    if preview.should_hide(hwnd(windows.2), foreground) {
                        preview.payload = None;
                        drop(preview);
                        state.queue_preview_hide();
                    }
                }
                if state.main_frame_ready.load(Ordering::Acquire)
                    && dock.edge.ready()
                    && dock.floating.ready()
                {
                    if let Some(action) = dock.show_action.take() {
                        if let Some(app) = state.app.get() {
                            app.state::<crate::AppState>().updater.wake();
                        }
                        dock.show(&state, &action);
                    }
                }
                if state.main_frame_ready.load(Ordering::Acquire) {
                    dock.update(&state, foreground);
                }
                let binding = dock.confirmed_target.filter(|(window, _)| {
                    MAIN_DOCKED.load(Ordering::Acquire)
                        && dock.target_context
                        && dock.target == Some(hwnd(*window))
                });
                {
                    let mut previous = state.main_dock_delivery.lock().unwrap();
                    if previous.is_some() && *previous != binding {
                        delivery_click::invalidate();
                    }
                    *previous = binding;
                }
                if dock.original_rect.is_some() {
                    // 启动即吸附时由侧栏高度模式决定纵向尺寸，只沿用已恢复的逻辑宽度。
                    state.window_size.lock().unwrap().restore_pending = false;
                }
                if !dock.standalone_pending.load(Ordering::Acquire) {
                    state.remember_main_size(false);
                }
                dock.notify_layout(&state);
                if let Some(windows) = state.windows.get() {
                    dock.floating.update(&state, hwnd(windows.0));
                }
                dock.update_common(&state, foreground);
                dock.notify_delivery_visibility(&state);
                let current = if owned {
                    state.target.lock().unwrap().clone()
                } else {
                    last_external.clone()
                };
                let valid = current.as_ref().is_none_or(|t| {
                    let window = hwnd(t.hwnd);
                    IsWindowVisible(window).as_bool()
                        && !IsIconic(window).as_bool()
                        && pid(window) == t.pid
                        && pid(hwnd(t.focus)) == t.pid
                        && (owned || foreground == window || foreground.0.is_null())
                });
                let target = (binding, current, valid);
                if last_delivery_target.as_ref() != Some(&target) {
                    let status = NativeState::describe_target(binding, target.1.clone(), valid);
                    last_delivery_target = Some(target);
                    *state.target_status.lock().unwrap() = status.clone();
                    if let Some(app) = state.app.get() {
                        let _ = app.emit_to("main", "delivery-target-status", status);
                    }
                }
                // 移动事件丢失时短时补采，停稳后恢复常规巡检。
                let moving = last_move.is_some_and(|t| t.elapsed() < Duration::from_millis(80));
                std::thread::park_timeout(Duration::from_millis(if moving { 12 } else { 30 }));
            }
            let _ = keyboard.join();
            let _ = mouse.join();
            for id in 1..=3 {
                let _ = UnregisterHotKey(None, id);
            }
        }
    }

    #[derive(Clone, Copy)]
    enum SearchReturn {
        Hidden,
        Minimized(bool),
        Edge,
    }

    /// 企业微信识别仅出现在吸附模块。位置使用物理像素，内容尺寸按各面板自身 DPI 换算。
    /// 目标与面板可分处不同显示器；始终固定贴在外侧，自定义高度只调整纵向位置。
    #[derive(Default)]
    pub(super) struct Dock {
        target: Option<HWND>,
        target_frame: Option<(HWND, RECT)>,
        confirmed_target: Option<(i64, u32)>,
        probe: super::dock_target::DockTargetProbe,
        last_target: Option<(i64, u32)>,
        /// 闪语窗口只能延续刚才正在使用的目标，不能让独立窗口吸附到后台的旧目标。
        target_context: bool,
        original_rect: Option<RECT>,
        width: super::docking::DockWidth,
        main_follow: FollowQueue,
        common_follow: FollowQueue,
        common_unused: Option<Instant>,
        common_pending: Arc<AtomicBool>,
        main_hidden: Option<Instant>,
        suspended: bool,
        delivery_visibility: Option<(bool, bool)>,
        /// 只为本次进程首次独立显示定位；随后唤起保留用户移动的位置。
        standalone_positioned: Arc<AtomicBool>,
        /// 首次定位与显示在同一个界面线程动作中完成；完成前轮询不得提前显示旧位置。
        standalone_pending: Arc<AtomicBool>,
        /// 独立贴边状态不能复用目标吸附的宽度、原始矩形或手动隐藏模式。
        edge: super::edge_hide::EdgeHide,
        /// 托盘选择在主动最小化时固定；小条开关可在最小化期间独立更新。
        minimize: Option<bool>,
        show_action: Option<String>,
        move_side: Option<bool>,
        left_side: bool,
        refresh_side: bool,
        last_layout: Option<bool>,
        search_id: u64,
        search_return: Option<SearchReturn>,
        restore_edge: bool,
        floating: super::minimized_float::FloatingWindow,
    }
    impl Dock {
        unsafe fn before_search(&self, state: &NativeState) -> Option<SearchReturn> {
            let main = hwnd(state.windows.get()?.0);
            if state.settings.read().unwrap().dock_active()
                && self.visible_target(GetForegroundWindow()).is_some()
            {
                return None;
            }
            if state.minimized.load(Ordering::Acquire) || IsIconic(main).as_bool() {
                Some(SearchReturn::Minimized(
                    state.float_dismissed.load(Ordering::Acquire),
                ))
            } else if self.edge.collapsed() {
                Some(SearchReturn::Edge)
            } else if !IsWindowVisible(main).as_bool()
                || *state.display_mode.lock().unwrap() == DisplayMode::Hidden
            {
                Some(SearchReturn::Hidden)
            } else {
                None
            }
        }
        fn notify_layout(&mut self, state: &NativeState) {
            let layout = self.left_side;
            if self.last_layout != Some(layout) {
                self.last_layout = Some(layout);
                if let Some(app) = state.app.get() {
                    let _ = app.emit_to("main", "standalone-layout", layout);
                }
            }
        }
        /// 无激活显示不保证触发 WebView 的可见性事件，按实际窗口状态刷新回执去向。
        unsafe fn notify_delivery_visibility(&mut self, state: &NativeState) {
            let Some(windows) = state.windows.get() else {
                return;
            };
            let visible = |handle| {
                let window = hwnd(handle);
                IsWindowVisible(window).as_bool() && !IsIconic(window).as_bool()
            };
            let current = (
                visible(windows.0),
                visible(windows.1.load(Ordering::Acquire)),
            );
            if self.delivery_visibility.map(|previous| previous.0) != Some(current.0) {
                self.main_hidden = (!current.0).then(Instant::now);
                self.suspended = false;
                if let Some(app) = state.app.get() {
                    crate::window_sessions::main_visibility(app, current.0, false);
                }
            }
            if !self.suspended
                && self
                    .main_hidden
                    .is_some_and(|since| since.elapsed() >= Duration::from_secs(15))
            {
                if let Some(app) = state.app.get() {
                    self.suspended = true;
                    crate::window_sessions::main_visibility(app, false, true);
                }
            }
            if self.delivery_visibility.replace(current) != Some(current) {
                if let Some(app) = state.app.get() {
                    let _ = app.emit("delivery-notices-changed", ());
                }
            }
        }
        /// 两处面板共用进程及窗口类型结论；同进程图片／视频窗口不能借用后台聊天关系。
        unsafe fn reconnect(
            &mut self,
            state: &NativeState,
            foreground: HWND,
            previous: &crate::model::Settings,
            settings: &crate::model::Settings,
        ) {
            if *state.display_mode.lock().unwrap() == DisplayMode::Hidden {
                return;
            }
            // 只切换展示关系，不将探测到的窗口写入实际投递的焦点快照。
            if self
                .probe
                .reconnect(self.last_target, foreground, previous, settings)
            {
                self.target_context = true;
                let mut mode = state.display_mode.lock().unwrap();
                if settings.dock_active() && *mode != DisplayMode::Hidden {
                    *mode = DisplayMode::Automatic;
                }
            }
        }
        unsafe fn refresh_target(&mut self, state: &NativeState, foreground: HWND) {
            self.target_frame = None;
            let extend = self.target_context
                && (foreground.0.is_null() || pid(foreground) == std::process::id());
            self.probe.observe(foreground, extend);
            self.confirmed_target = self.probe.confirmed(&state.settings.read().unwrap());
            if self.confirmed_target.is_some() {
                self.last_target = self.confirmed_target;
            }
            self.target = self.confirmed_target.map(|(window, _)| hwnd(window));
        }
        /// 仅跟随可见、未最小化且当前正在使用的目标。编辑闪语时保持目标关系，切换其他程序隐藏。
        unsafe fn visible_target(&self, foreground: HWND) -> Option<HWND> {
            self.target.filter(|target| {
                IsWindow(Some(*target)).as_bool()
                    && IsWindowVisible(*target).as_bool()
                    && !IsIconic(*target).as_bool()
                    // 激活切换期间前台句柄可短暂为空；保留已建立的关系，避免点击侧栏时反向隐藏窗口。
                    && (foreground == *target
                        || (self.target_context
                            && (foreground.0.is_null()
                                || pid(foreground) == std::process::id())))
            })
        }
        /// 手动启动、托盘及快捷键请求允许激活主窗口。先恢复显示模式与几何，再交出焦点。
        unsafe fn show(&mut self, state: &Arc<NativeState>, action: &str) {
            let Some(windows) = state.windows.get() else {
                return;
            };
            let main = hwnd(windows.0);
            let foreground = GetForegroundWindow();
            if action == "common"
                && foreground != main
                && state.settings.read().unwrap().dock_common
                && IsWindowVisible(hwnd(windows.1.load(Ordering::Acquire))).as_bool()
            {
                let _ = SetForegroundWindow(hwnd(windows.1.load(Ordering::Acquire)));
                if let Some(app) = state.app.get() {
                    let _ = app.emit_to("common-dock", "ui-action", "common");
                }
                return;
            }
            state.minimized.store(false, Ordering::Release);
            self.minimize = None;
            self.edge.reveal();
            *state.display_mode.lock().unwrap() = if state.settings.read().unwrap().dock_active()
                && self.visible_target(foreground).is_some()
            {
                DisplayMode::Automatic
            } else {
                DisplayMode::Standalone
            };
            if IsIconic(main).as_bool() {
                let _ = ShowWindow(main, SW_RESTORE);
            }
            self.update(state, foreground);
            // 无激活 WebView 的点击应由窗口所属线程完成激活；后台跟随和拖动不进入此路径。
            let native = state.clone();
            let handle = main.0 as i64;
            if let Some(app) = state.app.get() {
                if let Err(error) = app.run_on_main_thread(move || {
                    if native.minimized.load(Ordering::Acquire)
                        || *native.display_mode.lock().unwrap() == DisplayMode::Hidden
                    {
                        return;
                    }
                    let main = hwnd(handle);
                    if !IsWindowVisible(main).as_bool() || IsIconic(main).as_bool() {
                        return;
                    }
                    let _ = ShowWindow(main, SW_RESTORE);
                    if !SetForegroundWindow(main).as_bool() {
                        log::warn!("闪语已显示，但系统暂未允许切换输入焦点。");
                    }
                }) {
                    state.notify_error(format!("闪语已显示，但暂时无法激活窗口：{error}"));
                }
            }
            if let Some(app) = state.app.get() {
                if self.suspended {
                    crate::window_sessions::main_visibility(app, true, false);
                }
                app.state::<Arc<crate::startup::LaunchIntent>>()
                    .mark_shown();
                if action == "search" && self.search_return.is_some() {
                    let _ = app.emit("ui-action", format!("search:{}", self.search_id));
                } else {
                    let _ = app.emit("ui-action", action);
                }
            }
        }
        /// 排除 Windows 阴影与不可见的调整大小边框，以屏幕上实际可见的边缘贴齐。
        unsafe fn target_frame(&mut self, target: HWND) -> windows::core::Result<RECT> {
            if let Some((_, frame)) = self.target_frame.filter(|(hwnd, _)| *hwnd == target) {
                return Ok(frame);
            }
            let rect = Self::frame(target)?;
            self.target_frame = Some((target, rect));
            Ok(rect)
        }
        pub(super) unsafe fn frame(target: HWND) -> windows::core::Result<RECT> {
            let mut rect = RECT::default();
            if DwmGetWindowAttribute(
                target,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                std::ptr::from_mut(&mut rect).cast(),
                size_of::<RECT>() as u32,
            )
            .is_err()
            {
                GetWindowRect(target, &mut rect)?;
            }
            Ok(rect)
        }
        // 底栏只有在找到可跟随的聊天窗口后才创建。短暂切换前台保留实例，
        // 创建或销毁期间不重复排队，也不在键盘钩子里调用 WebView API。
        fn set_common_window(&mut self, state: &Arc<NativeState>, needed: bool) {
            let Some(app) = state.app.get() else { return };
            if self.common_pending.swap(true, Ordering::AcqRel) {
                return;
            }
            let pending = self.common_pending.clone();
            let native = state.clone();
            let queued = app.clone();
            if app
                .run_on_main_thread(move || {
                    let handle = &native.windows.get().unwrap().1;
                    let result = (|| -> Result<()> {
                        if !needed {
                            if let Some(window) = queued.get_webview_window("common-dock") {
                                window.destroy().map_err(|e| e.to_string())?;
                            }
                            handle.store(0, Ordering::Release);
                            return Ok(());
                        }
                        let frame = crate::startup::first_frame(&queued, "common-dock");
                        let window = tauri::WebviewWindowBuilder::new(
                            &queued,
                            "common-dock",
                            tauri::WebviewUrl::App("index.html#common-dock".into()),
                        )
                        .title("常用短语 · 闪语")
                        .inner_size(600.0, 34.0)
                        .transparent(true)
                        .no_redirection_bitmap(true)
                        .decorations(false)
                        .resizable(false)
                        .skip_taskbar(true)
                        .focused(false)
                        .visible(false)
                        .general_autofill_enabled(false)
                        .browser_accelerator_keys(false)
                        .build()
                        .map_err(|e| e.to_string())?;
                        let init = (|| -> Result<()> {
                            let bar = window.hwnd().map_err(|e| e.to_string())?;
                            unsafe {
                                background_window(bar)?;
                            }
                            install_webview_shortcuts(&window, native.clone())?;
                            // 先完成底栏内容测量和材质初始化，再交给跟随线程定位显示。
                            let ready = pending.clone();
                            let state = native.clone();
                            let id = bar.0 as i64;
                            tauri::async_runtime::spawn(async move {
                                let _ = frame.await;
                                state.windows.get().unwrap().1.store(id, Ordering::Release);
                                ready.store(false, Ordering::Release);
                                if let Some(monitor) = MONITOR_THREAD.get() {
                                    monitor.unpark();
                                }
                            });
                            Ok(())
                        })();
                        if init.is_err() {
                            let _ = window.destroy();
                        }
                        init
                    })();
                    if let Err(error) = result {
                        native.notify_error(format!("常用短语栏切换失败：{error}"));
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(Duration::from_secs(10)).await;
                            pending.store(false, Ordering::Release);
                        });
                    } else if !needed {
                        pending.store(false, Ordering::Release);
                    }
                })
                .is_err()
            {
                self.common_pending.store(false, Ordering::Release);
            }
        }
        /// 独立横条不改变聊天窗口的焦点；即使主窗口没有左右吸附，也可跟随底边。
        /// 常用短语固定贴在目标下方，投递通知向上展开。
        unsafe fn update_common(&mut self, state: &Arc<NativeState>, foreground: HWND) {
            let Some(windows) = state.windows.get() else {
                return;
            };
            let bar = hwnd(windows.1.load(Ordering::Acquire));
            let target = self.visible_target(foreground).filter(|_| {
                let settings = state.settings.read().unwrap();
                // 后台启动仍可自动跟随，只有用户主动隐藏才同时收起底部面板。
                settings.dock_common && *state.display_mode.lock().unwrap() != DisplayMode::Hidden
            });
            let Some(target) = target else {
                self.common_follow.cancel();
                if !bar.0.is_null() {
                    if IsWindowVisible(bar).as_bool() {
                        let _ = ShowWindow(bar, SW_HIDE);
                    }
                    let unused = self.common_unused.get_or_insert_with(Instant::now);
                    if unused.elapsed() >= Duration::from_secs(30)
                        || *state.display_mode.lock().unwrap() == DisplayMode::Hidden
                        || !state.settings.read().unwrap().dock_common
                    {
                        self.set_common_window(state, false);
                    }
                }
                return;
            };
            self.common_unused = None;
            if bar.0.is_null() {
                self.common_follow.cancel();
                self.set_common_window(state, true);
                return;
            }
            let Ok(target_rect) = self.target_frame(target) else {
                return;
            };
            let mut current = RECT::default();
            if GetWindowRect(bar, &mut current).is_err() {
                return;
            }
            // 内容高度来自底栏 WebView 的 DIP，必须使用底栏自身 DPI，避免目标 DPI 模式不同而裁短内容。
            // 跨屏后下一轮重新读取 DPI 和边框，沿用异步定位，不重复处理系统的 DPI 通知。
            let (height, above_height) = *state.common_geometry.lock().unwrap();
            let mut desired = super::docking::bottom_bounds(
                &target_rect,
                height,
                above_height,
                GetDpiForWindow(bar),
            );
            let Ok(frame) = Self::frame(bar) else {
                return;
            };
            // 可见原生边框也占高度；前端上报的是客户区内容，不能让底部控件被这一圈边框裁掉。
            let mut client = RECT::default();
            if GetClientRect(bar, &mut client).is_ok() {
                desired.bottom +=
                    ((frame.bottom - frame.top) - (client.bottom - client.top)).max(0);
            }
            let main = hwnd(windows.0);
            let expanded = above_height > 0;
            let reference = if !expanded
                && self.original_rect.is_some()
                && IsWindowVisible(main).as_bool()
                && !IsIconic(main).as_bool()
            {
                main
            } else {
                target
            };
            self.common_follow.update(
                state,
                FollowPosition {
                    window: bar.0 as i64,
                    reference: reference.0 as i64,
                    before: expanded,
                    topmost: GetWindowLongPtrW(target, GWL_EXSTYLE) & WS_EX_TOPMOST.0 as isize != 0,
                    bounds: super::docking::window_bounds_for_frame(&desired, &current, &frame),
                },
                current,
            );
        }
        /// 返回异步恢复使用的矩形及 DPI，首次独立定位不再读回尚未处理的旧侧栏位置。
        unsafe fn restore(
            &mut self,
            main: HWND,
            pinned: bool,
            restore_layout: bool,
        ) -> Result<Option<(RECT, u32)>> {
            if let Some(original) = self.original_rect {
                let mut current = RECT::default();
                GetWindowRect(main, &mut current)
                    .map_err(|e| format!("无法读取吸附窗口的当前尺寸：{e}"))?;
                let dpi = GetDpiForWindow(main).max(96);
                // 跟随目标跨屏后，旧独立坐标和旧 DPI 已不再适用；以当前侧栏所在屏幕为准。
                let monitor = MonitorFromWindow(main, MONITOR_DEFAULTTONEAREST);
                let mut info = MONITORINFO {
                    cbSize: size_of::<MONITORINFO>() as u32,
                    ..Default::default()
                };
                if !GetMonitorInfoW(monitor, &mut info).as_bool() {
                    return Err("无法读取吸附窗口当前屏幕的工作区。".into());
                }
                let same_monitor = MonitorFromRect(&original, MONITOR_DEFAULTTONEAREST) == monitor;
                let rect = super::docking::undocked_bounds(
                    same_monitor.then_some(&original),
                    &current,
                    &info.rcWork,
                );
                SetWindowPos(
                    main,
                    Some(if pinned { HWND_TOPMOST } else { HWND_NOTOPMOST }),
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    SWP_NOACTIVATE
                        | SWP_ASYNCWINDOWPOS
                        | if restore_layout {
                            SWP_NOSIZE | SWP_NOMOVE
                        } else {
                            SET_WINDOW_POS_FLAGS(0)
                        },
                )
                .map_err(|e| format!("无法恢复闪语独立窗口的位置和尺寸：{e}"))?;
                self.original_rect = None;
                self.width = Default::default();
                return Ok((!restore_layout).then_some((rect, dpi)));
            }
            Ok(None)
        }
        /// 独立窗口先在前台所在屏幕定位再显示；尺寸随目标 DPI 换算，工作区排除任务栏。
        unsafe fn position_standalone(
            &mut self,
            state: &Arc<NativeState>,
            main: HWND,
            foreground: HWND,
            restored: Option<(RECT, u32)>,
            preserve_size: bool,
        ) -> Result<()> {
            if self.standalone_positioned.load(Ordering::Acquire) {
                return Ok(());
            }
            let placement = state.window_size.lock().unwrap().standalone.clone();
            let saved_monitor = placement.as_ref().and_then(|p| standalone::monitor_for(p));
            let monitor = if let Some(saved) = saved_monitor {
                saved
            } else if !foreground.0.is_null() && IsWindow(Some(foreground)).as_bool() {
                MonitorFromWindow(foreground, MONITOR_DEFAULTTONEAREST)
            } else {
                let mut point = POINT::default();
                if GetCursorPos(&mut point).is_ok() {
                    MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST)
                } else {
                    // 切换输入桌面时可能同时失去前台窗口和鼠标读取权限，仍需完成唤醒。
                    MonitorFromWindow(main, MONITOR_DEFAULTTONEAREST)
                }
            };
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(monitor, &mut info).as_bool() {
                return Err("无法读取当前屏幕工作区。".into());
            }
            let mut rect = RECT::default();
            GetWindowRect(main, &mut rect).map_err(|e| format!("无法读取主窗口尺寸：{e}"))?;
            // 恢复定位是异步消息；使用刚提交的最新宽高及其 DPI，避免读回旧矩形后二次缩放。
            let current_dpi = if let Some((bounds, dpi)) = restored {
                rect = bounds;
                dpi
            } else {
                GetDpiForWindow(main).max(96)
            };
            let (mut dpi, mut dpi_y) = (current_dpi, current_dpi);
            let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut dpi_y);
            let width =
                ((rect.right - rect.left) as f64 * dpi as f64 / current_dpi as f64).round() as i32;
            let height =
                ((rect.bottom - rect.top) as f64 * dpi as f64 / current_dpi as f64).round() as i32;
            let mut bounds = super::docking::standalone_bounds(&info.rcWork, width, height, dpi);
            if restored.is_some() || preserve_size {
                // 首次显示前已经吸附过时，也保留最新尺寸；超出工作区不擅自压缩。
                bounds.right = bounds.left + width;
                bounds.bottom = bounds.top + height;
            }
            let app = state.app.get().ok_or("Windows服务尚未启动。")?;
            let handle = main.0 as i64;
            let placement = placement.filter(|_| saved_monitor.is_some());
            self.refresh_side = true;
            self.restore_edge =
                placement.as_ref().is_some_and(|p| p.edge.is_some()) && saved_monitor.is_some();
            let pending = self.standalone_pending.clone();
            let positioned = self.standalone_positioned.clone();
            let native = state.clone();
            pending.store(true, Ordering::Release);
            if let Err(error) = app.run_on_main_thread(move || {
                if !native.minimized.load(Ordering::Acquire)
                    && *native.display_mode.lock().unwrap() != DisplayMode::Hidden
                {
                    let main = hwnd(handle);
                    let saved = {
                        let size = native.window_size.lock().unwrap();
                        (size.restore_pending && restored.is_none())
                            .then_some(size.current)
                            .flatten()
                    };
                    let mut bounds = bounds;
                    if let Some(size) = saved {
                        // 在首次显示前刷新隐藏窗口的非客户区，按真实边框恢复尺寸并重新居中。
                        // 否则先用含系统标题栏的高度定位，显示后补差会再跳动30DIP。
                        let _ = SetWindowPos(
                            main,
                            None,
                            0,
                            0,
                            0,
                            0,
                            SWP_FRAMECHANGED
                                | SWP_NOMOVE
                                | SWP_NOSIZE
                                | SWP_NOZORDER
                                | SWP_NOACTIVATE,
                        );
                        let mut outer = RECT::default();
                        let mut client = RECT::default();
                        if GetWindowRect(main, &mut outer).is_ok()
                            && GetClientRect(main, &mut client).is_ok()
                        {
                            let scale = f64::from(dpi) / f64::from(GetDpiForWindow(main).max(96));
                            let width = (size.width * f64::from(dpi) / 96.0
                                + f64::from(outer.right - outer.left - client.right) * scale)
                                .round() as i32;
                            let height = (size.height * f64::from(dpi) / 96.0
                                + f64::from(outer.bottom - outer.top - client.bottom) * scale)
                                .round() as i32;
                            bounds =
                                super::docking::standalone_bounds(&info.rcWork, width, height, dpi);
                            bounds.right = bounds.left + width;
                            bounds.bottom = bounds.top + height;
                        }
                    }
                    if let Some(saved) = placement {
                        let mut outer = RECT::default();
                        if GetWindowRect(main, &mut outer).is_ok() {
                            let scale = f64::from(dpi) / f64::from(GetDpiForWindow(main).max(96));
                            bounds = standalone::place(
                                &saved,
                                info.rcWork,
                                dpi,
                                bounds,
                                standalone::insets(main, outer, scale),
                            );
                        }
                    }
                    // 不在后台先排异步定位再同步显示，否则第一帧可能暴露左侧默认坐标。
                    if let Err(error) = SetWindowPos(
                        main,
                        None,
                        bounds.left,
                        bounds.top,
                        bounds.right - bounds.left,
                        bounds.bottom - bounds.top,
                        SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                    ) {
                        native.notify_error(format!("无法将主窗口定位到屏幕右侧：{error}"));
                    } else {
                        positioned.store(true, Ordering::Release);
                    }
                }
                pending.store(false, Ordering::Release);
            }) {
                self.standalone_pending.store(false, Ordering::Release);
                return Err(format!("无法安排主窗口首次显示：{error}"));
            }
            Ok(())
        }
        unsafe fn update_standalone(&mut self, state: &NativeState, main: HWND, foreground: HWND) {
            if self.restore_edge {
                self.restore_edge = false;
                self.edge.restore();
            }
            if self.move_side.is_some() && !self.edge.clear(state, main) {
                return;
            }
            let moved = STANDALONE_MOVED.swap(false, Ordering::AcqRel);
            if moved {
                self.edge.restore();
                self.search_return = None;
            }
            self.edge.update(state, main, foreground);
            if IsIconic(main).as_bool() || IsZoomed(main).as_bool() {
                return;
            }
            if !moved
                && self.move_side.is_none()
                && self.last_layout.is_some()
                && !self.refresh_side
            {
                return;
            }
            let Ok(mut frame) = Self::frame(main) else {
                return;
            };
            let Some(work) = dock_work_area(&frame) else {
                return;
            };
            let dpi = GetDpiForWindow(main).max(96);
            let side = self.move_side.take();
            if let Some(left) = side {
                let mut outer = RECT::default();
                if GetWindowRect(main, &mut outer).is_err() {
                    return;
                }
                let margin = (12.0 * f64::from(dpi) / 96.0).round() as i32;
                let dx = if left {
                    work.left + margin - frame.left
                } else {
                    work.right - margin - frame.right
                };
                if SetWindowPos(
                    main,
                    None,
                    outer.left + dx,
                    outer.top,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                )
                .is_err()
                {
                    state.notify_error("移动窗口失败，请重新拖动到屏幕边缘。".into());
                    return;
                }
                frame.left += dx;
                frame.right += dx;
            }
            self.refresh_side = false;
            self.left_side = frame.left - work.left < work.right - frame.right;
            if moved || side.is_some() {
                if let Some(placement) = standalone::record(frame, dpi, self.edge.edge_side()) {
                    state.window_size.lock().unwrap().set_placement(placement);
                }
            }
        }
        unsafe fn update(&mut self, state: &Arc<NativeState>, foreground: HWND) {
            let Some(windows) = state.windows.get() else {
                return;
            };
            let main = hwnd(windows.0);
            if !self.edge.ready()
                || !self.floating.ready()
                || self.standalone_pending.load(Ordering::Acquire)
            {
                self.main_follow.cancel();
                return;
            }
            // 最小化必须在裁剪和贴边定位结束后执行，否则待处理的定位会覆盖系统最小化。
            if state.minimized.load(Ordering::Acquire) {
                self.main_follow.cancel();
                if self.edge.clear(state, main) {
                    if let Some(tray) = self.minimize.take() {
                        self.floating.minimize(state, main, tray);
                    }
                }
                return;
            }
            let settings = state.settings.read().unwrap().clone();
            // Tauri 修改可调整大小／置顶属性时可能重建扩展样式，在任何再次显示前恢复后台语义。
            if let Err(error) = background_window(main) {
                state.notify_error(error);
                return;
            }
            let target = self.visible_target(foreground);
            let visible = IsWindowVisible(main).as_bool();
            let (show, mode) = {
                let mut mode = state.display_mode.lock().unwrap();
                if !settings.dock_active()
                    && self.original_rect.is_some()
                    && *mode != DisplayMode::Hidden
                {
                    *mode = DisplayMode::Standalone;
                }
                let target_active = target.is_some_and(|target| foreground == target);
                let show = mode.update(settings.dock_active(), target.is_some(), target_active);
                (show, *mode)
            };
            self.target_context = target.is_some() && mode != DisplayMode::Hidden;
            if !settings.dock_active() || mode == DisplayMode::Standalone {
                self.main_follow.cancel();
                MAIN_DOCKED.store(false, Ordering::Release);
                DOCK_DRAGGING.store(false, Ordering::Release);
                DOCK_ADJUSTED.store(false, Ordering::Release);
                DOCK_WIDTH_CHANGED.store(false, Ordering::Release);
                if !show && !self.edge.clear(state, main) {
                    return;
                }
                let restore_layout = self.original_rect.is_some()
                    && state.window_size.lock().unwrap().current.is_some();
                let restored = match self.restore(main, settings.pinned, restore_layout) {
                    Ok(restored) => restored,
                    Err(error) => {
                        state.notify_error(error);
                        return;
                    }
                };
                if restore_layout {
                    // 重新使用首次定位路径，按独立窗口所属屏幕的 DPI 恢复客户区尺寸。
                    self.standalone_positioned.store(false, Ordering::Release);
                    state.window_size.lock().unwrap().restore_pending = true;
                } else if !settings.dock_active() && restored.is_some() {
                    // 主动解除吸附已经选定当前位置；首次独立显示也不能再按其他前台窗口跨屏定位。
                    self.standalone_positioned.store(true, Ordering::Release);
                }
                if show {
                    let preserve_size = state.window_size.lock().unwrap().current.is_some();
                    if let Err(error) =
                        self.position_standalone(state, main, foreground, restored, preserve_size)
                    {
                        state.notify_error(error);
                        return;
                    }
                    if self.standalone_pending.load(Ordering::Acquire) {
                        return;
                    }
                }
                if show && !visible && !self.edge.parked() {
                    let _ = ShowWindow(main, SW_SHOWNOACTIVATE);
                } else if !show && visible {
                    let _ = ShowWindow(main, SW_HIDE);
                }
                if show {
                    self.update_standalone(state, main, foreground);
                }
                return;
            }
            if !self.edge.clear(state, main) {
                self.main_follow.cancel();
                return;
            }
            if !show {
                self.main_follow.cancel();
                if visible {
                    let _ = ShowWindow(main, SW_HIDE);
                }
                if self
                    .target
                    .is_some_and(|target| !IsWindow(Some(target)).as_bool())
                {
                    self.target = None;
                }
                return;
            }
            let Some(target) = target else {
                return;
            };
            let Ok(r) = self.target_frame(target) else {
                return;
            };
            DOCK_LEFT.store(settings.dock_side == "left", Ordering::Release);
            CUSTOM_DOCK_HEIGHT.store(settings.custom_dock_height, Ordering::Release);
            if DOCK_DRAGGING.load(Ordering::Acquire) {
                self.main_follow.cancel();
                return;
            }
            let adjusted = DOCK_ADJUSTED.swap(false, Ordering::AcqRel);
            let resized = DOCK_WIDTH_CHANGED.swap(false, Ordering::AcqRel);
            let mut m = RECT::default();
            if GetWindowRect(main, &mut m).is_err() {
                return;
            }
            // 非托盘最小化保持最小化状态，自动跟随不擅自还原；明确唤起时由 show 恢复。
            if IsIconic(main).as_bool() {
                self.main_follow.cancel();
                return;
            }
            // 主窗口若被系统或外部操作最大化，先异步还原且不激活，下一轮再读取正常尺寸。
            // 不能用 SetWindowPos 直接缩小最大化窗口，否则 WebView 仍保留全屏尺寸而显示空白。
            if IsZoomed(main).as_bool() {
                self.main_follow.cancel();
                let _ = ShowWindowAsync(main, SW_SHOWNOACTIVATE);
                return;
            }
            self.search_return = None;
            self.move_side = None;
            if self.original_rect.is_none() {
                let mut size = state.window_size.lock().unwrap();
                // 首次启动即跟随时，隐藏窗口尚有系统标题栏，使用配置的独立客户区尺寸。
                if size.current.is_none() {
                    if let Some(window) = state
                        .app
                        .get()
                        .and_then(|app| app.config().app.windows.iter().find(|w| w.label == "main"))
                    {
                        size.current = Some(crate::window_size::Size {
                            width: window.width,
                            height: window.height,
                        });
                    }
                }
                self.width.restore(size.dock_width);
                self.original_rect = Some(m);
            }
            MAIN_DOCKED.store(true, Ordering::Release);
            let Ok(frame) = Self::frame(main) else {
                return;
            };
            let dpi = GetDpiForWindow(main).max(96);
            self.width
                .observe(m.right - m.left, dpi, settings.free_resize && resized);
            if let Some(width) = self.width.logical() {
                state.window_size.lock().unwrap().set_dock_width(width);
            }
            // 逻辑外框宽度与侧栏自身的界面缩放一致；目标窗口 DPI 可能固定，或目标与侧栏分处不同屏幕。
            // DPI 通知完成后下一轮自动校正，边框补偿和跟随定位不反写用户宽度。
            let width = (self.width.physical(dpi)
                - ((m.right - m.left) - (frame.right - frame.left)))
                .max(1);
            let left = settings.dock_side == "left";
            // 从贴合边选屏，避免旧宽度跨过屏幕分界后又反过来改变限宽依据。
            let seam = super::docking::sidebar_bounds(&r, 1, left);
            let mut bounds = super::docking::sidebar_bounds(&r, width, left);
            if let Some(work) = dock_work_area(&seam) {
                let mut client = RECT::default();
                if (bounds.left < work.left || bounds.right > work.right)
                    && GetClientRect(main, &mut client).is_ok()
                {
                    let border = (frame.right - frame.left) - client.right;
                    let minimum = (300.0 * f64::from(dpi) / 96.0).round() as i32 + border;
                    super::docking::limit_sidebar_width(&mut bounds, work, left, minimum);
                }
            }
            if settings.custom_dock_height {
                // 以即将贴靠的侧栏选择工作区，避免目标最大化时错误地使用主屏高度。
                if let Some(work) = dock_work_area(&bounds) {
                    let mut size = state.window_size.lock().unwrap();
                    if adjusted || size.dock.is_none() {
                        let initial = if adjusted { frame } else { bounds };
                        size.set_dock(crate::window_size::DockPlacement::from_frame(
                            initial, work, dpi,
                        ));
                    }
                    if let Some(placement) = size.dock {
                        placement.apply(&mut bounds, work, dpi);
                    }
                }
            }
            // 吸附期间层级由目标决定，独立窗口的置顶选择留到恢复时应用。
            self.main_follow.update(
                state,
                FollowPosition {
                    window: main.0 as i64,
                    reference: target.0 as i64,
                    before: false,
                    topmost: GetWindowLongPtrW(target, GWL_EXSTYLE) & WS_EX_TOPMOST.0 as isize != 0,
                    bounds: super::docking::window_bounds_for_frame(&bounds, &m, &frame),
                },
                m,
            );
        }
    }

    fn set_startup(enabled: bool) -> Result<()> {
        // 自动验收使用隔离数据目录，同时避免修改用户真实的开机启动项。
        #[cfg(debug_assertions)]
        if crate::test_data_dir().is_some() {
            return if enabled {
                Err("隔离验收环境不修改系统开机启动。".into())
            } else {
                Ok(())
            };
        }
        unsafe {
            let mut key = HKEY::default();
            let sub = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
            let name = wide("QuickPhrase");
            let legacy_name = wide("Shanyu");
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                PCWSTR(sub.as_ptr()),
                None,
                PCWSTR::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                None,
                &mut key,
                None,
            )
            .ok()
            .map_err(|e| format!("开机启动设置无法写入：{e}"))?;
            let result = if enabled {
                let exe = std::env::current_exe().map_err(|e| format!("程序路径无法读取：{e}"))?;
                let text = wide(&format!("\"{}\" --autostart", exe.display()));
                let bytes = std::slice::from_raw_parts(text.as_ptr() as *const u8, text.len() * 2);
                RegSetValueExW(key, PCWSTR(name.as_ptr()), None, REG_SZ, Some(bytes))
                    .ok()
                    .map_err(|e| format!("开机启动设置失败：{e}"))
            } else {
                let code = RegDeleteValueW(key, PCWSTR(name.as_ptr()));
                if code == ERROR_FILE_NOT_FOUND {
                    Ok(())
                } else {
                    code.ok().map_err(|e| format!("开机启动设置无法删除：{e}"))
                }
            };
            // 旧版本使用拼音启动项；只有新入口写入成功后才移除，避免重复开机启动。
            let result = result.and_then(|_| {
                let code = RegDeleteValueW(key, PCWSTR(legacy_name.as_ptr()));
                if code == ERROR_FILE_NOT_FOUND {
                    Ok(())
                } else {
                    code.ok().map_err(|e| format!("旧开机启动项无法删除：{e}"))
                }
            });
            let _ = RegCloseKey(key);
            result
        }
    }

    /// 使用 Windows 文件关联打开文件，定位时交给资源管理器；不经过命令解释器。
    pub fn open_file(path: &str, reveal: bool) -> Result<()> {
        use windows::Win32::UI::Shell::ShellExecuteW;
        let source = Path::new(path);
        let parent = source.parent().ok_or("文件路径无效。")?;
        if (!reveal && !source.is_file()) || (reveal && !parent.is_dir()) {
            return Err("关联文件或所在文件夹已失效，请重新关联。".into());
        }
        let verb = wide("open");
        let program = wide(if reveal { "explorer.exe" } else { path });
        let args = wide(&if source.is_file() {
            format!("/select,\"{path}\"")
        } else {
            format!("\"{}\"", parent.display())
        });
        let result = unsafe {
            ShellExecuteW(
                None,
                PCWSTR(verb.as_ptr()),
                PCWSTR(program.as_ptr()),
                if reveal {
                    PCWSTR(args.as_ptr())
                } else {
                    PCWSTR::null()
                },
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize <= 32 {
            return Err(format!(
                "文件无法打开，Windows错误码：{}。",
                result.0 as isize
            ));
        }
        Ok(())
    }
    pub fn file_icon(path: &str, dir: &Path) -> Result<String> {
        unsafe {
            use windows::Win32::{Storage::FileSystem::FILE_ATTRIBUTE_NORMAL, UI::Shell::*};
            let extension = Path::new(path)
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("file")
                .to_lowercase();
            let safe = extension
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(20)
                .collect::<String>();
            let output = dir.join("thumbnails").join(format!("file-{safe}.png"));
            if output.is_file() {
                return Ok(output.to_string_lossy().into());
            }
            // 按文件类型查询关联图标，失效路径也有图标；避开 Shell 不支持的扩展路径前缀。
            let name = wide(&format!("file.{extension}"));
            let mut info = SHFILEINFOW::default();
            if SHGetFileInfoW(
                PCWSTR(name.as_ptr()),
                FILE_ATTRIBUTE_NORMAL,
                Some(&mut info),
                size_of::<SHFILEINFOW>() as u32,
                SHGFI_ICON | SHGFI_SMALLICON | SHGFI_USEFILEATTRIBUTES,
            ) == 0
            {
                return Err("无法读取文件系统图标。".into());
            }
            let dc = CreateCompatibleDC(None);
            let mut bits = std::ptr::null_mut();
            let bitmap_info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: 16,
                    biHeight: -16,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let bitmap =
                CreateDIBSection(Some(dc), &bitmap_info, DIB_RGB_COLORS, &mut bits, None, 0)
                    .map_err(|e| format!("文件图标无法创建：{e}"))?;
            let previous = SelectObject(dc, HGDIOBJ(bitmap.0));
            std::ptr::write_bytes(bits, 0, 16 * 16 * 4);
            let drawn = DrawIconEx(dc, 0, 0, info.hIcon, 16, 16, 0, None, DI_NORMAL).is_ok();
            let mut bytes = std::slice::from_raw_parts(bits as *const u8, 16 * 16 * 4).to_vec();
            for p in bytes.chunks_mut(4) {
                p.swap(0, 2);
                if p[3] == 0 && p[..3].iter().any(|c| *c != 0) {
                    p[3] = 255;
                }
            }
            SelectObject(dc, previous);
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
            let _ = DeleteDC(dc);
            let _ = DestroyIcon(info.hIcon);
            if !drawn {
                return Err("文件图标无法绘制。".into());
            }
            image::RgbaImage::from_raw(16, 16, bytes)
                .ok_or("图标数据无效。")?
                .save(&output)
                .map_err(|e| format!("文件图标缓存无法写入：{e}"))?;
            Ok(output.to_string_lossy().into())
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    pub fn monitor(state: Arc<NativeState>, rx: mpsc::Receiver<Control>) {
        state.notify_error("闪语客户端目前只支持 Windows 10／11 x64。".into());
        while let Ok(control) = rx.recv() {
            match control {
                Control::Settings(_, ack) => {
                    let _ = ack.send(Err("此功能需要 Windows。".into()));
                }
                Control::Show(_) | Control::Hide | Control::Minimize | Control::HideFloat => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delivery_buttons_only_match_the_current_client_and_exact_hit() {
        let buttons = DeliveryButtons {
            version: 1,
            width: 400,
            height: 300,
            rects: vec![[10, 15, 32, 41]],
            drag_indices: vec![],
            common_indices: vec![],
        };
        assert_eq!(buttons.hit(400, 300, 10, 15), Some(0));
        assert_eq!(buttons.hit(400, 300, 32, 15), None);
        assert_eq!(buttons.hit(400, 300, 15, 41), None);
        assert_eq!(buttons.hit(450, 300, 12, 16), None);
    }
    #[cfg(windows)]
    #[test]
    fn search_navigation_preserves_windows_ctrl_and_alt_meaning() {
        use windows::Win32::UI::Input::KeyboardAndMouse::{MOD_ALT, MOD_CONTROL, MOD_SHIFT};
        for (key, expected) in [("Q", MOD_ALT), ("Ctrl+Shift+F2", MOD_CONTROL | MOD_SHIFT)] {
            let binding = shanyu_team_model::search_shortcut::parse(key).unwrap();
            assert_eq!(platform::hotkey_modifiers(binding.modifiers), expected);
        }
    }
    #[test]
    fn management_windows_suspend_shortcuts_until_the_last_window_closes() {
        let windows = ManagementWindows::default();
        assert!(!windows.is_open());
        for handle in [
            &windows.teams,
            &windows.users,
            &windows.company,
            &windows.common_menu,
            &windows.search_history_confirm,
            &windows.quick_search,
        ] {
            handle.store(1, Ordering::Release);
            assert!(windows.is_open());
            handle.store(0, Ordering::Release);
        }
        windows.teams.store(1, Ordering::Release);
        windows.users.store(2, Ordering::Release);
        windows.teams.store(0, Ordering::Release);
        assert!(windows.is_open());
        windows.users.store(0, Ordering::Release);
        assert!(!windows.is_open());
    }
    #[test]
    fn settings_does_not_suspend_other_windows_but_management_operations_still_do() {
        let windows = ManagementWindows::default();
        windows.settings.store(1, Ordering::Release);
        assert!(!windows.is_open());
        assert!(!windows.blocks_edge_hide());
        for handle in [
            &windows.teams,
            &windows.users,
            &windows.company,
            &windows.common_menu,
            &windows.search_history_confirm,
            &windows.quick_search,
        ] {
            handle.store(2, Ordering::Release);
            assert!(windows.blocks_edge_hide());
            handle.store(0, Ordering::Release);
        }
    }
    #[test]
    fn background_start_and_target_lifecycle_follow_without_manual_hide() {
        let mut mode = DisplayMode::default();
        assert!(!mode.update(false, false, false)); // 未开启吸附也不能前台启动。
        assert!(!mode.update(true, false, false)); // 暂无目标。
        assert!(mode.update(true, true, true)); // 目标激活，无需手动唤起。
        assert!(mode.update(true, true, false)); // 正在使用闪语及其编辑窗口。
        assert!(!mode.update(true, false, false)); // 最小化、关闭或切到其他程序。
        assert!(mode.update(true, true, true)); // 恢复目标。
    }
    #[test]
    fn independent_show_waits_for_target_activation_and_manual_hide_is_sticky() {
        let mut mode = DisplayMode::Standalone;
        assert!(mode.update(true, false, false));
        assert!(mode.update(true, true, false)); // 可见但未激活的旧目标不打断独立显示。
        assert_eq!(mode, DisplayMode::Standalone);
        assert!(mode.update(true, true, true));
        assert_eq!(mode, DisplayMode::Automatic);
        assert!(!mode.update(true, false, false));
        mode = DisplayMode::Hidden;
        for dock in [true, false] {
            assert!(!mode.update(dock, true, true));
            assert_eq!(mode, DisplayMode::Hidden);
        }
        mode = DisplayMode::Standalone; // 明确唤起后恢复。
        assert!(mode.update(false, false, false));
    }
    #[test]
    fn shortcuts_require_modifiers_and_normalize_aliases() {
        let s = parse_shortcut("Control+Alt+1").unwrap();
        assert_eq!(s.modifiers, 3);
        assert_eq!(s.key, '1' as u32);
        assert!(parse_shortcut("A").is_err());
        assert!(parse_shortcut("Alt+Alt+1").is_err());
        assert!(parse_shortcut("Ctrl+F25").is_err());
    }
}
