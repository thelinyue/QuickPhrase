//! 企微自绘输入区常与搜索框共用 HWND。先以当前光标核对聊天布局，再尝试可访问编辑控件，
//! 最后才按完整边框定位。光标仅用于投递前识别目标，粘贴后的滚动和重排由企微处理。
use super::{draft, trigger_input};
use crate::model::Result;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{HWND, LPARAM, POINT, RECT, WPARAM},
    Graphics::Gdi::*,
    UI::{Accessibility::*, HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
};

const UNKNOWN: &str = "未能识别聊天输入框。请点击企微消息输入区后重试。";
const FOCUS: &str = "请点击聊天输入框后重试。未能确认企微消息输入区的光标。";
const COVERED: &str = "请完整显示企微聊天窗口。输入位置被其他窗口遮挡。";
const CHANGED: &str = "企微输入位置已变化，已停止发送。";

pub(super) struct Editor {
    client: RECT,
    area: RECT,
    automation: Option<Vec<i32>>,
}

struct FocusedEdit {
    area: RECT,
    id: Vec<i32>,
}

#[derive(Default)]
pub(super) struct Diagnostic {
    client: RECT,
    dpi: u32,
    point: Option<(i32, i32)>,
    automation: &'static str,
    caret_scan: &'static str,
    bounds_scan: &'static str,
    vertical_edges: usize,
    attempts: u8,
    elapsed: u128,
    pub paste: bool,
    pub send: bool,
}
impl Diagnostic {
    pub fn log(&self, window: HWND, pid: u32, focused: bool) {
        let version =
            unsafe { super::dock_target::diagnostic_version(pid) }.unwrap_or_else(|| "未知".into());
        let foreground = unsafe { GetForegroundWindow() == window };
        let state = |value: &'static str| if value.is_empty() { "未检测" } else { value };
        log::warn!(
            "企微投递诊断 版本={version} 客户区={}×{} DPI={} 前台={foreground} 焦点匹配={focused} 光标={:?} UIA={} 光标扫描={} 边框扫描={} 竖边数={} 检测次数={} 定位耗时={}ms 粘贴键已提交={} 发送键已提交={}",
            self.client.right, self.client.bottom, self.dpi, self.point, state(self.automation),
            state(self.caret_scan), state(self.bounds_scan), self.vertical_edges,
            self.attempts, self.elapsed, self.paste, self.send
        );
    }
}

fn near(a: u32, b: u32) -> bool {
    a != u32::MAX
        && b != u32::MAX
        && [0, 8, 16]
            .into_iter()
            .all(|shift| ((a >> shift) & 255u32).abs_diff((b >> shift) & 255u32) <= 6)
}
fn px(n: i32, dpi: u32) -> i32 {
    (n * dpi as i32 + 48) / 96
}
fn contrast_step(dpi: u32) -> i32 {
    // 200% DPI 下 3 DIP = 6px 容易跨过窄边距或圆角，限制在 2..=4 像素兼顾抗锯齿与细边框。
    px(3, dpi).clamp(2, 4)
}
fn inside(rect: RECT, (x, y): (i32, i32)) -> bool {
    (rect.left..rect.right).contains(&x) && (rect.top..rect.bottom).contains(&y)
}

fn area_center(area: RECT) -> (i32, i32) {
    ((area.left + area.right) / 2, (area.top + area.bottom) / 2)
}

fn below_client_in_composer(client: RECT, area: RECT, point: (i32, i32)) -> bool {
    // 企微 5.0.16 粘贴或发送高图后可能把系统光标滞留在客户区底沿之外；
    // 仅当水平坐标仍在已确认的聊天输入列内时才视为滞留光标，避免放行搜索框或左侧栏。
    point.1 >= client.bottom && (area.left..area.right).contains(&point.0)
}

fn max_chat_left(w: i32, dpi: u32) -> i32 {
    // 侧栏吸附窄窗或拉宽会话列表时，聊天列起点可略过中线，但仍须位于客户详情左侧且保留最小宽度。
    (w * 2 / 3).min(w - px(200, dpi))
}

