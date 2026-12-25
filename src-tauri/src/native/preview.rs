use crate::model::Phrase;
use serde::{Deserialize, Serialize};

/// 前端只提交话术行的客户区坐标；原生层复核鼠标仍在该行，并按真实鼠标位置定位。
#[derive(Deserialize)]
pub struct PreviewAnchor {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewPayload {
    pub phrase: Phrase,
    pub source: Option<String>,
    pub sizes: std::collections::HashMap<String, u64>,
    pub font_size: u8,
    pub title_color: String,
    pub theme: String,
    pub appearance: crate::model::Appearance,
    pub max_height: f64,
}

#[cfg(windows)]
pub use platform::PreviewState;

#[cfg(windows)]
mod platform {
    use super::*;
    use crate::{
        model::Result,
        native::{
            platform::{hwnd, pid},
            NativeState,
        },
    };
    use std::time::{Duration, Instant};
    use windows::Win32::{
        Foundation::{GetLastError, SetLastError, HWND, POINT, RECT, WIN32_ERROR},
        UI::{
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE},
            WindowsAndMessaging::*,
        },
    };

    /// 预览常驻但不激活。鼠标可从原话术行跨入浮层滚动；离开两者、源窗口移动或隐藏时收起。
    /// 后台只读取缓存句柄和 Win32 状态，不等待 Tauri 主线程，避免与设置保存互相阻塞。
    #[derive(Default)]
    pub struct PreviewState {
        pub payload: Option<PreviewPayload>,
        pub source: i64,
        source_bounds: RECT,
        anchor: RECT,
        pointer: POINT,
        work: RECT,
        scale: f64,
        foreground_pid: u32,
        outside: Option<Instant>,
    }
    fn contains(rect: RECT, point: POINT) -> bool {
        point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
    }
    /// 原生外框尺寸含不可见边框，前端测量的是客户区；补偿后短文不会出现多余滚动条。
    unsafe fn client_insets(window: HWND) -> Result<(i32, i32)> {
        let mut outer = RECT::default();
        let mut client = RECT::default();
        GetWindowRect(window, &mut outer).map_err(|e| format!("无法读取预览窗口范围：{e}"))?;
        GetClientRect(window, &mut client).map_err(|e| format!("无法读取预览内容范围：{e}"))?;
        Ok((
            (outer.right - outer.left) - (client.right - client.left),
            (outer.bottom - outer.top) - (client.bottom - client.top),
        ))
    }
    fn overlap(a: RECT, b: RECT) -> i64 {
        i64::from((a.right.min(b.right) - a.left.max(b.left)).max(0))
            * i64::from((a.bottom.min(b.bottom) - a.top.max(b.top)).max(0))
    }
    /// 使用悬停触发时的指针快照。按右下、左下、右上、左上的顺序试放，
    /// 空间不足时优先避开指针、输入框及当前行，跨窗阅读时不追随鼠标移动。
    fn bounds(state: &PreviewState, width: i32, height: i32, input: Option<RECT>) -> RECT {
        let work = state.work;
        let pointer = state.pointer;
        let dx = (12.0 * state.scale).round() as i32;
        let dy = (16.0 * state.scale).round() as i32;
        let below = (pointer.y + dy).max(state.anchor.bottom + 1);
        let above = (pointer.y - dy).min(state.anchor.top - 1) - height;
        let mut candidates = Vec::with_capacity(8);
        let mut place = |x: i32, y: i32| {
            let left = x.clamp(work.left, (work.right - width).max(work.left));
            let top = y.clamp(work.top, (work.bottom - height).max(work.top));
            candidates.push(RECT {
                left,
                top,
                right: left + width,
                bottom: top + height,
            });
        };
        for y in [below, above] {
            for x in [pointer.x + dx, pointer.x - dx - width] {
                place(x, y);
            }
        }
        if let Some(input) = input {
            for y in [below, above] {
                place(input.left - dx - width, y);
                place(input.right + dx, y);
            }
        }
        candidates
            .into_iter()
            .min_by_key(|rect| {
                let distance_x = (rect.left - pointer.x).max(pointer.x - rect.right);
                let distance_y = (rect.top - pointer.y).max(pointer.y - rect.bottom);
                (
                    contains(*rect, pointer),
                    input.map_or(0, |r| overlap(*rect, r)),
                    overlap(*rect, state.anchor),
                    distance_y < dy,
                    distance_x < dx,
                    distance_x.max(0) + distance_y.max(0),
                )
            })
            .unwrap()
    }
    /// 长文使用鼠标上下两侧中更充足的一侧，正文超出后滚动，不能在底边只留几行甚至不显示。
    fn available_height(pointer: POINT, work: RECT, scale: f64, vertical_inset: i32) -> f64 {
        let gap = (16.0 * scale).round() as i32;
        let y = pointer.y.clamp(work.top, work.bottom);
        ((work.bottom - y).max(y - work.top) - gap - vertical_inset).max(0) as f64 / scale
    }
    impl PreviewState {
        unsafe fn hide(&mut self, preview: HWND, app: Option<&tauri::AppHandle>) {
            self.payload = None;
            // 隐藏后卸载图片和长正文，避免最后一条预览的解码缓冲常驻。
            if let Some(app) = app {
                let _ = app.emit_to(
                    "phrase-preview",
                    "phrase-preview",
                    Option::<PreviewPayload>::None,
                );
            }
            self.outside = None;
            let _ = ShowWindow(preview, SW_HIDE);
        }
        pub unsafe fn update(
            &mut self,
            preview: HWND,
            foreground: HWND,
            app: Option<&tauri::AppHandle>,
        ) {
            if self.payload.is_none() {
                return;
            }
            let source = hwnd(self.source);
            let mut current = RECT::default();
            if !IsWindowVisible(source).as_bool()
                || IsIconic(source).as_bool()
                || GetWindowRect(source, &mut current).is_err()
                || current != self.source_bounds
                || (pid(foreground) != std::process::id() && pid(foreground) != self.foreground_pid)
                || GetAsyncKeyState(VK_ESCAPE.0 as i32) < 0
            {
                self.hide(preview, app);
                return;
            }
            let mut point = POINT::default();
            let mut popup = RECT::default();
            let _ = GetCursorPos(&mut point);
            let in_popup = IsWindowVisible(preview).as_bool()
                && GetWindowRect(preview, &mut popup).is_ok()
                && contains(popup, point);
            if contains(self.anchor, point) || in_popup {
                self.outside = None;
            } else if self.outside.get_or_insert_with(Instant::now).elapsed()
                >= Duration::from_millis(200)
            {
                self.hide(preview, app);
            }
        }
    }
    impl NativeState {
        pub fn show_preview(
            &self,
            source: &tauri::Window,
            phrase: Phrase,
            anchor: PreviewAnchor,
            source_label: Option<String>,
        ) -> Result<()> {
            if ![anchor.left, anchor.top, anchor.right, anchor.bottom]
                .iter()
                .all(|v| v.is_finite())
                || anchor.right <= anchor.left
                || anchor.bottom <= anchor.top
            {
                return Err("话术预览位置无效。".into());
            }
            let position = source
                .inner_position()
                .map_err(|e| format!("无法读取话术窗口位置：{e}"))?;
            let scale = source
                .scale_factor()
                .map_err(|e| format!("无法读取话术窗口缩放：{e}"))?;
            let mut pointer = POINT::default();
            unsafe {
                GetCursorPos(&mut pointer).map_err(|e| format!("无法读取鼠标位置：{e}"))?;
            }
            let monitor = source
                .monitor_from_point(pointer.x.into(), pointer.y.into())
                .map_err(|e| format!("无法读取显示器工作区：{e}"))?
                .ok_or("话术窗口不在可用显示器上。")?;
            let work = monitor.work_area();
            let margin = (8.0 * monitor.scale_factor()).round() as i32;
            let work = RECT {
                left: work.position.x + margin,
                top: work.position.y + margin,
                right: work.position.x + work.size.width as i32 - margin,
                bottom: work.position.y + work.size.height as i32 - margin,
            };
            let anchor = RECT {
                left: position.x + (anchor.left * scale).round() as i32,
                top: position.y + (anchor.top * scale).round() as i32,
                right: position.x + (anchor.right * scale).round() as i32,
                bottom: position.y + (anchor.bottom * scale).round() as i32,
            };
            let source_handle = source
                .hwnd()
                .map_err(|e| format!("无法读取话术窗口句柄：{e}"))?
                .0 as i64;
            let mut source_bounds = RECT::default();
            let scale = monitor.scale_factor();
            unsafe {
                // 延时结束时再次核对真实鼠标，快速掠过和已经隐藏的窗口不会弹出旧预览。
                if !IsWindowVisible(hwnd(source_handle)).as_bool() || !contains(anchor, pointer) {
                    return Ok(());
                }
                GetWindowRect(hwnd(source_handle), &mut source_bounds)
                    .map_err(|e| format!("无法读取话术窗口范围：{e}"))?;
            }
            let settings = self.settings.read().unwrap().clone();
            let preview_handle = hwnd(self.windows.get().ok_or("Windows服务尚未启动。")?.2);
            unsafe {
                // Tauri 的无边框布局仍可能保留 Win32 标题栏标志，磨砂扩展时系统会绘制关闭按钮。
                let style = GetWindowLongPtrW(preview_handle, GWL_STYLE);
                let caption =
                    (WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX).0 as isize;
                if style & caption != 0 {
                    SetLastError(WIN32_ERROR(0));
                    if SetWindowLongPtrW(preview_handle, GWL_STYLE, style & !caption) == 0
                        && GetLastError().0 != 0
                    {
                        return Err(format!(
                            "无法移除话术预览的原生标题栏：{}",
                            GetLastError().0
                        ));
                    }
                }
                // 刷新非客户区后再读取边框，避免沿用窗口隐藏期间的旧标题栏尺寸。
                SetWindowPos(
                    preview_handle,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                )
                .map_err(|e| format!("无法准备话术预览窗口：{e}"))?;
            }
            let (_, vertical_inset) = unsafe { client_insets(preview_handle)? };
            let max_height = available_height(pointer, work, scale, vertical_inset);
            if max_height < 1.0 {
                self.hide_preview(None);
                return Ok(());
            }
            // 只检查已授权话术的本地文件，避免悬停预览阻塞在网络共享路径上。
            let sizes = phrase
                .segments
                .iter()
                .flat_map(|s| &s.blocks)
                .filter_map(|block| {
                    if let crate::model::Block::File { path, .. } = block {
                        if !path.is_empty() && !path.starts_with(r"\\") {
                            return Some((path.clone(), std::fs::metadata(path).ok()?.len()));
                        }
                    }
                    None
                })
                .collect();
            let payload = PreviewPayload {
                phrase,
                source: source_label,
                sizes,
                font_size: settings.font_size,
                theme: settings.effective_theme().to_owned(),
                title_color: settings.title_color,
                appearance: settings.appearance,
                max_height,
            };
            *self.preview.lock().unwrap() = PreviewState {
                payload: Some(payload.clone()),
                source: source_handle,
                source_bounds,
                anchor,
                pointer,
                work,
                scale,
                foreground_pid: unsafe { pid(GetForegroundWindow()) },
                outside: None,
            };
            self.app
                .get()
                .and_then(|app| app.get_webview_window("phrase-preview"))
                .ok_or("话术预览窗口尚未创建。")?
                .emit("phrase-preview", &payload)
                .map_err(|e| format!("无法刷新话术预览：{e}"))
        }
        pub fn resize_preview(&self, id: &str, width: f64, height: f64) -> Result<()> {
            if !width.is_finite() || width <= 0.0 || !height.is_finite() || height <= 0.0 {
                return Err("话术预览尺寸无效。".into());
            }
            // 窗口标题栏或整个自绘宿主不能作为编辑区域。只避让仍属于原进程的子输入控件。
            let input = self
                .target
                .lock()
                .unwrap()
                .clone()
                .and_then(|target| unsafe {
                    let focus = hwnd(target.focus);
                    let mut rect = RECT::default();
                    (target.hwnd != target.focus
                        && pid(focus) == target.pid
                        && IsWindowVisible(focus).as_bool()
                        && GetWindowRect(focus, &mut rect).is_ok())
                    .then_some(rect)
                });
            let mut state = self.preview.lock().unwrap();
            let Some(payload) = &state.payload else {
                return Ok(());
            };
            if payload.phrase.id != id {
                return Ok(());
            }
            let preview = hwnd(self.windows.get().ok_or("Windows服务尚未启动。")?.2);
            let (horizontal_inset, vertical_inset) = unsafe { client_insets(preview)? };
            let width = ((width.clamp(160.0, 360.0) * state.scale).ceil() as i32
                + horizontal_inset)
                .min(state.work.right - state.work.left);
            let height =
                (height.min(payload.max_height) * state.scale).ceil() as i32 + vertical_inset;
            let rect = bounds(&state, width, height, input);
            unsafe {
                SetWindowPos(
                    preview,
                    Some(HWND_TOPMOST),
                    rect.left,
                    rect.top,
                    width,
                    height,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                )
                .map_err(|e| format!("无法显示话术预览：{e}"))?;
            }
            state.outside = None;
            Ok(())
        }
        pub fn hide_preview(&self, id: Option<&str>) {
            let mut state = self.preview.lock().unwrap();
            if state.payload.is_none() {
                return;
            }
            if id.is_some_and(|id| state.payload.as_ref().is_none_or(|p| p.phrase.id != id)) {
                return;
            }
            if let Some(windows) = self.windows.get() {
                unsafe {
                    state.hide(hwnd(windows.2), self.app.get());
                }
            }
        }
    }
    use tauri::{Emitter, Manager};
    #[cfg(test)]
    mod tests {
        use super::*;
        #[test]
        fn preview_stays_near_pointer_and_avoids_input() {
            let state = PreviewState {
                scale: 1.5,
                pointer: POINT { x: 450, y: 250 },
                anchor: RECT {
                    left: 250,
                    top: 240,
                    right: 600,
                    bottom: 260,
                },
                work: RECT {
                    left: 0,
                    right: 1100,
                    top: 0,
                    bottom: 800,
                },
                ..Default::default()
            };
            let right = bounds(&state, 300, 100, None);
            assert_eq!((right.left, right.top), (468, 274));
            let left = bounds(&state, 300, 100, Some(right));
            assert_eq!((left.right, left.top), (432, 274));
            assert_eq!(overlap(left, right), 0);
        }
        #[test]
        fn preview_height_uses_remaining_work_area_at_each_scale() {
            for origin in [-1080, 0, 1080] {
                let work = RECT {
                    left: 0,
                    top: origin,
                    right: 1920,
                    bottom: origin + 1040,
                };
                for scale in [1.0, 1.5, 2.0] {
                    let gap = (16.0_f64 * scale).round() as i32;
                    let pointer = POINT {
                        x: 100,
                        y: origin + 100,
                    };
                    let available = available_height(pointer, work, scale, 2);
                    assert_eq!(available, (940 - gap - 2) as f64 / scale);
                    if scale == 1.0 {
                        assert!(available > 480.0);
                    }
                    for y in [origin + 990, origin + 1040 - gap, origin + 1050] {
                        let remaining = available_height(POINT { x: 100, y }, work, scale, 2);
                        assert!(remaining >= 0.0);
                        assert!(remaining > 480.0 / scale, "靠近底边时向上提供足够阅读空间");
                        assert!(remaining * scale + 2.0 <= f64::from(work.bottom - work.top));
                    }
                }
            }
        }
        #[test]
        fn preview_flips_at_screen_edges_and_stays_inside_work_area() {
            for origin in [-1920, 0, 1920] {
                let work = RECT {
                    left: origin + 8,
                    top: 8,
                    right: origin + 1912,
                    bottom: 1032,
                };
                for scale in [1.0, 1.5, 2.0] {
                    let width = (300.0 * scale) as i32;
                    let height = (400.0 * scale) as i32;
                    let gap = (12.0 * scale) as i32;
                    for x in [100, 1890] {
                        for y in [100, 1000] {
                            let pointer = POINT { x: origin + x, y };
                            let state = PreviewState {
                                pointer,
                                work,
                                scale,
                                anchor: RECT {
                                    top: y,
                                    bottom: y,
                                    ..Default::default()
                                },
                                ..Default::default()
                            };
                            let rect = bounds(&state, width, height, None);
                            assert_eq!(
                                (rect.right - rect.left, rect.bottom - rect.top),
                                (width, height)
                            );
                            if x == 1890 {
                                assert_eq!(pointer.x - rect.right, gap);
                            } else {
                                assert_eq!(rect.left - pointer.x, gap);
                            }
                            if y == 1000 {
                                assert_eq!(pointer.y - rect.bottom, (16.0 * scale) as i32);
                            } else {
                                assert_eq!(rect.top - pointer.y, (16.0 * scale) as i32);
                            }
                            assert!(rect.left >= work.left && rect.right <= work.right);
                            assert!(rect.top >= work.top && rect.bottom <= work.bottom);
                            assert!(!contains(rect, pointer));
                        }
                    }
                }
            }
        }
    }
}
