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
        UI::{
            Controls::{
                BeginBufferedPaint, BufferedPaintInit, BufferedPaintSetAlpha, BufferedPaintUnInit,
                EndBufferedPaint, GetBufferedPaintBits, BPBF_TOPDOWNDIB,
            },
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::*,
            WindowsAndMessaging::*,
        },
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
                let mut detail = payload
                    .previews
                    .get(&phrase.id)
                    .map(|p| p.text.clone())
                    .unwrap_or_else(|| phrase.text())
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
        let floating = build("悬浮窗 · 闪语")?;
        let candidate = build("快捷键候选 · 闪语")?;
        // 无激活窗口第一次显示后才开启 DWM 会保留实色，须在显示前初始化。
        let settings = app
            .state::<AppState>()
            .native
            .settings
            .read()
            .unwrap()
            .clone();
        let dark = dark_mode(settings.appearance);
        for handle in [floating, candidate] {
            update_material(HWND(handle as *mut _), &settings, dark);
        }
        Ok((floating, candidate))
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
        unsafe {
            let _ = ShowWindow(window, SW_HIDE);
        }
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

// 与前端的标题显示色同步。保留原色调，给深浅底和悬停态留出对比度余量。
fn candidate_ink(rgb: u32, dark: bool) -> u32 {
    let [_, r, g, b] = rgb.to_be_bytes();
    let linear = |value: u8| {
        let channel = f64::from(value) / 255.0;
        if channel <= 0.04045 {
            channel / 12.92
        } else {
            ((channel + 0.055) / 1.055).powf(2.4)
        }
    };
    let target = if dark { 255 } else { 0 };
    for step in 0..=10 {
        let [r, g, b] = [r, g, b]
            .map(|value| ((u32::from(value) * (10 - step) + target * step + 5) / 10) as u8);
        let luminance = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
        if (dark && luminance >= 0.4) || (!dark && luminance <= 0.13) {
            return u32::from_be_bytes([0, r, g, b]);
        }
    }
    rgb
}

// 自绘快捷键候选没有 WebView，跟随系统时读取 Windows 的应用模式。
fn dark_mode(appearance: crate::model::Appearance) -> bool {
    use crate::model::Appearance;
    use windows::Win32::System::Registry::*;
    match appearance {
        Appearance::Light => false,
        Appearance::Dark => true,
        Appearance::System => unsafe {
            let mut light = 1u32;
            let mut bytes = std::mem::size_of::<u32>() as u32;
            RegGetValueW(
                HKEY_CURRENT_USER,
                w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
                w!("AppsUseLightTheme"),
                RRF_RT_REG_DWORD,
                None,
                Some((&raw mut light).cast()),
                Some(&mut bytes),
            )
            .is_ok()
                && light == 0
        },
    }
}

unsafe fn update_material(window: HWND, settings: &crate::model::Settings, dark: bool) {
    // 原生浮条和候选框没有 WebView。仅在材质切换时重设 DWM，避免滚动候选时反复合成。
    let mode = if settings.windows_theme && settings.main_blur > 0 {
        1 + dark as isize
    } else {
        0
    };
    let previous = GetWindowLongPtrW(window, GWLP_USERDATA);
    if mode != previous {
        let active = crate::windows_theme::set_acrylic(window, mode != 0, dark).unwrap_or(false);
        SetWindowLongPtrW(window, GWLP_USERDATA, if active { mode } else { 0 });
    }
}