// 已有光标时先沿底边向两端确认卡片式边框，再兜底确认企微 5.0.16 扁平贴边输入框的上分割线与竖边。
// 必须命中清晰边线并排除顶部搜索框、工具栏和发送按钮，绝不凭裸坐标授权粘贴。
fn around_caret(
    client: RECT,
    dpi: u32,
    point: (i32, i32),
    pixel: &impl Fn(i32, i32) -> u32,
) -> std::result::Result<RECT, &'static str> {
    let p = |n| px(n, dpi);
    let d = contrast_step(dpi);
    let (x, y) = point;
    let (w, h) = (client.right, client.bottom);
    if !inside(client, point) || y < p(65) || y >= h - p(30) || x < 2 || x >= w - 2 {
        return Err("光标不在有效聊天区");
    }
    let left_limit = max_chat_left(w, dpi);
    let horizontal_edge = |x: i32, v: i32, line: u32| {
        if v < d || v >= h {
            return false;
        }
        let c = pixel(x, v);
        let below = if v + d < h {
            pixel(x, v + d)
        } else if v + 1 < h {
            pixel(x, v + 1)
        } else {
            u32::MAX
        };
        near(c, line) && c != pixel(x, v - d) && (below == u32::MAX || c != below)
    };
    let vertical_edge = |a: i32, v: i32, line: u32| {
        if a < 1 || a >= w - 1 {
            return false;
        }
        let c = pixel(a, v);
        let left_px = pixel(a - d.min(a), v);
        let right_px = pixel(a + d.min(w - 1 - a), v);
        near(c, line) && c != left_px && c != right_px
    };

    let mut reason = "未找到下边线";
    let mut found_card_frame = false;
    let bottom_end = (h - 2).max(0);
    let bottom_start = (h - p(42)).max(y + p(24));
    for bottom in bottom_start..=bottom_end {
        let line = pixel(x, bottom);
        let edge = |x: i32, v: i32| horizontal_edge(x, v, line);
        if !edge(x, bottom) || !edge(x - d, bottom) || !edge(x + d, bottom) {
            continue;
        }
        let mut left = x;
        let mut right = x;
        while left > 1 && (edge(left - 1, bottom) || edge(left - 2, bottom)) {
            left -= 1;
        }
        while right < w - 2 && (edge(right + 1, bottom) || edge(right + 2, bottom)) {
            right += 1;
        }
        if left >= left_limit || right - left < p(200) {
            reason = "底边宽度或起点不符";
            continue;
        }
        let anchors = [left + p(18), (left + right) / 2, right - p(18)];
        let Some(top) = (p(36)..=y - p(32))
            .rev()
            .find(|&v| anchors.iter().all(|&a| edge(a, v) || edge(a + 1, v)))
        else {
            reason = "未找到匹配上边线";
            continue;
        };
        let side = |start: i32, end: i32| {
            (start.max(1)..=end.min(w - 2)).find(|&a| {
                [top + p(16), bottom - p(16), (top + bottom) / 2]
                    .into_iter()
                    .all(|v| vertical_edge(a, v, line))
            })
        };
        let l = side(left - p(12), left + p(2));
        let r = side(right - p(2), right + p(12));
        if l.is_none() && r.is_none() {
            reason = "卡片边框缺少竖边";
            continue;
        }
        found_card_frame = true;
        let area = RECT {
            left: l.unwrap_or(left) + p(3),
            right: r.unwrap_or(right) - p(6),
            top: top + p(37),
            bottom: bottom - p(33),
        };
        if inside(area, point) {
            return Ok(area);
        }
        reason = "光标位于工具栏或发送区";
    }

    if found_card_frame {
        return Err(reason);
    }

    // 企微 5.0.16 扁平布局下输入框可贴合窗口底边/右边，无独立下边线。
    // 从光标正上方确认分割横线，并要求至少有一侧竖边一直延伸到窗口底部（或独立窗通栏边界），
    // 且光标下方不存在更靠上的卡片底边，避免把卡片发送区误判为贴边输入框。
    for top in (p(36)..=y - p(32)).rev() {
        let line = pixel(x, top);
        if top + d >= h {
            continue;
        }
        let top_edge = |tx: i32| {
            let c = pixel(tx, top);
            near(c, line) && c != pixel(tx, top - d) && c != pixel(tx, top + d)
        };
        if !top_edge(x) || !top_edge(x - d) || !top_edge(x + d) {
            continue;
        }
        let mut left = x;
        let mut right = x;
        while left > 1 && (top_edge(left - 1) || top_edge(left - 2)) {
            left -= 1;
        }
        while right < w - 2 && (top_edge(right + 1) || top_edge(right + 2)) {
            right += 1;
        }
        if left >= left_limit || right - left < p(200) {
            reason = "上边宽度或起点不符";
            continue;
        }
        let anchors = [left + p(18), (left + right) / 2, right - p(18)];
        let has_card_bottom = ((y + d).min(h - 2)..=h - 2).any(|v| {
            anchors
                .iter()
                .all(|&a| horizontal_edge(a, v, line) || horizontal_edge(a + 1, v, line))
        });
        if has_card_bottom {
            reason = "光标位于工具栏或发送区";
            continue;
        }
        let bottom = h - 1;
        let side = |start: i32, end: i32| {
            (start.max(1)..=end.min(w - 2)).find(|&a| {
                let v_line = pixel(a, (top + bottom) / 2);
                [
                    top + p(16),
                    (top + bottom) / 2,
                    (bottom - 2).max(top + p(16)),
                ]
                .into_iter()
                .all(|v| vertical_edge(a, v, v_line))
            })
        };
        let l = side(left - p(12), left + p(2));
        let r = side(right - p(2), right + p(12));
        let full_width_standalone = left <= p(6) && right >= w - p(6);
        if l.is_none() && r.is_none() && !full_width_standalone {
            reason = "平铺边框缺少竖边";
            continue;
        }
        let area = RECT {
            left: l.unwrap_or(left) + p(3),
            right: r.unwrap_or(right) - p(6),
            top: top + p(37),
            bottom: bottom - p(33),
        };
        if inside(area, point) {
            return Ok(area);
        }
        reason = "光标位于工具栏或发送区";
    }
    Err(reason)
}

