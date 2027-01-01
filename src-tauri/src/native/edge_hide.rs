//! 独立窗口左右贴边隐藏。几何和计时独立于企业微信吸附，不改变窗口尺寸或发送目标。
//! 后台仅计算下一帧；裁剪与移动排到界面线程，避免设置保存与原生窗口消息互相等待。
use super::{edge_strip, platform::hwnd, NativeState, EDGE_COLOR};
use std::{
    mem::size_of,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::Emitter;
use windows::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
        Gdi::*,
    },
    UI::{HiDpi::GetDpiForWindow, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

#[derive(Clone, Copy, Debug)]
struct Anchor {
    expanded: RECT,
    insets: RECT,
    hidden_x: i32,
    work: RECT,
    dpi: u32,
}

impl Anchor {
    fn new(outer: RECT, frame: RECT, work: RECT, dpi: u32) -> Option<Self> {
        let strip = (2.0 * f64::from(dpi) / 96.0).round().max(1.0) as i32;
        // 用户拖动很容易越过边缘；只要窗口仍与本工作区相交，越界也算贴边。
        // 仅向屏幕内保留 2 DIP 容差，首次显示的 12 DIP 边距仍不会触发。
        let left = frame.left <= work.left + strip && frame.right > work.left;
        let right = frame.right >= work.right - strip && frame.left < work.right;
        if (!left && !right) || frame.right - frame.left > work.right - work.left {
            return None;
        }
        let shift = if left {
            work.left - frame.left
        } else {
            work.right - frame.right
        };
        let expanded = RECT {
            left: outer.left + shift,
            right: outer.right + shift,
            ..outer
        };
        let hidden_x = if left {
            expanded.left - (frame.right - frame.left) + strip
        } else {
            expanded.left + (frame.right - frame.left) - strip
        };
        Some(Self {
            expanded,
            insets: RECT {
                left: frame.left - outer.left,
                top: frame.top - outer.top,
                right: outer.right - frame.right,
                bottom: outer.bottom - frame.bottom,
            },
            hidden_x,
            work,
            dpi,
        })
    }
    // 虚拟滑动矩形只用于计算裁剪与命中。真实 HWND 固定在 expanded，避免移入相邻
    // 高 DPI 屏幕后 Windows 发送 WM_DPICHANGED，导致窗口放大、回弹和记忆位置漂移。
    fn rect(self, progress: f64) -> RECT {
        let x = (f64::from(self.expanded.left)
            + f64::from(self.hidden_x - self.expanded.left) * progress)
            .round() as i32;
        RECT {
            left: x,
            right: x + self.expanded.right - self.expanded.left,
            ..self.expanded
        }
    }
    /// 设置区域后 DWM 会报告完整外框；显式排除原来不可见的调整大小边框，边条才真正只有 2 DIP。
    fn clip(self, rect: RECT) -> RECT {
        RECT {
            left: self.work.left.max(rect.left + self.insets.left),
            top: self.work.top.max(rect.top + self.insets.top),
            right: self.work.right.min(rect.right - self.insets.right),
            bottom: self.work.bottom.min(rect.bottom - self.insets.bottom),
        }
    }
    /// 完全收起后检测边条附近 4 DIP；一旦开始展开，整块目标面板都是鼠标进入通道。
    /// 鼠标通常比150毫秒动画更快，不能因它领先于当前可见区域而立即反向收起。
    /// 展开后的原生缩放边框也属于窗口；DWM 可见边框之外的这圈区域不能被误判为离开。
    fn hover_region(self, rect: RECT, hidden: bool) -> RECT {
        if hidden {
            let mut area = self.clip(rect);
            if rect.left == self.hidden_x {
                let width = (4.0 * f64::from(self.dpi) / 96.0).round() as i32;
                if self.hidden_x < self.expanded.left {
                    area.right = area.left + width;
                } else {
                    area.left = area.right - width;
                }
            }
            area
        } else {
            RECT {
                left: self.work.left.max(self.expanded.left),
                top: self.work.top.max(self.expanded.top),
                right: self.work.right.min(self.expanded.right),
                bottom: self.work.bottom.min(self.expanded.bottom),
            }
        }
    }
    /// 用界面线程已应用的虚拟帧还原进度，避免动画反向时跳过尚未渲染的帧。
    fn progress(self, current: RECT) -> f64 {
        if current.left == self.hidden_x {
            1.0
        } else {
            (f64::from(current.left - self.expanded.left)
                / f64::from(self.hidden_x - self.expanded.left))
            .clamp(0.0, 1.0)
        }
    }
    fn recover(self, current: RECT, work: RECT) -> RECT {
        let width = current.right - current.left;
        let height = current.bottom - current.top;
        let left = self
            .expanded
            .left
            .clamp(work.left, (work.right - width).max(work.left));
        let top = self
            .expanded
            .top
            .clamp(work.top, (work.bottom - height).max(work.top));
        RECT {
            left,
            top,
            right: left + width,
            bottom: top + height,
        }
    }
}

/// progress 为 0 时完整展开、1 时只剩边条。只有完全隐藏才等待连续悬停；
/// 鼠标回到仍可见的窗口立即展开，反向动画从已显示的帧接续，不能先补执行收起帧。
#[derive(Default)]
struct Motion {
    start: Option<Instant>,
    from: f64,
    hidden: bool,
    hover: Option<Instant>,
    hold: bool,
}
impl Motion {
    fn progress(&self, now: Instant) -> f64 {
        let to = if self.hidden { 1.0 } else { 0.0 };
        let Some(start) = self.start else { return to };
        let duration = if self.hidden { 0.12 } else { 0.15 };
        let t = (now.duration_since(start).as_secs_f64() / duration).min(1.0);
        self.from + (to - self.from) * (1.0 - (1.0 - t).powi(2))
    }
    fn step(
        &mut self,
        now: Instant,
        inside: bool,
        blocked: bool,
        focused: bool,
        delay: u64,
        rendered: f64,
    ) -> f64 {
        if self.hold && (inside || !focused) {
            self.hold = false;
        }
        let hide = if blocked || self.hold {
            self.hover = None;
            false
        } else if inside {
            let since = *self.hover.get_or_insert(now);
            self.hidden
                && rendered >= 1.0
                && now.duration_since(since) < Duration::from_millis(delay)
        } else {
            self.hover = None;
            true
        };
        if hide != self.hidden {
            self.from = rendered;
            self.start = Some(now);
            self.hidden = hide;
        }
        self.progress(now)
    }
}

#[derive(Default)]
pub(super) struct EdgeHide {
    anchor: Option<Anchor>,
    motion: Motion,
    moving: bool,
    last_frame: Option<RECT>,
    pending: Arc<AtomicBool>,
    failed: Arc<AtomicBool>,
    /// 显式唤起还可能发生在上一帧移动未完成时，保留意图到界面线程回执之后。
    reveal: bool,
    left_at: Option<Instant>,
    hovering: bool,
    color: u32,
    shared_edge: bool,
    restore_edge: bool,
}

fn contains(rect: RECT, point: POINT) -> bool {
    point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
}

/// 暂停收起会反向展开当前动画，因此只能使用主窗口自己的交互状态。
/// 外部点击即使发生在主窗口失焦通知到达前，也不能凭全局按键或残留输入标记唤出窗口。
fn interaction_blocks_hide(
    pointer_on_main: bool,
    capture_on_main: bool,
    menu_on_main: bool,
    main_foreground: bool,
    input_on_main: bool,
    mouse_down: bool,
) -> bool {
    capture_on_main
        || menu_on_main
        || (pointer_on_main && mouse_down)
        || (main_foreground && input_on_main)
}

impl EdgeHide {
    pub fn collapsed(&self) -> bool {
        self.anchor.is_some() && self.motion.hidden
    }
    pub fn parked(&self) -> bool {
        self.anchor
            .is_some_and(|a| self.last_frame.is_some_and(|r| r.left == a.hidden_x))
    }
    pub fn edge_side(&self) -> Option<bool> {
        self.anchor.map(|a| a.hidden_x < a.expanded.left)
    }
    pub fn restore(&mut self) {
        self.restore_edge = true;
    }
    pub fn collapse(&mut self) {
        self.reveal = false;
        self.motion.hold = false;
        self.left_at = Instant::now().checked_sub(Duration::from_millis(200));
    }
    pub fn ready(&self) -> bool {
        !self.pending.load(Ordering::Acquire)
    }
    pub fn reveal(&mut self) {
        self.reveal = true;
    }

    /// 不同步发送窗口消息。队列最多一帧，完成前暂停其他定位，防止旧帧覆盖吸附或恢复位置。
    fn place(
        &mut self,
        state: &NativeState,
        main: HWND,
        rect: RECT,
        clip: Option<RECT>,
        fallback: RECT,
        raise: bool,
    ) {
        let Some(app) = state.app.get() else {
            return;
        };
        let was_parked = self.parked();
        let only_clip = self.last_frame.is_some() && self.anchor.is_some() && !raise && !was_parked;
        self.last_frame = Some(rect);
        let parked = self.parked() && self.motion.hidden;
        let hover = self.hovering;
        self.color = EDGE_COLOR.load(Ordering::Acquire);
        let color = self.color;
        let show = was_parked && self.anchor.is_some() && !parked;
        let events = app.clone();
        let rect = self.anchor.map_or(rect, |anchor| anchor.expanded);
        // 贴边期间边条和展开面板临时置顶，避免被正在使用的软件挡住。
        // 清除贴边锚点后恢复用户的置顶选择，不改写设置或抢走输入焦点。
        let pinned = state.settings.read().unwrap().pinned;
        let topmost = self.anchor.is_some() || pinned;
        let handle = main.0 as i64;
        let pending = self.pending.clone();
        let failed = self.failed.clone();
        pending.store(true, Ordering::Release);
        let result = app.run_on_main_thread(move || unsafe {
            let main = hwnd(handle);
            if clip.is_some() {
                let _ = crate::windows_theme::edge_animation(main, true);
            }
            // 先确认独立边条可见，再隐藏主窗口。仅裁剪 WebView 无法消除 DWM 的整窗磨砂。
            let strip_ready =
                !parked || clip.is_some_and(|area| edge_strip::show(area, color, hover).is_ok());
            if parked && strip_ready {
                let _ = ShowWindow(main, SW_HIDE);
            }
            let region = clip.filter(|_| !parked).map(|work| {
                CreateRectRgn(
                    (work.left - rect.left).max(0),
                    (work.top - rect.top).max(0),
                    (work.right - rect.left).min(rect.right - rect.left),
                    (work.bottom - rect.top).min(rect.bottom - rect.top),
                )
            });
            let clipped =
                region.is_none_or(|r| !r.is_invalid()) && SetWindowRgn(main, region, true) != 0;
            if !clipped {
                if let Some(region) = region {
                    let _ = DeleteObject(region.into());
                }
            }
            // 只在进入／退出贴边和开始展开时调整层级，后续动画保持原顺序。
            let mut flags = SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
            if show {
                flags |= SWP_SHOWWINDOW;
            }
            if !raise
                && (GetWindowLongPtrW(main, GWL_EXSTYLE) & WS_EX_TOPMOST.0 as isize != 0) == topmost
            {
                flags |= SWP_NOZORDER;
            }
            // 区域成功后由 Windows 持有；失败时恢复完整窗口，不让用户困在不可见边条里。
            let moved = strip_ready
                && clipped
                && (only_clip
                    || SetWindowPos(
                        main,
                        Some(if topmost {
                            HWND_TOPMOST
                        } else {
                            HWND_NOTOPMOST
                        }),
                        rect.left,
                        rect.top,
                        0,
                        0,
                        flags,
                    )
                    .is_ok());
            let moved = moved
                && (!show || IsWindowVisible(main).as_bool())
                && (!parked || !IsWindowVisible(main).as_bool());
            if !parked || !moved {
                edge_strip::remove();
            }
            if !moved {
                log::error!("贴边窗口显示失败，已尝试恢复完整窗口。");
                let _ = SetWindowRgn(main, None, true);
                let _ = SetWindowPos(
                    main,
                    Some(if pinned { HWND_TOPMOST } else { HWND_NOTOPMOST }),
                    fallback.left,
                    fallback.top,
                    0,
                    0,
                    SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_SHOWWINDOW,
                );
                failed.store(true, Ordering::Release);
            }
            if (clip.is_none() || !moved) && !crate::windows_theme::edge_animation(main, false) {
                // 交给主题入口重新检测系统透明效果，失败时 WebView 会切回实色。
                let _ = events.emit_to("main", "windows-theme-changed", ());
            }
            pending.store(false, Ordering::Release);
        });
        if let Err(error) = result {
            self.pending.store(false, Ordering::Release);
            self.failed.store(true, Ordering::Release);
            state.notify_error(format!("无法更新贴边窗口：{error}"));
        }
    }

    /// 模式切换前先恢复展开矩形和完整区域；返回 false 表示仍有界面线程动作待完成。
    pub unsafe fn clear(&mut self, state: &NativeState, main: HWND) -> bool {
        if self.pending.load(Ordering::Acquire) {
            return false;
        }
        if let Some(anchor) = self.anchor.take() {
            self.place(state, main, anchor.expanded, None, anchor.expanded, false);
        }
        self.motion = Motion::default();
        self.moving = false;
        self.restore_edge = false;
        self.left_at = None;
        self.reveal = false;
        self.last_frame = None;
        !self.pending.load(Ordering::Acquire)
    }

    pub unsafe fn update(&mut self, state: &NativeState, main: HWND, foreground: HWND) {
        if self.pending.load(Ordering::Acquire) {
            return;
        }
        if self.failed.swap(false, Ordering::AcqRel) {
            self.anchor = None;
            self.last_frame = None;
            self.motion = Motion::default();
            state.notify_error("贴边隐藏暂未生效，主窗口已恢复；可重新拖到边缘再试。".into());
        }
        let settings = state.settings.read().unwrap().clone();
        if !settings.edge_auto_hide
            || (!self.parked() && !IsWindowVisible(main).as_bool())
            || IsIconic(main).as_bool()
        {
            self.clear(state, main);
            return;
        }
        let mut gui = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if GetGUIThreadInfo(GetWindowThreadProcessId(main, None), &mut gui).is_err() {
            return;
        }
        let moving = gui.flags.0 & GUI_INMOVESIZE.0 != 0;
        let mut rect = RECT::default();
        if GetWindowRect(main, &mut rect).is_err() {
            return;
        }
        if moving {
            // 开始拖动时撤销裁剪，但绝不把正在被用户移动的窗口拉回旧位置。
            if self.anchor.take().is_some() {
                self.place(state, main, rect, None, rect, false);
                self.motion = Motion::default();
                self.last_frame = None;
            }
            self.moving = true;
            return;
        }
        let mut monitor = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        // 动画和隐藏期间始终以展开位置确定所属显示器。
        let reference = self.anchor.map_or(rect, |a| a.expanded);
        if !GetMonitorInfoW(
            MonitorFromRect(&reference, MONITOR_DEFAULTTONEAREST),
            &mut monitor,
        )
        .as_bool()
        {
            return;
        }
        let dpi = GetDpiForWindow(main).max(96);
        if self.moving || self.restore_edge {
            self.moving = false;
            self.restore_edge = false;
            let mut frame = rect;
            let _ = DwmGetWindowAttribute(
                main,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                std::ptr::from_mut(&mut frame).cast(),
                size_of::<RECT>() as u32,
            );
            self.anchor = Anchor::new(rect, frame, monitor.rcWork, dpi);
            self.left_at = None;
            if let Some(anchor) = self.anchor {
                // 只有紧邻另一块显示器的边缘需要抑制指针穿越造成的短暂命中。
                let point = POINT {
                    x: if anchor.hidden_x < anchor.expanded.left {
                        monitor.rcMonitor.left - 1
                    } else {
                        monitor.rcMonitor.right
                    },
                    y: (frame.top + frame.bottom) / 2,
                };
                self.shared_edge = !MonitorFromPoint(point, MONITOR_DEFAULTTONULL).is_invalid();
            }
            self.last_frame = None;
        }
        let Some(anchor) = self.anchor else {
            self.reveal = false;
            return;
        };
        // 显示器工作区、DPI 或外部定位改变时取消旧几何；不能把旧屏幕的隐藏坐标当作新位置。
        if anchor.work != monitor.rcWork || anchor.dpi != dpi {
            // 拔掉屏幕或系统改变 DPI 时，按当前实际尺寸恢复到仍可访问的工作区。
            self.anchor = Some(Anchor {
                expanded: anchor.recover(rect, monitor.rcWork),
                ..anchor
            });
            self.clear(state, main);
            return;
        }
        if self.last_frame.is_some() && rect != anchor.expanded {
            self.anchor = None;
            self.place(state, main, rect, None, rect, false);
            self.last_frame = None;
            self.motion = Motion::default();
            return;
        }
        let mut pointer = POINT::default();
        if GetCursorPos(&mut pointer).is_err() {
            return;
        }
        // 原生缩放边框可能超出工作区，Windows 实际命中时仍视作停留在展开面板内。
        let pointer_on_main =
            contains(rect, pointer) && GetAncestor(WindowFromPoint(pointer), GA_ROOT) == main;
        let rendered = self.last_frame.unwrap_or(anchor.expanded);
        let inside = contains(anchor.hover_region(rendered, self.motion.hidden), pointer)
            || (!self.motion.hidden && pointer_on_main);
        let preview_open = {
            let preview = state.preview.lock().unwrap();
            preview.source == main.0 as i64
                && preview.handle != 0
                && IsWindowVisible(hwnd(preview.handle)).as_bool()
        };
        // 同一 UI 线程也承载设置等辅助窗口；用根窗口核对 WebView 子窗口的实际归属。
        // 命中检查同时排除遮挡主窗口的其他软件，不能仅靠鼠标坐标或前台状态判断点击归属。
        let blocked = interaction_blocks_hide(
            pointer_on_main,
            GetAncestor(gui.hwndCapture, GA_ROOT) == main,
            gui.flags.0 & (GUI_INMENUMODE.0 | GUI_POPUPMENUMODE.0 | GUI_SYSTEMMENUMODE.0) != 0
                && GetAncestor(gui.hwndMenuOwner, GA_ROOT) == main,
            foreground == main,
            state.shortcut_input.load(Ordering::Acquire) == main.0 as i64,
            GetAsyncKeyState(VK_LBUTTON.0 as i32) < 0 || GetAsyncKeyState(VK_RBUTTON.0 as i32) < 0,
        ) || state.busy.load(Ordering::Acquire)
            || state.management_windows.blocks_edge_hide()
            || preview_open;
        if self.reveal || (self.parked() && edge_strip::clicked()) {
            self.reveal = false;
            self.motion = Motion {
                hold: true,
                ..Default::default()
            };
            self.place(state, main, anchor.expanded, None, anchor.expanded, true);
            return;
        }
        let now = Instant::now();
        let refresh_strip = self.parked()
            && (inside != self.hovering
                || self.color != EDGE_COLOR.load(Ordering::Acquire)
                || !edge_strip::visible()
                || IsWindowVisible(main).as_bool());
        self.hovering = inside;
        // 离开后稍等一会再开始动画；重新进入或正在交互时取消离开计时。
        let grace = if inside || blocked || self.motion.hidden {
            self.left_at = None;
            false
        } else {
            now.duration_since(*self.left_at.get_or_insert(now)) < Duration::from_millis(180)
        };
        let delay = if self.shared_edge {
            settings.edge_reveal_delay.max(200)
        } else {
            settings.edge_reveal_delay
        };
        let was_hidden = self.motion.hidden;
        let progress = self.motion.step(
            now,
            inside,
            blocked || grace,
            foreground == main,
            delay,
            anchor.progress(rendered),
        );
        let raise = (was_hidden && !self.motion.hidden)
            || GetWindowLongPtrW(main, GWL_EXSTYLE) & WS_EX_TOPMOST.0 as isize == 0;
        let next = anchor.rect(progress);
        // 展开首帧的位置可能尚未变化，层级更新仍必须排入同一界面队列。
        if self.last_frame != Some(next) || raise || refresh_strip {
            self.place(
                state,
                main,
                next,
                (next != anchor.expanded).then_some(anchor.clip(next)),
                anchor.expanded,
                raise,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rect(l: i32, t: i32, r: i32, b: i32) -> RECT {
        RECT {
            left: l,
            top: t,
            right: r,
            bottom: b,
        }
    }
    #[test]
    fn edges_preserve_width_and_leave_two_dip_at_each_scale() {
        for dpi in [96, 144, 192] {
            let work = rect(-1920, 0, 0, 1040);
            let strip = (2 * dpi / 96) as i32;
            for outer in [rect(-1920, 100, -1590, 820), rect(-330, 100, 0, 820)] {
                let a = Anchor::new(outer, outer, work, dpi).unwrap();
                let hidden = a.rect(1.0);
                assert_eq!(hidden.right - hidden.left, 330);
                assert_eq!(
                    (hidden.right.min(work.right) - hidden.left.max(work.left)).max(0),
                    strip
                );
            }
            assert!(
                Anchor::new(rect(-342, 0, -12, 720), rect(-342, 0, -12, 720), work, dpi).is_none()
            );
        }
    }
    #[test]
    fn dragged_past_edge_still_hides_and_reveals_at_work_area_boundary() {
        for dpi in [96, 120, 144, 192] {
            let work = rect(-1920, 0, 0, 1032);
            let strip = (2.0 * f64::from(dpi) / 96.0).round() as i32;
            for overshoot in [13, 40, 120] {
                for left in [true, false] {
                    let x = if left {
                        work.left - overshoot
                    } else {
                        -332 + overshoot
                    };
                    let frame = rect(x, 215, x + 332, 937);
                    let outer = rect(x - 7, 215, x + 339, 944);
                    let anchor = Anchor::new(outer, frame, work, dpi)
                        .expect("拖过边缘但仍与工作区相交时应进入贴边状态");
                    let expanded = anchor.clip(anchor.rect(0.0));
                    assert_eq!(expanded.right - expanded.left, 332);
                    assert_eq!(
                        if left { expanded.left } else { expanded.right },
                        if left { work.left } else { work.right }
                    );
                    let hidden = anchor.clip(anchor.rect(1.0));
                    assert_eq!(hidden.right - hidden.left, strip);
                    let hit = anchor.hover_region(anchor.rect(1.0), true);
                    assert_eq!(hit.right - hit.left, (4 * dpi / 96) as i32);
                    assert_eq!((hit.top, hit.bottom), (hidden.top, hidden.bottom));
                    assert_eq!(anchor.rect(1.0).right - anchor.rect(1.0).left, 346);
                }
            }
            for frame in [
                rect(-1908, 215, -1576, 937),
                rect(-344, 215, -12, 937),
                rect(-2252, 215, -1920, 937),
                rect(0, 215, 332, 937),
            ] {
                assert!(Anchor::new(frame, frame, work, dpi).is_none());
            }
        }
    }
    #[test]
    fn hidden_region_excludes_invisible_resize_borders() {
        let work = rect(0, 0, 1920, 1032);
        let outer = rect(1581, 151, 1927, 880);
        let frame = rect(1588, 151, 1920, 873);
        let anchor = Anchor::new(outer, frame, work, 96).unwrap();
        let hidden = anchor.rect(1.0);
        assert_eq!(hidden.right - hidden.left, 346);
        assert_eq!(anchor.clip(hidden), rect(1918, 151, 1920, 873));
        assert_eq!(anchor.clip(anchor.expanded), frame);
        let resized = rect(1911, 151, 2430, 1244);
        let recovered = anchor.recover(resized, rect(-1920, 0, 0, 1032));
        assert_eq!(recovered.right, 0);
        assert_eq!(recovered.left, -519);
        assert_eq!(recovered.top, 0);
    }
    #[test]
    fn brief_hover_cancels_and_reentry_starts_full_delay() {
        let t = Instant::now();
        let mut m = Motion {
            hidden: true,
            ..Default::default()
        };
        m.step(t, true, false, false, 500, m.progress(t));
        assert_eq!(
            m.step(
                t + Duration::from_millis(220),
                false,
                false,
                false,
                500,
                m.progress(t + Duration::from_millis(220))
            ),
            1.0
        );
        m.step(
            t + Duration::from_millis(300),
            true,
            false,
            false,
            500,
            m.progress(t + Duration::from_millis(300)),
        );
        assert_eq!(
            m.step(
                t + Duration::from_millis(799),
                true,
                false,
                false,
                500,
                m.progress(t + Duration::from_millis(799))
            ),
            1.0
        );
        m.step(
            t + Duration::from_millis(800),
            true,
            false,
            false,
            500,
            m.progress(t + Duration::from_millis(800)),
        );
        assert_eq!(
            m.step(
                t + Duration::from_millis(950),
                true,
                false,
                false,
                500,
                m.progress(t + Duration::from_millis(950))
            ),
            0.0
        );
    }
    #[test]
    fn external_mouse_press_never_reverses_hiding_or_reveals_either_edge() {
        let t = Instant::now();
        let work = rect(0, 0, 1920, 1040);
        for outer in [rect(0, 100, 330, 820), rect(1590, 100, 1920, 820)] {
            let anchor = Anchor::new(outer, outer, work, 96).unwrap();
            // 同时覆盖收起途中和完全收起；鼠标按下时前台切换通知也可能尚未到达。
            for elapsed in [60, 150] {
                for focused in [true, false] {
                    let mut motion = Motion::default();
                    motion.step(t, false, false, focused, 500, motion.progress(t));
                    let mut progress = motion.progress(t + Duration::from_millis(elapsed));
                    for held in [0, 30, 180, 650] {
                        let blocked =
                            interaction_blocks_hide(false, false, false, focused, false, true);
                        let next = motion.step(
                            t + Duration::from_millis(elapsed + held),
                            false,
                            blocked,
                            focused,
                            500,
                            motion.progress(t + Duration::from_millis(elapsed + held)),
                        );
                        assert!(next >= progress, "外部按键不能反向展开动画");
                        progress = next;
                    }
                    assert_eq!(anchor.rect(progress), anchor.rect(1.0));
                }
            }
        }
    }
    #[test]
    fn only_main_interactions_pause_hiding_and_stale_input_does_not() {
        // 主窗口内按键、拖出窗口后的鼠标捕获、主窗口菜单及前台输入均保留保护。
        for (pointer, capture, menu, focused, input, pressed) in [
            (true, false, false, false, false, true),
            (false, true, false, false, false, true),
            (false, false, true, true, false, false),
            (false, false, false, true, true, false),
        ] {
            let mut motion = Motion::default();
            let t = Instant::now();
            let blocked = interaction_blocks_hide(pointer, capture, menu, focused, input, pressed);
            motion.step(t, false, blocked, focused, 500, motion.progress(t));
            assert_eq!(
                motion.step(
                    t + Duration::from_secs(1),
                    false,
                    blocked,
                    focused,
                    500,
                    motion.progress(t + Duration::from_secs(1))
                ),
                0.0
            );
        }
        // 其他窗口的输入标记或主窗口失焦后的旧标记，均不能阻止收起。
        assert!(!interaction_blocks_hide(
            false, false, false, true, false, false
        ));
        assert!(!interaction_blocks_hide(
            false, false, false, false, true, true
        ));
        // 悬停仍由原有等待时间处理，不能因为命中窗口就绕过延时。
        assert!(!interaction_blocks_hide(
            true, false, false, false, false, false
        ));
    }
    #[test]
    fn native_resize_borders_keep_revealed_window_open_but_do_not_wake_hidden_window() {
        let t = Instant::now();
        for dpi in [96, 144, 192] {
            let work = rect(-1920, 0, 0, 1040);
            let border = (7 * dpi / 96) as i32;
            for left in [true, false] {
                let frame = if left {
                    rect(-1920, 100, -1590, 820)
                } else {
                    rect(-330, 100, 0, 820)
                };
                let outer = rect(
                    frame.left - border,
                    frame.top,
                    frame.right + border,
                    frame.bottom + border,
                );
                let a = Anchor::new(outer, frame, work, dpi).unwrap();
                for point in [
                    POINT {
                        x: if left {
                            frame.right + 1
                        } else {
                            frame.left - 1
                        },
                        y: frame.top + 100,
                    },
                    POINT {
                        x: frame.left + 100,
                        y: frame.bottom + 1,
                    },
                ] {
                    assert!(
                        !contains(a.clip(a.expanded), point),
                        "原生缩放边框位于DWM可见框外"
                    );
                    let mut motion = Motion::default();
                    for elapsed in [0, 30, 150, 1000] {
                        let inside = contains(a.hover_region(a.expanded, motion.hidden), point);
                        assert_eq!(
                            motion.step(
                                t + Duration::from_millis(elapsed),
                                inside,
                                false,
                                false,
                                500,
                                motion.progress(t + Duration::from_millis(elapsed))
                            ),
                            0.0
                        );
                    }
                    assert!(
                        !contains(a.hover_region(a.rect(1.0), true), point),
                        "隐藏后不能由原面板边框唤出"
                    );
                }
                let outside = POINT {
                    x: if left { outer.right } else { outer.left - 1 },
                    y: frame.top + 100,
                };
                assert!(
                    !contains(a.hover_region(a.expanded, false), outside),
                    "离开真实外框仍可正常收起"
                );
            }
        }
    }
    #[test]
    fn pointer_can_enter_ahead_of_reveal_animation_without_reversing_it() {
        let t = Instant::now();
        let work = rect(-1920, 0, 0, 1040);
        for dpi in [96, 144, 192] {
            for left in [true, false] {
                let outer = if left {
                    rect(-1920, 100, -1590, 820)
                } else {
                    rect(-330, 100, 0, 820)
                };
                let a = Anchor::new(outer, outer, work, dpi).unwrap();
                let full = a.clip(a.expanded);
                let mut motion = Motion {
                    hidden: true,
                    ..Default::default()
                };
                motion.step(t, true, false, false, 500, motion.progress(t));
                motion.step(
                    t + Duration::from_millis(500),
                    true,
                    false,
                    false,
                    500,
                    motion.progress(t + Duration::from_millis(500)),
                );
                let point = POINT {
                    x: if left {
                        full.right - 10
                    } else {
                        full.left + 10
                    },
                    y: full.top + 100,
                };
                let progress = motion.progress(t + Duration::from_millis(530));
                assert!(
                    !contains(a.clip(a.rect(progress)), point),
                    "鼠标已领先于当前动画"
                );
                for elapsed in [530, 580, 650, 1000, 2000] {
                    let current = a.rect(motion.progress(t + Duration::from_millis(elapsed)));
                    let inside = contains(a.hover_region(current, motion.hidden), point);
                    let next = motion.step(
                        t + Duration::from_millis(elapsed),
                        inside,
                        false,
                        false,
                        500,
                        motion.progress(t + Duration::from_millis(elapsed)),
                    );
                    assert!(!motion.hidden, "进入面板时不能反向收起");
                    assert!(next <= progress);
                }
                assert_eq!(motion.progress(t + Duration::from_millis(2000)), 0.0);
                motion.step(
                    t + Duration::from_millis(2100),
                    false,
                    false,
                    false,
                    500,
                    motion.progress(t + Duration::from_millis(2100)),
                );
                assert_eq!(motion.progress(t + Duration::from_millis(2250)), 1.0);
                // 完全收起后仍必须命中边条，不能因鼠标靠近原面板区域而误展开。
                assert!(!contains(a.hover_region(a.rect(1.0), motion.hidden), point));
            }
        }
    }
    #[test]
    fn reentering_visible_panel_reverses_closing_without_waiting() {
        let t = Instant::now();
        let work = rect(0, 0, 1920, 1040);
        for outer in [rect(0, 100, 330, 820), rect(1590, 100, 1920, 820)] {
            let anchor = Anchor::new(outer, outer, work, 96).unwrap();
            for delay in [0, 500, 1000] {
                for elapsed in [30, 90, 149, 180] {
                    let mut motion = Motion::default();
                    motion.step(t, false, false, false, delay, motion.progress(t));
                    // 最后一帧也可能因界面线程繁忙仍未执行；以实际窗口位置判断可见性。
                    let current =
                        anchor.rect(motion.progress(t + Duration::from_millis(elapsed.min(90))));
                    let visible = anchor.clip(current);
                    let point = POINT {
                        x: (visible.left + visible.right) / 2,
                        y: 200,
                    };
                    assert!(contains(anchor.hover_region(current, motion.hidden), point));
                    let next = motion.step(
                        t + Duration::from_millis(elapsed),
                        true,
                        false,
                        false,
                        delay,
                        anchor.progress(current),
                    );
                    assert!(
                        next <= anchor.progress(current),
                        "反向首帧不能继续从鼠标下方收起"
                    );
                    assert!(!motion.hidden, "鼠标回到仍可见的面板时必须立即反向展开");
                    for offset in [30, 150, 1000] {
                        motion.step(
                            t + Duration::from_millis(elapsed + offset),
                            true,
                            false,
                            false,
                            delay,
                            motion.progress(t + Duration::from_millis(elapsed + offset)),
                        );
                        assert!(!motion.hidden, "鼠标仍在窗口内时不能收起");
                    }
                }
            }
        }
    }
    #[test]
    fn reverse_continues_from_current_frame_and_zero_delay_reveals() {
        let t = Instant::now();
        let mut m = Motion::default();
        m.step(t, false, false, false, 0, m.progress(t));
        let partial = m.progress(t + Duration::from_millis(60));
        assert!(partial > 0.0 && partial < 1.0);
        assert_eq!(
            m.step(
                t + Duration::from_millis(60),
                true,
                false,
                false,
                0,
                m.progress(t + Duration::from_millis(60))
            ),
            partial
        );
        assert_eq!(
            m.step(
                t + Duration::from_millis(210),
                true,
                false,
                false,
                0,
                m.progress(t + Duration::from_millis(210))
            ),
            0.0
        );
    }
    #[test]
    fn explicit_show_holds_until_pointer_visit_or_focus_loss_and_input_pauses() {
        let t = Instant::now();
        let mut m = Motion {
            hold: true,
            ..Default::default()
        };
        assert_eq!(m.step(t, false, false, true, 500, m.progress(t)), 0.0);
        m.step(t, true, false, true, 500, m.progress(t));
        m.step(t, false, false, true, 500, m.progress(t));
        assert_eq!(
            m.step(
                t + Duration::from_millis(150),
                false,
                false,
                true,
                500,
                m.progress(t + Duration::from_millis(150))
            ),
            1.0
        );
        m.step(
            t + Duration::from_millis(150),
            false,
            true,
            true,
            500,
            m.progress(t + Duration::from_millis(150)),
        );
        assert_eq!(
            m.step(
                t + Duration::from_millis(300),
                false,
                true,
                true,
                500,
                m.progress(t + Duration::from_millis(300))
            ),
            0.0
        );
        let mut m = Motion {
            hold: true,
            ..Default::default()
        };
        m.step(t, false, false, false, 500, m.progress(t));
        assert_eq!(
            m.step(
                t + Duration::from_millis(150),
                false,
                false,
                false,
                500,
                m.progress(t + Duration::from_millis(150))
            ),
            1.0
        );
    }
}
