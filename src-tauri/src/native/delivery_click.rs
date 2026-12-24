//! WebView2 子窗口可能直接激活宿主，不经过父窗口的 WM_MOUSEACTIVATE。
//! 只接管已识别聊天前台上的明确按钮手势；钩子里不等待 IPC、授权或进程识别。
use super::{platform, NativeState, TargetContext};
use crate::delivery::Mode;
use serde::Serialize;
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicI64, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::Emitter;
use windows::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::ScreenToClient,
    System::DataExchange::GetClipboardSequenceNumber,
    UI::{
        Input::KeyboardAndMouse::{
            GetAsyncKeyState, GetDoubleClickTime, VK_CONTROL, VK_MENU, VK_SHIFT,
        },
        WindowsAndMessaging::*,
    },
};

static CHAT: AtomicI64 = AtomicI64::new(0);
static GENERATION: AtomicU64 = AtomicU64::new(1);
const PANELS: [&str; 2] = ["main", "common-dock"];
pub(super) fn set_chat(hwnd: i64) {
    CHAT.store(hwnd, Ordering::Release);
}
pub(crate) fn invalidate() {
    GENERATION.fetch_add(1, Ordering::AcqRel);
}

#[derive(Clone, Copy, PartialEq)]
struct Button {
    panel: usize,
    version: u64,
    index: usize,
    common: bool,
}
struct Press {
    button: Button,
    target: TargetContext,
    ticket: u64,
    clipboard: u32,
    mode: Option<Mode>,
}
// 凭据只驻留在 Rust，界面只回传流水号。避免 IPC 延迟、窗口重载、账号切换后
// 迟到的点击重新选择目标或排在另一条话术后面。鼠标线程仅尝试一次短锁。
struct Pending {
    at: Instant,
    press: Press,
    waiting: bool,
}
static PENDING: Mutex<Option<Pending>> = Mutex::new(None);
const CLICK_TTL: Duration = Duration::from_millis(500);
const COMMON_INTERVAL_MS: u32 = 250;
fn common_interval() -> Duration {
    Duration::from_millis(unsafe { GetDoubleClickTime() }.min(COMMON_INTERVAL_MS) as u64)
}
#[derive(Default)]
struct Gesture {
    down: Option<Press>,
    origin: POINT,
    consumed: bool,
    last: Option<(Button, Instant)>,
}
// 按下和松开都来自同一个鼠标消息泵；忙时也消费成对事件，不能在松开时重启发送。
thread_local! { static GESTURE: RefCell<Gesture> = RefCell::default(); }

unsafe fn hit(state: &NativeState, point: &mut POINT) -> Option<Button> {
    let windows = state.windows.get()?;
    let root = GetAncestor(WindowFromPoint(*point), GA_ROOT);
    let panel = [windows.0, windows.1.load(Ordering::Acquire)]
        .iter()
        .position(|&w| platform::hwnd(w) == root)?;
    let mut client = RECT::default();
    GetClientRect(root, &mut client).ok()?;
    if !ScreenToClient(root, point).as_bool() {
        return None;
    }
    let map = state.delivery_buttons[panel].try_read().ok()?;
    let index = map.hit(client.right, client.bottom, point.x, point.y)?;
    Some(Button {
        panel,
        version: map.version,
        index,
        common: map.common_indices.contains(&index),
    })
}

pub(super) unsafe fn press(state: &NativeState, mut point: POINT) -> bool {
    GESTURE.with_borrow_mut(|gesture| {
        gesture.consumed = false;
        gesture.down = None;
        let busy = state.busy.load(Ordering::Acquire);
        let chat = CHAT.load(Ordering::Acquire);
        if !busy && (chat == 0 || GetForegroundWindow() != platform::hwnd(chat)) {
            return false;
        }
        let origin = point;
        let Some(button) = hit(state, &mut point) else {
            return false;
        };
        // 企微在前台时普通点击仍由原生接管。带整理修饰键的手势交还给列表。
        if [VK_MENU, VK_CONTROL, VK_SHIFT]
            .iter()
            .any(|key| GetAsyncKeyState(key.0 as i32) < 0)
            && state.delivery_buttons[button.panel]
                .try_read()
                .is_ok_and(|map| {
                    map.version == button.version && map.drag_indices.contains(&button.index)
                })
        {
            return false;
        }
        gesture.consumed = true;
        if busy {
            return true;
        }
        let Ok(mut pending) = PENDING.try_lock() else {
            return true;
        };
        let live = pending.as_ref().filter(|p| {
            p.at.elapsed() < CLICK_TTL && p.press.ticket == GENERATION.load(Ordering::Acquire)
        });
        if let Some(first) = live {
            if first.waiting
                && first.press.button == button
                && first.at.elapsed() < common_interval()
            {
                let mut first = pending.take().unwrap().press;
                drop(pending);
                // 第二次按下接管第一下的凭据。目标和剪贴板沿用第一下的校验，只允许松手后提交一次。
                first.mode = Some(Mode::Send);
                gesture.origin = origin;
                gesture.down = Some(first);
            }
            return true;
        }
        drop(pending);
        if gesture.last.is_some_and(|(last, at)| {
            last == button && at.elapsed().as_millis() < GetDoubleClickTime() as u128
        }) {
            if !button.common {
                gesture.last = None;
            }
            return true;
        }
        let chat = platform::hwnd(chat);
        let Some(target) =
            platform::capture_window(chat, true).filter(|_| GetForegroundWindow() == chat)
        else {
            if let Some(app) = state.app.get().cloned() {
                tauri::async_runtime::spawn(async move {
                    let _ = app.emit("native-error", "请重新点击企微消息输入框。");
                });
            }
            return true;
        };
        let ticket = GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        gesture.origin = origin;
        gesture.down = Some(Press {
            button,
            target,
            ticket,
            clipboard: GetClipboardSequenceNumber(),
            mode: button.common.then_some(Mode::Insert),
        });
        true
    })
}