fn bounds(
    client: RECT,
    dpi: u32,
    pixel: impl Fn(i32, i32) -> u32,
) -> (std::result::Result<RECT, &'static str>, usize) {
    let p = |n| px(n, dpi);
    let d = contrast_step(dpi);
    let (w, h) = (client.right, client.bottom);
    if dpi == 0 || w < p(260) || h < p(220) {
        return (Err("客户区过小"), 0);
    }
    let left_limit = max_chat_left(w, dpi);
    // 无光标时先查完整四边卡片框，再兜底企微 5.0.16 贴右沿的平铺框。
    let y = h - p(48);
    let mut sides: Vec<(i32, u32)> = Vec::new();
    // 抗锯齿会产生一簇相邻竖线。取两侧对比度都高的那条，避免把边缘的浅色晕染当成另一边。
    for x in 2..w - 2 {
        let line = pixel(x, y);
        let dl = d.min(x);
        let dr = d.min(w - 1 - x);
        if ![y, h - p(42), h - p(66), h - p(78)].into_iter().all(|v| {
            let c = pixel(x, v);
            near(c, line) && pixel(x - dl, v) != c && pixel(x + dr, v) != c
        }) {
            continue;
        }
        let contrast = |other: u32| -> u32 {
            [0, 8, 16]
                .into_iter()
                .map(|shift| ((line >> shift) & 255u32).abs_diff((other >> shift) & 255u32))
                .sum()
        };
        let score = contrast(pixel(x - dl, y)).min(contrast(pixel(x + dr, y)));
        if let Some(last) = sides.last_mut().filter(|last| x - last.0 <= p(4)) {
            if score > last.1 {
                *last = (x, score);
            }
        } else {
            sides.push((x, score));
        }
    }
    let side_count = sides.len();
    let mut failure = "未找到两条竖边";
    for pair in sides.windows(2) {
        let (left, right) = (pair[0].0, pair[1].0);
        let line = pixel(left, y);
        if left >= left_limit || right - left < p(210) || !near(pixel(right, y), line) {
            continue;
        }
        let center = (left + right) / 2;
        let edge = |v: i32| {
            let sample = |x: i32| {
                let c = pixel(x, v);
                let below = if v + d < h {
                    pixel(x, v + d)
                } else if v + 1 < h {
                    pixel(x, v + 1)
                } else {
                    u32::MAX
                };
                near(c, line) && c != pixel(x, v - d) && (below == u32::MAX || c != below)
            };
            // 同一条横线正中允许单点缺口，连续断开时不能凭相近色跨过缺口。
            let same_row = |x: i32| {
                sample(x)
                    && pixel(x, v) == pixel(center - 2, v)
                    && pixel(x, v) == pixel(center + 2, v)
            };
            sample(left + p(24))
                && sample(right - p(24))
                && (same_row(center) || (same_row(center - 1) && same_row(center + 1)))
        };
        let Some(bottom) = (h - p(42)..=h - 2).find(|&v| edge(v)) else {
            failure = "下边线未匹配";
            continue;
        };
        let Some(top) = (p(40)..=bottom - p(78)).rev().find(|&v| edge(v)) else {
            failure = "上边线未匹配";
            continue;
        };
        if !near(pixel(left, top + p(16)), line) || !near(pixel(right, top + p(16)), line) {
            failure = "竖边不连续";
            continue;
        }
        return (
            Ok(RECT {
                left: left + p(4),
                right: right - p(10),
                top: top + p(37),
                bottom: bottom - p(33),
            }),
            side_count,
        );
    }

    // 企微 5.0.16 扁平贴边布局：仅右侧贴合窗口边缘时，聊天列左侧有清晰竖边，上方有连续横分割线。
    // 若右侧存在更远的竖边（如客户详情栏），不能跳过它直接延伸到窗口右沿。
    for (idx, &(left, _)) in sides.iter().enumerate() {
        let right = w - 1;
        if left < p(120) || left >= left_limit || right - left < p(210) {
            continue;
        }
        if sides[idx + 1..].iter().any(|&(other, _)| other < w - p(6)) {
            continue;
        }
        let line = pixel(left, y);
        let center = (left + right) / 2;
        let top_edge = |v: i32| {
            let h_line = pixel(center, v);
            let sample = |x: i32| {
                let c = pixel(x, v);
                near(c, h_line) && c != pixel(x, v - d) && c != pixel(x, v + d)
            };
            let same_row = |x: i32| {
                sample(x)
                    && pixel(x, v) == pixel(center - 2, v)
                    && pixel(x, v) == pixel(center + 2, v)
            };
            sample(left + p(24))
                && sample(right - p(24))
                && (same_row(center) || (same_row(center - 1) && same_row(center + 1)))
        };
        let Some(top) = (p(40)..=h - p(78)).rev().find(|&v| top_edge(v)) else {
            failure = "平铺上边线未匹配";
            continue;
        };
        if !near(pixel(left, top + p(16)), line) {
            failure = "平铺左竖边不连续";
            continue;
        }
        return (
            Ok(RECT {
                left: left + p(4),
                right: right - p(10),
                top: top + p(37),
                bottom: h - 1 - p(33),
            }),
            side_count,
        );
    }
    (Err(failure), side_count)
}