unsafe fn paint(window: HWND, state: &AppState, floating: bool) {
    let mut ps = PAINTSTRUCT::default();
    let target = BeginPaint(window, &mut ps);
    let mut rect = RECT::default();
    let _ = GetClientRect(window, &mut rect);
    let dpi = GetDpiForWindow(window).max(96) as i32;
    let px = |v: i32| (v * dpi + 48) / 96;
    let width = rect.right * 96 / dpi;
    let mut settings = state.native.settings.read().unwrap().clone();
    let glass = state.native.glass(settings.main_blur);
    settings.main_blur = glass.level;
    let dark = dark_mode(settings.appearance);
    update_material(window, &settings, dark);
    let mut dc = target;
    let mut buffer = 0;
    let mut bits = std::ptr::null_mut();
    let mut stride = 0;
    if GetWindowLongPtrW(window, GWLP_USERDATA) != 0 && BufferedPaintInit().is_ok() {
        buffer = BeginBufferedPaint(target, &rect, BPBF_TOPDOWNDIB, None, &mut dc);
        if buffer == 0
            || GetBufferedPaintBits(buffer, &mut bits, &mut stride).is_err()
            || bits.is_null()
            || stride < rect.right
        {
            if buffer != 0 {
                let _ = EndBufferedPaint(buffer, false);
            }
            let _ = BufferedPaintUnInit();
            buffer = 0;
            dc = target;
        }
    }
    let fill = |area: RECT, rgb: u32| {
        let brush = CreateSolidBrush(color(rgb));
        FillRect(dc, &area, brush);
        let _ = DeleteObject(brush.into());
    };
    let high_contrast = buffer == 0 && crate::windows_theme::high_contrast();
    let system_rgb = |index| GetSysColor(index).swap_bytes() >> 8;
    let (foreground, muted) = if high_contrast {
        let text = system_rgb(COLOR_WINDOWTEXT);
        (text, text)
    } else if dark {
        (0xffffff, 0xc8c8c8)
    } else {
        (0x000000, 0x505050)
    };
    let branded_float = floating && !settings.windows_theme && !high_contrast;
    let background = if high_contrast {
        system_rgb(COLOR_WINDOW)
    } else if branded_float {
        0x445160
    } else if !dark {
        0xffffff
    } else if settings.windows_theme && buffer == 0 {
        0x202020
    } else {
        0x191919
    };
    fill(rect, background);
    // 给底层留一个独立标记。GDI 写入的文字、图标即使与底色同色也要保持清晰。
    let marked = buffer != 0 && BufferedPaintSetAlpha(buffer, None, 1).is_ok();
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
        text(
            "闪语",
            42,
            0,
            width,
            34,
            if branded_float { 0xffffff } else { foreground },
        );
    } else {
        ROWS.with_borrow(|rows| {
            if let Some(rows) = rows {
                let (selected, selected_text) =
                    if high_contrast {
                        (system_rgb(COLOR_HIGHLIGHT), system_rgb(COLOR_HIGHLIGHTTEXT))
                    } else if buffer != 0 {
                        let [r, g, b] = crate::windows_theme::system_accent(dark)
                            .unwrap_or(if dark { [96, 205, 255] } else { [0, 103, 192] });
                        (u32::from_be_bytes([0, r, g, b]), foreground)
                    } else {
                        (0x445160, 0xffffff)
                    };
                text(
                    &format!("{}    {} 条候选", rows.shortcut, rows.items.len()),
                    10,
                    0,
                    width - 32,
                    30,
                    foreground,
                );
                text("×", width - 22, 0, width, 30, foreground);
                for (index, (title, body, custom)) in rows
                    .items
                    .iter()
                    .enumerate()
                    .skip(rows.first)
                    .take(rows.visible())
                {
                    let top = 30 + 42 * (index - rows.first) as i32;
                    let active = index == rows.selected;
                    if active {
                        let marker = if buffer != 0 {
                            RECT {
                                left: px(3),
                                right: px(6),
                                top: px(top + 11),
                                bottom: px(top + 31),
                            }
                        } else {
                            RECT {
                                left: 0,
                                right: rect.right,
                                top: px(top),
                                bottom: px(top + 42),
                            }
                        };
                        fill(marker, selected);
                    }
                    if index < 10 {
                        text(
                            &((index + 1) % 10).to_string(),
                            10,
                            top,
                            28,
                            42,
                            if active { selected_text } else { foreground },
                        );
                    }
                    let title_color = if custom.is_empty() {
                        &settings.title_color
                    } else {
                        custom
                    };
                    let rgb = if active && buffer == 0 {
                        selected_text
                    } else if high_contrast {
                        foreground
                    } else {
                        u32::from_str_radix(title_color.trim_start_matches('#'), 16)
                            .ok()
                            .filter(|&c| c != 0xff5100)
                            .map(|c| candidate_ink(c, dark))
                            .unwrap_or(foreground)
                    };
                    let body_color = if active && buffer == 0 {
                        selected_text
                    } else {
                        muted
                    };
                    if title.is_empty() || body.is_empty() {
                        text(
                            if title.is_empty() { body } else { title },
                            32,
                            top,
                            width - 8,
                            42,
                            if title.is_empty() { body_color } else { rgb },
                        );
                    } else {
                        text(title, 32, top + 1, width - 8, 20, rgb);
                        text(body, 32, top + 21, width - 8, 20, body_color);
                    }
                }
                text(
                    "数字 / 空格 插入    ↑↓ 选择    Enter 发送    Esc 取消",
                    8,
                    rows.height - 28,
                    width - 4,
                    28,
                    foreground,
                );
            }
        });
    }
    let _ = SelectObject(dc, old);
    let _ = DeleteObject(font.into());
    if buffer != 0 {
        let alpha = (255.0 * glass.opacity).round() as u8;
        for y in 0..rect.bottom {
            let row = std::slice::from_raw_parts_mut(
                bits.add(y as usize * stride as usize),
                rect.right as usize,
            );
            for pixel in row {
                let rgb = u32::from_be_bytes([0, pixel.rgbRed, pixel.rgbGreen, pixel.rgbBlue]);
                if rgb == background && (!marked || pixel.rgbReserved == 1) {
                    pixel.rgbReserved = alpha;
                    for channel in [&mut pixel.rgbRed, &mut pixel.rgbGreen, &mut pixel.rgbBlue] {
                        *channel = ((u16::from(*channel) * u16::from(alpha) + 127) / 255) as u8;
                    }
                } else {
                    pixel.rgbReserved = 255;
                }
            }
        }
        let _ = EndBufferedPaint(buffer, true);
        let _ = BufferedPaintUnInit();
    }
    let _ = EndPaint(window, &ps);
}