pub(super) fn moved(point: POINT) {
    GESTURE.with_borrow_mut(|gesture| {
        if gesture.down.is_some()
            && (point.x.abs_diff(gesture.origin.x) >= 5 || point.y.abs_diff(gesture.origin.y) >= 5)
        {
            // 取消待发点击，但仍消费对应的松开事件。
            gesture.down = None;
        }
    });
}

#[derive(Clone, Serialize)]
struct Click {
    version: u64,
    index: usize,
    x: i32,
    y: i32,
    target: TargetContext,
    ticket: u64,
    mode: Option<Mode>,
}

pub(super) unsafe fn release(state: &NativeState, mut point: POINT) -> bool {
    moved(point);
    GESTURE.with_borrow_mut(|gesture| {
        if !std::mem::take(&mut gesture.consumed) {
            return false;
        }
        let Some(Press {
            button,
            target,
            ticket,
            clipboard,
            mode,
        }) = gesture.down.take()
        else {
            return true;
        };
        let window = platform::hwnd(target.hwnd);
        if GENERATION.load(Ordering::Acquire) != ticket
            || state.busy.load(Ordering::Acquire)
            || hit(state, &mut point) != Some(button)
            || GetForegroundWindow() != window
            || platform::capture_window(window, true).as_ref() != Some(&target)
            || GetClipboardSequenceNumber() != clipboard
        {
            return true;
        }
        let Some(app) = state.app.get().cloned() else {
            return true;
        };
        gesture.last = Some((button, Instant::now()));
        let label = PANELS[button.panel];
        let Ok(mut pending) = PENDING.try_lock() else {
            return true;
        };
        let at = Instant::now();
        let waiting = mode == Some(Mode::Insert);
        *pending = Some(Pending {
            at,
            press: Press {
                button,
                target: target.clone(),
                ticket,
                clipboard,
                mode,
            },
            waiting,
        });
        drop(pending);
        let click = Click {
            version: button.version,
            index: button.index,
            x: point.x,
            y: point.y,
            target,
            ticket,
            mode,
        };
        tauri::async_runtime::spawn(async move {
            if waiting {
                tokio::time::sleep(common_interval().saturating_sub(at.elapsed())).await;
                let mut pending = PENDING.lock().unwrap();
                let Some(first) = pending
                    .as_mut()
                    .filter(|p| p.waiting && p.press.ticket == ticket)
                else {
                    return;
                };
                if GENERATION.load(Ordering::Acquire) != ticket {
                    return;
                }
                first.waiting = false;
                first.at = Instant::now();
            }
            let _ = app.emit_to(label, "delivery-click", click);
        });
        true
    })
}

/// 取得发送锁后一次性核销原生点击，并重新确认当前目标、布局及剪贴板。
pub(crate) fn consume(
    ticket: u64,
    label: &str,
    state: &NativeState,
    target: &TargetContext,
    docked: bool,
    mode: Mode,
) -> crate::model::Result<u32> {
    let mut pending = PENDING.lock().unwrap();
    let Pending { at, press, .. } = pending
        .take_if(|p| !p.waiting && p.press.ticket == ticket)
        .ok_or("点击已失效，请重新选择话术。")?;
    drop(pending);
    if at.elapsed() >= CLICK_TTL
        || PANELS[press.button.panel] != label
        || &press.target != target
        || press.mode.is_some_and(|expected| expected != mode)
    {
        return Err("点击已过期或目标已变化，请重新选择话术。".into());
    }
    if state.delivery_buttons[press.button.panel]
        .read()
        .unwrap()
        .version
        != press.button.version
    {
        return Err("点击后按钮位置或内容已变化，请重新选择话术。".into());
    }
    if GENERATION
        .compare_exchange(
            ticket,
            ticket.wrapping_add(1),
            Ordering::AcqRel,
            Ordering::Acquire,
        )
        .is_err()
        || unsafe { GetClipboardSequenceNumber() } != press.clipboard
        || (!docked && state.delivery_target().as_ref() != Some(target))
    {
        return Err("点击后目标、按钮或剪贴板已变化，已停止投递。".into());
    }
    Ok(press.clipboard)
}