unsafe fn client_rect(window: HWND) -> Result<RECT> {
    let mut client = RECT::default();
    GetClientRect(window, &mut client).map_err(|_| UNKNOWN)?;
    Ok(client)
}

// 每次复查只取一张内存位图，绝不把聊天截图写入日志或磁盘。
unsafe fn scan(
    window: HWND,
    client: RECT,
    dpi: u32,
    point: Option<(i32, i32)>,
    info: &mut Diagnostic,
) -> Option<RECT> {
    let dc = GetDC(Some(window));
    info.bounds_scan = "取图失败";
    if dc.is_invalid() {
        return None;
    }
    let memory = CreateCompatibleDC(Some(dc));
    let bitmap = CreateCompatibleBitmap(dc, client.right, client.bottom);
    let mut area = None;
    if !memory.is_invalid() && !bitmap.is_invalid() {
        let old = SelectObject(memory, bitmap.into());
        if !old.is_invalid() {
            if BitBlt(
                memory,
                0,
                0,
                client.right,
                client.bottom,
                Some(dc),
                0,
                0,
                SRCCOPY,
            )
            .is_ok()
            {
                let pixel = |x, y| GetPixel(memory, x, y).0;
                if let Some(at) = point {
                    match around_caret(client, dpi, at, &pixel) {
                        Ok(found) => {
                            info.caret_scan = "已确认";
                            area = Some(found);
                        }
                        Err(reason) => {
                            info.caret_scan = reason;
                        }
                    }
                } else {
                    info.caret_scan = "无系统光标";
                }
                if area.is_none() && (point.is_none() || info.attempts > 1) {
                    let (result, count) = bounds(client, dpi, pixel);
                    info.vertical_edges = count;
                    info.bounds_scan = result.as_ref().err().copied().unwrap_or("完整边框已确认");
                    area = result.ok();
                }
            }
            SelectObject(memory, old);
        }
    }
    let _ = DeleteDC(memory);
    let _ = DeleteObject(bitmap.into());
    ReleaseDC(Some(window), dc);
    area
}

fn plausible_edit(client: RECT, area: RECT, dpi: u32) -> bool {
    let p = |n| px(n, dpi);
    area.left >= 0
        && area.left < max_chat_left(client.right, dpi)
        && area.right <= client.right
        && area.top >= p(36)
        && area.right - area.left >= p(200)
        && area.bottom - area.top >= p(26)
        && (0..=p(84)).contains(&(client.bottom - area.bottom))
}

// 仅接受目标进程中实际获得焦点、可写且位于聊天列底部的编辑控件。
// 读不到控件时允许自绘识别，明确命中其他编辑框或只读内容时立即停止。
unsafe fn focused_edit(
    window: HWND,
    focus: HWND,
    client: RECT,
    dpi: u32,
    pid: u32,
    status: &mut &'static str,
) -> Result<Option<FocusedEdit>> {
    *status = "初始化失败";
    draft::with_automation(|automation| {
        *status = "无焦点控件";
        let Ok(edit) = automation
            .GetFocusedElement()
            .or_else(|_| automation.ElementFromHandle(focus))
        else {
            return Ok(None);
        };
        *status = "窗口不匹配";
        if edit.CurrentProcessId().ok() != Some(pid as i32) {
            return Err(FOCUS.into());
        }
        let kind = edit.CurrentControlType().ok();
        if kind != Some(UIA_EditControlTypeId) && kind != Some(UIA_DocumentControlTypeId) {
            *status = "非编辑控件";
            return Ok(None);
        }
        if let Ok(handle) = edit.CurrentNativeWindowHandle() {
            if !handle.0.is_null() && GetAncestor(handle, GA_ROOT) != window {
                return Err(FOCUS.into());
            }
        }
        *status = "无编辑区矩形";
        let Ok(mut area) = edit.CurrentBoundingRectangle() else {
            return Ok(None);
        };
        let mut origin = POINT::default();
        if !ClientToScreen(window, &mut origin).as_bool() {
            return Err(CHANGED.into());
        }
        area.left -= origin.x;
        area.right -= origin.x;
        area.top -= origin.y;
        area.bottom -= origin.y;
        if area == client {
            return Ok(None);
        }
        *status = "非聊天编辑区";
        if !plausible_edit(client, area, dpi)
            || !edit.CurrentIsPassword().is_ok_and(|b| !b.as_bool())
            || !edit.CurrentIsEnabled().is_ok_and(|b| b.as_bool())
            || !edit.CurrentHasKeyboardFocus().is_ok_and(|b| b.as_bool())
            || !edit.CurrentIsOffscreen().is_ok_and(|b| !b.as_bool())
        {
            return Err(FOCUS.into());
        }
        *status = "无法验证可写状态";
        let Ok(value) = edit.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        else {
            return Ok(None);
        };
        if !value.CurrentIsReadOnly().is_ok_and(|b| !b.as_bool()) {
            return Err(FOCUS.into());
        }
        *status = "无控件标识";
        let Ok(id) = draft::runtime_id(&edit, UNKNOWN) else {
            return Ok(None);
        };
        *status = "已确认可写控件";
        Ok(Some(FocusedEdit { area, id }))
    })
}