unsafe extern "system" fn proc(window: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if matches!(
        msg,
        WM_SETTINGCHANGE
            | WM_THEMECHANGED
            | WM_DWMCOLORIZATIONCOLORCHANGED
            | WM_DWMCOMPOSITIONCHANGED
    ) {
        SetWindowLongPtrW(window, GWLP_USERDATA, -1);
        let _ = InvalidateRect(Some(window), None, false);
    }
    // 单击等到系统双击间隔结束；拖动、菜单及其他还原入口均撤销未执行的搜索。
    const SEARCH_TIMER: usize = 1;
    if msg == WM_SHOWWINDOW && w.0 == 0 {
        let _ = KillTimer(Some(window), SEARCH_TIMER);
        PRESS.set(None);
    }
    if msg == WM_MOUSEACTIVATE {
        return LRESULT(MA_NOACTIVATE as isize);
    }
    if !matches!(
        msg,
        WM_PAINT
            | WM_TIMER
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
        WM_TIMER if floating && w.0 == SEARCH_TIMER => {
            let _ = KillTimer(Some(window), SEARCH_TIMER);
            if IsWindowVisible(window).as_bool()
                && native.minimized.load(std::sync::atomic::Ordering::Acquire)
            {
                native.show("search");
            }
        }
        WM_LBUTTONDBLCLK if floating => {
            let _ = KillTimer(Some(window), SEARCH_TIMER);
            PRESS.set(None);
            native.show("show");
        }
        WM_LBUTTONDOWN if floating => {
            let _ = KillTimer(Some(window), SEARCH_TIMER);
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
            if PRESS
                .take()
                .is_some_and(|p| (p.x - x).abs() <= 6 && (p.y - y).abs() <= 6)
                && GetCapture() == window
            {
                SetTimer(Some(window), SEARCH_TIMER, GetDoubleClickTime(), None);
            }
            let _ = ReleaseCapture();
        }
        WM_RBUTTONUP if floating => {
            let _ = KillTimer(Some(window), SEARCH_TIMER);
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
                    (4, "常用短语", true),
                    (5, "设置", true),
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
                Ok(4) => native.show("common"),
                Ok(5) => native.show("settings"),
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
