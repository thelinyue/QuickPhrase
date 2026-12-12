//! 同一次投递的所有阶段共用操作号。事件只包含阶段与数量，迟到的进度不能覆盖下一次操作。
use crate::{
    delivery::Mode,
    diagnostics::{self, Event},
};
use serde::{Deserialize, Serialize};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};
use tauri::Emitter;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Entry {
    Main,
    Button,
    Common,
    Dock,
    Search,
    Shortcut,
    Sequence,
    File,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Target,
    Authorization,
    Download,
    Assets,
    Image,
    Focus,
    Segment,
    Clipboard,
    Paste,
    SendKey,
    Finished,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    Target,
    ClipboardChanged,
    ClipboardBusy,
    Unconfirmed,
    Ime,
    Cancelled,
    Content,
    Account,
    Other,
}

// 现有驱动和网络接口的错误是给用户看的，可能含路径；诊断只持久化有限的原因码。
fn reason(message: &str) -> Reason {
    // 回执后缀统一提示“检查目标”，不能把其中的目标误识别为中断原因。
    let message = message.split('；').next().unwrap_or(message);
    if message.contains("新复制") || message.contains("新的复制") {
        Reason::ClipboardChanged
    } else if message.contains("剪贴板") {
        Reason::ClipboardBusy
    } else if message.contains("粘贴") || message.contains("光标") {
        Reason::Unconfirmed
    } else if message.contains("输入法") {
        Reason::Ime
    } else if message.contains("焦点") || message.contains("目标") || message.contains("输入位置")
    {
        Reason::Target
    } else if message.contains("账号") || message.contains("授权") {
        Reason::Account
    } else if message.contains("取消") || message.contains("输入接管") {
        Reason::Cancelled
    } else if ["图片", "附件", "话术", "文件", "素材"]
        .iter()
        .any(|s| message.contains(s))
    {
        Reason::Content
    } else if message.contains("停止") {
        Reason::Cancelled
    } else {
        Reason::Other
    }
}

#[derive(Clone, Serialize)]
struct Update {
    operation: u64,
    sequence: u64,
    recipient: &'static str,
    waiting: bool,
    phase: Phase,
    #[serde(skip)]
    phase_started: Instant,
    #[serde(skip)]
    failed_phase: Option<Phase>,
    current: usize,
    total: usize,
    mode: Mode,
}

#[derive(Clone)]
pub(crate) struct Progress {
    app: tauri::AppHandle,
    entry: Entry,
    operation: u64,
    update: Arc<Mutex<Update>>,
}
impl Progress {
    pub fn new(
        app: &tauri::AppHandle,
        origin: &str,
        entry: Entry,
        operation: u64,
        mode: Mode,
    ) -> Self {
        let recipient = crate::delivery_feedback_window(app, origin);
        Self {
            app: app.clone(),
            entry,
            operation,
            update: Arc::new(Mutex::new(Update {
                operation,
                sequence: 0,
                recipient,
                waiting: false,
                phase: Phase::Target,
                phase_started: Instant::now(),
                failed_phase: None,
                current: 0,
                total: 0,
                mode,
            })),
        }
    }
    pub fn stage(&self, phase: Phase, current: usize, total: usize) {
        self.publish(|u| {
            // 下载由各素材服务按需触发，不能把下载耗时或失败算成授权查询。
            if phase == Phase::Download && u.phase == Phase::Authorization {
                self.record(u.phase, u.phase_started, true, None);
            }
            u.phase = phase;
            u.phase_started = Instant::now();
            u.current = current;
            u.total = total;
            u.waiting = false;
        });
    }
    pub fn clipboard(&self, waiting: bool) {
        self.publish(|u| u.waiting = waiting);
    }
    fn publish(&self, change: impl FnOnce(&mut Update)) {
        let event = {
            let mut u = self.update.lock().unwrap();
            if u.phase == Phase::Finished {
                return;
            }
            change(&mut u);
            u.sequence += 1;
            u.clone()
        };
        let _ = self.app.emit("delivery-progress", event);
    }
    pub fn timing(&self, phase: Phase, start: Instant, ok: bool) {
        if !ok {
            self.update
                .lock()
                .unwrap()
                .failed_phase
                .get_or_insert(phase);
        }
        self.record(phase, start, ok, None);
    }
    pub fn finish_lookup(&self, ok: bool) {
        let (phase, start) = {
            let u = self.update.lock().unwrap();
            (u.phase, u.phase_started)
        };
        if matches!(phase, Phase::Authorization | Phase::Download) {
            self.timing(phase, start, ok);
        }
    }
    fn record(&self, phase: Phase, start: Instant, ok: bool, failure: Option<Reason>) {
        diagnostics::record(Event::DeliveryStep {
            operation: self.operation,
            entry: self.entry,
            phase,
            ok,
            failure,
            elapsed_ms: start.elapsed().as_millis() as u64,
        });
    }
    pub fn outcome(&self, start: Instant, error: Option<&str>) {
        let phase = {
            let u = self.update.lock().unwrap();
            u.failed_phase.unwrap_or(u.phase)
        };
        self.record(
            if error.is_some() {
                phase
            } else {
                Phase::Finished
            },
            start,
            error.is_none(),
            error.map(reason),
        );
    }
}

/// 持有至发送锁释放之前。提前返回、还焦超时和工作线程错误同样结束底栏状态。
pub(crate) struct Session(pub Progress);
impl Drop for Session {
    fn drop(&mut self) {
        self.0.stage(Phase::Finished, 0, 0);
        let _ = self.0.app.emit("delivery-busy", false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delivery_diagnostics_do_not_copy_error_details_or_mistake_the_receipt_suffix_for_a_cause() {
        assert_eq!(reason("操作已取消；请检查目标输入区"), Reason::Cancelled);
        assert_eq!(reason("账号已变化，本次投递已停止"), Reason::Account);
        let event = Event::DeliveryStep {
            operation: 4,
            entry: Entry::Shortcut,
            phase: Phase::Paste,
            ok: false,
            failure: Some(reason("无法确认文字粘贴：敏感样本；请检查目标")),
            elapsed_ms: 21,
        };
        let json = serde_json::to_string(&event).unwrap();
        assert!(!json.contains("敏感样本"));
        assert!(json.contains("unconfirmed"));
        assert_eq!(serde_json::from_str::<Event>(&json).unwrap(), event);
    }
}