fn covered(window: HWND, (x, y): (i32, i32)) -> bool {
    let mut point = POINT { x, y };
    unsafe {
        !ClientToScreen(window, &mut point).as_bool()
            || GetAncestor(WindowFromPoint(point), GA_ROOT) != window
    }
}

// 普通投递按原生粘贴覆盖选区，触发字符的精确范围由 trigger_input 单独验证。
unsafe fn check_edit(focus: HWND) -> Result<()> {
    if trigger_input::standard_edit(focus)
        && GetWindowLongW(focus, GWL_STYLE) & (ES_PASSWORD | ES_READONLY) != 0
    {
        return Err(FOCUS.into());
    }
    Ok(())
}

impl Editor {
    // 快捷搜索交还焦点和实际执行都会准备一次。只认第一次定位的编辑器，
    // 透传字符已经落在原输入位置，不能另点一个聊天框再去清理它们。
    pub(super) fn prepare(
        previous: Option<Self>,
        insert_mode: bool,
        has_trigger: bool,
        locate: impl FnOnce(bool) -> Result<Self>,
    ) -> Result<Self> {
        match previous {
            Some(editor) => Ok(editor),
            None => locate(!insert_mode && !has_trigger),
        }
    }

    pub(super) unsafe fn locate(
        window: HWND,
        focus: HWND,
        pid: u32,
        allow_activation: bool,
        info: &mut Diagnostic,
        mut check: impl FnMut() -> Result<()>,
    ) -> Result<Self> {
        let start = Instant::now();
        let result = (|| {
            let client = client_rect(window)?;
            let dpi = GetDpiForWindow(window).max(96);
            info.client = client;
            info.dpi = dpi;
            info.automation = "未使用";
            let mut previous = None;
            let mut may_activate = allow_activation && focus == window;
            for attempt in 1..=3 {
                check()?;
                if start.elapsed() >= Duration::from_millis(300) {
                    break;
                }
                if client_rect(window)? != client {
                    return Err(CHANGED.into());
                }
                info.attempts = attempt;
                let raw_point = caret(window, focus);
                let point = raw_point.filter(|&p| inside(client, p));
                may_activate &= raw_point.is_none();
                info.point = raw_point;
                check_edit(focus)?;
                if point.is_some_and(|p| covered(window, p)) {
                    return Err(COVERED.into());
                }
                // 已有客户区内光标时先核对落点；光标滞留客户区底沿外时改按完整边框扫描再核验列归属。
                let area = scan(window, client, dpi, point, info);
                if let (Some(point), Some(area)) = (point, area) {
                    if !inside(area, point) {
                        return Err(FOCUS.into());
                    }
                    return Ok(Self {
                        client,
                        area,
                        automation: None,
                    });
                }
                if point.is_none() {
                    if let (Some(stale), Some(area)) = (raw_point, area) {
                        if below_client_in_composer(client, area, stale) {
                            if covered(window, area_center(area)) {
                                return Err(COVERED.into());
                            }
                            return Ok(Self {
                                client,
                                area,
                                automation: None,
                            });
                        }
                        return Err(FOCUS.into());
                    }
                }
                // 刷新时 UIA 可能先于系统光标恢复。已确认的控件必须保持原身份和位置。
                if attempt == 1 {
                    match focused_edit(window, focus, client, dpi, pid, &mut info.automation) {
                        Ok(Some(edit)) => {
                            let area = edit.area;
                            if point.is_some_and(|p| !inside(area, p))
                                || (point.is_none()
                                    && raw_point.is_some_and(|p| {
                                        !below_client_in_composer(client, area, p)
                                    }))
                            {
                                return Err(FOCUS.into());
                            }
                            if covered(window, area_center(area)) {
                                return Err(COVERED.into());
                            }
                            return Ok(Self {
                                client,
                                area,
                                automation: Some(edit.id),
                            });
                        }
                        Err(e) if e == FOCUS || e == CHANGED => return Err(e),
                        _ => (),
                    }
                }
                if let Some(area) = area.filter(|_| may_activate && area == previous) {
                    let editor = Self {
                        client,
                        area,
                        automation: None,
                    };
                    check()?;
                    if let Some(p) = caret(window, focus) {
                        if !inside(editor.area, p) {
                            return Err(FOCUS.into());
                        }
                    } else {
                        editor.activate(window, &mut check, start)?;
                        info.point = caret(window, focus);
                    }
                    return Ok(editor);
                }
                previous = if raw_point.is_none() { area } else { None };
                if attempt == 3 || start.elapsed() >= Duration::from_millis(260) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(35));
            }
            Err(if previous.is_some() { FOCUS } else { UNKNOWN }.into())
        })();
        info.elapsed = start.elapsed().as_millis();
        result
    }
    #[cfg(test)]
    pub(super) fn contains(&self, point: Option<(i32, i32)>) -> bool {
        point.is_some_and(|p| inside(self.area, p))
    }
    pub(super) fn accepts_caret(&self, point: (i32, i32)) -> bool {
        inside(self.area, point) || below_client_in_composer(self.client, self.area, point)
    }
    pub(super) unsafe fn check_before_input(
        &self,
        window: HWND,
        focus: HWND,
        pid: u32,
        first: bool,
    ) -> Result<()> {
        if client_rect(window)? != self.client {
            return Err(CHANGED.into());
        }
        check_edit(focus)?;
        // 第一组写剪贴板可能经历等待，按键前仍要核对落点。此后的长文滚动可能
        // 把光标移出旧矩形；后续组沿用原焦点、会话监听和可写控件身份。
        if first {
            let point = caret(window, focus);
            if let Some(p) = point {
                if !self.accepts_caret(p) {
                    return Err(CHANGED.into());
                }
                let check_at = if inside(self.client, p) {
                    p
                } else {
                    area_center(self.area)
                };
                if covered(window, check_at) {
                    return Err(COVERED.into());
                }
            } else if self.automation.is_none() {
                return Err(FOCUS.into());
            }
        }
        if let Some(identity) = &self.automation {
            let edit = focused_edit(
                window,
                focus,
                self.client,
                GetDpiForWindow(window).max(96),
                pid,
                &mut "",
            )?
            .ok_or(CHANGED)?;
            if edit.id != *identity || (first && edit.area != self.area) {
                return Err(CHANGED.into());
            }
        }
        Ok(())
    }

    unsafe fn activate(
        &self,
        window: HWND,
        mut check: impl FnMut() -> Result<()>,
        start: Instant,
    ) -> Result<()> {
        let a = self.area;
        let x = a.left + (a.right - a.left) * 2 / 3;
        let y = a.top + (a.bottom - a.top) * 2 / 3;
        let mut point = POINT { x, y };
        if start.elapsed() >= Duration::from_millis(300) {
            return Err(FOCUS.into());
        }
        if client_rect(window)? != self.client {
            return Err(CHANGED.into());
        }
        if !ClientToScreen(window, &mut point).as_bool() || WindowFromPoint(point) != window {
            return Err(COVERED.into());
        }
        check()?;
        // 只有完整边框连续两次一致且没有现成光标时，才允许一次定向点击。复查期间绝不重放。
        for (msg, state) in [(WM_LBUTTONDOWN, 1), (WM_LBUTTONUP, 0)] {
            if SendMessageTimeoutW(
                window,
                msg,
                WPARAM(state),
                LPARAM(((y << 16) | x) as isize),
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                100,
                None,
            )
            .0 == 0
            {
                return Err(FOCUS.into());
            }
        }
        while start.elapsed() < Duration::from_millis(300) {
            check()?;
            if let Some(p) = caret(window, window) {
                if !inside(self.area, p) {
                    return Err(FOCUS.into());
                }
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(FOCUS.into())
    }
}

unsafe fn caret(window: HWND, focus: HWND) -> Option<(i32, i32)> {
    let (x, y) = trigger_input::caret_position(focus).ok()?;
    let mut point = POINT { x, y };
    if window != focus
        && (!ClientToScreen(focus, &mut point).as_bool()
            || !ScreenToClient(window, &mut point).as_bool())
    {
        return None;
    }
    Some((point.x, point.y))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trigger_input_requires_the_original_editor_without_clicking() {
        for insert in [false, true] {
            let result = Editor::prepare(None, insert, true, |activate| {
                assert!(!activate);
                Err(FOCUS.into())
            });
            assert_eq!(result.err().as_deref(), Some(FOCUS));
        }
        for (insert, trigger) in [(true, false), (false, false), (false, true), (true, true)] {
            let first = Editor::prepare(None, insert, trigger, |activate| {
                assert_eq!(activate, !insert && !trigger);
                Ok(Editor {
                    client: RECT::default(),
                    area: RECT::default(),
                    automation: Some(vec![3, 5]),
                })
            })
            .unwrap();
            let reused = Editor::prepare(Some(first), insert, trigger, |_| {
                panic!("第二次准备不得重选消息编辑器")
            })
            .unwrap();
            assert_eq!(reused.automation, Some(vec![3, 5]));
        }
    }

    #[test]
    fn recorded_composer_with_scaled_margin_and_antialiasing() {
        // 20:15 录屏量得外框约 1540×985，聊天框下沿距底部 25 px，光标位于左上首行。
        let client = RECT {
            right: 1540,
            bottom: 985,
            ..Default::default()
        };
        let sample = |x: i32, y: i32| match (x, y) {
            (474, 762..=960) => 0xebecf1,
            (475, 762..=960) => 0xecedf2,
            (476..=477, 762..=960) => 0xfffeff,
            (1514..=1515, 762..=960) => 0xebeced,
            (478..=1513, 762 | 960) => 0xededed,
            (478..1514, 763..960) => 0xffffff,
            _ => 0xf7f7f7,
        };
        for dpi in [96, 144] {
            let point = (494, 827);
            let local = around_caret(client, dpi, point, &sample).expect("沿用已有光标");
            assert!(inside(local, point));
            let area = bounds(client, dpi, sample)
                .0
                .expect("无系统光标时也应识别完整边框");
            let editor = Editor {
                client,
                area,
                automation: None,
            };
            assert!(editor.contains(Some((494, 827))));
            // 即使系统报告 100% 缩放，录屏中工具栏和发送按钮中心也应在输入区外。
            for other in [(115, 84), (494, 795), (300, 838), (1472, 929)] {
                assert!(!editor.contains(Some(other)));
                assert!(around_caret(client, dpi, other, &sample).is_err());
            }
        }
    }

    #[test]
    fn high_dpi_flat_and_narrow_chat_column_from_field_log() {
        // 实机日志 1550/1733/2000×813 @ DPI=192，左侧列表宽至 834px，光标位于 (858, 610)，
        // 输入区贴合窗口右沿与底沿，无卡片式右/下双竖边。
        for width in [1550, 1733, 2000] {
            let client = RECT {
                right: width,
                bottom: 813,
                ..Default::default()
            };
            let sample = |x: i32, y: i32| match (x, y) {
                (834, 0..=812) => 0xe6e6e6,
                (835..=1999, 520) => 0xe6e6e6,
                (835..=1999, 521..=812) => 0xffffff,
                _ => 0xf5f5f5,
            };
            let point = (858, 610);
            let local = around_caret(client, 192, point, &sample)
                .expect("200% DPI 贴边窄聊天列应识别已有光标");
            assert!(inside(local, point));
            let area = bounds(client, 192, sample)
                .0
                .expect("200% DPI 贴边窄聊天列无光标时也应识别");
            let editor = Editor {
                client,
                area,
                automation: None,
            };
            assert!(editor.contains(Some(point)));
            // 仍须拒绝顶部搜索框、左侧会话列表、工具栏和发送按钮区。
            for other in [(200, 60), (400, 610), (858, 560), (width - 60, 780)] {
                assert!(
                    !editor.contains(Some(other)),
                    "width={width} other={other:?}"
                );
                assert!(
                    around_caret(client, 192, other, &sample).is_err(),
                    "width={width} other={other:?}"
                );
            }
        }
    }

    #[test]
    fn stale_caret_below_client_bottom_in_composer_column_and_distinct_flat_divider_colors() {
        // 实机日志 1808×813 @ DPI=192，横竖分割线存在明显色差（RGB 差 14 > 6），光标滞留底沿外 (858, 840)。
        let client = RECT {
            right: 1808,
            bottom: 813,
            ..Default::default()
        };
        let sample = |x: i32, y: i32| match (x, y) {
            (834, 0..=812) => 0xe0e0e0,
            (835..=1807, 520) => 0xeeeeee,
            (835..=1807, 521..=812) => 0xffffff,
            _ => 0xf5f5f5,
        };
        let area = bounds(client, 192, sample)
            .0
            .expect("横竖分割线色差较大时仍应识别平铺输入区");
        let local = around_caret(client, 192, (858, 610), &sample)
            .expect("光标位于输入区内且横竖线色差较大时应识别");
        assert!(inside(local, (858, 610)));
        let editor = Editor {
            client,
            area,
            automation: None,
        };
        assert!(editor.accepts_caret((858, 840)));
        assert!(!editor.accepts_caret((300, 840)));
        assert!(!editor.accepts_caret((858, -10)));
        for other in [(200, 60), (400, 610), (858, 560), (1748, 780)] {
            assert!(!editor.contains(Some(other)));
            assert!(!editor.accepts_caret(other));
        }
    }

    #[test]
    fn existing_caret_can_confirm_one_missing_edge_but_never_a_bare_coordinate() {
        for dpi in [96, 120, 144, 168, 192] {
            let p = |n| px(n, dpi);
            let client = RECT {
                right: p(1200),
                bottom: p(720),
                ..Default::default()
            };
            for height in [86, 132, 310] {
                let top = p(703 - height);
                let bottom = p(703);
                let left = p(316);
                let right = p(970);
                let sample = |x: i32, y: i32| {
                    if (left..=right).contains(&x) && (y == top || y == bottom) {
                        0xdddddd
                    } else if x == right && (top..=bottom).contains(&y) {
                        0xdedede
                    } else {
                        0xffffff
                    }
                };
                let point = (left + p(12), top + p(44));
                let area = around_caret(client, dpi, point, &sample).unwrap();
                assert!(inside(area, point));
                assert!(bounds(client, dpi, sample).0.is_err());
                assert!(around_caret(client, dpi, point, &|_, _| 0xffffff).is_err());
                for other in [
                    (p(50), p(50)),
                    (p(1080), point.1),
                    (point.0, top + p(20)),
                    (point.0, bottom - p(10)),
                ] {
                    assert!(around_caret(client, dpi, other, &sample).is_err());
                }
            }
        }
    }

    #[test]
    fn automation_requires_a_bottom_editor_in_the_chat_column() {
        let client = RECT {
            right: 1400,
            bottom: 800,
            ..Default::default()
        };
        let edit = RECT {
            left: 316,
            top: 620,
            right: 980,
            bottom: 748,
        };
        assert!(plausible_edit(client, edit, 96));
        for other in [
            RECT {
                left: 20,
                top: 20,
                right: 280,
                bottom: 60,
            },
            RECT {
                left: 1010,
                right: 1340,
                ..edit
            },
            RECT {
                bottom: 650,
                ..edit
            },
            client,
        ] {
            assert!(!plausible_edit(client, other, 96));
        }
    }

    #[test]
    fn customer_panel_is_outside_the_composer() {
        // 录屏中聊天列右边是客户详情，输入框与整窗右边相距约 380 像素。
        let client = RECT {
            right: 1436,
            bottom: 770,
            ..Default::default()
        };
        let sample = |x: i32, y: i32| match (x, y) {
            (316 | 1055, 427..=753) | (316..=1055, 427 | 753) => 1,
            (317..=1054, 428..=752) => 2,
            (1072, _) => 1,
            (1073.., _) => 3,
            _ => 0,
        };
        let area = bounds(client, 96, sample).0.expect("应定位到聊天列");
        let editor = Editor {
            client,
            area,
            automation: None,
        };
        assert!(editor.contains(Some((328, 471))));
        assert!(!editor.contains(Some((1200, 500))));
        assert!(!editor.contains(Some((950, 737))));
    }

    #[test]
    fn customer_panel_allows_one_off_color_center_pixel_but_not_a_gap() {
        // 实机展开客户详情后，上下边线的正中像素都比相邻边线浅。
        let client = RECT {
            right: 1346,
            bottom: 650,
            ..Default::default()
        };
        let locate = |gap: std::ops::RangeInclusive<i32>| {
            bounds(client, 96, |x, y| match (x, y) {
                (_, 411 | 633) if gap.contains(&x) => 2,
                (316 | 968, 411..=633) | (316..=968, 411 | 633) => 1,
                (985, _) => 3,
                _ => 0,
            })
            .0
        };
        let area = locate(642..=642).expect("应识别客户详情左侧的输入框");
        let editor = Editor {
            client,
            area,
            automation: None,
        };
        assert!(editor.contains(Some((328, 455))));
        assert!(!editor.contains(Some((1100, 455))));
        assert!(locate(641..=642).is_err());
        assert!(locate(642..=643).is_err());
    }

    #[test]
    fn requires_composer_edges_and_excludes_search_and_toolbar() {
        for scale in [1, 2] {
            let client = RECT {
                right: 986 * scale,
                bottom: 650 * scale,
                ..Default::default()
            };
            let sample = |x: i32, y: i32| match (x / scale, y / scale) {
                (316 | 969, 411..=633) | (316..=969, 411 | 633) => 1,
                (317..=968, 412..=632) => 2,
                _ => 0,
            };
            let area = bounds(client, 96 * scale as u32, sample).0.unwrap();
            let editor = Editor {
                client,
                area,
                automation: None,
            };
            assert!(editor.contains(Some((328 * scale, 455 * scale))));
            assert!(!editor.contains(Some((120 * scale, 38 * scale))));
            assert!(!editor.contains(Some((400 * scale, 432 * scale))));
            assert!(bounds(client, 96, |_, _| 0).0.is_err());
        }
    }
}
