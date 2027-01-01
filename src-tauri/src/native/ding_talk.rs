//! 钉钉 9 的 Qt 控件共用顶层 HWND，不产生系统光标。核对编辑器、会话及焦点，粘贴时沿用用户选区。
use super::{
    draft::{runtime_id, with_automation},
    platform::{hwnd, pid},
    NativeState, TargetContext,
};
use crate::model::Result;
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::HWND,
    System::SystemInformation::GetTickCount,
    UI::{
        Accessibility::*,
        Input::KeyboardAndMouse::IsWindowEnabled,
        WindowsAndMessaging::{GetForegroundWindow, GetWindow, GetWindowThreadProcessId, GW_OWNER},
    },
};

const UNAVAILABLE: &str = "未找到可用的钉钉聊天输入框，请打开会话并点击输入区后重试。";
const CHANGED: &str = "钉钉会话或输入位置已变化，已停止投递。";
const UNCONFIRMED: &str = "无法核对钉钉文件确认框，请手动核对收件人和附件。";

pub(crate) fn qt_class(name: &str) -> bool {
    qt_window(name, "QWindowIcon")
}

fn qt_window(name: &str, suffix: &str) -> bool {
    name.strip_prefix("Qt")
        .and_then(|s| s.strip_suffix(suffix))
        .is_some_and(|version| !version.is_empty() && version.bytes().all(|c| c.is_ascii_digit()))
}

unsafe fn owned_dialog(target: &TargetContext, window: HWND) -> bool {
    let owner = hwnd(target.hwnd);
    pid(window) == target.pid
        && GetWindow(window, GW_OWNER).ok() == Some(owner)
        && GetWindowThreadProcessId(window, None) == GetWindowThreadProcessId(owner, None)
        && super::dock_target::window_class(window).is_some_and(|name| qt_window(&name, "QWindow"))
}

/// 只在直发文件的 Ctrl+V 即将入队时创建。前台事件与发送线程必须指向同一个窗口，
/// 其他窗口即使属于同一进程也不能接替它。手动粘贴和插入不会创建此凭据。
pub(super) struct FilePaste {
    start: u32,
    dialog: Option<i64>,
}

impl FilePaste {
    pub(super) fn new() -> Self {
        Self {
            start: unsafe { GetTickCount() },
            dialog: None,
        }
    }

    pub(super) unsafe fn observe(
        &mut self,
        target: &TargetContext,
        window: HWND,
        time: u32,
    ) -> bool {
        if (time.wrapping_sub(self.start) as i32) < 0 || window == hwnd(target.hwnd) {
            return false;
        }
        if let Some(known) = self.dialog {
            return hwnd(known) == window;
        }
        if !owned_dialog(target, window) {
            return false;
        }
        self.dialog = Some(window.0 as i64);
        true
    }

