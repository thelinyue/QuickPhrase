use crate::model::{Block, Result, Segment, Settings};
use serde::{Deserialize, Serialize};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex,
};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Insert,
    Send,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryReport {
    pub status: String,
    pub mode: Mode,
    pub total_segments: usize,
    /// 包含结果不确定的当前段，恢复入口只能选择其后的完整段。
    pub touched_segments: usize,
    pub completed_segments: usize,
    pub completed_blocks: usize,
    pub inserted_breaks: usize,
    pub interrupted_segment: Option<usize>,
    pub last_step: &'static str,
    pub error: Option<String>,
    pub notice_stored: bool,
    pub notice_id: Option<u64>,
}

/// 进程内所有发送入口共用这把锁。前端禁用按钮只是反馈，真正的防重入在 Rust。
#[derive(Default)]
pub struct DeliveryState {
    pub busy: Arc<AtomicBool>,
    pub cancelled: Arc<AtomicBool>,
    operation: AtomicU64,
    cancel_lock: Mutex<()>,
}
pub struct DeliveryGuard(
    Arc<AtomicBool>,
    #[allow(dead_code)] crate::update_activity::Activity,
    u64,
);
impl DeliveryGuard {
    pub fn operation(&self) -> u64 {
        self.2
    }
}
impl Drop for DeliveryGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
impl DeliveryState {
    pub fn acquire(&self) -> Result<DeliveryGuard> {
        let activity = crate::update_activity::Activity::enter()?;
        let _lock = self.cancel_lock.lock().unwrap();
        // 取得锁的入口均在 cancel_lock 下串行化。先清理上一次的取消标志，最后
        // 才发布 busy；否则钩子看到 busy 后发出的真实中断可能被初始化覆盖。
        if self.busy.load(Ordering::Acquire) {
            return Err("正在处理上一次操作，请等待完成。".into());
        }
        self.cancelled.store(false, Ordering::Release);
        let operation = self.operation.fetch_add(1, Ordering::AcqRel) + 1;
        self.busy.store(true, Ordering::Release);
        Ok(DeliveryGuard(self.busy.clone(), activity, operation))
    }
    /// 等待提示上的停止按钮绑定原操作，迟到点击不能取消随后开始的投递。
    pub fn cancel(&self, operation: Option<u64>) {
        let _lock = self.cancel_lock.lock().unwrap();
        if operation.is_none_or(|id| {
            self.busy.load(Ordering::Acquire) && self.operation.load(Ordering::Acquire) == id
        }) {
            self.cancelled.store(true, Ordering::Release);
        }
    }
}

/// 原生驱动只负责焦点、剪贴板与输入；顺序和中断规则在此统一，测试驱动可复现失焦等情况。
pub trait DeliveryDriver {
    fn log_failure(&self) {}
    fn segment(&self, _current: usize, _total: usize) {}
    fn prepare(&mut self) -> Result<()>;
    fn interval(&self, _completed: usize, _total: usize) {}
    fn ensure_target(&mut self) -> Result<()>;
    fn paste(&mut self, block: &Block) -> Result<()>;
    fn send_key(&mut self, ctrl: bool, submitted: &mut bool) -> Result<()>;
    fn pause(&mut self, millis: u64, cancel: &AtomicBool) -> Result<()>;
    fn pause_after_text(&mut self, cancel: &AtomicBool) -> Result<()> {
        self.pause(120, cancel)
    }
    /// 粘贴按键已提交后再核验：失败也要计入已执行块，避免提示用户直接重发。
    fn confirm_paste(&mut self) -> Result<()> {
        Ok(())
    }
    /// 最后一次插入已提交，只等待目标读取剪贴板；保留发送锁，不再因用户接管输入而报中断。
    fn settle(&mut self, millis: u64);
    /// 仅在最后一段发送键已提交后调用。清理结果不能将已发送的内容标为可重试。
    fn clear_sent_clipboard(&mut self);
    /// 清理触发输入本身也是已执行步骤，即使第一块尚未粘贴也必须报告中断。
    fn input_change(&self) -> Option<&'static str> {
        None
    }
}

