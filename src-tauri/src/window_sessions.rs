//! 保留 WebView 和模块，关闭后立即清除入口参数。只有明确进入空闲态的窗口
//! 可以跳过升级检查，最小化、加载中和普通独立窗口仍然保护草稿。
use crate::{update_activity, AppState};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager, State, WebviewWindow};

#[derive(Default)]
pub struct Sessions(
    Mutex<HashMap<String, Option<String>>>,
    Mutex<Option<(String, Instant)>>,
);

impl Sessions {
    pub fn blocks_restart(&self, label: &str) -> bool {
        match label {
            "editor" | "file-editor" | "common-editor" => !self.idle(label),
            "common-sort" | "category-sort" | "file-sort" | "team-management"
            | "user-management" | "delete-confirm" => true,
            _ => label.starts_with("company-picker-"),
        }
    }

    pub fn idle(&self, label: &str) -> bool {
        matches!(self.0.lock().unwrap().get(label), Some(None))
    }
    // 所有窗口创建、结束和销毁在 UI 线程串行执行。后台计时只提交到期检查，
    // 执行前再核对时间和空闲状态，避免旧定时器关掉已重新打开的编辑器。
    fn release_except(&self, app: &tauri::AppHandle, keep: &str) {
        let previous = self.1.lock().unwrap().take();
        if let Some((label, _)) = previous {
            if label != keep && self.idle(&label) {
                if let Some(window) = app.get_webview_window(&label) {
                    if let Err(error) = window.destroy() {
                        log::warn!("回收空闲窗口 {label} 失败：{error}");
                    }
                }
            }
        }
    }
    pub fn destroyed(&self, label: &str) {
        self.0.lock().unwrap().remove(label);
        // 显式释放后立即允许下一次预热，旧计时器也不能回收随后创建的宿主。
        self.1.lock().unwrap().take_if(|(route, _)| route == label);
    }
}

fn reusable(label: &str) -> bool {
    matches!(
        label,
        "editor" | "settings" | "common-editor" | "company-files"
    )
}

/// 创建、重开和回收在同源窗口间按标签串行。先保存参数再通知，接收方订阅后
/// 读快照，覆盖窗口首次加载期间用户已经点击的情况。已有活动会话只允许聚焦。
#[tauri::command]
pub fn begin_window_session(
    app: tauri::AppHandle,
    sessions: State<Sessions>,
    route: String,
    query: String,
    standby: Option<bool>,
) -> Result<&'static str, String> {
    if !reusable(&route) {
        return Err("不支持复用此窗口。".into());
    }
    let existing = app.get_webview_window(&route);
    update_activity::ensure_idle()?;
    if standby.unwrap_or(false) {
        // 指向入口时只准备一个空宿主，不能抢占其他空闲宿主或覆盖编辑会话。
        if !matches!(route.as_str(), "settings" | "editor")
            || existing.is_some()
            || sessions.1.lock().unwrap().is_some()
        {
            return Ok("skip");
        }
        sessions.0.lock().unwrap().insert(route.clone(), None);
        schedule_release(app, &sessions, &route, Duration::from_secs(15));
        return Ok("create");
    }
    sessions.release_except(&app, &route);
    {
        let mut entries = sessions.0.lock().unwrap();
        if existing.is_some() && !matches!(entries.get(&route), Some(None)) {
            return Ok("active");
        }
        entries.insert(route.clone(), Some(query));
    }
    if let Some(window) = existing {
        power(&window, false, false);
        if let Err(error) = window.emit_to(route.as_str(), "window-session", ()) {
            sessions.0.lock().unwrap().insert(route, None);
            let _ = window.destroy();
            return Err(format!("无法唤醒窗口，请重新打开：{error}"));
        }
        return Ok("reused");
    }
    Ok("create")
}

// 在主窗所属 UI 线程复用 WebView2 环境，控制器、页面和关闭保护仍由设置窗独立持有。
#[tauri::command]
pub async fn open_settings_window(
    app: tauri::AppHandle,
    query: String,
    standby: bool,
) -> Result<&'static str, String> {
    let main = app.get_webview_window("main").ok_or("主窗口已关闭。")?;
    let (send, receive) = tokio::sync::oneshot::channel();
    main.with_webview(move |view| {
        let result = (|| {
            let status = begin_window_session(
                app.clone(),
                app.state(),
                "settings".into(),
                query.clone(),
                Some(standby),
            )?;
            if status != "create" {
                return Ok(status);
            }
            let url = if standby {
                "index.html#standby?route=settings".to_owned()
            } else {
                format!("index.html#settings?{query}&reusable=1")
            };
            let result = settings_builder(&app, url)
                .with_environment(view.environment())
                .build();
            if let Err(error) = result {
                app.state::<Sessions>().destroyed("settings");
                return Err(format!("无法创建设置窗口，请重新打开：{error}"));
            }
            Ok("opened")
        })();
        let _ = send.send(result);
    })
    .map_err(|e| format!("设置窗口初始化失败：{e}"))?;
    receive
        .await
        .map_err(|_| "设置窗口创建已中止。".to_owned())?
}

