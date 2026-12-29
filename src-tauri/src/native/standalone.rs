//! 独立窗口记忆可见边框相对工作区的位置。侧栏跟随、贴边动画和临时唤起都不能改写它。
use crate::window_size::Placement;
use std::mem::size_of;
use windows::{
    core::BOOL,
    Win32::{Foundation::*, Graphics::Gdi::*},
};

unsafe fn info(monitor: HMONITOR) -> Option<(String, RECT)> {
    let mut value = MONITORINFOEXW::default();
    value.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if !GetMonitorInfoW(monitor, &mut value.monitorInfo).as_bool() {
        return None;
    }
    let end = value
        .szDevice
        .iter()
        .position(|c| *c == 0)
        .unwrap_or(value.szDevice.len());
    Some((
        String::from_utf16_lossy(&value.szDevice[..end]),
        value.monitorInfo.rcWork,
    ))
}

pub(super) unsafe fn monitor_for(saved: &Placement) -> Option<HMONITOR> {
    struct Search<'a> {
        device: &'a str,
        found: Option<HMONITOR>,
    }
    unsafe extern "system" fn visit(monitor: HMONITOR, _: HDC, _: *mut RECT, data: LPARAM) -> BOOL {
        // EnumDisplayMonitors 同步回调，借用只在本次遍历期间有效。
        let search = &mut *(data.0 as *mut Search<'_>);
        if info(monitor).is_some_and(|(name, _)| name == search.device) {
            search.found = Some(monitor);
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut search = Search {
        device: &saved.monitor,
        found: None,
    };
    let _ = EnumDisplayMonitors(
        None,
        None,
        Some(visit),
        LPARAM(std::ptr::addr_of_mut!(search) as isize),
    );
    search.found
}

pub(super) unsafe fn record(frame: RECT, dpi: u32, edge: Option<bool>) -> Option<Placement> {
    let (monitor, work) = info(MonitorFromRect(&frame, MONITOR_DEFAULTTONEAREST))?;
    let scale = 96.0 / f64::from(dpi.max(96));
    Some(Placement {
        monitor,
        x: f64::from(frame.left - work.left) * scale,
        y: f64::from(frame.top - work.top) * scale,
        edge,
    })
}

pub(super) fn place(
    saved: &Placement,
    work: RECT,
    dpi: u32,
    mut bounds: RECT,
    insets: RECT,
) -> RECT {
    let scale = f64::from(dpi) / 96.0;
    let width = bounds.right - bounds.left;
    let height = bounds.bottom - bounds.top;
    let right = (work.right - width + insets.right).max(work.left - insets.left);
    bounds.left = match saved.edge {
        Some(true) => work.left - insets.left,
        Some(false) => right,
        None => work
            .left
            .saturating_add((saved.x * scale).round() as i32)
            .saturating_sub(insets.left)
            .clamp(work.left - insets.left, right),
    };
    bounds.top = work
        .top
        .saturating_add((saved.y * scale).round() as i32)
        .saturating_sub(insets.top)
        .clamp(
            work.top - insets.top,
            (work.bottom - height + insets.bottom).max(work.top - insets.top),
        );
    bounds.right = bounds.left + width;
    bounds.bottom = bounds.top + height;
    bounds
}

pub(super) unsafe fn insets(main: HWND, outer: RECT, scale: f64) -> RECT {
    let frame = super::platform::Dock::frame(main).unwrap_or(outer);
    let px = |v: i32| (f64::from(v) * scale).round() as i32;
    RECT {
        left: px(frame.left - outer.left),
        top: px(frame.top - outer.top),
        right: px(outer.right - frame.right),
        bottom: px(outer.bottom - frame.bottom),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn negative_monitor_scales_and_clamps_saved_position() {
        let mut saved = Placement {
            monitor: String::new(),
            x: 80.0,
            y: 900.0,
            edge: None,
        };
        let work = RECT {
            left: -1920,
            top: 40,
            right: 0,
            bottom: 1080,
        };
        let outer = RECT {
            right: 450,
            bottom: 640,
            ..Default::default()
        };
        let insets = RECT {
            left: 7,
            right: 7,
            ..Default::default()
        };
        let moved = place(&saved, work, 144, outer, insets);
        assert_eq!((moved.left, moved.bottom), (-1807, 1080));
        saved.edge = Some(false);
        assert_eq!(place(&saved, work, 144, outer, insets).right, 7);
    }
}
