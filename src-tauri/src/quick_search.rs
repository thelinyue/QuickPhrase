//! 搜索固定触发时的输入位置；标点先进入草稿，发送时核验并只清理本次触发。
use crate::{
    model::Result,
    native::{NativeState, TargetContext},
    private_commands, AppState,
};
use serde::Serialize;
use std::{
    mem::size_of,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State};
use windows::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Gdi::*,
    System::Threading::{AttachThreadInput, GetCurrentThreadId},
    UI::{HiDpi::GetDpiForWindow, Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
};
pub const LABEL: &str = "quick-search";
static NEXT: AtomicU64 = AtomicU64::new(1);
#[derive(Clone)]
struct Anchor {
    target: TargetContext,
    input: RECT,
    outer: RECT,
    observed: Instant,
    punctuation: bool,
    qt_caret: Option<crate::native::SearchCaret>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    session_id: String,
    library_id: String,
    epoch: u64,
    punctuation: bool,
}
#[derive(Clone)]
struct Session {
    snapshot: Snapshot,
    anchor: Anchor,
    window: i64,
    busy: bool,
    ready: bool,
    operation: Option<u64>,
    handed_off_at: Option<u32>,
    replacement: Option<crate::native::TriggerInput>,
    height: f64,
}
#[derive(Default)]
pub struct QuickSearchState {
    anchor: Option<Anchor>,
    session: Option<Session>,
    opening: bool,
    pending: Option<Anchor>,
    held: Option<u32>,
    consumed: bool,
    checking: bool,
    identity_checking: bool,
    replacement: Option<crate::native::TriggerInput>,
}

