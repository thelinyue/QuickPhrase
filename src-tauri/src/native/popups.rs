//! 两个无激活小窗只绘制当前状态。窗口过程在 Tauri 主线程执行，候选的目标验证、
//! 键盘选择和投递仍由原生候选状态机负责。绘制期间不持有候选锁。
use super::CandidatePayload;
use crate::AppState;
use std::cell::{Cell, RefCell};
use tauri::Manager;
use windows::{
    core::{w, HSTRING},
    Win32::{
        Foundation::*,
        Graphics::Gdi::*,
        System::LibraryLoader::GetModuleHandleW,
        UI::{HiDpi::GetDpiForWindow, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
};

thread_local! {
    static APP: std::cell::OnceCell<tauri::AppHandle> = const { std::cell::OnceCell::new() };
    static ROWS: RefCell<Option<Rows>> = const { RefCell::new(None) };
    static PRESS: Cell<Option<POINT>> = const { Cell::new(None) };
}
struct Rows {
    session: String,
    shortcut: String,
    items: Vec<(String, String, String)>,
    selected: usize,
    first: usize,
    height: i32,
}
impl Rows {
    fn visible(&self) -> usize {
        ((self.height - 58) / 42).max(1) as usize
    }
    fn new(payload: &CandidatePayload) -> Self {
        let items = payload
            .phrases
            .iter()
            .map(|phrase| {
                let title = phrase
                    .title
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                let mut detail = phrase
                    .text()
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if detail.is_empty() {
                    detail = phrase
                        .segments
                        .iter()
                        .flat_map(|s| &s.blocks)
                        .filter_map(|b| match b {
                            crate::model::Block::File { name, .. } => Some(name.as_str()),
                            crate::model::Block::Image { .. } => Some("[图片]"),
                            _ => None,
                        })
                        .collect::<Vec<_>>()
                        .join(" · ");
                }
                if detail == title {
                    detail.clear();
                }
                (title, detail, phrase.color.clone())
            })
            .collect::<Vec<_>>();
        let count = items
            .len()
            .min(((payload.max_height as i32 - 58) / 42).max(1) as usize);
        Self {
            session: payload.session_id.clone(),
            shortcut: payload.shortcut.clone(),
            items,
            selected: payload.selected_index,
            first: payload.selected_index.saturating_sub(count - 1),
            height: 58 + 42 * count as i32,
        }
    }
}

pub fn create(app: &tauri::AppHandle) -> crate::model::Result<(i64, i64)> {
    APP.with(|slot| slot.set(app.clone()).map_err(|_| "浮窗已经初始化。"))?;
    unsafe {
        let instance = GetModuleHandleW(None).map_err(|e| e.to_string())?.into();
        let class = WNDCLASSW {
            style: CS_DBLCLKS | CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(proc),
            hInstance: instance,
            hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
            lpszClassName: w!("QuickPhrasePopup"),
            ..Default::default()
        };
        if RegisterClassW(&class) == 0 {
            return Err(format!(
                "注册浮窗失败：{}",
                windows::core::Error::from_thread()
            ));
        }
        let build = |title: &str| {
            CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                class.lpszClassName,
                &HSTRING::from(title),
                WS_POPUP,
                0,
                0,
                88,
                34,
                None,
                None,
                Some(instance),
                None,
            )
            .map(|w| w.0 as i64)
            .map_err(|e| format!("创建{title}失败：{e}"))
        };
        Ok((build("悬浮窗 · 闪语")?, build("快捷键候选 · 闪语")?))
    }
}

pub fn refresh(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let Some(handle) = state.native.candidate_window.get() else {
        return;
    };
    let window = HWND(*handle as *mut _);
    let Some(payload) = state.native.candidate_payload() else {
        ROWS.take();
        return;
    };
    let rows = Rows::new(&payload);
    let height = rows.height;
    ROWS.set(Some(rows));
    if let Err(error) = state.native.resize_candidates(
        &payload.session_id,
        &payload.layout_key,
        360.0,
        height as f64,
    ) {
        state.native.notify_error(error);
    }
    unsafe {
        let _ = InvalidateRect(Some(window), None, false);
    }
}

fn color(rgb: u32) -> COLORREF {
    COLORREF(rgb.swap_bytes() >> 8)
}
fn palette(theme: &str) -> (u32, u32) {
    match theme {
        "green" => (0x3e7256, 0xe9f2ec),
        "blue" => (0x30697e, 0xe8f0f4),
        "black" => (0x45515b, 0xedf0f2),
        "pink" => (0x965672, 0xf5edf1),
        "lavender" => (0x686294, 0xf0eef6),
        "orange" => (0x9b5f30, 0xf7f0ea),
        _ => (0x4b6479, 0xdfe8f0),
    }
}
unsafe fn paint(window: HWND, state: &AppState, floating: bool) {
    let mut ps = PAINTSTRUCT::default();
    let dc = BeginPaint(window, &mut ps);
    let mut rect = RECT::default();
    let _ = GetClientRect(window, &mut rect);
    let dpi = GetDpiForWindow(window).max(96) as i32;
    let px = |v: i32| (v * dpi + 48) / 96;
    let width = rect.right * 96 / dpi;
    let settings = state.native.settings.read().unwrap().clone();
    let (accent, selected) = palette(&settings.theme);
    let fill = |area: RECT, rgb: u32| {
        let brush = CreateSolidBrush(color(rgb));
        FillRect(dc, &area, brush);
        let _ = DeleteObject(brush.into());
    };
    fill(rect, if floating { selected } else { 0xffffff });
    let font = CreateFontW(
        -px(13),
        0,
        0,
        0,
        400,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        0,
        w!("Microsoft YaHei UI"),
    );
    let old = SelectObject(dc, font.into());
    let _ = SetBkMode(dc, TRANSPARENT);
    let text = |value: &str, x: i32, y: i32, end: i32, height: i32, rgb: u32| {
        let mut area = RECT {
            left: px(x),
            right: px(end),
            top: px(y),
            bottom: px(y + height),
        };
        let _ = SetTextColor(dc, color(rgb));
        DrawTextW(
            dc,
            &mut value.encode_utf16().collect::<Vec<_>>(),
            &mut area,
            DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
    };
    if floating {
        if let Some(handles) = state.native.windows.get() {
            let icon = SendMessageW(
                HWND(handles.0 as *mut _),
                WM_GETICON,
                Some(WPARAM(ICON_BIG as usize)),
                None,
            );
            let _ = DrawIconEx(
                dc,
                px(9),
                px(5),
                HICON(icon.0 as *mut _),
                px(24),
                px(24),
                0,
                None,
                DI_NORMAL,
            );
        }
        text("闪语", 42, 0, width, 34, accent);
    } else {
        ROWS.with_borrow(|rows| {
            if let Some(rows) = rows {
                text(
                    &format!("{}    {} 条候选", rows.shortcut, rows.items.len()),
                    10,
                    0,
                    width - 32,
                    30,
                    accent,
                );
                text("×", width - 22, 0, width, 30, accent);
                for (index, (title, body, custom)) in rows
                    .items
                    .iter()
                    .enumerate()
                    .skip(rows.first)
                    .take(rows.visible())
                {
                    let top = 30 + 42 * (index - rows.first) as i32;
                    if index == rows.selected {
                        fill(
                            RECT {
                                left: 0,
                                right: rect.right,
                                top: px(top),
                                bottom: px(top + 42),
                            },
                            selected,
                        );
                    }
                    if index < 10 {
                        text(&((index + 1) % 10).to_string(), 10, top, 28, 42, accent);
                    }
                    let title_color = if custom.is_empty() {
                        &settings.title_color
                    } else {
                        custom
                    };
                    let rgb = u32::from_str_radix(title_color.trim_start_matches('#'), 16)
                        .unwrap_or(0xa6421b);
                    if title.is_empty() || body.is_empty() {
                        text(
                            if title.is_empty() { body } else { title },
                            32,
                            top,
                            width - 8,
                            42,
                            if title.is_empty() { 0x233343 } else { rgb },
                        );
                    } else {
                        text(title, 32, top + 1, width - 8, 20, rgb);
                        text(body, 32, top + 21, width - 8, 20, 0x435465);
                    }
                }
                text(
                    "数字 / 空格 插入    ↑↓ 选择    Enter 发送    Esc 取消",
                    8,
                    rows.height - 28,
                    width - 4,
                    28,
                    accent,
                );
            }
        });
    }
    let _ = SelectObject(dc, old);
    let _ = DeleteObject(font.into());
    let _ = EndPaint(window, &ps);
}

unsafe extern "system" fn proc(window: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return LRESULT(MA_NOACTIVATE as isize);
    }
    if !matches!(
        msg,
        WM_PAINT
            | WM_LBUTTONDOWN
            | WM_LBUTTONUP
            | WM_LBUTTONDBLCLK
            | WM_MOUSEMOVE
            | WM_MOUSEWHEEL
            | WM_RBUTTONUP
            | WM_CAPTURECHANGED
            | WM_CLOSE
    ) {
        return DefWindowProcW(window, msg, w, l);
    }
    let Some(app) = APP.with(|slot| slot.get().cloned()) else {
        return DefWindowProcW(window, msg, w, l);
    };
    let state = app.state::<AppState>();
    let native = &state.native;
    let floating = native.float_window.get() == Some(&(window.0 as i64));
    let scale = GetDpiForWindow(window).max(96) as i32;
    let x = l.0 as i16 as i32 * 96 / scale;
    let y = (l.0 >> 16) as i16 as i32 * 96 / scale;
    match msg {
        WM_PAINT => paint(window, &state, floating),
        WM_LBUTTONDBLCLK if floating => native.show("show"),
        WM_LBUTTONDOWN if floating => {
            PRESS.set(Some(POINT { x, y }));
            let _ = SetCapture(window);
        }
        WM_MOUSEMOVE
            if floating
                && PRESS
                    .get()
                    .is_some_and(|p| (p.x - x).abs() > 6 || (p.y - y).abs() > 6) =>
        {
            PRESS.set(None);
            let _ = ReleaseCapture();
            let _ = SendMessageW(
                window,
                WM_NCLBUTTONDOWN,
                Some(WPARAM(HTCAPTION as usize)),
                Some(LPARAM(GetMessagePos() as isize)),
            );
        }
        WM_CAPTURECHANGED if floating => PRESS.set(None),
        WM_LBUTTONUP if floating => {
            PRESS.set(None);
            let _ = ReleaseCapture();
        }
        WM_RBUTTONUP if floating => {
            let mut point = POINT::default();
            let _ = GetCursorPos(&mut point);
            match crate::common_menu::popup(
                window,
                point.x,
                point.y,
                &[
                    (1, "隐藏悬浮图标", true),
                    (2, "永久隐藏悬浮图标", true),
                    (3, "打开主界面（双击）", true),
                ],
            ) {
                Ok(action @ (1 | 2)) => {
                    if let Err(error) =
                        crate::hide_minimized_float(app.clone(), app.state(), action == 2)
                    {
                        native.notify_error(error);
                    }
                }
                Ok(3) => native.show("show"),
                Err(error) => native.notify_error(error),
                _ => {}
            }
        }
        WM_MOUSEWHEEL if !floating => {
            ROWS.with_borrow_mut(|rows| {
                if let Some(rows) = rows {
                    rows.first = if (w.0 >> 16) as i16 > 0 {
                        rows.first.saturating_sub(1)
                    } else {
                        (rows.first + 1).min(rows.items.len().saturating_sub(rows.visible()))
                    };
                }
            });
            let _ = InvalidateRect(Some(window), None, false);
        }
        WM_LBUTTONUP if !floating => {
            let mut area = RECT::default();
            let _ = GetClientRect(window, &mut area);
            if y < 30 && x >= area.right * 96 / scale - 32 {
                native.cancel_candidates();
            } else if let Some(index) = ROWS.with_borrow(|rows| {
                let rows = rows.as_ref()?;
                (y >= 30
                    && y < rows.height - 28
                    && native.candidate_payload()?.session_id == rows.session)
                    .then(|| rows.first + ((y - 30) / 42) as usize)
            }) {
                let _ = native.select_candidate(index);
            }
        }
        _ => {}
    }
    LRESULT(0)
}
