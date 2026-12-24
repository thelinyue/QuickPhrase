//! 常用短语专用菜单。窗口独立于窄底栏，菜单只回传管理动作，不自行修改数据或投递。
//! 打开请求带来源和一次性标识；切窗、移动或重开后，旧菜单不能作用于新的短语。
use crate::{model::Result, native::NativeState, AppState};
use serde::{Deserialize, Serialize};
use std::sync::atomic::Ordering;
use tauri::{Emitter, Manager, State};
use windows::Win32::{
    Foundation::{HWND, RECT},
    UI::WindowsAndMessaging::*,
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Payload {
    pub request_id: String,
    pub library_id: String,
    pub phrase_id: Option<String>,
    pub can_sort: bool,
    pub theme: String,
    #[serde(default)]
    pub appearance: crate::model::Appearance,
    #[serde(default)]
    pub main_blur: u8,
}

pub struct OpenMenu {
    payload: Payload,
    source: String,
    source_handle: i64,
    source_rect: RECT,
    ready: bool,
}

#[derive(Default)]
pub struct MenuState {
    active: Option<OpenMenu>,
}

/// 由系统菜单循环处理屏幕边界、DPI 和键盘。退出循环后释放整个菜单树。
pub(crate) unsafe fn popup(
    owner: HWND,
    x: i32,
    y: i32,
    items: &[(usize, &str, bool)],
) -> Result<i32> {
    let menu = CreatePopupMenu().map_err(|e| format!("无法创建菜单：{e}"))?;
    let result = (|| {
        for &(id, text, enabled) in items {
            let flags = if enabled {
                MF_STRING
            } else {
                MF_STRING | MF_GRAYED
            };
            AppendMenuW(menu, flags, id, &windows::core::HSTRING::from(text))
                .map_err(|e| format!("无法添加菜单项：{e}"))?;
        }
        let _ = SetForegroundWindow(owner);
        Ok(TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
            x,
            y,
            Some(0),
            owner,
            None,
        )
        .0)
    })();
    let _ = DestroyMenu(menu);
    result
}

fn allowed_source(label: &str) -> bool {
    matches!(label, "main" | "common-dock")
}

/// 菜单先按锚点展开；空间不足时翻到上方／左侧，最后限制在所属工作区。
fn position(x: i32, y: i32, width: i32, height: i32, work: RECT) -> (i32, i32) {
    let left = if x + width > work.right { x - width } else { x };
    let top = if y + height > work.bottom {
        y - height
    } else {
        y
    };
    (
        left.clamp(work.left, (work.right - width).max(work.left)),
        top.clamp(work.top, (work.bottom - height).max(work.top)),
    )
}

/// 不持有菜单锁调用窗口 API，避免 UI 线程与后台跟随轮询相互等待。
fn finish(
    app: &tauri::AppHandle,
    native: &NativeState,
    request: &str,
    restore: bool,
    action: Option<&str>,
) -> Result<()> {
    let current = {
        let mut menu = native.common_menu.lock().unwrap();
        if !menu
            .active
            .as_ref()
            .is_some_and(|m| m.payload.request_id == request)
        {
            return Ok(());
        }
        menu.active.take().unwrap()
    };
    native
        .management_windows
        .common_menu
        .store(0, Ordering::Release);
    if current.ready {
        unsafe {
            let _ = EndMenu();
        }
    }
    if restore {
        if let Some(source) = app.get_webview_window(&current.source) {
            if source.is_visible().unwrap_or(false) && !source.is_minimized().unwrap_or(true) {
                source
                    .set_focus()
                    .map_err(|e| format!("无法恢复短语焦点：{e}"))?;
            }
        }
    }
    app.emit_to(
        &current.source,
        "common-menu-action",
        serde_json::json!({
            "requestId": current.payload.request_id, "action": action, "restore": restore,
        }),
    )
    .map_err(|e| format!("无法通知短语菜单操作：{e}"))
}