fn handle(value: i64) -> HWND {
    HWND(value as usize as *mut _)
}
unsafe fn foreground_context() -> Option<TargetContext> {
    let root = GetForegroundWindow();
    let mut pid = 0;
    let thread = GetWindowThreadProcessId(root, Some(&mut pid));
    let mut gui = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    if root.0.is_null()
        || pid == std::process::id()
        || GetGUIThreadInfo(thread, &mut gui).is_err()
        || gui.hwndFocus.0.is_null()
    {
        return None;
    }
    Some(TargetContext {
        hwnd: root.0 as i64,
        focus: gui.hwndFocus.0 as i64,
        pid,
    })
}
fn intersects(a: RECT, b: RECT) -> bool {
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}
/// 整窗焦点不能冒充输入区；没有可核验的控件或光标时拒绝呼出。
unsafe fn locate(target: TargetContext) -> Option<Anchor> {
    let root = handle(target.hwnd);
    if !IsWindowVisible(root).as_bool() || IsIconic(root).as_bool() {
        return None;
    }
    let mut outer = RECT::default();
    GetWindowRect(root, &mut outer).ok()?;
    let mut client = RECT::default();
    GetClientRect(root, &mut client).ok()?;
    let mut origin = POINT::default();
    if !ClientToScreen(root, &mut origin).as_bool() {
        return None;
    }
    client.left += origin.x;
    client.right += origin.x;
    client.top += origin.y;
    client.bottom += origin.y;
    let mut gui = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    GetGUIThreadInfo(GetWindowThreadProcessId(root, None), &mut gui).ok()?;
    if gui.hwndFocus.0 as i64 != target.focus {
        return None;
    }
    let mut input = RECT::default();
    let mut class = [0u16; 256];
    let count = GetClassNameW(gui.hwndFocus, &mut class);
    let class = String::from_utf16_lossy(&class[..count.max(0) as usize]);
    if crate::native::qt_class(&class) {
        let (caret, input) = crate::native::SearchCaret::locate(&target)?;
        return intersects(input, client).then_some(Anchor {
            target,
            input,
            outer,
            observed: Instant::now(),
            punctuation: true,
            qt_caret: Some(caret),
        });
    }
    let class = class.to_ascii_lowercase();
    let editable = class == "edit"
        || class.starts_with("richedit")
        || class.starts_with("windowsforms10.edit.")
        || class.starts_with("windowsforms10.richedit");
    let standard = class == "edit" || class.starts_with("windowsforms10.edit.");
    // 其他自绘聊天区需要可撤回的系统光标。
    let adapted = !editable
        && !gui.hwndCaret.0.is_null()
        && crate::native::dock_target::accepts_search_window(root);
    if !editable && !adapted {
        return None;
    }
    // 标准编辑控件的密码、只读样式不能被光标回退路径绕过。
    if editable && GetWindowLongW(gui.hwndFocus, GWL_STYLE) & (0x20 | 0x800) != 0 {
        return None;
    }
    let punctuation = standard || adapted;
    if editable
        && gui.hwndFocus != root
        && GetAncestor(gui.hwndFocus, GA_ROOT) == root
        && IsWindowVisible(gui.hwndFocus).as_bool()
        && GetWindowRect(gui.hwndFocus, &mut input).is_ok()
        && input.right > input.left
        && input.bottom > input.top
        && intersects(input, client)
        && !((input.right - input.left) as i64 * 10 >= (client.right - client.left) as i64 * 9
            && (input.bottom - input.top) as i64 * 10 >= (client.bottom - client.top) as i64 * 9)
    {
        return Some(Anchor {
            target,
            input,
            outer,
            observed: Instant::now(),
            punctuation,
            qt_caret: None,
        });
    }
    if gui.hwndCaret.0.is_null()
        || GetAncestor(gui.hwndCaret, GA_ROOT) != root
        || !IsWindowVisible(gui.hwndCaret).as_bool()
        || gui.rcCaret.bottom <= gui.rcCaret.top
    {
        return None;
    }
    let mut point = POINT {
        x: gui.rcCaret.left,
        y: gui.rcCaret.top,
    };
    if !ClientToScreen(gui.hwndCaret, &mut point).as_bool() {
        return None;
    }
    input = RECT {
        left: point.x,
        top: point.y,
        right: point.x + (gui.rcCaret.right - gui.rcCaret.left).max(1),
        bottom: point.y + gui.rcCaret.bottom - gui.rcCaret.top,
    };
    intersects(input, client).then_some(Anchor {
        target,
        input,
        outer,
        observed: Instant::now(),
        punctuation,
        qt_caret: None,
    })
}
unsafe fn usable_anchor(target: TargetContext) -> Option<Anchor> {
    let anchor = locate(target)?;
    let monitor = MonitorFromWindow(handle(anchor.target.hwnd), MONITOR_DEFAULTTONEAREST);
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !GetMonitorInfoW(monitor, &mut info).as_bool() {
        return None;
    }
    let (mut x, mut y) = (96, 96);
    windows::Win32::UI::HiDpi::GetDpiForMonitor(
        monitor,
        windows::Win32::UI::HiDpi::MDT_EFFECTIVE_DPI,
        &mut x,
        &mut y,
    )
    .ok()?;
    // 初始只有输入框，但必须预留至少一行结果和操作区，避免展开后结果完全不可见。
    let scale = x.max(96) as f64 / 96.0;
    let available = bounds(anchor.input, info.rcWork, scale, 112.0, (0, 0))?;
    if available.bottom - available.top < (112.0 * scale).round() as i32 {
        return None;
    }
    Some(anchor)
}
fn bounds(
    input: RECT,
    work: RECT,
    scale: f64,
    desired_height: f64,
    frame: (i32, i32),
) -> Option<RECT> {
    if !intersects(input, work) || input.top > work.bottom {
        return None;
    }
    let gap = (6.0 * scale).round() as i32;
    let width = ((360.0 * scale).round() as i32 + frame.0).min(work.right - work.left);
    let height = ((desired_height.clamp(48.0, 420.0) * scale).round() as i32 + frame.1)
        .min(input.top - work.top - gap);
    if width < (220.0 * scale) as i32 + frame.0 || height < (48.0 * scale) as i32 + frame.1 {
        return None;
    }
    let left = input.left.clamp(work.left, work.right - width);
    Some(RECT {
        left,
        top: input.top - gap - height,
        right: left + width,
        bottom: input.top - gap,
    })
}
unsafe fn place(window: HWND, anchor: &Anchor, height: f64) -> Result<()> {
    let root = handle(anchor.target.hwnd);
    let mut outer = RECT::default();
    GetWindowRect(root, &mut outer).map_err(|_| "目标窗口已关闭。")?;
    // 缩放目标窗口改变其内部布局，必须重新触发，不能按旧坐标猜测输入区。
    if outer.right - outer.left != anchor.outer.right - anchor.outer.left
        || outer.bottom - outer.top != anchor.outer.bottom - anchor.outer.top
    {
        return Err("目标窗口尺寸已变化，请重新呼出搜索。".into());
    }
    let dx = outer.left - anchor.outer.left;
    let dy = outer.top - anchor.outer.top;
    let input = RECT {
        left: anchor.input.left + dx,
        right: anchor.input.right + dx,
        top: anchor.input.top + dy,
        bottom: anchor.input.bottom + dy,
    };
    let mut monitor = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !GetMonitorInfoW(
        MonitorFromWindow(root, MONITOR_DEFAULTTONEAREST),
        &mut monitor,
    )
    .as_bool()
    {
        return Err("无法读取搜索所在屏幕。".into());
    }
    // 使用浮窗自己的 DPI，而不是目标可能固定为 96 的 DPI。
    if MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST)
        != MonitorFromWindow(root, MONITOR_DEFAULTTONEAREST)
    {
        SetWindowPos(
            window,
            None,
            monitor.rcWork.left,
            monitor.rcWork.top,
            0,
            0,
            SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER,
        )
        .map_err(|e| e.to_string())?;
    }
    let mut previous = RECT::default();
    let mut client = RECT::default();
    GetWindowRect(window, &mut previous).map_err(|e| e.to_string())?;
    GetClientRect(window, &mut client).map_err(|e| e.to_string())?;
    // 无标题栏窗口仍可能带系统不可见边框；补足客户区，避免测量值被裁小并反复缩放。
    let frame = (
        (previous.right - previous.left - client.right + client.left).max(0),
        (previous.bottom - previous.top - client.bottom + client.top).max(0),
    );
    let rect = bounds(
        input,
        monitor.rcWork,
        GetDpiForWindow(window).max(96) as f64 / 96.0,
        height,
        frame,
    )
    .ok_or("输入位置上方空间不足，无法打开搜索。")?;
    if previous == rect {
        return Ok(());
    }
    SetWindowPos(
        window,
        None,
        rect.left,
        rect.top,
        rect.right - rect.left,
        rect.bottom - rect.top,
        SWP_NOACTIVATE | SWP_NOZORDER,
    )
    .map_err(|e| format!("无法定位搜索窗口：{e}"))
}
fn error(app: &tauri::AppHandle, message: String) {
    log::warn!("快捷搜索：{message}");
    let _ = app.emit("native-error", message);
}
fn queue_open(
    app: &tauri::AppHandle,
    native: &NativeState,
    anchor: Anchor,
    replacement: Option<crate::native::TriggerInput>,
) {
    {
        let mut quick = native.quick_search.lock().unwrap();
        if quick.opening || quick.session.is_some() {
            return;
        }
        quick.opening = true;
    }
    let queued = app.clone();
    if let Err(e) = app.run_on_main_thread(move || {
        let state = queued.state::<AppState>();
        let result = open(&queued, &state, anchor, replacement);
        state.native.quick_search.lock().unwrap().opening = false;
        if let Err(e) = result {
            finish(&queued, &state, false, None);
            error(&queued, e);
        }
    }) {
        native.quick_search.lock().unwrap().opening = false;
        error(app, format!("无法打开搜索：{e}"));
    }
}
fn open(
    app: &tauri::AppHandle,
    state: &AppState,
    anchor: Anchor,
    replacement: Option<crate::native::TriggerInput>,
) -> Result<()> {
    if state.native.busy.load(Ordering::Acquire) || state.native.management_windows.is_open() {
        return Err("请先完成当前操作，再呼出搜索。".into());
    }
    if unsafe { foreground_context() }.as_ref() != Some(&anchor.target) {
        return Err("目标输入位置已变化，请重新呼出搜索。".into());
    }
    let snapshot = Snapshot {
        session_id: NEXT.fetch_add(1, Ordering::Relaxed).to_string(),
        library_id: crate::private_local::identity(&state.store.lock().unwrap())?,
        epoch: state.teams.session_epoch(),
        punctuation: replacement.is_some(),
    };
    *state.native.target.lock().unwrap() = Some(anchor.target.clone());
    state.native.cancel_candidates();
    let popup = prepare_window(app)?;
    let window = popup.hwnd().map_err(|e| e.to_string())?.0 as i64;
    state.native.quick_search.lock().unwrap().session = Some(Session {
        snapshot: snapshot.clone(),
        anchor: anchor.clone(),
        window,
        busy: false,
        ready: false,
        operation: None,
        handed_off_at: None,
        replacement,
        height: 48.0,
    });
    state
        .native
        .management_windows
        .quick_search
        .store(window, Ordering::Release);
    unsafe {
        place(handle(window), &anchor, 48.0)?;
    }
    popup
        .emit("quick-search-session", Some(&snapshot))
        .map_err(|e| e.to_string())?;
    popup.show().map_err(|e| e.to_string())?;
    popup.set_focus().map_err(|e| e.to_string())?;
    unsafe {
        // WebView 的 set_focus 返回不保证系统已授予前台；只在用户仍留在原目标时补齐激活。
        // 否则后台巡检会把尚未激活的窗口当成用户失焦，也不能借此抢回用户已切走的目标。
        let foreground = GetForegroundWindow();
        if foreground != handle(window) {
            if foreground != handle(anchor.target.hwnd) {
                return Err("目标已切换，本次搜索已取消。".into());
            }
            let own = GetCurrentThreadId();
            let source = GetWindowThreadProcessId(foreground, None);
            let attached = own != source && AttachThreadInput(own, source, true).as_bool();
            let activated = SetForegroundWindow(handle(window)).as_bool();
            if attached {
                let _ = AttachThreadInput(own, source, false);
            }
            if !activated || GetForegroundWindow() != handle(window) {
                return Err("系统未允许搜索窗口获取焦点，请重新聚焦目标输入区后再试。".into());
            }
        }
        place(handle(window), &anchor, 48.0)?;
    }
    if let Some(session) = state.native.quick_search.lock().unwrap().session.as_mut() {
        session.ready = true;
    }
    Ok(())
}
/// 与候选窗一样提前加载页面；呼出只更新会话并显示，不在用户按键后新建 WebView。
pub fn prepare_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return Ok(window);
    }
    tauri::WebviewWindowBuilder::new(
        app,
        LABEL,
        tauri::WebviewUrl::App("index.html#search-preload".into()),
    )
    .title("搜索话术")
    .transparent(true)
    .no_redirection_bitmap(true)
    .background_color(tauri::window::Color(0, 0, 0, 0))
    .inner_size(360.0, 48.0)
    .decorations(false)
    .resizable(false)
    .minimizable(false)
    .maximizable(false)
    .skip_taskbar(true)
    .focused(false)
    .always_on_top(true)
    .visible(false)
    .general_autofill_enabled(false)
    .browser_accelerator_keys(false)
    .build()
    .map_err(|e| format!("无法创建搜索窗口：{e}"))
}
/// 钩子只读取后台快照并核对句柄，不查询进程、UIA、输入法或磁盘。
pub fn observe_key(native: &NativeState, key: u32, down: bool, modifiers: u32) -> bool {
    let mut quick = native.quick_search.lock().unwrap();
    if quick.held == Some(key) {
        if let Some(input) = quick.replacement.as_mut() {
            input.record_key(key, down);
        }
        let consumed = quick.consumed;
        if !down {
            quick.held = None;
            quick.consumed = false;
        }
        return consumed;
    }
    if down
        && quick.held.is_some()
        && ![0x10, 0x11, 0x12, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5].contains(&key)
    {
        quick.pending = None;
        if let Some(input) = quick.replacement.take() {
            input.invalidate();
        }
    }
    if !down || native.busy.load(Ordering::Acquire) || native.management_windows.is_open() {
        return false;
    }
    let Ok(binding) = shanyu_team_model::search_shortcut::parse(
        &native.settings.read().unwrap().quick_search_hotkey,
    ) else {
        return false;
    };
    if binding.key != key || binding.modifiers != modifiers {
        return false;
    }
    let Some(anchor) = quick.anchor.clone().filter(|a| {
        a.observed.elapsed() <= Duration::from_millis(150)
            && (!binding.contextual() || a.punctuation)
    }) else {
        return false;
    };
    unsafe {
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let mut outer = RECT::default();
        let mut pid = 0;
        let thread = GetWindowThreadProcessId(handle(anchor.target.hwnd), Some(&mut pid));
        if GetForegroundWindow().0 as i64 != anchor.target.hwnd
            || pid != anchor.target.pid
            || GetWindowRect(handle(anchor.target.hwnd), &mut outer).is_err()
            || outer != anchor.outer
            || GetGUIThreadInfo(thread, &mut gui).is_err()
            || gui.hwndFocus.0 as i64 != anchor.target.focus
        {
            return false;
        }
    }
    quick.held = Some(key);
    quick.consumed = !binding.contextual();
    if binding.contextual() {
        let mut input = unsafe {
            crate::native::TriggerInput::capture(
                (anchor.target.hwnd, anchor.target.focus),
                modifiers,
            )
        };
        input.search_punctuation = true;
        input.record_key(key, down);
        quick.replacement = Some(input);
    }
    // 标点完整透传到原草稿，松开后再交给后台激活浮窗；取消也不清理已输入符号。
    // WebView 获得焦点后可能自行处理松键，不能带着触发键的长按状态切换输入队列。
    quick.pending = Some(anchor);
    quick.consumed
}

