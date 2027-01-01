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
        self.cancel_from(operation, "操作取消");
    }
    pub(crate) fn cancel_from(&self, operation: Option<u64>, reason: &'static str) {
        let _lock = self.cancel_lock.lock().unwrap();
        if operation.is_none_or(|id| {
            self.busy.load(Ordering::Acquire) && self.operation.load(Ordering::Acquire) == id
        }) && !self.cancelled.swap(true, Ordering::AcqRel)
        {
            log::info!(
                "投递中断来源={reason}，操作编号={}",
                self.operation.load(Ordering::Acquire)
            );
        }
    }
}

/// 原生驱动只负责焦点、剪贴板与输入；顺序和中断规则在此统一，测试驱动可复现失焦等情况。
pub trait DeliveryDriver {
    fn failure_context(&self) -> String {
        String::new()
    }
    fn segment(&self, _current: usize, _total: usize) {}
    fn prepare(&mut self) -> Result<()>;
    fn interval(&self, _completed: usize, _total: usize) {}
    fn ensure_target(&mut self) -> Result<()>;
    /// 整条话术已按复制格式准备好，插入只提交一次粘贴。
    fn insert(&mut self, submitted: &mut bool) -> Result<()>;
    /// 企微插入同时含非图片附件与其他内容时分组粘贴，不提交发送键。
    fn grouped_insert(&self) -> bool {
        false
    }
    /// 插入后短暂持有投递锁，避免下一次写入覆盖仍在读取的载荷。
    fn finish_insert(&mut self) -> Result<()> {
        Ok(())
    }
    /// 附件由独立确认框提交时，前后的图文必须分别在原编辑器提交。
    fn files_in_dialog(&self) -> bool;
    /// 仅支持本地图文格式的编辑器能在一次粘贴中保留文字与图片的顺序。
    fn rich_paste(&self) -> bool;
    fn paste(&mut self, blocks: &[Block], submitted: &mut bool) -> Result<()>;
    fn confirm_files(&mut self, submitted: &mut bool) -> Result<()>;
    fn send_key(&mut self, ctrl: bool, submitted: &mut bool) -> Result<()>;
    fn pause(&mut self, millis: u64, cancel: &AtomicBool) -> Result<()>;
    /// 仅在最后一段已提交后调用。清理结果不能将已发送的内容标为可重试。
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

/// 插入模式下将多段内容展平为一个块列表，段间插入换行符以保持原有分段语义。
pub(crate) fn merged_insert_blocks(segments: &[Segment]) -> Vec<Block> {
    let mut merged = Vec::new();
    for (si, segment) in segments.iter().enumerate() {
        if si > 0 {
            merged.push(Block::Text { text: "\n".into() });
        }
        merged.extend(segment.blocks.iter().cloned());
    }
    merged
}

/// 同段图文只在附件处断开。通用宿主仍分别接收纯文字、位图和文件列表。
pub(crate) fn paste_groups(mut blocks: &[Block], rich: bool) -> impl Iterator<Item = &[Block]> {
    std::iter::from_fn(move || {
        while matches!(blocks.first(), Some(Block::Text { text }) if text.is_empty()) {
            blocks = &blocks[1..];
        }
        let first = blocks.first()?;
        let count = match first {
            Block::File { .. } => blocks
                .iter()
                .take_while(|b| {
                    matches!(b, Block::File { .. })
                        || matches!(b, Block::Text { text } if text.is_empty())
                })
                .count(),
            _ if rich => blocks
                .iter()
                .take_while(|b| !matches!(b, Block::File { .. }))
                .count(),
            Block::Text { .. } => blocks
                .iter()
                .take_while(|b| matches!(b, Block::Text { .. }))
                .count(),
            Block::Image { .. } => 1,
        };
        let (group, remaining) = blocks.split_at(count);
        blocks = remaining;
        Some(group)
    })
}

fn block_count(blocks: &[Block]) -> usize {
    blocks
        .iter()
        .filter(|b| !matches!(b, Block::Text { text } if text.is_empty()))
        .count()
}

pub(crate) fn mixed_images(group: &[Block]) -> bool {
    group.iter().any(|b| matches!(b, Block::Image { .. })) && block_count(group) > 1
}

/// 日志只保留固定分类。无法核实会话不等于用户实际切换了会话。
pub(crate) fn failure_reason(error: &str) -> &'static str {
    if error.contains("无法确认仍在原会话") {
        "原会话无法确认"
    } else if error.contains("会话已切换") {
        "会话已切换"
    } else if error.contains("未响应") {
        "目标输入区未响应"
    } else if error.contains("剪贴板") || error.contains("新复制") {
        "剪贴板异常"
    } else if error.contains("确认框") {
        "附件确认异常"
    } else if error.contains("会话") {
        "会话核验失败"
    } else if error.contains("焦点") || error.contains("光标") || error.contains("输入位置")
    {
        "输入焦点异常"
    } else if error.contains("粘贴") || error.contains("按键") {
        "输入提交异常"
    } else if error.contains("取消") {
        "已取消"
    } else if error.contains("下载") || error.contains("缓存") {
        "素材获取失败"
    } else if error.contains("附件") || error.contains("图片") || error.contains("文件") {
        "素材不可用"
    } else if error.contains("账号") || error.contains("权限") || error.contains("授权") {
        "账号或授权异常"
    } else if error.contains("目标") || error.contains("输入框") || error.contains("遮挡") {
        "目标核验失败"
    } else {
        "操作停止"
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
    let mut send_pending = false;
    let mut file_dialog = false;
    let mut submitted_in_segment = false;
    let mut paste_submitted = false;
    let mut group_index = 0;
    let work = (|| -> Result<()> {
        if segments.is_empty() || segments.iter().any(|s| block_count(&s.blocks) == 0) {
            return Err("话术含空段，已停止投递。".into());
        }
        driver.prepare()?;
        if mode == Mode::Insert {
            stage = "核对目标";
            driver.segment(1, 1);
            if cancel.load(Ordering::Acquire) {
                return Err("操作已停止。".into());
            }
            if !driver.grouped_insert() {
                driver.ensure_target()?;
                stage = "粘贴";
                group_index = 1;
                let result = driver.insert(&mut paste_submitted);
                // 所选段共用一个 Ctrl+V。按键入队前可保留全部待插入段，入队后即使输入法
                // 恢复失败，也不能再把其中任何一段列为未执行。
                if paste_submitted {
                    report.touched_segments = segments.len();
                    report.completed_segments = segments.len();
                    report.completed_blocks = segments.iter().map(|s| block_count(&s.blocks)).sum();
                    report.inserted_breaks = segments.len() - 1;
                    report.last_step = "paste";
                    let responsive = driver.finish_insert();
                    result?;
                    stage = "等待目标响应";
                    return responsive;
                }
                return result;
            }
            let merged = merged_insert_blocks(segments);
            let mut left = block_count(&segments[0].blocks);
            let mut groups = paste_groups(&merged, driver.rich_paste()).peekable();
            while let Some(group) = groups.next() {
                if cancel.load(Ordering::Acquire) {
                    return Err("操作已停止。".into());
                }
                stage = "核对目标";
                driver.ensure_target()?;
                stage = "粘贴";
                group_index += 1;
                paste_submitted = false;
                let result = driver.paste(group, &mut paste_submitted);
                if paste_submitted {
                    // 展平时段间恰好多一个换行。按源段的非空块数推进，不能把合成换行
                    // 算作正文，也不能因上一组已粘贴而提前扣掉后续尚未触及的整段。
                    for _ in 0..block_count(group) {
                        if left == 0 {
                            report.inserted_breaks += 1;
                            left = block_count(&segments[report.completed_segments].blocks);
                            continue;
                        }
                        report.touched_segments = report.completed_segments + 1;
                        report.completed_blocks += 1;
                        left -= 1;
                        if left == 0 {
                            report.completed_segments += 1;
                        }
                    }
                    report.last_step = "paste";
                }
                result?;
                if groups.peek().is_some() {
                    stage = "核对目标";
                    driver.pause(300, cancel)?;
                }
            }
            stage = "等待目标响应";
            return driver.finish_insert();
        }
        let separate_files = driver.files_in_dialog();
        let is_file = |group: &[Block]| separate_files && matches!(group[0], Block::File { .. });
        for (si, segment) in segments.iter().enumerate() {
            stage = "核对目标";
            group_index = 0;
            paste_submitted = false;
            submitted_in_segment = false;
            driver.segment(si + 1, segments.len());
            let mut groups = paste_groups(&segment.blocks, driver.rich_paste()).peekable();
            while let Some(group) = groups.next() {
                if cancel.load(Ordering::Acquire) {
                    return Err("操作已停止。".into());
                }
                driver.ensure_target()?;
                stage = "粘贴";
                group_index += 1;
                paste_submitted = false;
                file_dialog = is_file(group);
                let result = driver.paste(group, &mut paste_submitted);
                // 已向系统提交的粘贴必须计入回执，即使后续输入法恢复失败也不能重放。
                if paste_submitted {
                    report.touched_segments = si + 1;
                    report.completed_blocks += block_count(group);
                    report.last_step = "paste";
                }
                result?;
                let next = groups.peek().copied();
                // 钉钉的“直接发送”只提交文件。先提交附件之前的图文，不能把发送键
                // 交给弹窗，也不能在纯附件之后再按一次 Enter 误发原有草稿。
                if file_dialog || next.is_none_or(is_file) {
                    if cancel.load(Ordering::Acquire) {
                        return Err("操作已停止。".into());
                    }
                    if file_dialog {
                        stage = "确认附件";
                        driver.confirm_files(&mut send_pending)?;
                        report.last_step = "fileConfirm";
                    } else {
                        stage = "提交发送键";
                        driver.ensure_target()?;
                        driver.send_key(settings.enter == "ctrl-enter", &mut send_pending)?;
                        report.last_step = "sendKey";
                    }
                    send_pending = false;
                    paste_submitted = false;
                    submitted_in_segment = true;
                }
                // 只有后续组还要改写剪贴板才留读取时间。钉钉确认文件后仍异步处理，
                // 立即改写并提交后文可能让文字先于文件出现。
                if next.is_some() {
                    stage = "核对目标";
                    driver.pause(300, cancel)?;
                }
            }
            report.completed_segments += 1;
            if si + 1 < segments.len() {
                stage = "分段等待";
                driver.interval(si + 1, segments.len());
                driver.pause(settings.interval, cancel)?;
            }
        }
        Ok(())
    })();
    if let Err(error) = work {
        let context = driver.failure_context();
        let reason = if send_pending {
            "发送结果待核对"
        } else {
            failure_reason(&error)
        };
        let mode_label = match mode {
            Mode::Insert => "插入",
            Mode::Send => "直发",
        };
        let has_text = segments
            .iter()
            .flat_map(|s| &s.blocks)
            .any(|b| matches!(b, Block::Text { text } if !text.is_empty()));
        let has_image = segments
            .iter()
            .flat_map(|s| &s.blocks)
            .any(|b| matches!(b, Block::Image { .. }));
        let has_file = segments
            .iter()
            .flat_map(|s| &s.blocks)
            .any(|b| matches!(b, Block::File { .. }));
        let shape = match (has_text, has_image, has_file) {
            (true, true, true) => "文+图+附",
            (true, true, false) => "图文",
            (true, false, true) => "文+附",
            (false, true, true) => "图+附",
            (true, false, false) => "纯文",
            (false, true, false) => "纯图",
            (false, false, true) => "纯附",
            (false, false, false) => "空",
        };
        report.status = if report.completed_blocks > 0 || driver.input_change().is_some() {
            "interrupted"
        } else {
            "failed"
        }
        .into();
        if report.completed_blocks == 0 && driver.input_change().is_some() {
            report.last_step = "inputChangedOrUncertain";
        }
        log::warn!(
            "投递模式={mode_label}，{context}，内容={}段/{shape}，阶段={stage}，组={group_index}，原因={reason}，耗时={}ms，已完成={}/{}，已触及={}段，已粘贴={}块，最后提交={}，结果待核对={send_pending}",
            segments.len(),
            started.elapsed().as_millis(),
            report.completed_segments,
            report.total_segments,
            report.touched_segments,
            report.completed_blocks,
            report.last_step,
        );
        let error = match driver.input_change() {
            Some(step) => format!("{error}；{step}，不会自动重试或回填。"),
            None => error,
        };
        let error = if mode == Mode::Send && report.completed_segments > 0 {
            format!(
                "已提交 {}/{} 段，发送已停止。{error}",
                report.completed_segments, report.total_segments
            )
        } else if send_pending {
            format!("发送结果待核对。{error}")
        } else if file_dialog && paste_submitted {
            format!("请检查钉钉文件确认框。{error}")
        } else if paste_submitted && mode == Mode::Send {
            format!("已提交粘贴，请检查输入框。{error}")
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
    if report.status == "interrupted" && (mode == Mode::Send || driver.grouped_insert()) {
        if report.completed_segments < report.total_segments {
            report.interrupted_segment = Some(report.completed_segments + 1);
        }
        let mut lines = Vec::new();
        if report.touched_segments > report.completed_segments {
            let state = match send_pending {
                _ if mode == Mode::Insert => "已部分插入，请核对输入框",
                true if file_dialog => "附件提交结果待核对",
                true => "发送键结果待核对",
                _ if file_dialog && paste_submitted => "已提交文件粘贴，未确认附件发送",
                _ if submitted_in_segment => "已部分提交，请核对会话",
                _ if paste_submitted => "已提交粘贴，未提交本段发送键",
                _ => "未提交本段发送键",
            };
            lines.push(format!("第 {} 段{}", report.touched_segments, state));
        }
        if report.touched_segments < segments.len() {
            lines.push(format!("第 {} 段起未执行", report.touched_segments + 1));
        }
        if let Some(error) = report.error.as_mut().filter(|_| !lines.is_empty()) {
            error.push_str(&format!("\n{}", lines.join("\n")));
        }
    }
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_logs_distinguish_unverifiable_session_and_never_include_input() {
        assert_eq!(
            failure_reason("素材已就绪，但无法确认仍在原会话。"),
            "原会话无法确认"
        );
        assert_eq!(failure_reason("会话已切换，已停止投递。"), "会话已切换");
        assert_eq!(failure_reason("无法核对钉钉文件确认框。"), "附件确认异常");
        assert_eq!(failure_reason("附件已失效，C:\\demo.txt"), "素材不可用");
        assert_eq!(failure_reason("未知输入 abc"), "操作停止");
    }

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
        pauses: Vec<u64>,
        fail_after: usize,
        cancel_after_paste: Option<Arc<AtomicBool>>,
        files_in_dialog: bool,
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
        fn files_in_dialog(&self) -> bool {
            self.files_in_dialog
        }
        fn rich_paste(&self) -> bool {
            self.files_in_dialog
        }
        fn insert(&mut self, submitted: &mut bool) -> Result<()> {
            self.calls.push("整条粘贴".into());
            *submitted = true;
            if let Some(cancel) = &self.cancel_after_paste {
                cancel.store(true, Ordering::Release);
            }
            if self.calls.len() >= self.fail_after {
                return Err("恢复输入法失败".into());
            }
            Ok(())
        }
        fn paste(&mut self, blocks: &[Block], submitted: &mut bool) -> Result<()> {
            *submitted = true;
            let mut value = String::new();
            for block in blocks {
                value.push_str(match block {
                    Block::Text { text } => text,
                    Block::Image { .. } => "图片",
                    Block::File { .. } => "文件",
                });
            }
            self.calls.push(value);
            if let Some(cancel) = &self.cancel_after_paste {
                cancel.store(true, Ordering::Release);
            }
            Ok(())
        }
        fn confirm_files(&mut self, submitted: &mut bool) -> Result<()> {
            self.ensure_target()?;
            *submitted = true;
            self.calls.push("确认附件".into());
            Ok(())
        }
        fn send_key(&mut self, ctrl: bool, submitted: &mut bool) -> Result<()> {
            *submitted = true;
            self.calls
                .push(if ctrl { "Ctrl+Enter" } else { "Enter" }.into());
            Ok(())
        }
        fn pause(&mut self, millis: u64, cancel: &AtomicBool) -> Result<()> {
            self.pauses.push(millis);
            if cancel.load(Ordering::Acquire) {
                Err("操作已取消".into())
            } else {
                Ok(())
            }
        }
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
                pauses: vec![],
                fail_after: usize::MAX,
                cancel_after_paste: None,
                files_in_dialog: false,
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
            driver.pauses.clear();
            let report = execute(&segments(), Mode::Insert, &settings, &mut driver, &cancel);
            assert_eq!(driver.calls, ["整条粘贴"]);
            assert!(driver.pauses.is_empty());
            assert_eq!(report.completed_blocks, 4);
            assert_eq!(report.completed_segments, 2);
            assert_eq!(report.touched_segments, 2);
            assert_eq!(report.inserted_breaks, 1);
            assert_eq!(report.last_step, "paste");
        }
    }

    #[test]
    fn empty_segment_never_submits_a_draft_even_after_a_valid_segment() {
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            files_in_dialog: false,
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
            pauses: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            files_in_dialog: false,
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
        assert_eq!(d.pauses, [300, 300, s.interval]);
    }
    #[test]
    fn adjacent_text_uses_one_paste_and_preserves_source_counts() {
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            files_in_dialog: false,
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
        assert!(driver.pauses.is_empty());
        assert_eq!(report.completed_blocks, 3);
        assert_eq!(report.touched_segments, 1);
    }

    #[test]
    fn failed_target_check_after_paste_is_not_an_uncertain_send_key() {
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: 1,
            cancel_after_paste: None,
            files_in_dialog: false,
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
        assert!(message.starts_with("已提交粘贴，请检查输入框"));
        assert!(!message.contains("发送结果待核对"));
    }
    #[test]
    fn dialog_sends_rich_content_once_before_confirming_the_ordered_file_list() {
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            files_in_dialog: true,
        };
        let mut content = segments().remove(0);
        content.blocks.insert(
            2,
            Block::Text {
                text: "说明".into(),
            },
        );
        content.blocks.push(Block::Text {
            text: String::new(),
        });
        content.blocks.push(content.blocks[3].clone());
        let report = execute(
            &[content],
            Mode::Send,
            &Settings::default(),
            &mut driver,
            &AtomicBool::new(false),
        );
        assert_eq!(
            driver.calls,
            [
                "文字图片说明",
                "Enter",
                "文件文件",
                "确认附件",
                "清空剪贴板"
            ]
        );
        assert_eq!(driver.pauses, [300]);
        assert_eq!(report.last_step, "fileConfirm");
        assert_eq!(report.completed_blocks, 5);
        assert_eq!(report.completed_segments, 1);
    }
    #[test]
    fn long_rich_segment_has_one_paste_no_wait_and_no_replay_on_cancel() {
        let mut content = segments().remove(0);
        let text = "长文\n".repeat(90);
        let image = content.blocks[1].clone();
        content.blocks = vec![image.clone(), Block::Text { text: text.clone() }, image];
        let cancel = Arc::new(AtomicBool::new(false));
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: None,
            files_in_dialog: true,
        };
        for interrupt in [false, true] {
            driver.calls.clear();
            driver.cancel_after_paste = interrupt.then(|| cancel.clone());
            let report = execute(
                std::slice::from_ref(&content),
                Mode::Send,
                &Settings::default(),
                &mut driver,
                &cancel,
            );
            assert_eq!(driver.calls[0], format!("图片{text}图片"));
            assert_eq!(report.completed_blocks, 3);
            assert!(driver.pauses.is_empty());
            if interrupt {
                assert_eq!(report.status, "interrupted");
                assert_eq!(driver.calls.len(), 1);
            } else {
                assert_eq!(report.status, "submitted");
                assert_eq!(driver.calls[1..], ["Enter", "清空剪贴板"]);
            }
        }
    }
    #[test]
    fn file_confirmation_is_required_before_following_text_or_segments() {
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: 1,
            cancel_after_paste: None,
            files_in_dialog: true,
        };
        let mut content = segments();
        let file = content[0].blocks[2].clone();
        content[0].blocks = vec![
            file.clone(),
            Block::Text {
                text: "说明".into(),
            },
            file,
        ];
        let settings = Settings {
            enter: "ctrl-enter".into(),
            ..Settings::default()
        };
        let cancel = AtomicBool::new(false);
        let stopped = execute(&content, Mode::Send, &settings, &mut driver, &cancel);
        assert_eq!(driver.calls, ["文件"]);
        assert_eq!(stopped.status, "interrupted");
        assert_eq!(stopped.completed_segments, 0);
        assert_eq!(stopped.touched_segments, 1);
        assert_eq!(stopped.completed_blocks, 1);
        assert!(stopped.error.unwrap().contains("未确认附件发送"));

        driver.calls.clear();
        driver.fail_after = usize::MAX;
        let sent = execute(&content, Mode::Send, &settings, &mut driver, &cancel);
        assert_eq!(
            driver.calls,
            [
                "文件",
                "确认附件",
                "说明",
                "Ctrl+Enter",
                "文件",
                "确认附件",
                "第二段",
                "Ctrl+Enter",
                "清空剪贴板"
            ]
        );
        assert_eq!(driver.pauses, [300, 300, settings.interval]);
        assert_eq!(sent.completed_blocks, 4);
        assert_eq!(sent.completed_segments, 2);
    }
    #[test]
    fn insert_only_consumes_all_segments_once_the_paste_key_is_submitted() {
        let mut d = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: 0,
            cancel_after_paste: None,
            files_in_dialog: true,
        };
        let before = execute(
            &segments(),
            Mode::Insert,
            &Settings::default(),
            &mut d,
            &AtomicBool::new(false),
        );
        assert_eq!(before.status, "failed");
        assert_eq!(before.touched_segments, 0);
        assert!(d.calls.is_empty());
        d.fail_after = 1;
        let r = execute(
            &segments(),
            Mode::Insert,
            &Settings::default(),
            &mut d,
            &AtomicBool::new(false),
        );
        assert_eq!(r.status, "interrupted");
        assert_eq!(r.completed_segments, 2);
        assert_eq!(r.touched_segments, 2);
        assert_eq!(r.interrupted_segment, None);
        assert_eq!(d.calls, ["整条粘贴"]);
        assert!(d.pauses.is_empty());
        assert!(r.error.unwrap().contains("恢复输入法失败"));
    }
    #[test]
    fn completed_insert_is_not_interrupted_by_following_user_input() {
        let cancel = Arc::new(AtomicBool::new(false));
        let mut driver = Fake {
            calls: vec![],
            pauses: vec![],
            fail_after: usize::MAX,
            cancel_after_paste: Some(cancel.clone()),
            files_in_dialog: false,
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
        assert_eq!(driver.calls, ["整条粘贴"]);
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
        for content in [
            vec![Segment {
                blocks: vec![text()],
            }],
            vec![Segment {
                blocks: vec![
                    text(),
                    Block::Image {
                        path: "a".into(),
                        name: "a".into(),
                    },
                ],
            }],
            vec![
                Segment {
                    blocks: vec![text()],
                },
                Segment {
                    blocks: vec![text()],
                },
            ],
        ] {
            let cancel = Arc::new(AtomicBool::new(false));
            let mut driver = Fake {
                calls: vec![],
                pauses: vec![],
                fail_after: usize::MAX,
                cancel_after_paste: Some(cancel.clone()),
                files_in_dialog: false,
            };
            let report = execute(
                &content,
                Mode::Send,
                &Settings::default(),
                &mut driver,
                &cancel,
            );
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

    #[test]
    fn grouped_insert_pastes_in_order_without_send_or_clear_and_stops_on_cancel() {
        struct GroupedFake {
            calls: Vec<String>,
            pauses: Vec<u64>,
            finished: bool,
            stop_after: usize,
            fail_before: usize,
        }
        impl DeliveryDriver for GroupedFake {
            fn prepare(&mut self) -> Result<()> {
                Ok(())
            }
            fn ensure_target(&mut self) -> Result<()> {
                Ok(())
            }
            fn insert(&mut self, _: &mut bool) -> Result<()> {
                panic!("分组插入不应调用单次 insert");
            }
            fn grouped_insert(&self) -> bool {
                true
            }
            fn finish_insert(&mut self) -> Result<()> {
                self.finished = true;
                Ok(())
            }
            fn files_in_dialog(&self) -> bool {
                false
            }
            fn rich_paste(&self) -> bool {
                true
            }
            fn paste(&mut self, blocks: &[Block], submitted: &mut bool) -> Result<()> {
                if self.calls.len() + 1 == self.fail_before {
                    return Err("附件已失效，请重新关联。".into());
                }
                *submitted = true;
                let mut label = String::new();
                for block in blocks {
                    label.push_str(match block {
                        Block::Text { text } => text,
                        Block::Image { .. } => "+图片",
                        Block::File { .. } => "文件",
                    });
                }
                self.calls.push(label);
                Ok(())
            }
            fn confirm_files(&mut self, _: &mut bool) -> Result<()> {
                panic!("插入不应确认附件");
            }
            fn send_key(&mut self, _: bool, submitted: &mut bool) -> Result<()> {
                self.calls.push("发送".into());
                *submitted = true;
                Ok(())
            }
            fn pause(&mut self, millis: u64, cancel: &AtomicBool) -> Result<()> {
                self.pauses.push(millis);
                if self.calls.len() == self.stop_after || cancel.load(Ordering::Acquire) {
                    Err("操作已取消".into())
                } else {
                    Ok(())
                }
            }
            fn clear_sent_clipboard(&mut self) {
                panic!("插入不应清空剪贴板");
            }
        }

        let mut driver = GroupedFake {
            calls: vec![],
            pauses: vec![],
            finished: false,
            stop_after: usize::MAX,
            fail_before: usize::MAX,
        };
        let cancel = AtomicBool::new(false);
        let report = execute(
            &segments(),
            Mode::Insert,
            &Settings::default(),
            &mut driver,
            &cancel,
        );
        assert_eq!(report.status, "submitted");
        assert_eq!(report.completed_segments, 2);
        assert_eq!(report.inserted_breaks, 1);
        assert_eq!(driver.calls, ["文字+图片", "文件", "\n第二段"]);
        assert_eq!(driver.pauses, [300, 300]);
        assert!(driver.finished);

        let mut interrupted = GroupedFake {
            calls: vec![],
            pauses: vec![],
            finished: false,
            stop_after: 1,
            fail_before: usize::MAX,
        };
        let report = execute(
            &segments(),
            Mode::Insert,
            &Settings::default(),
            &mut interrupted,
            &cancel,
        );
        assert_eq!(report.status, "interrupted");
        assert_eq!(report.touched_segments, 1);
        assert_eq!(report.completed_blocks, 2);
        assert_eq!(interrupted.calls, ["文字+图片"]);
        assert!(!interrupted.finished);

        let mut mixed = segments();
        mixed[0].blocks.remove(1);
        let file = mixed[0].blocks[1].clone();
        mixed[1].blocks.push(file.clone());
        interrupted.calls.clear();
        interrupted.stop_after = 3;
        let report = execute(
            &mixed,
            Mode::Insert,
            &Settings::default(),
            &mut interrupted,
            &cancel,
        );
        assert_eq!(interrupted.calls, ["文字", "文件", "\n第二段"]);
        assert_eq!(report.status, "interrupted");
        assert_eq!(report.touched_segments, 2);
        assert_eq!(report.completed_segments, 1);
        assert_eq!(report.completed_blocks, 3);
        assert_eq!(report.inserted_breaks, 1);

        // 第二段已通过预检，但段间等待后外部文件消失，未提交任何第二段的业务键。
        let mut send = segments();
        send[0].blocks.truncate(1);
        send.insert(1, Segment { blocks: vec![file] });
        interrupted.calls.clear();
        interrupted.stop_after = usize::MAX;
        interrupted.fail_before = 3;
        let report = execute(
            &send,
            Mode::Send,
            &Settings::default(),
            &mut interrupted,
            &cancel,
        );
        assert_eq!(interrupted.calls, ["文字", "发送"]);
        assert_eq!(report.status, "interrupted");
        assert_eq!(report.touched_segments, 1);
        assert_eq!(report.completed_segments, 1);
        assert!(report.error.unwrap().contains("第 2 段起未执行"));
    }
}
