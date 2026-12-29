/// WebView 和自绘浮窗只消费同一份底色覆盖率。Windows 自行决定桌面的模糊半径。
#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct Glass {
    pub level: u8,
    pub opacity: f32,
}

impl Glass {
    pub(crate) fn new(level: u8) -> Self {
        Self {
            level,
            opacity: 1.0 - 0.28 * (f32::from(level) / 60.0).sqrt(),
        }
    }
}

#[test]
fn glass_default_and_range() {
    assert_eq!(Glass::new(0).opacity, 1.0);
    assert_eq!(Glass::new(60).opacity, 0.72);
    assert!((Glass::new(100).opacity - 0.6385).abs() < 0.001);
    for level in 1..=100 {
        assert!(Glass::new(level).opacity < Glass::new(level - 1).opacity);
    }
}

#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowsTheme {
    accent: Option<String>,
    accent_ink: Option<&'static str>,
    acrylic: bool,
    issue: Option<BlurIssue>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum BlurIssue {
    TransparencyOff,
    HighContrast,
    Unsupported,
    Failed,
}

// 只允许打开固定的 Windows 颜色设置页，不接收前端传入的 URI。
#[tauri::command]
pub(crate) fn open_transparency_settings() -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::{
            core::w,
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                w!("ms-settings:colors"),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize > 32 {
            return Ok(());
        }
        Err(format!(
            "无法打开 Windows 设置（{}），请前往个性化 → 颜色。",
            result.0 as isize
        ))
    }
    #[cfg(not(windows))]
    Err("仅 Windows 支持此设置。".into())
}

/// 在工作线程等待桌面合成，避免 UI 线程阻塞其他窗口的绘制和输入。
#[tauri::command(async)]
pub(crate) fn finish_window_frame() {
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::Graphics::Dwm::DwmFlush();
    }
}

#[tauri::command]
pub(crate) async fn apply_windows_theme(
    window: tauri::WebviewWindow,
    enabled: bool,
    dark: bool,
    allow_acrylic: bool,
) -> WindowsTheme {
    #[cfg(windows)]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        let target = window.clone();
        if window
            .run_on_main_thread(move || {
                let _ = send.send(native::apply(&target, enabled, dark, allow_acrylic));
            })
            .is_ok()
        {
            return receive.await.unwrap_or_default();
        }
    }
    #[cfg(not(windows))]
    let _ = (window, enabled, dark, allow_acrylic);
    WindowsTheme::default()
}

#[cfg(windows)]
pub(crate) use native::{edge_animation, high_contrast, observe, set_acrylic, system_accent};

/// 预加载窗口可能从未被激活，在显示之前就准备桌面材质。
#[cfg(windows)]
pub(crate) fn prepare(window: &tauri::WebviewWindow, settings: &crate::model::Settings) {
    use crate::model::Appearance;
    if !settings.windows_theme || settings.main_blur == 0 {
        return;
    }
    let dark = match settings.appearance {
        Appearance::System => window.theme().ok() == Some(tauri::Theme::Dark),
        Appearance::Dark => true,
        Appearance::Light => false,
    };
    native::apply(window, true, dark, true);
}