fn current(state: &AppState, window: &tauri::Window, id: &str) -> Result<Session> {
    if window.label() != LABEL {
        return Err("搜索请求来源无效。".into());
    }
    let session = state
        .native
        .quick_search
        .lock()
        .unwrap()
        .session
        .clone()
        .filter(|s| s.snapshot.session_id == id)
        .ok_or("搜索会话已失效，请重新呼出。")?;
    if state.teams.session_epoch() != session.snapshot.epoch {
        return Err("账号已变化，请重新呼出搜索。".into());
    }
    drop(private_commands::active_store(
        state,
        Some(&session.snapshot.library_id),
    )?);
    Ok(session)
}
/// 复用正文预览前核验当前会话和身份；发送中或已失焦的浮窗不能再弹出旧结果。
pub fn check_preview_source(state: &AppState, window: &tauri::Window) -> Result<()> {
    let id = state
        .native
        .quick_search
        .lock()
        .unwrap()
        .session
        .as_ref()
        .map(|s| s.snapshot.session_id.clone())
        .ok_or("搜索会话已失效，请重新呼出。")?;
    let session = current(state, window, &id)?;
    if session.busy || unsafe { GetForegroundWindow().0 as i64 != session.window } {
        return Err("搜索窗口已失焦或正在提交，请稍后重试。".into());
    }
    Ok(())
}
/// 只有取得全局发送锁的原会话可以交还焦点。隐藏只结束交互，原会话继续负责取消与身份核验。
pub fn accept_delivery(
    state: &AppState,
    session_id: &str,
    operation: u64,
    driver: &mut crate::native::WindowsDriver,
) -> Result<()> {
    if !crate::native::observes_focus_changes() {
        return Err("无法监听目标焦点，请重新启动闪语后再发送。".into());
    }
    let window = {
        let mut quick = state.native.quick_search.lock().unwrap();
        let session = quick
            .session
            .as_mut()
            .filter(|s| s.snapshot.session_id == session_id && s.busy && s.operation.is_none())
            .ok_or("搜索会话已失效，请重新呼出。")?;
        session.operation = Some(operation);
        session.window
    };
    driver.restrict_preparation_to(window);
    driver.handoff_to_target()?;
    {
        let mut quick = state.native.quick_search.lock().unwrap();
        let session = quick
            .session
            .as_mut()
            .filter(|s| s.operation == Some(operation))
            .ok_or("发送已取消。")?;
        session.handed_off_at =
            Some(unsafe { windows::Win32::System::SystemInformation::GetTickCount() });
    }
    driver.check_preparation()?;
    unsafe {
        let _ = ShowWindow(handle(window), SW_HIDE);
    }
    state.native.hide_preview(None);
    Ok(())
}
/// WinEvent 保留切走再切回的事件顺序，避免只采样当前前台时漏掉短暂的目标变化。
pub fn focus_cancel_operation(
    native: &NativeState,
    event: u32,
    window: HWND,
    time: u32,
) -> Option<u64> {
    let quick = native.quick_search.lock().unwrap();
    let session = quick.session.as_ref()?;
    let start = session.handed_off_at?;
    if (time.wrapping_sub(start) as i32) < 0 {
        return None;
    }
    let target = &session.anchor.target;
    let changed = if event == EVENT_SYSTEM_FOREGROUND {
        window != handle(target.hwnd)
    } else {
        window != handle(target.focus)
            && unsafe { GetAncestor(window, GA_ROOT) == handle(target.hwnd) }
    };
    session.operation.filter(|_| changed)
}
fn finish(app: &tauri::AppHandle, state: &AppState, restore: bool, expected: Option<&str>) {
    let session = {
        let mut quick = state.native.quick_search.lock().unwrap();
        if expected.is_some_and(|id| {
            !quick
                .session
                .as_ref()
                .is_some_and(|s| s.snapshot.session_id == id)
        }) {
            return;
        }
        quick.session.take()
    };
    let Some(session) = session else {
        return;
    };
    state.native.hide_preview(None);
    if let Some(operation) = session.operation {
        state.delivery.cancel(Some(operation));
    }
    if let Some(input) = session.replacement.as_ref() {
        input.invalidate();
    }
    let restore = restore && unsafe { GetForegroundWindow().0 as i64 == session.window };
    state
        .native
        .management_windows
        .quick_search
        .store(0, Ordering::Release);
    if let Some(popup) = app.get_webview_window(LABEL) {
        let _ = popup.hide();
        let _ = popup.emit("quick-search-session", Option::<Snapshot>::None);
    }
    if restore {
        unsafe {
            let target = &session.anchor.target;
            let root = handle(target.hwnd);
            let mut pid = 0;
            let thread = GetWindowThreadProcessId(root, Some(&mut pid));
            let focus = handle(target.focus);
            let mut gui = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if pid != target.pid
                || !IsWindow(Some(root)).as_bool()
                || IsIconic(root).as_bool()
                || !IsWindow(Some(focus)).as_bool()
                || (focus != root && GetAncestor(focus, GA_ROOT) != root)
                || GetGUIThreadInfo(thread, &mut gui).is_err()
                || (!gui.hwndFocus.0.is_null() && gui.hwndFocus != focus)
            {
                return;
            }
            let own = GetCurrentThreadId();
            let attached = own != thread && AttachThreadInput(own, thread, true).as_bool();
            if SetForegroundWindow(root).as_bool() {
                let _ = SetFocus(Some(focus));
            }
            if attached {
                let _ = AttachThreadInput(own, thread, false);
            }
        }
    }
}
fn handoff_valid(
    target: &TargetContext,
    foreground: i64,
    focus: i64,
    filling: bool,
    file_dialog: impl FnOnce() -> bool,
) -> bool {
    let original_focus = focus == 0 || focus == target.focus;
    if foreground == target.hwnd || filling {
        return original_focus;
    }
    // 钉钉文件确认框与原编辑器共用 GUI 线程，焦点可随该弹窗移到其自身或子控件。
    foreground != 0
        && file_dialog()
        && (original_focus
            || focus == foreground
            || unsafe { IsChild(handle(foreground), handle(focus)).as_bool() })
}

