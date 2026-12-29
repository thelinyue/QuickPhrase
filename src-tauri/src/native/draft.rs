//! 聊天编辑控件和选区核验，只读取控件身份与选区端点，不读取正文。
use crate::model::Result;
use std::mem::size_of;
use windows::Win32::{
    Foundation::{HWND, RECT},
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    },
    System::Ole::{SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetUBound},
    UI::{Accessibility::*, WindowsAndMessaging::*},
};

const UNSAFE_INPUT: &str = "无法核对聊天输入区或选区，已停止。请将光标放到输入框后重试。";
const SELECTION: &str = "聊天输入框可能有选中文字，已停止。请取消选区后重试。";

// UIA 对象只在本次调用所在线程使用。已初始化 STA 的窗口线程由原调用者负责反初始化。
pub(super) unsafe fn with_automation<T>(
    read: impl FnOnce(&IUIAutomation2) -> Result<T>,
) -> Result<T> {
    let init = CoInitializeEx(None, COINIT_MULTITHREADED);
    if init.is_err() && init != windows::Win32::Foundation::RPC_E_CHANGED_MODE {
        return Err(UNSAFE_INPUT.into());
    }
    let result = automation().and_then(|client| read(&client));
    if init.is_ok() {
        CoUninitialize();
    }
    result
}

unsafe fn automation() -> Result<IUIAutomation2> {
    let automation: IUIAutomation2 =
        CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER).map_err(|_| UNSAFE_INPUT)?;
    automation
        .SetConnectionTimeout(200)
        .map_err(|_| UNSAFE_INPUT)?;
    automation
        .SetTransactionTimeout(200)
        .map_err(|_| UNSAFE_INPUT)?;
    Ok(automation)
}

pub(super) unsafe fn runtime_id(
    element: &IUIAutomationElement,
    unavailable: &str,
) -> Result<Vec<i32>> {
    let array = element.GetRuntimeId().map_err(|_| unavailable)?;
    let result = (|| {
        let last = SafeArrayGetUBound(array, 1).map_err(|_| unavailable)?;
        if !(0..64).contains(&last) {
            return Err(unavailable.into());
        }
        let mut id = vec![0i32; last as usize + 1];
        for index in 0..=last {
            SafeArrayGetElement(
                array,
                &index,
                std::ptr::from_mut(&mut id[index as usize]).cast(),
            )
            .map_err(|_| unavailable)?;
        }
        Ok(id)
    })();
    let _ = SafeArrayDestroy(array);
    result
}

pub(super) unsafe fn text_offset(
    edit: &IUIAutomationElement,
    unavailable: &str,
    selection_error: &str,
) -> Result<i32> {
    let pattern = edit
        .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
        .map_err(|_| unavailable)?;
    let ranges = pattern.GetSelection().map_err(|_| unavailable)?;
    let range = ranges.GetElement(0).map_err(|_| unavailable)?;
    if ranges.Length().ok() != Some(1)
        || range
            .CompareEndpoints(
                TextPatternRangeEndpoint_Start,
                &range,
                TextPatternRangeEndpoint_End,
            )
            .ok()
            != Some(0)
    {
        return Err(selection_error.into());
    }
    let start = pattern.DocumentRange().map_err(|_| unavailable)?;
    let offset = range
        .CompareEndpoints(
            TextPatternRangeEndpoint_Start,
            &start,
            TextPatternRangeEndpoint_Start,
        )
        .map_err(|_| unavailable)?;
    Ok(offset)
}

pub(super) unsafe fn check_ding_caret(focus: HWND) -> Result<()> {
    let mut gui = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let mut client = RECT::default();
    if GetGUIThreadInfo(GetWindowThreadProcessId(focus, None), &mut gui).is_err()
        || gui.hwndFocus != focus
        || gui.hwndCaret != focus
        || GetClientRect(focus, &mut client).is_err()
    {
        return Err(UNSAFE_INPUT.into());
    }
    validate_ding_caret(gui.rcCaret, client)
}

fn validate_ding_caret(caret: RECT, client: RECT) -> Result<()> {
    // 7.6.10 实测普通插入光标为 1 像素，部分选中和全选均为 8 像素。
    // 宽光标只能作为停止信号，任何位置或宽度都不能证明草稿为空。
    if caret.left < 0
        || caret.top < 0
        || caret.right > client.right
        || caret.bottom > client.bottom
        || caret.bottom <= caret.top
        || caret.right <= caret.left
    {
        return Err(UNSAFE_INPUT.into());
    }
    if caret.right - caret.left > 2 {
        return Err(SELECTION.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ding_caret_rejects_selection_and_invalid_geometry() {
        let client = RECT {
            left: 0,
            top: 0,
            right: 956,
            bottom: 593,
        };
        let caret = RECT {
            left: 329,
            top: 411,
            right: 330,
            bottom: 431,
        };
        assert!(validate_ding_caret(caret, client).is_ok());
        for (left, right) in [(352, 360), (371, 379), (329, 329), (-1, 0), (956, 957)] {
            assert!(validate_ding_caret(
                RECT {
                    left,
                    right,
                    ..caret
                },
                client
            )
            .is_err());
        }
    }
}