pub(crate) fn settings_builder(
    app: &tauri::AppHandle,
    url: String,
) -> tauri::WebviewWindowBuilder<'_, tauri::Wry, tauri::AppHandle> {
    tauri::WebviewWindowBuilder::new(app, "settings", tauri::WebviewUrl::App(url.into()))
        .visible(false)
        .focused(false)
        .transparent(true)
        .no_redirection_bitmap(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .title("设置 · 闪语")
        .inner_size(648.0, 680.0)
        .min_inner_size(480.0, 480.0)
        .prevent_overflow()
        .decorations(false)
        .center()
        .general_autofill_enabled(false)
        .browser_accelerator_keys(false)
}

#[tauri::command]
pub fn window_session(window: WebviewWindow, sessions: State<Sessions>) -> Option<String> {
    sessions
        .0
        .lock()
        .unwrap()
        .get(window.label())
        .cloned()
        .flatten()
}

#[tauri::command]
pub fn finish_window_session(
    window: WebviewWindow,
    sessions: State<Sessions>,
    state: State<AppState>,
) -> Result<(), String> {
    let label = window.label();
    if !reusable(label) {
        return Err("此窗口不能进入待用状态。".into());
    }
    window
        .hide()
        .map_err(|error| format!("窗口隐藏失败：{error}"))?;
    sessions.0.lock().unwrap().insert(label.to_owned(), None);
    let app = window.app_handle().clone();
    if label == "settings" {
        state.native.preview_blur(&app, None);
    }
    sessions.release_except(&app, label);
    let delay = Duration::from_secs(if label == "editor" { 90 } else { 60 });
    power(&window, true, false);
    schedule_release(app, &sessions, label, delay);
    let management = &state.native.management_windows;
    match label {
        "company-files" => management
            .company
            .store(0, std::sync::atomic::Ordering::Release),
        "settings" => management
            .settings
            .store(0, std::sync::atomic::Ordering::Release),
        _ => {}
    }
    Ok(())
}

fn schedule_release(app: tauri::AppHandle, sessions: &Sessions, label: &str, delay: Duration) {
    let deadline = Instant::now() + delay;
    *sessions.1.lock().unwrap() = Some((label.to_owned(), deadline));
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        let queued = app.clone();
        let _ = app.run_on_main_thread(move || {
            let sessions = queued.state::<Sessions>();
            if sessions
                .1
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|(_, time)| *time == deadline)
            {
                sessions.release_except(&queued, "");
                // 集中编辑结束后收紧隐藏面板的内存目标，避免挂起实时搜索和预览。
                for label in ["phrase-preview", "quick-search"] {
                    if let Some(window) = queued.get_webview_window(label) {
                        if matches!(window.is_visible(), Ok(false)) {
                            power(&window, true, false);
                        }
                    }
                }
            }
        });
    });
}

#[tauri::command]
pub fn release_idle_window(window: WebviewWindow, sessions: State<Sessions>) -> Result<(), String> {
    if sessions.idle(window.label()) {
        window
            .destroy()
            .map_err(|error| format!("无法释放空闲窗口：{error}"))?;
    }
    Ok(())
}

/// WebView2 版本较旧时仍可使用常规显示和隐藏。快捷搜索和预览始终可接收事件。
fn power(window: &WebviewWindow, low: bool, suspend: bool) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::*, TrySuspendCompletedHandler};
    use windows::core::Interface;
    let resume = window.label() == "main";
    let _ = window.with_webview(move |view| unsafe {
        let controller = view.controller();
        let Ok(core) = controller.CoreWebView2() else {
            return;
        };
        if let Ok(memory) = core.cast::<ICoreWebView2_19>() {
            let level = if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            };
            let _ = memory.SetMemoryUsageTargetLevel(level);
        }
        if let Ok(runtime) = core.cast::<ICoreWebView2_3>() {
            if suspend {
                let _ = controller.SetIsVisible(false);
                let _ = runtime
                    .TrySuspend(&TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(()))));
            } else if !low && resume {
                let _ = runtime.Resume();
                let _ = controller.SetIsVisible(true);
            }
        }
    });
}

pub fn main_visibility(app: &tauri::AppHandle, visible: bool, suspend: bool) {
    let queued = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(main) = queued.get_webview_window("main") {
            if !visible {
                queued.state::<Sessions>().release_except(&queued, "");
            }
            power(&main, !visible, suspend && !visible);
            for label in ["phrase-preview", "quick-search"] {
                if let Some(window) = queued.get_webview_window(label) {
                    // 两个无激活面板必须一直能接收原生事件，只调内存目标。
                    power(&window, !visible, false);
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn releasing_idle_window_frees_only_its_own_slot() {
        let sessions = Sessions::default();
        *sessions.1.lock().unwrap() = Some(("settings".to_owned(), Instant::now()));
        sessions.destroyed("editor");
        assert!(sessions.1.lock().unwrap().is_some());
        sessions.destroyed("settings");
        assert!(sessions.1.lock().unwrap().is_none());
    }

    #[test]
    fn only_explicitly_idle_editors_allow_restart() {
        let sessions = Sessions::default();
        for route in ["editor", "common-editor", "file-editor"] {
            assert!(sessions.blocks_restart(route));
            sessions.0.lock().unwrap().insert(route.into(), None);
            assert!(!sessions.blocks_restart(route));
            sessions
                .0
                .lock()
                .unwrap()
                .insert(route.into(), Some(String::new()));
            assert!(sessions.blocks_restart(route));
            sessions.destroyed(route);
            assert!(sessions.blocks_restart(route));
        }
        assert!(sessions.blocks_restart("company-picker-editor"));
        assert!(sessions.blocks_restart("category-sort"));
        assert!(!sessions.blocks_restart("settings"));
    }
}