pub fn poll(app: &tauri::AppHandle, native: &NativeState) {
    let pending = {
        let mut quick = native.quick_search.lock().unwrap();
        if quick.held.is_none()
            && quick
                .replacement
                .as_ref()
                .is_none_or(|input| input.matched_at.elapsed() >= Duration::from_millis(16))
        {
            let pending = quick.pending.take();
            let replacement = quick.replacement.take();
            pending.map(|anchor| (anchor, replacement))
        } else {
            None
        }
    };
    if let Some((mut anchor, mut replacement)) = pending {
        // 松键后才访问原编辑器，不能在键盘钩子使用的锁内等待 UIA。
        if let Some(input) = replacement.as_mut() {
            if let Some(caret) = anchor.qt_caret.take() {
                if let Err(e) = input.bind_search_caret(anchor.target.clone(), caret) {
                    error(app, e);
                    return;
                }
            } else {
                input.observe_caret();
            }
        }
        queue_open(app, native, anchor, replacement);
    }
    let anchor = unsafe { foreground_context() }.and_then(|target| {
        let cached = native.quick_search.lock().unwrap().anchor.clone();
        if let Some(anchor) = cached.filter(|a| {
            a.qt_caret.is_some()
                && a.target == target
                && a.observed.elapsed() < Duration::from_millis(70)
        }) {
            return Some(anchor);
        }
        unsafe { usable_anchor(target) }
    });
    let mut quick = native.quick_search.lock().unwrap();
    quick.anchor = anchor;
    // 身份核验可能等待同步持有的数据库/授权锁，独立于轻量焦点巡检。
    // 同时最多一个后台核验；等待期间仍能响应失焦、Esc与窗口消息，发送另行严格核验。
    if !quick.identity_checking {
        if let Some(session) = quick.session.clone().filter(|s| s.ready) {
            quick.identity_checking = true;
            let queued = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = queued.state::<AppState>();
                let invalid = state.teams.session_epoch() != session.snapshot.epoch
                    || private_commands::active_store(&state, Some(&session.snapshot.library_id))
                        .is_err();
                if invalid {
                    let close_app = queued.clone();
                    let _ = queued.run_on_main_thread(move || {
                        finish(
                            &close_app,
                            &close_app.state::<AppState>(),
                            false,
                            Some(&session.snapshot.session_id),
                        );
                    });
                }
                state.native.quick_search.lock().unwrap().identity_checking = false;
            });
        }
    }
    if quick.checking || !quick.session.as_ref().is_some_and(|s| s.ready) {
        return;
    }
    quick.checking = true;
    drop(quick);
    let queued = app.clone();
    if app
        .run_on_main_thread(move || {
            let state = queued.state::<AppState>();
            let session = state.native.quick_search.lock().unwrap().session.clone();
            if let Some(session) = session {
                let foreground = unsafe { GetForegroundWindow().0 as i64 };
                let mut pid = 0;
                let mut gui = GUITHREADINFO {
                    cbSize: size_of::<GUITHREADINFO>() as u32,
                    ..Default::default()
                };
                let target = &session.anchor.target;
                let focus_known = unsafe {
                    let thread = GetWindowThreadProcessId(handle(target.hwnd), Some(&mut pid));
                    GetGUIThreadInfo(thread, &mut gui).is_ok() && pid == target.pid
                };
                let focus = gui.hwndFocus.0 as i64;
                let focus_changed = !focus_known || (focus != 0 && focus != target.focus);
                let valid = if !focus_known {
                    false
                } else if session.handed_off_at.is_some() {
                    let filling = state.native.filling_at(foreground);
                    handoff_valid(target, foreground, focus, filling, || {
                        session.operation.is_some_and(|operation| {
                            state.native.observe_file_dialog(operation, target, foreground)
                        })
                    })
                } else {
                    // 仅在主动交接期间允许 Win32 短暂无前台；实际 300ms 期限由投递驱动控制。
                    let activating = session.busy && session.operation.is_some();
                    !focus_changed
                        && (foreground == session.window
                            || (activating && (foreground == 0 || foreground == target.hwnd)))
                };
                if !valid
                    || unsafe {
                        IsIconic(handle(session.anchor.target.hwnd)).as_bool()
                            || !IsWindowVisible(handle(session.anchor.target.hwnd)).as_bool()
                            || (session.operation.is_none() && place(handle(session.window), &session.anchor, session.height).is_err())
                    }
                {
                    log::info!("快捷搜索会话 {} 失效：前台={}，搜索={}，原目标={}，原焦点={}，当前焦点={}，焦点变化={focus_changed}", session.snapshot.session_id, foreground, session.window, session.anchor.target.hwnd, session.anchor.target.focus, gui.hwndFocus.0 as i64);
                    finish(&queued, &state, false, Some(&session.snapshot.session_id));
                }
            }
            state.native.quick_search.lock().unwrap().checking = false;
        })
        .is_err()
    {
        native.quick_search.lock().unwrap().checking = false;
    }
}
#[tauri::command(async)]
pub fn get_quick_search_session(
    state: State<AppState>,
    window: tauri::Window,
    session_id: Option<String>,
) -> Result<Option<Snapshot>> {
    if window.label() != LABEL {
        return Err("搜索请求来源无效。".into());
    }
    let session_id = session_id.or_else(|| {
        state
            .native
            .quick_search
            .lock()
            .unwrap()
            .session
            .as_ref()
            .map(|s| s.snapshot.session_id.clone())
    });
    let Some(session_id) = session_id else {
        return Ok(None);
    };
    Ok(Some(current(&state, &window, &session_id)?.snapshot))
}
#[tauri::command(async)]
pub fn resize_quick_search(
    state: State<AppState>,
    window: tauri::Window,
    session_id: String,
    height: f64,
) -> Result<()> {
    let session = current(&state, &window, &session_id)?;
    if !height.is_finite() {
        return Err("搜索窗口尺寸无效。".into());
    }
    let height = height.clamp(48.0, 420.0);
    if let Some(active) = state
        .native
        .quick_search
        .lock()
        .unwrap()
        .session
        .as_mut()
        .filter(|s| s.snapshot.session_id == session_id)
    {
        active.height = height;
    } else {
        return Err("搜索会话已失效。".into());
    }
    unsafe { place(handle(session.window), &session.anchor, height) }
}
#[tauri::command(async)]
pub fn close_quick_search(
    app: tauri::AppHandle,
    state: State<AppState>,
    window: tauri::Window,
    session_id: String,
    remove_trigger: Option<bool>,
) -> Result<()> {
    if window.label() != LABEL
        || !state
            .native
            .quick_search
            .lock()
            .unwrap()
            .session
            .as_ref()
            .is_some_and(|s| s.snapshot.session_id == session_id)
    {
        return Err("搜索会话已失效。".into());
    }
    if remove_trigger == Some(true) {
        use crate::delivery::DeliveryDriver;
        let session = current(&state, &window, &session_id)?;
        let input = session
            .replacement
            .ok_or("本次搜索没有可撤回的触发输入。")?;
        if session.busy || unsafe { GetForegroundWindow().0 as i64 != session.window } {
            return Err("搜索已失焦或正在处理，请重新呼出。".into());
        }
        let guard = state.delivery.acquire()?;
        crate::native::consume_delivery_key(Some(0x08));
        {
            let mut quick = state.native.quick_search.lock().unwrap();
            let active = quick
                .session
                .as_mut()
                .filter(|s| s.snapshot.session_id == session_id && !s.busy)
                .ok_or("搜索会话已变化，请重新呼出。")?;
            active.busy = true;
            // 回退也会主动把焦点交给原窗口，巡检需能区分本次交接和用户切窗。
            active.operation = Some(guard.operation());
        }
        let mut driver = crate::native::WindowsDriver::new(
            session.window,
            session.anchor.target,
            state.delivery.cancelled.clone(),
        );
        driver.restrict_preparation_to(session.window);
        let result = driver
            .check_preparation()
            .and_then(|_| driver.prepare())
            .and_then(|_| {
                input.backspace(|| {
                    current(&state, &window, &session_id)?;
                    driver.ensure_target()
                })
            });
        finish(&app, &state, false, Some(&session_id));
        result?;
    } else {
        finish(&app, &state, true, Some(&session_id));
    }
    Ok(())
}
#[tauri::command]
pub async fn deliver_quick_search(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    window: tauri::Window,
    session_id: String,
    id: String,
    query: String,
    trigger_key: Option<u32>,
) -> Result<crate::delivery::DeliveryReport> {
    let session = current(&state, &window, &session_id)?;
    // 浮窗结果必须携带来源及修订，不能使用普通入口兼容的裸 ID 绕过旧结果检查。
    if !id.starts_with("private:")
        && !id.starts_with("member:")
        && shanyu_team_model::ContentRef::from_key(&id).is_none()
    {
        return Err("搜索结果身份无效，请重新搜索。".into());
    }
    if unsafe { GetForegroundWindow().0 as i64 != session.window } {
        return Err("搜索窗口已失焦，请重新呼出。".into());
    }
    // 缓存中的当前修订先核验，素材下载与服务端授权仍由统一投递流程完成。
    if id.starts_with("member:") {
        state.teams.member_phrase(&id, false)?;
    } else if id.starts_with("private:") {
        let store = state.store.lock().unwrap();
        crate::private_local::resolve_key(&store, &id, "phrase")?;
    } else {
        state.teams.phrase(&id, false)?;
    }
    {
        let mut quick = state.native.quick_search.lock().unwrap();
        let active = quick
            .session
            .as_mut()
            .filter(|s| s.snapshot.session_id == session_id)
            .ok_or("搜索会话已失效。")?;
        if active.busy {
            return Err("正在发送，请勿重复操作。".into());
        }
        active.busy = true;
    }
    let result = crate::deliver_content_checked(
        app.clone(),
        state.clone(),
        id,
        "phrase".into(),
        crate::delivery::Mode::Send,
        session.anchor.target,
        (
            trigger_key,
            Some(session.snapshot.epoch),
            session.replacement,
            crate::DeliveryOrigin::QuickSearch {
                session: &session_id,
                library: &session.snapshot.library_id,
            },
        ),
    )
    .await;
    let accepted = {
        let mut quick = state.native.quick_search.lock().unwrap();
        if let Some(active) = quick
            .session
            .as_mut()
            .filter(|s| s.snapshot.session_id == session_id)
        {
            active.busy = false;
            active.operation = None;
            active.handed_off_at.is_some()
        } else {
            false
        }
    };
    if accepted {
        finish(&app, &state, false, Some(&session_id));
    }
    if result
        .as_ref()
        .is_ok_and(|report| report.status == "submitted")
    {
        if let Err(e) = crate::search_history::record_search_history(
            app.clone(),
            state.clone(),
            session.snapshot.library_id,
            query,
        ) {
            error(&app, format!("已提交发送操作，但搜索记录未保存：{e}"));
        }
    }
    result
}
pub fn window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() != LABEL {
        return;
    }
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        let app = window.app_handle().clone();
        let Some(session_id) = app
            .state::<AppState>()
            .native
            .quick_search
            .lock()
            .unwrap()
            .session
            .as_ref()
            .filter(|s| window.hwnd().is_ok_and(|h| h.0 as i64 == s.window))
            .map(|s| s.snapshot.session_id.clone())
        else {
            return;
        };
        let queued = app.clone();
        let _ = app.run_on_main_thread(move || {
            let state = queued.state::<AppState>();
            finish(&queued, &state, true, Some(&session_id));
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quick_search_handoff_accepts_only_its_file_dialog() {
        let target = TargetContext {
            hwnd: 15,
            focus: 15,
            pid: 24,
        };
        let dialog = || true;
        assert!(handoff_valid(&target, 15, 15, false, || false));
        assert!(!handoff_valid(&target, 15, 16, false, dialog));
        assert!(handoff_valid(&target, 16, 0, true, || false));
        assert!(!handoff_valid(&target, 16, 16, true, dialog));
        assert!(!handoff_valid(&target, 16, 16, false, || false));
        assert!(!handoff_valid(&target, 0, 0, false, dialog));
        assert!(handoff_valid(&target, 16, 16, false, dialog));
        assert!(handoff_valid(&target, 16, 0, false, dialog));
    }

    #[test]
    fn only_positions_above_input_with_enough_space() {
        let work = RECT {
            left: -1920,
            top: 0,
            right: 0,
            bottom: 1080,
        };
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let input = RECT {
                left: -70,
                top: 800,
                right: -60,
                bottom: 820,
            };
            let rect = bounds(input, work, scale, 420.0, (0, 0)).unwrap();
            assert!(
                rect.bottom < input.top
                    && rect.left >= work.left
                    && rect.right <= work.right
                    && rect.top >= work.top
            );
        }
        assert!(bounds(
            RECT {
                left: -500,
                top: 40,
                right: -400,
                bottom: 90
            },
            work,
            1.0,
            48.0,
            (0, 0)
        )
        .is_none());
    }
    #[test]
    fn content_height_grows_shrinks_and_keeps_bottom_anchored() {
        let work = RECT {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1080,
        };
        let input = RECT {
            left: 100,
            top: 800,
            right: 500,
            bottom: 850,
        };
        for scale in [1.0, 1.5, 2.0] {
            let small = bounds(input, work, scale, 130.0, (0, 0)).unwrap();
            let large = bounds(input, work, scale, 900.0, (0, 0)).unwrap();
            let shrunk = bounds(input, work, scale, 1.0, (0, 0)).unwrap();
            assert_eq!(small.bottom, large.bottom);
            assert_eq!(small.bottom, shrunk.bottom);
            assert_eq!(small.bottom - small.top, (130.0 * scale) as i32);
            assert_eq!(
                large.bottom - large.top,
                ((420.0 * scale) as i32).min(input.top - (6.0 * scale) as i32)
            );
            assert_eq!(shrunk.bottom - shrunk.top, (48.0 * scale) as i32);
            let framed = bounds(input, work, scale, 130.0, (17, 9)).unwrap();
            assert_eq!(framed.bottom - framed.top - 9, small.bottom - small.top);
        }
    }
}
