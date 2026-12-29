//! 企微自绘输入区常与搜索框共用 HWND。先以当前光标核对聊天布局，再尝试可访问编辑控件，
//! 最后才按完整边框定位。每次投递固定一种位置依据，不能把坐标和 UIA 偏移混作粘贴结果。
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
const SELECTED: &str = "聊天输入框有选中文字，请先取消选区。";

pub(super) struct Editor {
    client: RECT,
    area: RECT,
    automation: Option<EditIdentity>,
}

struct EditIdentity {
    id: Vec<i32>,
    use_offset: bool,
}
struct FocusedEdit {
    area: RECT,
    id: Vec<i32>,
    offset: Option<i32>,
}

#[derive(Default)]
pub(super) struct Diagnostic {
    client: RECT,
    dpi: u32,
    point: Option<(i32, i32)>,
    automation: &'static str,
    image: &'static str,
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
            "企微投递诊断 版本={version} 客户区={}×{} DPI={} 前台={foreground} 焦点匹配={focused} 光标={:?} UIA={} 边框={} 检测次数={} 定位耗时={}ms 粘贴键已提交={} 发送键已提交={}",
            self.client.right, self.client.bottom, self.dpi, self.point, state(self.automation),
            state(self.image), self.attempts, self.elapsed, self.paste, self.send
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
fn inside(rect: RECT, (x, y): (i32, i32)) -> bool {
    (rect.left..rect.right).contains(&x) && (rect.top..rect.bottom).contains(&y)
}

// 已有光标时从它正下方寻找横边，沿该行向两端延伸。顶部与底部须同宽，至少一侧有竖边，
// 因此一侧被抗锯齿淡化仍能识别，单凭靠近窗口底部的光标不能授权粘贴。
fn around_caret(
    client: RECT,
    dpi: u32,
    point: (i32, i32),
    pixel: &impl Fn(i32, i32) -> u32,
) -> Option<RECT> {
    let p = |n| px(n, dpi);
    let (x, y) = point;
    let (w, h) = (client.right, client.bottom);
    if !inside(client, point) || y < p(65) || y >= h - p(30) || x < p(6) || x >= w - p(6) {
        return None;
    }
    for bottom in (h - p(38)).max(y + p(24))..=h - p(6) {
        let line = pixel(x, bottom);
        let edge = |x: i32, v: i32| {
            let c = pixel(x, v);
            near(c, line) && c != pixel(x, v - p(3)) && c != pixel(x, v + p(3))
        };
        if !edge(x, bottom) || !edge(x - p(3), bottom) || !edge(x + p(3), bottom) {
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
        if left >= w / 2 || right - left < p(200) {
            continue;
        }
        let anchors = [left + p(18), (left + right) / 2, right - p(18)];
        let Some(top) = (p(36)..=y - p(32))
            .rev()
            .find(|&v| anchors.iter().all(|&a| edge(a, v) || edge(a + 1, v)))
        else {
            continue;
        };
        let side = |start: i32, end: i32| {
            (start.max(p(3))..=end.min(w - p(3) - 1)).find(|&a| {
                [top + p(16), bottom - p(16), (top + bottom) / 2]
                    .into_iter()
                    .all(|v| {
                        let c = pixel(a, v);
                        near(c, line) && c != pixel(a - p(3), v) && c != pixel(a + p(3), v)
                    })
            })
        };
        let l = side(left - p(12), left + p(2));
        let r = side(right - p(2), right + p(12));
        if l.is_none() && r.is_none() {
            continue;
        }
        let area = RECT {
            left: l.unwrap_or(left) + p(3),
            right: r.unwrap_or(right) - p(6),
            top: top + p(37),
            bottom: bottom - p(33),
        };
        if inside(area, point) {
            return Some(area);
        }
    }
    None
}

fn bounds(
    client: RECT,
    dpi: u32,
    pixel: impl Fn(i32, i32) -> u32,
) -> std::result::Result<RECT, &'static str> {
    let p = |n| px(n, dpi);
    let (w, h) = (client.right, client.bottom);
    if dpi == 0 || w < p(260) || h < p(220) {
        return Err("客户区过小");
    }
    // 无光标时要求完整四边。沿多条扫描线验证边缘对比度，排除客户面板、工具栏和纯色区域。
    let y = h - p(48);
    let mut sides: Vec<(i32, u32)> = Vec::new();
    // 抗锯齿会产生一簇相邻竖线。取两侧对比度都高的那条，避免把边缘的浅色晕染当成另一边。
    for x in p(6)..w - p(6) {
        let line = pixel(x, y);
        if ![y, h - p(42), h - p(66), h - p(78)].into_iter().all(|v| {
            let c = pixel(x, v);
            near(c, line) && pixel(x - p(3), v) != c && pixel(x + p(3), v) != c
        }) {
            continue;
        }
        let contrast = |other: u32| -> u32 {
            [0, 8, 16]
                .into_iter()
                .map(|shift| ((line >> shift) & 255u32).abs_diff((other >> shift) & 255u32))
                .sum()
        };
        let score = contrast(pixel(x - p(3), y)).min(contrast(pixel(x + p(3), y)));
        if let Some(last) = sides.last_mut().filter(|last| x - last.0 <= p(4)) {
            if score > last.1 {
                *last = (x, score);
            }
        } else {
            sides.push((x, score));
        }
    }
    let mut failure = "未找到两条竖边";
    for pair in sides.windows(2) {
        let (left, right) = (pair[0].0, pair[1].0);
        let line = pixel(left, y);
        if left >= w / 2 || right - left < p(210) || !near(pixel(right, y), line) {
            continue;
        }
        let center = (left + right) / 2;
        let edge = |v| {
            let sample = |x| {
                let c = pixel(x, v);
                near(c, line) && c != pixel(x, v - p(3)) && c != pixel(x, v + p(3))
            };
            // 同一条横线正中允许单点缺口，连续断开时不能凭相近色跨过缺口。
            let same_row = |x| {
                sample(x)
                    && pixel(x, v) == pixel(center - 2, v)
                    && pixel(x, v) == pixel(center + 2, v)
            };
            sample(left + p(24))
                && sample(right - p(24))
                && (same_row(center) || (same_row(center - 1) && same_row(center + 1)))
        };
        let Some(bottom) = (h - p(36)..=h - p(6)).find(|&v| edge(v)) else {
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
        return Ok(RECT {
            left: left + p(4),
            right: right - p(10),
            top: top + p(37),
            bottom: bottom - p(33),
        });
    }
    Err(failure)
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
    info.image = "取图失败";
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
                area = point.and_then(|at| around_caret(client, dpi, at, &pixel));
                info.image = if area.is_some() {
                    "光标附近已确认"
                } else {
                    "光标附近缺少边线"
                };
                if area.is_none() && (point.is_none() || info.attempts > 1) {
                    let result = bounds(client, dpi, pixel);
                    info.image = result.as_ref().err().copied().unwrap_or("完整边框已确认");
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
        && area.left < client.right / 2
        && area.right <= client.right
        && area.top >= p(36)
        && area.right - area.left >= p(200)
        && area.bottom - area.top >= p(26)
        && (0..=p(84)).contains(&(client.bottom - area.bottom))
}

// 仅接受目标进程中实际获得焦点、可写且位于聊天列底部的编辑控件。
// 读不到控件时允许自绘识别，明确命中其他编辑框、只读内容或选区时立即停止。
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
        *status = "存在选区";
        let offset = match draft::text_offset(&edit, UNKNOWN, SELECTED) {
            Ok(offset) => Some(offset),
            Err(error) if error == SELECTED => return Err(error),
            Err(_) => None,
        };
        *status = if offset.is_some() {
            "已确认控件和选区"
        } else {
            "仅确认控件"
        };
        Ok(Some(FocusedEdit { area, id, offset }))
    })
}