/// 下载等待也属于同一次用户投递；完成前持续核验，失败或中断时丢弃后续发送。
pub async fn await_preparation<T>(
    work: impl std::future::Future<Output = Result<T>>,
    mut check: impl FnMut() -> Result<()>,
) -> Result<T> {
    tokio::pin!(work);
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(50));
    loop {
        tokio::select! {
            biased;
            _ = tick.tick() => check()?,
            result = &mut work => {
                // 取消填写会销毁窗口，不能让随后的焦点变化覆盖原始取消原因。
                let value = result?;
                check()?;
                return Ok(value);
            }
        }
    }
}

// 图片和文件的系统光标不能证明读取完成；独立保留兼容窗口，不能扣减文字核验耗时。
fn compatibility_delay(block: &Block) -> u64 {
    match block {
        Block::Text { .. } => 120,
        Block::Image { .. } => 300,
        Block::File { .. } => 350,
    }
}

pub fn execute(
    segments: &[Segment],
    mode: Mode,
    settings: &Settings,
    driver: &mut impl DeliveryDriver,
    cancel: &AtomicBool,
) -> DeliveryReport {
    let started = std::time::Instant::now();
    let mut stage = "准备";
    let mut report = DeliveryReport {
        status: "submitted".into(),
        mode,
        total_segments: segments.len(),
        touched_segments: 0,
        completed_segments: 0,
        completed_blocks: 0,
        inserted_breaks: 0,
        interrupted_segment: None,
        last_step: "none",
        error: None,
        notice_stored: false,
        notice_id: None,
    };
    let mut send_key_pending = false;
    let mut text_ready = false;
    let work = (|| -> Result<()> {
        if segments.is_empty()
            || segments.iter().any(|s| {
                s.blocks
                    .iter()
                    .all(|b| matches!(b, Block::Text { text } if text.is_empty()))
            })
        {
            return Err("话术含空段，已停止投递。".into());
        }
        driver.prepare()?;
        // 发送始终按用户指定的模式提交，旧库的草稿设置不再改变本次操作。
        for (si, segment) in segments.iter().enumerate() {
            stage = "核对目标";
            text_ready = false;
            driver.segment(si + 1, segments.len());
            if cancel.load(Ordering::Acquire) {
                return Err("操作已停止，已执行的内容不会自动重发。".into());
            }
            if mode == Mode::Insert && si > 0 {
                driver.ensure_target()?;
                report.touched_segments = si + 1;
                driver.paste(&Block::Text {
                    text: "\r\n".into(),
                })?;
                report.inserted_breaks += 1;
                report.last_step = "lineBreak";
                driver.confirm_paste()?;
                driver.pause(100, cancel)?;
            }
            let mut blocks = segment
                .blocks
                .iter()
                .filter(|block| !matches!(block, Block::Text { text } if text.is_empty()))
                .peekable();
            while let Some(block) = blocks.next() {
                if cancel.load(Ordering::Acquire) {
                    return Err("操作已停止。".into());
                }
                driver.ensure_target()?;
                report.touched_segments = si + 1;
                // 仅在同段连续文字时分配合并载荷，回执仍计原始非空块数。
                let mut count = 1;
                let mut combined = None;
                if let (Mode::Send, Block::Text { text }) = (mode, block) {
                    while let Some(Block::Text { text: next }) = blocks.peek() {
                        combined.get_or_insert_with(|| text.clone()).push_str(next);
                        blocks.next();
                        count += 1;
                    }
                }
                let merged = combined.map(|text| Block::Text { text });
                stage = "粘贴";
                driver.paste(merged.as_ref().unwrap_or(block))?;
                report.completed_blocks += count;
                report.last_step = "paste";
                stage = "核对粘贴";
                driver.confirm_paste()?;
                if mode == Mode::Send && matches!(block, Block::Text { .. }) {
                    text_ready = blocks.peek().is_none();
                    driver.pause_after_text(cancel)?;
                } else if mode == Mode::Send || blocks.peek().is_some() || si + 1 < segments.len() {
                    driver.pause(compatibility_delay(block), cancel)?;
                } else {
                    driver.settle(compatibility_delay(block));
                }
            }
            if mode == Mode::Send {
                stage = "提交发送键";
                driver.ensure_target()?;
                driver.send_key(settings.enter == "ctrl-enter", &mut send_key_pending)?;
                send_key_pending = false;
                text_ready = false;
                report.last_step = "sendKey";
            }
            report.completed_segments += 1;
            if mode == Mode::Send && si + 1 < segments.len() {
                stage = "分段等待";
                driver.interval(si + 1, segments.len());
                driver.pause(settings.interval, cancel)?;
            }
        }
        Ok(())
    })();
    if let Err(error) = work {
        driver.log_failure();
        // 只记录固定分类。底层错误可能带用户文件路径或输入内容。
        let reason = if send_key_pending {
            "发送结果待核对"
        } else if error.contains("会话") {
            "会话已切换"
        } else if error.contains("剪贴板") {
            "剪贴板异常"
        } else if error.contains("粘贴") {
            "粘贴未确认"
        } else if error.contains("焦点") || error.contains("光标") {
            "输入焦点异常"
        } else if error.contains("取消") {
            "已取消"
        } else {
            "操作停止"
        };
        log::warn!(
            "投递阶段={}，原因={}，耗时={}ms，已完成={}/{}",
            stage,
            reason,
            started.elapsed().as_millis(),
            report.completed_segments,
            report.total_segments
        );
        report.status = if report.completed_blocks > 0 || driver.input_change().is_some() {
            "interrupted"
        } else {
            "failed"
        }
        .into();
        if report.completed_blocks == 0 && driver.input_change().is_some() {
            report.last_step = "inputChangedOrUncertain";
        }
        let error = match driver.input_change() {
            Some(step) => format!("{error}；{step}，不会自动重试或回填。"),
            None => error,
        };
        let error = if mode == Mode::Send && report.completed_segments > 0 {
            format!(
                "已提交 {}/{} 段，发送已停止。{error}",
                report.completed_segments, report.total_segments
            )
        } else if send_key_pending {
            format!("发送结果待核对。{error}")
        } else if text_ready {
            format!("已粘贴，请检查输入框。{error}")
        } else {
            error
        };
        report.error = Some(if report.completed_blocks > 0 {
            let target = if report.mode == Mode::Insert {
                "目标输入区"
            } else {
                "目标输入区和已发送内容"
            };
            format!(
                "{error}\n已提交{}块内容，请先检查{target}，已执行内容不会自动重发。",
                report.completed_blocks,
            )
        } else {
            error
        });
    } else if mode == Mode::Send {
        driver.clear_sent_clipboard();
    }
    if report.status == "interrupted" {
        if report.completed_segments < report.total_segments {
            report.interrupted_segment = Some(report.completed_segments + 1);
        }
        let mut lines = Vec::new();
        if report.mode == Mode::Insert && report.completed_segments > 0 {
            lines.push(format!("前 {} 段已提交插入", report.completed_segments));
        }
        if report.touched_segments > report.completed_segments {
            let state = match send_key_pending {
                true => "发送键结果待核对",
                _ if text_ready => "已粘贴，未提交本段发送键",
                _ if report.mode == Mode::Send => "粘贴待核对，未提交本段发送键",
                _ => "输入区内容待核对",
            };
            lines.push(format!("第 {} 段{}", report.touched_segments, state));
        }
        if report.touched_segments < segments.len() {
            lines.push(format!("第 {} 段起未执行", report.touched_segments + 1));
        }
        if let Some(error) = report.error.as_mut() {
            error.push_str(&format!("\n{}", lines.join("\n")));
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn preparation_waits_for_all_materials_before_returning_content() {
        let mut checks = 0;
        let content = await_preparation(
            async {
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                Ok(segments())
            },
            || {
                checks += 1;
                Ok(())
            },
        )
        .await
        .unwrap();
        assert_eq!(content, segments());
        assert!(checks >= 2);
    }

    #[tokio::test]
    async fn preparation_cancellation_drops_pending_download_without_delivery() {
        let (sender, receiver) = tokio::sync::oneshot::channel::<()>();
        let mut checks = 0;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            await_preparation(
                async {
                    receiver.await.unwrap();
                    Ok(segments())
                },
                || {
                    checks += 1;
                    if checks > 1 {
                        Err("目标窗口已切换。".into())
                    } else {
                        Ok(())
                    }
                },
            ),
        )
        .await
        .unwrap();
        assert_eq!(result.unwrap_err(), "目标窗口已切换。");
        assert!(sender.is_closed());
    }

    #[tokio::test]
    async fn preparation_rechecks_interruption_when_download_finishes() {
        let cancelled = AtomicBool::new(false);
        let result = await_preparation(
            async {
                cancelled.store(true, Ordering::Release);
                Ok(segments())
            },
            || {
                if cancelled.load(Ordering::Acquire) {
                    Err("检测到新的复制操作。".into())
                } else {
                    Ok(())
                }
            },
        )
        .await;
        assert_eq!(result.unwrap_err(), "检测到新的复制操作。");
    }

    #[tokio::test]
    async fn preparation_download_failure_never_returns_partial_content() {
        let result = await_preparation(
            async { Err::<Vec<Segment>, _>("附件下载不完整。".into()) },
            || Ok(()),
        )
        .await;
        assert_eq!(result.unwrap_err(), "附件下载不完整。");
    }

    struct Fake {
        calls: Vec<String>,
        fail_after: usize,
        cancel_after_paste: Option<Arc<AtomicBool>>,
        reject_confirmation: bool,
    }
    impl DeliveryDriver for Fake {
        fn prepare(&mut self) -> Result<()> {
            Ok(())
        }
        fn ensure_target(&mut self) -> Result<()> {
            if self.calls.len() >= self.fail_after {
                Err("目标焦点已变化".into())
            } else {
                Ok(())
            }
        }
        fn paste(&mut self, b: &Block) -> Result<()> {
            self.calls.push(match b {
                Block::Text { text } => text.clone(),
                Block::Image { .. } => "图片".into(),
                Block::File { .. } => "文件".into(),
            });
            if let Some(cancel) = &self.cancel_after_paste {
                cancel.store(true, Ordering::Release);
            }
            Ok(())
        }
        fn send_key(&mut self, ctrl: bool, submitted: &mut bool) -> Result<()> {
            *submitted = true;
            self.calls
                .push(if ctrl { "Ctrl+Enter" } else { "Enter" }.into());
            Ok(())
        }
        fn confirm_paste(&mut self) -> Result<()> {
            if self.reject_confirmation {
                Err("无法核对文字粘贴。".into())
            } else {
                Ok(())
            }
        }
        fn pause(&mut self, _: u64, cancel: &AtomicBool) -> Result<()> {
            if cancel.load(Ordering::Acquire) {
                Err("操作已取消".into())
            } else {
                Ok(())
            }
        }
        fn settle(&mut self, _: u64) {}
        fn clear_sent_clipboard(&mut self) {
            self.calls.push("清空剪贴板".into());
        }
    }
    fn segments() -> Vec<Segment> {
        vec![
            Segment {
                blocks: vec![
                    Block::Text {
                        text: "文字".into(),
                    },
                    Block::Image {
                        path: "a".into(),
                        name: "a".into(),
                    },
                    Block::File {
                        path: "b".into(),
                        name: "b".into(),
                    },
                ],
            },
            Segment {
                blocks: vec![Block::Text {
                    text: "第二段".into(),
                }],
            },
        ]
    }
    #[test]
    fn legacy_draft_settings_do_not_change_send_or_insert() {
        use crate::model::DraftPolicy;
        for policy in [DraftPolicy::Insert, DraftPolicy::Stop, DraftPolicy::Append] {
            let mut driver = Fake {
                calls: vec![],
                fail_after: usize::MAX,
                cancel_after_paste: None,
                reject_confirmation: false,
            };
            let settings = Settings {
                draft_policy: policy,
                ..Settings::default()
            };
            let cancel = AtomicBool::new(false);
            let report = execute(&segments(), Mode::Send, &settings, &mut driver, &cancel);
            assert_eq!(report.mode, Mode::Send);
            assert_eq!(
                driver.calls,
                [
                    "文字",
                    "图片",
                    "文件",
                    "Enter",
                    "第二段",
                    "Enter",
                    "清空剪贴板"
                ]
            );
            driver.calls.clear();
            execute(&segments(), Mode::Insert, &settings, &mut driver, &cancel);
            assert_eq!(driver.calls, ["文字", "图片", "文件", "\r\n", "第二段"]);
        }
    }

    #[test]
    fn empty_segment_never_submits_a_draft_even_after_a_valid_segment() {
        let mut driver = Fake {
            calls: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            reject_confirmation: false,
        };
        let mut input = segments();
        input.push(Segment {
            blocks: vec![Block::Text {
                text: String::new(),
            }],
        });
        let result = execute(
            &input,
            Mode::Send,
            &Settings::default(),
            &mut driver,
            &AtomicBool::new(false),
        );
        assert_eq!(result.status, "failed");
        assert!(driver.calls.is_empty());
    }
    #[test]
    fn send_preserves_order_and_respects_key() {
        let mut d = Fake {
            calls: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            reject_confirmation: false,
        };
        let s = Settings {
            enter: "ctrl-enter".into(),
            ..Settings::default()
        };
        let r = execute(&segments(), Mode::Send, &s, &mut d, &AtomicBool::new(false));
        assert_eq!(
            d.calls,
            vec![
                "文字",
                "图片",
                "文件",
                "Ctrl+Enter",
                "第二段",
                "Ctrl+Enter",
                "清空剪贴板"
            ]
        );
        assert_eq!(r.completed_segments, 2);
    }
    #[test]
    fn adjacent_text_uses_one_paste_and_preserves_source_counts() {
        let mut driver = Fake {
            calls: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            reject_confirmation: false,
        };
        let parts = [" 甲", "\n乙 ", "🙂"].map(|s| Block::Text { text: s.into() });
        let report = execute(
            &[Segment {
                blocks: parts.to_vec(),
            }],
            Mode::Send,
            &Settings::default(),
            &mut driver,
            &AtomicBool::new(false),
        );
        assert_eq!(driver.calls, [" 甲\n乙 🙂", "Enter", "清空剪贴板"]);
        assert_eq!(report.completed_blocks, 3);
        assert_eq!(report.touched_segments, 1);
    }

    #[test]
    fn failed_target_check_after_paste_is_not_an_uncertain_send_key() {
        let mut driver = Fake {
            calls: vec![],
            fail_after: 1,
            cancel_after_paste: None,
            reject_confirmation: false,
        };
        let content = [Segment {
            blocks: vec![Block::Text {
                text: "文字".into(),
            }],
        }];
        let report = execute(
            &content,
            Mode::Send,
            &Settings::default(),
            &mut driver,
            &AtomicBool::new(false),
        );
        assert_eq!(driver.calls, ["文字"]);
        let message = report.error.unwrap();
        assert!(message.starts_with("已粘贴，请检查输入框"));
        assert!(!message.contains("发送结果待核对"));
    }
    #[test]
    fn unconfirmed_paste_never_submits_return_or_rewrites_the_next_block() {
        let mut driver = Fake {
            calls: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            reject_confirmation: true,
        };
        let report = execute(
            &segments(),
            Mode::Send,
            &Settings::default(),
            &mut driver,
            &AtomicBool::new(false),
        );
        assert_eq!(driver.calls, ["文字"]);
        assert_eq!(report.status, "interrupted");
        assert_eq!(report.completed_blocks, 1);
        assert_eq!(report.completed_segments, 0);
        assert_eq!(report.last_step, "paste");
        assert_eq!(report.interrupted_segment, Some(1));
        assert!(report
            .error
            .unwrap()
            .contains("请先检查目标输入区和已发送内容"));
    }
    #[test]
    fn insert_never_sends_and_interrupt_never_retries() {
        let mut d = Fake {
            calls: vec![],
            fail_after: 2,
            cancel_after_paste: None,
            reject_confirmation: false,
        };
        let r = execute(
            &segments(),
            Mode::Insert,
            &Settings::default(),
            &mut d,
            &AtomicBool::new(false),
        );
        assert_eq!(r.status, "interrupted");
        assert_eq!(r.completed_segments, 0);
        assert_eq!(d.calls, vec!["文字", "图片"]);
        assert!(r.error.unwrap().contains("已提交2块内容，请先检查"));
    }
    #[test]
    fn completed_insert_is_not_interrupted_by_following_user_input() {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut driver = Fake {
            calls: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: Some(cancel.clone()),
            reject_confirmation: false,
        };
        let content = [Segment {
            blocks: vec![
                Block::Text {
                    text: "谢谢".into(),
                },
                Block::Text { text: "".into() },
            ],
        }];
        let report = execute(
            &content,
            Mode::Insert,
            &Settings::default(),
            &mut driver,
            &cancel,
        );
        assert!(cancel.load(Ordering::Acquire));
        assert_eq!(report.status, "submitted");
        assert_eq!(report.completed_blocks, 1);
        assert_eq!(report.completed_segments, 1);
        assert!(report.error.is_none());
        assert_eq!(driver.calls, vec!["谢谢"]);
    }

    #[test]
    fn late_stop_from_an_older_wait_cannot_cancel_the_next_operation() {
        let state = DeliveryState::default();
        let first = state.acquire().unwrap();
        let first_id = first.operation();
        drop(first);
        let second = state.acquire().unwrap();
        state.cancel(Some(first_id));
        assert!(!state.cancelled.load(Ordering::Acquire));
        state.cancel(Some(second.operation()));
        assert!(state.cancelled.load(Ordering::Acquire));
    }
    #[test]
    fn input_after_paste_stops_remaining_blocks_segments_and_send() {
        let text = || Block::Text {
            text: "谢谢".into(),
        };
        for (mode, content) in [
            (
                Mode::Send,
                vec![Segment {
                    blocks: vec![text()],
                }],
            ),
            (
                Mode::Insert,
                vec![Segment {
                    blocks: vec![text(), text()],
                }],
            ),
            (
                Mode::Insert,
                vec![
                    Segment {
                        blocks: vec![text()],
                    },
                    Segment {
                        blocks: vec![text()],
                    },
                ],
            ),
        ] {
            let cancel = Arc::new(AtomicBool::new(false));
            let mut driver = Fake {
                calls: vec![],
                fail_after: usize::MAX,
                cancel_after_paste: Some(cancel.clone()),
                reject_confirmation: false,
            };
            let report = execute(&content, mode, &Settings::default(), &mut driver, &cancel);
            assert_eq!(report.status, "interrupted");
            assert_eq!(report.completed_blocks, 1);
            assert_eq!(report.completed_segments, 0);
            assert_eq!(driver.calls, vec!["谢谢"]);
        }
    }
    #[test]
    fn backend_lock_rejects_duplicate_and_releases_on_drop() {
        let s = DeliveryState::default();
        let guard = s.acquire().unwrap();
        assert!(s.acquire().is_err());
        drop(guard);
        assert!(s.acquire().is_ok());
    }
}
