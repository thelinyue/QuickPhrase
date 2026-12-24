//! 同一次投递的所有阶段共用操作号。事件只包含阶段与数量，迟到的进度不能覆盖下一次操作。
use crate::delivery::Mode;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::Emitter;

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
    Interval,
    Finished,
}

#[derive(Clone, Serialize)]
struct Update {
    operation: u64,
    sequence: u64,
    recipient: &'static str,
    waiting: bool,
    phase: Phase,
    current: usize,
    total: usize,
    mode: Mode,
}

// 只关联主动投递调用栈。后台缓存或独立下载不能覆盖正在进行的投递进度。
tokio::task_local! { pub(crate) static ACTIVE_DOWNLOAD: Box<dyn Fn(u64, u64) + Send + Sync>; }

pub(crate) fn downloaded(bytes: u64, total: u64) {
    let _ = ACTIVE_DOWNLOAD.try_with(|notify| notify(bytes, total));
}

impl Progress {
    pub fn download_feedback(&self) -> Box<dyn Fn(u64, u64) + Send + Sync> {
        let progress = self.clone();
        Box::new(move |bytes, total| {
            let previous = progress.update.lock().unwrap().current;
            // 每 256 KiB 至多刷新一次，小文件仍保留最终进度。
            if bytes == total || previous == 0 || (bytes as usize).abs_diff(previous) >= 256 * 1024
            {
                progress.publish(|u| {
                    u.phase = Phase::Download;
                    u.current = bytes as usize;
                    u.total = total as usize;
                });
            }
        })
    }
}

#[derive(Clone)]
pub(crate) struct Progress {
    app: tauri::AppHandle,
    update: Arc<Mutex<Update>>,
}
impl Progress {
    pub fn new(app: &tauri::AppHandle, operation: u64, mode: Mode) -> Self {
        let recipient = crate::delivery_feedback_window(app);
        Self {
            app: app.clone(),
            update: Arc::new(Mutex::new(Update {
                operation,
                sequence: 0,
                recipient,
                waiting: false,
                phase: Phase::Target,
                current: 0,
                total: 0,
                mode,
            })),
        }
    }
    pub fn stage(&self, phase: Phase, current: usize, total: usize) {
        self.publish(|u| {
            u.phase = phase;
            u.current = current;
            u.total = total;
            u.waiting = false;
        });
    }
    pub fn inserted(&self) {
        self.publish(|u| u.mode = Mode::Insert);
    }
    pub fn clipboard(&self, waiting: bool) {
        self.publish(|u| u.waiting = waiting);
    }
    fn publish(&self, change: impl FnOnce(&mut Update)) {
        let recipient = crate::delivery_feedback_window(&self.app);
        let event = {
            let mut u = self.update.lock().unwrap();
            if u.phase == Phase::Finished {
                return;
            }
            change(&mut u);
            u.recipient = recipient;
            u.sequence += 1;
            u.clone()
        };
        let _ = self.app.emit("delivery-progress", event);
    }
    pub fn waiting_for_download(&self) -> bool {
        self.update.lock().unwrap().phase == Phase::Download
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