fn covered(window: HWND, (x, y): (i32, i32)) -> bool {
    let mut point = POINT { x, y };
    unsafe {
        !ClientToScreen(window, &mut point).as_bool()
            || GetAncestor(WindowFromPoint(point), GA_ROOT) != window
    }
}

// 标准 Edit 的系统光标在有选区时仍存在，需单独排除替换草稿的风险。
unsafe fn check_edit(focus: HWND) -> Result<()> {
    if trigger_input::standard_edit(focus) {
        if GetWindowLongW(focus, GWL_STYLE) & (ES_PASSWORD | ES_READONLY) != 0 {
            return Err(FOCUS.into());
        }
        trigger_input::selection(focus).map_err(|_| SELECTED)?;
    }
    Ok(())
}

impl Editor {
    pub(super) unsafe fn locate(
        window: HWND,
        focus: HWND,
        pid: u32,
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
            let mut pending_edit = None;
            let mut may_activate = focus == window;
            for attempt in 1..=3 {
                check()?;
                if start.elapsed() >= Duration::from_millis(300) {
                    break;
                }
                if client_rect(window)? != client {
                    return Err(CHANGED.into());
                }
                info.attempts = attempt;
                let point = caret(window, focus);
                may_activate &= point.is_none();
                info.point = point;
                check_edit(focus)?;
                if point.is_some_and(|p| covered(window, p)) {
                    return Err(COVERED.into());
                }
                // 已有光标时先核对落点，绝不把搜索框等位置的光标重定向到聊天框。
                let area = if pending_edit.is_none() {
                    scan(window, client, dpi, point, info)
                } else {
                    None
                };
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
                // 刷新时 UIA 可能先于系统光标恢复。已确认的控件必须保持原身份和位置。
                if attempt == 1 || pending_edit.is_some() {
                    match focused_edit(window, focus, client, dpi, pid, &mut info.automation) {
                        Ok(Some(edit)) => {
                            let area = edit.area;
                            if pending_edit
                                .as_ref()
                                .is_some_and(|(id, old)| edit.id != *id || area != *old)
                            {
                                return Err(CHANGED.into());
                            }
                            if point.is_some_and(|p| !inside(area, p)) {
                                return Err(FOCUS.into());
                            }
                            if covered(
                                window,
                                ((area.left + area.right) / 2, (area.top + area.bottom) / 2),
                            ) {
                                return Err(COVERED.into());
                            }
                            if point.is_some() || edit.offset.is_some() {
                                return Ok(Self {
                                    client,
                                    area,
                                    automation: Some(EditIdentity {
                                        id: edit.id,
                                        use_offset: point.is_none(),
                                    }),
                                });
                            }
                            may_activate = false;
                            pending_edit = Some((edit.id, area));
                        }
                        Err(e) if e == FOCUS || e == CHANGED || e == SELECTED => return Err(e),
                        _ if pending_edit.is_some() => return Err(CHANGED.into()),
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
                previous = if point.is_none() { area } else { None };
                if attempt == 3 || start.elapsed() >= Duration::from_millis(260) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(35));
            }
            Err(if previous.is_some() || pending_edit.is_some() {
                FOCUS
            } else {
                UNKNOWN
            }
            .into())
        })();
        info.elapsed = start.elapsed().as_millis();
        result
    }
    pub(super) fn contains(&self, point: Option<(i32, i32)>) -> bool {
        point.is_some_and(|p| inside(self.area, p))
    }
    pub(super) unsafe fn position(
        &self,
        window: HWND,
        focus: HWND,
        pid: u32,
    ) -> Result<Option<(i32, i32)>> {
        if client_rect(window)? != self.client {
            return Err(CHANGED.into());
        }
        check_edit(focus)?;
        let point = caret(window, focus);
        if point.is_some() && !self.contains(point) {
            return Err(CHANGED.into());
        }
        if point.is_some_and(|p| covered(window, p)) {
            return Err(COVERED.into());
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
            if edit.id != identity.id || edit.area != self.area {
                return Err(CHANGED.into());
            }
            if identity.use_offset {
                return Ok(Some((edit.offset.ok_or(CHANGED)?, 0)));
            }
        }
        Ok(point)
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
            let area = bounds(client, dpi, sample).expect("无系统光标时也应识别完整边框");
            let editor = Editor {
                client,
                area,
                automation: None,
            };
            assert!(editor.contains(Some((494, 827))));
            // 即使系统报告 100% 缩放，录屏中工具栏和发送按钮中心也应在输入区外。
            for other in [(115, 84), (494, 795), (300, 838), (1472, 929)] {
                assert!(!editor.contains(Some(other)));
                assert!(around_caret(client, dpi, other, &sample).is_none());
            }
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
                assert!(bounds(client, dpi, sample).is_err());
                assert!(around_caret(client, dpi, point, &|_, _| 0xffffff).is_none());
                for other in [
                    (p(50), p(50)),
                    (p(1080), point.1),
                    (point.0, top + p(20)),
                    (point.0, bottom - p(10)),
                ] {
                    assert!(around_caret(client, dpi, other, &sample).is_none());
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
        let area = bounds(client, 96, sample).expect("应定位到聊天列");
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
            let area = bounds(client, 96 * scale as u32, sample).unwrap();
            let editor = Editor {
                client,
                area,
                automation: None,
            };
            assert!(editor.contains(Some((328 * scale, 455 * scale))));
            assert!(!editor.contains(Some((120 * scale, 38 * scale))));
            assert!(!editor.contains(Some((400 * scale, 432 * scale))));
            assert!(bounds(client, 96, |_, _| 0).is_err());
        }
    }
}
