//! 钉钉 9 的 Qt 控件共用顶层 HWND，不产生系统光标。只核对控件身份、焦点和插入位置。
use super::{draft::with_automation, platform::hwnd, TargetContext};
use crate::model::Result;
use windows::Win32::{
    Foundation::HWND,
    System::Ole::{SafeArrayDestroy, SafeArrayGetElement, SafeArrayGetUBound},
    UI::{Accessibility::*, WindowsAndMessaging::GetForegroundWindow},
};

const UNAVAILABLE: &str = "未找到可用的钉钉聊天输入框，请打开会话并点击输入区后重试。";
const CHANGED: &str = "钉钉会话或输入位置已变化，已停止投递。";

pub(super) fn qt_class(name: &str) -> bool {
    name.strip_prefix("Qt")
        .and_then(|s| s.strip_suffix("QWindowIcon"))
        .is_some_and(|version| !version.is_empty() && version.bytes().all(|c| c.is_ascii_digit()))
}

unsafe fn find(
    client: &IUIAutomation2,
    root: &IUIAutomationElement,
    class: &str,
) -> Result<IUIAutomationElement> {
    let condition = client
        .CreatePropertyCondition(UIA_ClassNamePropertyId, &class.into())
        .map_err(|_| UNAVAILABLE)?;
    root.FindFirst(TreeScope_Descendants, &condition)
        .map_err(|_| UNAVAILABLE.into())
}

pub(super) unsafe fn chat_window(window: HWND) -> bool {
    with_automation(|client| {
        let root = client.ElementFromHandle(window).map_err(|_| UNAVAILABLE)?;
        Ok(root
            .CurrentClassName()
            .is_ok_and(|class| class == "DtMainFrameView")
            || find(client, &root, "im_chat::DTIMChatComponent").is_ok())
    })
    .unwrap_or(false)
}

// 9.0.18 发送后会重排列表并重新创建选中项。绑定编辑器、会话标题控件及其当前值，
// 仅在本次投递内存中比对，不读消息列表，不将标题放入诊断或日志。
#[derive(PartialEq)]
pub(super) struct Chat {
    edit: Vec<i32>,
    header: Vec<i32>,
    title: Vec<u16>,
}

unsafe fn runtime_id(element: &IUIAutomationElement) -> Result<Vec<i32>> {
    let array = element.GetRuntimeId().map_err(|_| UNAVAILABLE)?;
    let result = (|| {
        let last = SafeArrayGetUBound(array, 1).map_err(|_| UNAVAILABLE)?;
        if !(0..64).contains(&last) {
            return Err(UNAVAILABLE.into());
        }
        let mut id = vec![0i32; last as usize + 1];
        for index in 0..=last {
            SafeArrayGetElement(
                array,
                &index,
                std::ptr::from_mut(&mut id[index as usize]).cast(),
            )
            .map_err(|_| UNAVAILABLE)?;
        }
        Ok(id)
    })();
    let _ = SafeArrayDestroy(array);
    result
}

impl Chat {
    unsafe fn locate(
        client: &IUIAutomation2,
        target: &TargetContext,
    ) -> Result<(Self, IUIAutomationElement)> {
        let root = client
            .ElementFromHandle(hwnd(target.hwnd))
            .map_err(|_| UNAVAILABLE)?;
        let edit = find(client, &root, "im_chat::InputRichTextEdit")?;
        if edit.CurrentControlType().ok() != Some(UIA_EditControlTypeId)
            || edit.CurrentProcessId().ok() != Some(target.pid as i32)
            || !edit.CurrentIsEnabled().is_ok_and(|v| v.as_bool())
            || !edit.CurrentIsOffscreen().is_ok_and(|v| !v.as_bool())
        {
            return Err(UNAVAILABLE.into());
        }
        let header = find(client, &root, "dtbiz::im::ChatHeadView")?;
        let condition = client
            .CreatePropertyCondition(UIA_AutomationIdPropertyId, &"title_label".into())
            .map_err(|_| UNAVAILABLE)?;
        let label = header
            .FindFirst(TreeScope_Descendants, &condition)
            .map_err(|_| UNAVAILABLE)?;
        let title = label.CurrentName().map_err(|_| UNAVAILABLE)?;
        if title.is_empty() {
            return Err(UNAVAILABLE.into());
        }
        Ok((
            Self {
                edit: runtime_id(&edit)?,
                header: runtime_id(&label)?,
                title: title.to_vec(),
            },
            edit,
        ))
    }

    pub(super) unsafe fn capture(target: &TargetContext) -> Result<Self> {
        with_automation(|client| Self::locate(client, target).map(|(chat, _)| chat))
    }

    pub(super) unsafe fn check(&self, target: &TargetContext, activate: bool) -> Result<()> {
        with_automation(|client| {
            let (current, edit) = Self::locate(client, target)?;
            if current != *self || GetForegroundWindow() != hwnd(target.hwnd) {
                return Err(CHANGED.into());
            }
            if activate && !edit.CurrentHasKeyboardFocus().is_ok_and(|v| v.as_bool()) {
                edit.SetFocus().map_err(|_| UNAVAILABLE)?;
                // Qt 异步更新辅助功能焦点，只等待原编辑器，不重复激活。
                for _ in 0..20 {
                    if GetForegroundWindow() != hwnd(target.hwnd) {
                        return Err(CHANGED.into());
                    }
                    if self.focused(client).is_ok() {
                        return Ok(());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
            }
            self.focused(client).map(|_| ())
        })
    }

    unsafe fn focused(&self, client: &IUIAutomation2) -> Result<IUIAutomationElement> {
        let edit = client.GetFocusedElement().map_err(|_| CHANGED)?;
        if runtime_id(&edit)? != self.edit {
            return Err(CHANGED.into());
        }
        Ok(edit)
    }

    // Qt 的 CompareEndpoints 返回插入点相对开头的偏移，可核对粘贴前后位置，无需读取正文。
    pub(super) unsafe fn caret(&self) -> Result<(i32, i32)> {
        with_automation(|client| {
            let edit = self.focused(client)?;
            let pattern = edit
                .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                .map_err(|_| UNAVAILABLE)?;
            let ranges = pattern.GetSelection().map_err(|_| UNAVAILABLE)?;
            let range = ranges.GetElement(0).map_err(|_| UNAVAILABLE)?;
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
                return Err("钉钉输入框有选中文字，请先取消选区。".into());
            }
            let start = pattern.DocumentRange().map_err(|_| UNAVAILABLE)?;
            let offset = range
                .CompareEndpoints(
                    TextPatternRangeEndpoint_Start,
                    &start,
                    TextPatternRangeEndpoint_Start,
                )
                .map_err(|_| UNAVAILABLE)?;
            Ok((offset, 0))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_versioned_qt_frames_are_candidates() {
        assert!(qt_class("Qt51511QWindowIcon"));
        for class in [
            "QtQWindowIcon",
            "Qt51511QWindowToolSaveBits",
            "QtXQWindowIcon",
            "Qt51511QWindowIconExtra",
        ] {
            assert!(!qt_class(class));
        }
    }
}
