#[derive(Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowsTheme {
    accent: Option<String>,
    accent_ink: Option<&'static str>,
    acrylic: bool,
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
pub(crate) use native::observe;

#[cfg(windows)]
mod native {
    use super::WindowsTheme;
    use tauri::{Emitter, Manager};
    use windows::{
        core::w,
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, WPARAM},
            Graphics::Dwm::{
                DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMSBT_NONE,
                DWMSBT_TRANSIENTWINDOW, DWMWA_SYSTEMBACKDROP_TYPE, DWMWA_USE_IMMERSIVE_DARK_MODE,
            },
            System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD},
            UI::{
                Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
                Controls::MARGINS,
                Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
                WindowsAndMessaging::{
                    SystemParametersInfoW, SPI_GETHIGHCONTRAST,
                    SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS, WM_DWMCOLORIZATIONCOLORCHANGED,
                    WM_DWMCOMPOSITIONCHANGED, WM_NCDESTROY, WM_SETTINGCHANGE, WM_THEMECHANGED,
                },
            },
        },
        UI::ViewManagement::{UIColorType, UISettings},
    };

    const SUBCLASS: usize = 0x51505448;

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

    fn allows_acrylic() -> bool {
        let mut high_contrast = HIGHCONTRASTW {
            cbSize: size_of::<HIGHCONTRASTW>() as u32,
            ..Default::default()
        };
        let mut transparency = 1u32;
        let mut size = size_of::<u32>() as u32;
        unsafe {
            let _ = SystemParametersInfoW(
                SPI_GETHIGHCONTRAST,
                high_contrast.cbSize,
                Some((&raw mut high_contrast).cast()),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            );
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
        high_contrast.dwFlags.0 & HCF_HIGHCONTRASTON.0 == 0 && transparency != 0
    }

    pub(super) fn apply(
        window: &tauri::WebviewWindow,
        enabled: bool,
        dark: bool,
        allow_acrylic: bool,
    ) -> WindowsTheme {
        let system_color = enabled
            .then(|| {
                let settings = UISettings::new().ok()?;
                let color = settings
                    .GetColorValue(if dark {
                        UIColorType::AccentLight2
                    } else {
                        UIColorType::AccentDark1
                    })
                    .ok()?;
                Some([color.R, color.G, color.B])
            })
            .flatten();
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
        };
        let Some(hwnd) = window.hwnd().ok() else {
            return result;
        };
        // 小浮条依赖全透明窗口边缘及原生命中测试，不能将整块 HWND 改为亚克力。
        let ask_acrylic =
            enabled && allow_acrylic && window.label() != "minimized-float" && allows_acrylic();
        let immersive: i32 = dark.into();
        let backdrop = if ask_acrylic {
            DWMSBT_TRANSIENTWINDOW
        } else {
            DWMSBT_NONE
        };
        let margins = MARGINS {
            cxLeftWidth: -1,
            ..Default::default()
        };
        let acrylic = unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                (&raw const immersive).cast(),
                size_of_val(&immersive) as u32,
            );
            // 较旧系统拒绝公开的 backdrop 属性，WebView 继续使用实色样式。
            let applied = DwmSetWindowAttribute(
                hwnd,
                DWMWA_SYSTEMBACKDROP_TYPE,
                (&raw const backdrop).cast(),
                size_of_val(&backdrop) as u32,
            )
            .is_ok();
            if !ask_acrylic {
                let _ = DwmExtendFrameIntoClientArea(hwnd, &MARGINS::default());
            }
            ask_acrylic && applied && DwmExtendFrameIntoClientArea(hwnd, &margins).is_ok()
        };
        result.acrylic = acrylic
            && window
                .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
                .is_ok();
        result
    }
}