#[cfg(windows)]
mod native {
    use super::{BlurIssue, WindowsTheme};
    use tauri::{Emitter, Manager};
    use windows::{
        core::w,
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, WPARAM},
            Graphics::Dwm::{
                DwmExtendFrameIntoClientArea, DwmSetWindowAttribute,
                DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_USE_IMMERSIVE_DARK_MODE,
            },
            System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD},
            UI::{
                Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
                Controls::MARGINS,
                Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
                WindowsAndMessaging::{
                    GetForegroundWindow, SendMessageW, SystemParametersInfoW, SPI_GETHIGHCONTRAST,
                    SWP_SHOWWINDOW, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WINDOWPOS,
                    WM_DWMCOLORIZATIONCOLORCHANGED, WM_DWMCOMPOSITIONCHANGED, WM_NCACTIVATE,
                    WM_NCDESTROY, WM_SETTINGCHANGE, WM_THEMECHANGED, WM_WINDOWPOSCHANGED,
                },
            },
        },
        UI::ViewManagement::{UIColorType, UISettings},
    };

    // 首次显示时 DWM 的淡入会把后方浅色窗口混进已经完成的深色首帧。
    // 只在隐藏准备到首次显示期间禁用该 HWND 的过渡，显示后恢复系统行为。
    unsafe fn suppress_transition(hwnd: HWND, disabled: bool) {
        let value = i32::from(disabled);
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                std::ptr::from_ref(&value).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }

    const SUBCLASS: usize = 0x51505448;
    // 多个窗口共用 UI 线程。仅给开启磨砂的 HWND 保持非客户区绘制，实际输入焦点由系统管理。
    unsafe extern "system" fn on_acrylic(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _: usize,
        _: usize,
    ) -> LRESULT {
        unsafe {
            if message == WM_NCACTIVATE && wparam.0 == 0 {
                return DefSubclassProc(hwnd, message, WPARAM(1), lparam);
            }
            // 隐藏期间设置的非客户区状态可能在无激活显示时被 DWM 重置。
            // 同时覆盖 ShowWindow 和吸附使用的 SetWindowPos，仅重绘，不切换焦点。
            if message == WM_WINDOWPOSCHANGED
                && (*(lparam.0 as *const WINDOWPOS))
                    .flags
                    .contains(SWP_SHOWWINDOW)
            {
                let result = DefSubclassProc(hwnd, message, wparam, lparam);
                suppress_transition(hwnd, false);
                if GetForegroundWindow() != hwnd {
                    SendMessageW(hwnd, WM_NCACTIVATE, Some(WPARAM(1)), Some(LPARAM(0)));
                }
                return result;
            }
            if message == WM_NCDESTROY {
                let _ = RemoveWindowSubclass(hwnd, Some(on_acrylic), SUBCLASS);
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
    }

    pub(crate) fn observe(app: &tauri::AppHandle) {
        let Some(hwnd) = app
            .get_webview_window("main")
            .and_then(|window| window.hwnd().ok())
        else {
            return;
        };
        let pointer = Box::into_raw(Box::new(app.clone()));
        unsafe {
            if !SetWindowSubclass(hwnd, Some(on_setting), SUBCLASS, pointer as usize).as_bool() {
                drop(Box::from_raw(pointer));
            }
        }
    }

    unsafe extern "system" fn on_setting(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _: usize,
        data: usize,
    ) -> LRESULT {
        let pointer = data as *mut tauri::AppHandle;
        unsafe {
            if message == WM_NCDESTROY {
                let _ = RemoveWindowSubclass(hwnd, Some(on_setting), SUBCLASS);
                drop(Box::from_raw(pointer));
            } else if matches!(
                message,
                WM_SETTINGCHANGE
                    | WM_THEMECHANGED
                    | WM_DWMCOLORIZATIONCOLORCHANGED
                    | WM_DWMCOMPOSITIONCHANGED
            ) {
                let _ = (*pointer).emit("windows-theme-changed", ());
            }
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
    }

    pub(crate) fn high_contrast() -> bool {
        let mut high_contrast = HIGHCONTRASTW {
            cbSize: size_of::<HIGHCONTRASTW>() as u32,
            ..Default::default()
        };
        unsafe {
            let _ = SystemParametersInfoW(
                SPI_GETHIGHCONTRAST,
                high_contrast.cbSize,
                Some((&raw mut high_contrast).cast()),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            );
        }
        high_contrast.dwFlags.0 & HCF_HIGHCONTRASTON.0 != 0
    }

    fn check_acrylic() -> Result<(), BlurIssue> {
        if high_contrast() {
            return Err(BlurIssue::HighContrast);
        }
        let mut transparency = 1u32;
        let mut size = size_of::<u32>() as u32;
        unsafe {
            let _ = RegGetValueW(
                HKEY_CURRENT_USER,
                w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
                w!("EnableTransparency"),
                RRF_RT_REG_DWORD,
                None,
                Some((&raw mut transparency).cast()),
                Some(&mut size),
            );
        }
        if transparency == 0 {
            return Err(BlurIssue::TransparencyOff);
        }
        Ok(())
    }

    pub(crate) fn system_accent(dark: bool) -> Option<[u8; 3]> {
        let settings = UISettings::new().ok()?;
        let color = settings
            .GetColorValue(if dark {
                UIColorType::AccentLight2
            } else {
                UIColorType::AccentDark1
            })
            .ok()?;
        Some([color.R, color.G, color.B])
    }

    // 主窗动画只暂停 DWM 材质。设置页在收起期间切换主题时，以最新请求为准。
    thread_local! {
        static MAIN_GLASS: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
        static ANIMATING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    pub(crate) unsafe fn edge_animation(hwnd: HWND, active: bool) -> bool {
        if ANIMATING.replace(active) == active {
            return true;
        }
        let Some(dark) = MAIN_GLASS.get() else {
            return true;
        };
        set_acrylic(hwnd, !active, dark).is_ok()
    }

    pub(super) fn apply(
        window: &tauri::WebviewWindow,
        enabled: bool,
        dark: bool,
        allow_acrylic: bool,
    ) -> WindowsTheme {
        let system_color = if enabled { system_accent(dark) } else { None };
        let accent = system_color.map(|[r, g, b]| format!("#{r:02x}{g:02x}{b:02x}"));
        let accent_ink = system_color.map(|rgb| {
            let [r, g, b] = rgb.map(|channel| {
                let value = f64::from(channel) / 255.0;
                if value <= 0.04045 {
                    value / 12.92
                } else {
                    ((value + 0.055) / 1.055).powf(2.4)
                }
            });
            if r * 0.2126 + g * 0.7152 + b * 0.0722 <= 0.179 {
                "#fff"
            } else {
                "#000"
            }
        });
        let mut result = WindowsTheme {
            accent,
            accent_ink,
            acrylic: false,
            issue: None,
        };
        let Some(hwnd) = window.hwnd().ok() else {
            return result;
        };
        let transparent = enabled
            && allow_acrylic
            && window
                .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
                .is_ok();
        match unsafe { set_acrylic(hwnd, transparent, dark) } {
            Ok(active) => result.acrylic = active,
            Err(issue) => result.issue = Some(issue),
        }
        if window.label() == "main" {
            MAIN_GLASS.set(result.acrylic.then_some(dark));
            if result.acrylic && ANIMATING.get() {
                let _ = unsafe { set_acrylic(hwnd, false, dark) };
            }
        }
        if matches!(window.is_visible(), Ok(false)) {
            unsafe { suppress_transition(hwnd, result.acrylic) };
        }
        result
    }

    /// 只在窗口所属线程、HWND 存活期间同步使用借用的原生句柄。
    pub(crate) unsafe fn set_acrylic(
        hwnd: HWND,
        enabled: bool,
        dark: bool,
    ) -> Result<bool, BlurIssue> {
        use raw_window_handle::{Win32WindowHandle, WindowHandle};
        let Some(handle) = std::num::NonZeroIsize::new(hwnd.0 as isize) else {
            return Err(BlurIssue::Failed);
        };
        let window = unsafe { WindowHandle::borrow_raw(Win32WindowHandle::new(handle).into()) };
        let immersive: i32 = dark.into();
        let margins = MARGINS {
            cxLeftWidth: -1,
            ..Default::default()
        };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                (&raw const immersive).cast(),
                size_of_val(&immersive) as u32,
            );
        }
        // 旧版合成接口要求非零 alpha。仅给最小值，避免在全局底色之外二次染色。
        let tint = if dark {
            (25, 25, 25, 1)
        } else {
            (255, 255, 255, 1)
        };
        let status = if enabled {
            check_acrylic().and_then(|()| {
                window_vibrancy::apply_acrylic(window, Some(tint)).map_err(|err| match err {
                    window_vibrancy::Error::UnsupportedPlatformVersion(_)
                    | window_vibrancy::Error::UnsupportedPlatform(_) => BlurIssue::Unsupported,
                    _ => BlurIssue::Failed,
                })?;
                unsafe { DwmExtendFrameIntoClientArea(hwnd, &margins) }
                    .map_err(|_| BlurIssue::Failed)?;
                Ok(true)
            })
        } else {
            Ok(false)
        };
        let acrylic = matches!(status, Ok(true));
        unsafe {
            let changed = if acrylic {
                SetWindowSubclass(hwnd, Some(on_acrylic), SUBCLASS, 0).as_bool()
            } else {
                let _ = window_vibrancy::clear_acrylic(window);
                let _ = DwmExtendFrameIntoClientArea(hwnd, &MARGINS::default());
                RemoveWindowSubclass(hwnd, Some(on_acrylic), SUBCLASS).as_bool()
            };
            if changed && GetForegroundWindow() != hwnd {
                SendMessageW(
                    hwnd,
                    WM_NCACTIVATE,
                    Some(WPARAM(acrylic as usize)),
                    Some(LPARAM(0)),
                );
            }
        }
        status
    }
}
