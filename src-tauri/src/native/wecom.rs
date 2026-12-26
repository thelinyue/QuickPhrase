//! 企微自绘窗口没有独立的编辑控件。用输入框四边定位，系统光标验证实际落点。
use crate::model::Result;
use windows::Win32::{
    Foundation::{HWND, LPARAM, POINT, RECT, WPARAM},
    Graphics::Gdi::*,
    UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::*},
};

const UNKNOWN: &str = "无法定位企微聊天输入框，请让输入框完整显示后重试。";

pub(super) struct Editor {
    client: RECT,
    area: RECT,
}

fn bounds(client: RECT, dpi: u32, pixel: impl Fn(i32, i32) -> u32) -> Option<RECT> {
    let px = |n: i32| (n * dpi as i32 + 48) / 96;
    let (w, h) = (client.right, client.bottom);
    if dpi == 0 || w < px(260) || h < px(220) {
        return None;
    }
    // 客户详情等面板会占用右侧宽度。先沿窗口底部找相邻的两条竖边，
    // 再校验上下两条横边。只比较边线与相邻颜色，不依赖主题和面板宽度。
    let y = h - px(54);
    let mut sides = (px(8)..w - px(8)).filter(|&x| {
        let line = pixel(x, y);
        pixel(x - px(3), y) != line
            && pixel(x + px(3), y) != line
            && pixel(x, h - px(32)) == line
            && pixel(x, h - px(84)) == line
    });
    let mut previous = sides.next()?;
    for right in sides {
        let left = previous;
        previous = right;
        let line = pixel(left, y);
        if right - left < px(210) || pixel(right, y) != line {
            continue;
        }
        let center = (left + right) / 2;
        let edge = |v| {
            // 企微横边正中偶有一个异色像素。仅在它紧邻的两点都与边线同色时接受。
            pixel(left + px(24), v) == line
                && pixel(right - px(24), v) == line
                && (pixel(center, v) == line
                    || (pixel(center - 1, v) == line && pixel(center + 1, v) == line))
        };
        let Some(bottom) = (h - px(22)..=h - px(12)).find(|&v| edge(v)) else {
            continue;
        };
        let Some(top) = (px(40)..bottom - px(98)).rev().find(|&v| edge(v)) else {
            continue;
        };
        if pixel(left, top + px(16)) != line || pixel(right, top + px(16)) != line {
            continue;
        }
        return Some(RECT {
            left: left + px(4),
            right: right - px(10),
            top: top + px(35),
            bottom: bottom - px(40),
        });
    }
    None
}

impl Editor {
    pub(super) unsafe fn locate(window: HWND) -> Result<Self> {
        let mut client = RECT::default();
        GetClientRect(window, &mut client).map_err(|_| UNKNOWN)?;
        // 在内存 DC 上查询边线颜色，避免每个采样点都同步读取屏幕。位图随即释放。
        let dc = GetDC(Some(window));
        if dc.is_invalid() {
            return Err(UNKNOWN.into());
        }
        let memory = CreateCompatibleDC(Some(dc));
        let bitmap = CreateCompatibleBitmap(dc, client.right, client.bottom);
        let mut area = None;
        if !memory.is_invalid() && !bitmap.is_invalid() {
            let old = SelectObject(memory, bitmap.into());
            if !old.is_invalid()
                && BitBlt(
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
                area = bounds(client, GetDpiForWindow(window), |x, y| {
                    GetPixel(memory, x, y).0
                });
            }
            SelectObject(memory, old);
        }
        let _ = DeleteDC(memory);
        let _ = DeleteObject(bitmap.into());
        ReleaseDC(Some(window), dc);
        Ok(Self {
            client,
            area: area.ok_or(UNKNOWN)?,
        })
    }
    pub(super) fn contains(&self, point: Option<(i32, i32)>) -> bool {
        let a = self.area;
        point.is_some_and(|(x, y)| (a.left..a.right).contains(&x) && (a.top..a.bottom).contains(&y))
    }
    fn same_size(&self, window: HWND) -> bool {
        let mut current = RECT::default();
        unsafe { GetClientRect(window, &mut current).is_ok() && current == self.client }
    }
    pub(super) fn check(&self, window: HWND, point: (i32, i32)) -> Result<()> {
        if self.same_size(window) && self.contains(Some(point)) {
            Ok(())
        } else {
            Err("企微输入位置已变化，已停止发送。".into())
        }
    }
    pub(super) unsafe fn activate(
        &self,
        window: HWND,
        mut check: impl FnMut() -> Result<()>,
    ) -> Result<()> {
        let a = self.area;
        let x = a.left + (a.right - a.left) * 2 / 3;
        let y = a.top + (a.bottom - a.top) * 2 / 3;
        let mut point = POINT { x, y };
        if !self.same_size(window)
            || !ClientToScreen(window, &mut point).as_bool()
            || WindowFromPoint(point) != window
        {
            return Err(UNKNOWN.into());
        }
        check()?;
        // 仅向已核验的窗口发送一次按下和释放，不移动用户鼠标，也不全局注入点击。
        for (msg, state) in [(WM_LBUTTONDOWN, 1), (WM_LBUTTONUP, 0)] {
            if SendMessageTimeoutW(
                window,
                msg,
                WPARAM(state),
                LPARAM(((y << 16) | x) as isize),
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                200,
                None,
            )
            .0 == 0
            {
                return Err(UNKNOWN.into());
            }
        }
        for _ in 0..20 {
            check()?;
            if self.contains(super::trigger_input::caret_position(window).ok()) {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        Err(UNKNOWN.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
        let editor = Editor { client, area };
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
        let editor = Editor { client, area };
        assert!(editor.contains(Some((328, 455))));
        assert!(!editor.contains(Some((1100, 455))));
        assert!(locate(641..=642).is_none());
        assert!(locate(642..=643).is_none());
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
            let editor = Editor { client, area };
            assert!(editor.contains(Some((328 * scale, 455 * scale))));
            assert!(!editor.contains(Some((120 * scale, 38 * scale))));
            assert!(!editor.contains(Some((400 * scale, 432 * scale))));
            assert!(bounds(client, 96, |_, _| 0).is_none());
        }
    }
}