#[tauri::command]
pub fn open_common_menu(
    app: tauri::AppHandle,
    state: State<AppState>,
    window: tauri::Window,
    mut payload: Payload,
    x: f64,
    y: f64,
) -> Result<()> {
    if !allowed_source(window.label())
        || payload.request_id.is_empty()
        || !x.is_finite()
        || !y.is_finite()
    {
        return Err("短语菜单来源或位置无效。".into());
    }
    {
        let store = crate::private_commands::active_store(&state, Some(&payload.library_id))?;
        let phrases = store.common_phrases()?;
        if payload
            .phrase_id
            .as_ref()
            .is_some_and(|id| !phrases.iter().any(|p| &p.id == id))
        {
            return Err("该短语已不存在，请刷新后重试。".into());
        }
        payload.can_sort = phrases.len() > 1;
        {
            let settings = state.native.settings.read().unwrap();
            payload.theme = settings.effective_theme().to_owned();
            payload.appearance = settings.appearance;
            payload.main_blur = settings.main_blur;
        }
    }
    let old = state
        .native
        .common_menu
        .lock()
        .unwrap()
        .active
        .as_ref()
        .map(|m| m.payload.request_id.clone());
    if let Some(old) = old {
        finish(&app, &state.native, &old, false, None)?;
    }
    let source_handle = window
        .hwnd()
        .map_err(|e| format!("无法读取短语窗口：{e}"))?
        .0 as i64;
    let mut source_rect = RECT::default();
    unsafe {
        let handle = HWND(source_handle as *mut _);
        if !IsWindowVisible(handle).as_bool() || IsIconic(handle).as_bool() {
            return Err("短语窗口已隐藏。".into());
        }
        GetWindowRect(handle, &mut source_rect)
            .map_err(|e| format!("无法读取短语窗口位置：{e}"))?;
    }
    let origin = window
        .inner_position()
        .map_err(|e| format!("无法读取短语窗口坐标：{e}"))?;
    let scale = window
        .scale_factor()
        .map_err(|e| format!("无法读取短语窗口缩放：{e}"))?;
    let monitor = window
        .current_monitor()
        .map_err(|e| format!("无法读取菜单显示器：{e}"))?
        .ok_or("无法找到菜单显示器。")?;
    let work = monitor.work_area();
    let width = 144.0;
    let height = if payload.phrase_id.is_some() {
        130.0
    } else {
        66.0
    };
    let (left, top) = position(
        origin.x + (x * scale).round() as i32,
        origin.y + (y * scale).round() as i32,
        (width * scale).round() as i32,
        (height * scale).round() as i32,
        RECT {
            left: work.position.x,
            top: work.position.y,
            right: work.position.x + work.size.width as i32,
            bottom: work.position.y + work.size.height as i32,
        },
    );
    let request = payload.request_id.clone();
    state.native.common_menu.lock().unwrap().active = Some(OpenMenu {
        payload: payload.clone(),
        source: window.label().into(),
        source_handle,
        source_rect,
        ready: false,
    });
    state
        .native
        .management_windows
        .common_menu
        .store(source_handle, Ordering::Release);
    let mut items = vec![(1, "新增个人短语", true)];
    if payload.phrase_id.is_some() {
        items.extend([(2, "修改这个短语", true), (3, "删除这个短语", true)]);
    }
    items.push((4, "快速排序短语", payload.can_sort));
    // 异步进入菜单循环，让原 WebView 先完成右键事件。切窗或换库可撤销本次请求。
    let queued = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = app.run_on_main_thread(move || {
            let state = queued.state::<AppState>();
            let native = &state.native;
            {
                let mut menu = native.common_menu.lock().unwrap();
                let Some(current) = menu
                    .active
                    .as_mut()
                    .filter(|m| m.payload.request_id == request)
                else {
                    return;
                };
                current.ready = true;
            }
            let owner = HWND(source_handle as *mut _);
            let result = unsafe { popup(owner, left, top, &items) };
            {
                let mut menu = native.common_menu.lock().unwrap();
                let Some(current) = menu
                    .active
                    .as_mut()
                    .filter(|m| m.payload.request_id == request)
                else {
                    return;
                };
                current.ready = false;
            }
            let action = match result {
                Ok(1) => Some("add"),
                Ok(2) => Some("edit"),
                Ok(3) => Some("delete"),
                Ok(4) => Some("sort"),
                Err(error) => {
                    let _ = queued.emit("native-error", error);
                    None
                }
                _ => None,
            };
            let focused = unsafe {
                GetForegroundWindow() == owner
                    && IsWindowVisible(owner).as_bool()
                    && !IsIconic(owner).as_bool()
            };
            let valid = focused
                && crate::private_commands::active_store(&state, Some(&payload.library_id))
                    .and_then(|store| store.common_phrases())
                    .is_ok_and(|phrases| {
                        payload
                            .phrase_id
                            .as_ref()
                            .is_none_or(|id| phrases.iter().any(|p| p.id == *id))
                            && (action != Some("sort") || phrases.len() >= 2)
                    });
            let _ = finish(&queued, native, &request, focused, action.filter(|_| valid));
        });
    });
    Ok(())
}

#[tauri::command]
pub fn close_common_menu(
    app: tauri::AppHandle,
    state: State<AppState>,
    window: tauri::Window,
    request_id: String,
) -> Result<()> {
    let allowed = state
        .native
        .common_menu
        .lock()
        .unwrap()
        .active
        .as_ref()
        .is_some_and(|m| window.label() == m.source);
    if !allowed {
        return Ok(());
    }
    finish(&app, &state.native, &request_id, false, None)
}

/// TrackPopupMenu 运行自己的消息循环。直接通知来源窗口撤销，避免等待
/// Tauri 主循环恢复后才关闭。每个请求仅撤销一次，旧请求不能作用于新菜单。
pub unsafe fn poll(native: &NativeState, foreground: HWND) {
    let mut menu = native.common_menu.lock().unwrap();
    let Some(current) = menu.active.as_mut().filter(|m| m.ready) else {
        return;
    };
    let source = HWND(current.source_handle as *mut _);
    let mut rect = RECT::default();
    let moved_or_hidden = !IsWindowVisible(source).as_bool()
        || IsIconic(source).as_bool()
        || GetWindowRect(source, &mut rect).is_err()
        || rect != current.source_rect
        || foreground != source;
    if moved_or_hidden
        && PostMessageW(
            Some(source),
            WM_CANCELMODE,
            Default::default(),
            Default::default(),
        )
        .is_ok()
    {
        current.ready = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn popup_stays_in_work_area_at_edges_and_negative_coordinates() {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let work = RECT {
                left: -1920,
                top: -200,
                right: 0,
                bottom: 880,
            };
            let w = (144.0 * scale) as i32;
            let h = (130.0 * scale) as i32;
            for (x, y) in [(-1919, -199), (-5, 875), (-1000, 350)] {
                let (left, top) = position(x, y, w, h, work);
                assert!(left >= work.left && left + w <= work.right);
                assert!(top >= work.top && top + h <= work.bottom);
            }
            assert_eq!(position(-5, 875, w, h, work), (-5 - w, 875 - h));
        }
        assert!(allowed_source("main") && allowed_source("common-dock"));
        assert!(!allowed_source("settings") && !allowed_source("common-menu"));
    }
}