    unsafe fn wait(
        native: &NativeState,
        target: &TargetContext,
        check: &mut impl FnMut() -> Result<()>,
    ) -> Result<HWND> {
        let until = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < until {
            check()?;
            let foreground = GetForegroundWindow();
            if !foreground.0.is_null() && foreground != hwnd(target.hwnd) {
                let mut watch = native.delivery_focus.lock().unwrap();
                let paste = watch
                    .as_mut()
                    .and_then(|w| w.file_paste.as_mut())
                    .ok_or(CHANGED)?;
                if !paste.observe(target, foreground, GetTickCount()) {
                    return Err(CHANGED.into());
                }
                if !IsWindowEnabled(hwnd(target.hwnd)).as_bool() {
                    return Ok(foreground);
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err(UNCONFIRMED.into())
    }
}

unsafe fn by_id(
    client: &IUIAutomation2,
    root: &IUIAutomationElement,
    id: &str,
) -> windows::core::Result<IUIAutomationElement> {
    let condition = client.CreatePropertyCondition(UIA_AutomationIdPropertyId, &id.into())?;
    root.FindFirst(TreeScope_Descendants, &condition)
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
#[derive(Clone, PartialEq)]
pub(super) struct Chat {
    edit: Vec<i32>,
    header: Vec<i32>,
    title: Vec<u16>,
}

impl Chat {
    unsafe fn locate(
        client: &IUIAutomation2,
        target: &TargetContext,
        behind_dialog: bool,
    ) -> Result<(Self, IUIAutomationElement)> {
        let root = client
            .ElementFromHandle(hwnd(target.hwnd))
            .map_err(|_| UNAVAILABLE)?;
        let edit = find(client, &root, "im_chat::InputRichTextEdit")?;
        if edit.CurrentControlType().ok() != Some(UIA_EditControlTypeId)
            || edit.CurrentProcessId().ok() != Some(target.pid as i32)
            || (!behind_dialog && !edit.CurrentIsEnabled().is_ok_and(|v| v.as_bool()))
            || !edit.CurrentIsOffscreen().is_ok_and(|v| !v.as_bool())
        {
            return Err(UNAVAILABLE.into());
        }
        let header = find(client, &root, "dtbiz::im::ChatHeadView")?;
        let label = by_id(client, &header, "title_label").map_err(|_| UNAVAILABLE)?;
        let title = label.CurrentName().map_err(|_| UNAVAILABLE)?;
        if title.is_empty() {
            return Err(UNAVAILABLE.into());
        }
        Ok((
            Self {
                edit: runtime_id(&edit, UNAVAILABLE)?,
                header: runtime_id(&label, UNAVAILABLE)?,
                title: title.to_vec(),
            },
            edit,
        ))
    }

    pub(super) unsafe fn capture(target: &TargetContext) -> Result<Self> {
        with_automation(|client| Self::locate(client, target, false).map(|(chat, _)| chat))
    }

    pub(super) unsafe fn check(&self, target: &TargetContext, activate: bool) -> Result<()> {
        with_automation(|client| {
            let (current, edit) = Self::locate(client, target, false)?;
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

    /// 钉钉 9 将文件交给模态窗口，原编辑器被禁用。仅调用该窗口的文件发送按钮，
    /// 不向弹窗发送通用按键。Invoke 超时也可能已经入队，不能再次调用。
    pub(super) unsafe fn confirm_files(
        &self,
        native: &NativeState,
        target: &TargetContext,
        submitted: &mut bool,
        mut check: impl FnMut() -> Result<()>,
    ) -> Result<i64> {
        let dialog = FilePaste::wait(native, target, &mut check)?;
        with_automation(|client| {
            let root = client.ElementFromHandle(dialog).map_err(|_| UNCONFIRMED)?;
            if !root
                .CurrentClassName()
                .is_ok_and(|s| s == "im_chat::SendFilesConfirmViewV2")
                || root.CurrentProcessId().ok() != Some(target.pid as i32)
            {
                return Err(UNCONFIRMED.into());
            }
            let id = root
                .CurrentAutomationId()
                .map_err(|_| UNCONFIRMED)?
                .to_string();
            let control = |suffix: &str| {
                by_id(client, &root, &format!("{id}.containerWidget.{suffix}"))
                    .map_err(|_| UNCONFIRMED)
            };
            let title = control("titleBarWidget.titleLabel")?;
            let button = control("bottomWidget.sendButton")?;
            if !title.CurrentIsOffscreen().is_ok_and(|v| !v.as_bool())
                || !button.CurrentIsOffscreen().is_ok_and(|v| !v.as_bool())
                || !button.CurrentIsEnabled().is_ok_and(|v| v.as_bool())
                || button.CurrentControlType().ok() != Some(UIA_ButtonControlTypeId)
                || !button.CurrentName().is_ok_and(|name| name == "直接发送")
            {
                return Err(UNCONFIRMED.into());
            }
            let action = button
                .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                .map_err(|_| UNCONFIRMED)?;
            let (current, _) = Self::locate(client, target, true)?;
            let recipient = title.CurrentName().map_err(|_| UNCONFIRMED)?;
            if current != *self || !matches_recipient(&recipient, &self.title) {
                return Err(CHANGED.into());
            }
            check()?;
            if !owned_dialog(target, dialog)
                || IsWindowEnabled(hwnd(target.hwnd)).as_bool()
                || GetForegroundWindow() != dialog
            {
                return Err(CHANGED.into());
            }
            *submitted = true;
            action
                .Invoke()
                .map_err(|_| "钉钉文件发送操作未返回，请检查会话和确认框。")?;
            Ok(dialog.0 as i64)
        })
    }

    unsafe fn focused(&self, client: &IUIAutomation2) -> Result<IUIAutomationElement> {
        let edit = client.GetFocusedElement().map_err(|_| CHANGED)?;
        if runtime_id(&edit, UNAVAILABLE)? != self.edit {
            return Err(CHANGED.into());
        }
        Ok(edit)
    }
}

fn matches_recipient(label: &[u16], title: &[u16]) -> bool {
    !title.is_empty()
        && label
            .iter()
            .copied()
            .eq("发送给 ".encode_utf16().chain(title.iter().copied()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn file_confirmation_requires_the_exact_recipient_and_dialog_class() {
        let wide = |s: &str| s.encode_utf16().collect::<Vec<_>>();
        let title = wide("项目组 A");
        assert!(matches_recipient(&wide("发送给 项目组 A"), &title));
        for other in [
            "发送给 项目组",
            "发送给 项目组 AB",
            "转发给 项目组 A",
            "项目组 A",
        ] {
            assert!(!matches_recipient(&wide(other), &title));
        }
        assert!(!matches_recipient(&wide("发送给 "), &[]));
        assert!(qt_window("Qt51511QWindow", "QWindow"));
        assert!(!qt_window("Qt51511QWindowIcon", "QWindow"));
    }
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
