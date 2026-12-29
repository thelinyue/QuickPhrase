use std::sync::Mutex;

/// 只在本次运行内保存投递结果；按库与账号世代隔离，不保存话术或剪贴板载荷。
#[derive(Clone)]
pub struct Remaining {
    pub key: String,
    pub indices: Vec<usize>,
}

#[derive(Clone)]
pub struct Pending {
    pub id: u64,
    pub library_id: String,
    pub session_epoch: u64,
    pub origin: String,
    pub status: String,
    pub message: String,
    pub remaining: Option<Remaining>,
}

#[derive(Default)]
pub struct DeliveryNotices(Mutex<Vec<Pending>>);

impl DeliveryNotices {
    // 下一次明确触发替换未执行的失败提示，部分执行回执必须由用户确认。
    pub fn clear_failures(&self, library: &str, epoch: u64) -> bool {
        let mut items = self.0.lock().unwrap();
        let before = items.len();
        items.retain(|item| {
            item.library_id != library || item.session_epoch != epoch || item.status != "failed"
        });
        items.len() != before
    }
    pub fn push(&self, notice: Pending) {
        let mut items = self.0.lock().unwrap();
        // 未开始投递的相同失败回执只保留最新一条，避免连续失败在底栏堆积延长显示。
        if notice.status == "failed" {
            items.retain(|item| {
                item.library_id != notice.library_id
                    || item.session_epoch != notice.session_epoch
                    || item.origin != notice.origin
                    || item.status != "failed"
                    || item.message != notice.message
            });
        }
        items.push(notice);
    }
    pub fn list(&self, library_id: &str, session_epoch: u64) -> Vec<Pending> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|item| item.library_id == library_id && item.session_epoch == session_epoch)
            .cloned()
            .collect()
    }
    pub fn remaining(&self, id: u64, library: &str, epoch: u64) -> crate::model::Result<Remaining> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|item| item.id == id && item.library_id == library && item.session_epoch == epoch)
            .and_then(|item| item.remaining.clone())
            .ok_or_else(|| "回执已关闭或账号已切换，请重新核对。".into())
    }

    /// 仍持有全局投递锁时撤下已触及及结果不确定的段，第二次点击不能重放。
    pub fn consume(&self, id: u64, indices: &[usize], completed: usize) {
        if indices.is_empty() {
            return;
        }
        let mut notices = self.0.lock().unwrap();
        if let Some(item) = notices.iter_mut().find(|item| item.id == id) {
            if let Some(rest) = &mut item.remaining {
                for (position, index) in indices.iter().enumerate() {
                    let action = if position < completed {
                        "已提交插入"
                    } else {
                        "插入结果待核对"
                    };
                    item.message
                        .push_str(&format!("\n手动处理第 {} 段，{}", index + 1, action));
                }
                rest.indices.retain(|index| !indices.contains(index));
                if rest.indices.is_empty() {
                    item.remaining = None;
                }
            }
        }
    }
    pub fn dismiss(&self, id: u64, library_id: &str, session_epoch: u64) {
        self.0.lock().unwrap().retain(|item| {
            item.id != id || item.library_id != library_id || item.session_epoch != session_epoch
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_only_offers_untouched_segments_for_the_active_library() {
        let notices = DeliveryNotices::default();
        notices.push(Pending {
            id: 7,
            origin: "main".into(),
            library_id: "a".into(),
            session_epoch: 3,
            status: "interrupted".into(),
            message: String::new(),
            remaining: Some(Remaining {
                key: "private:a:phrase:p:1".into(),
                indices: vec![2, 3],
            }),
        });
        assert!(notices.remaining(7, "b", 3).is_err());
        notices.push(Pending {
            id: 8,
            status: "failed".into(),
            remaining: None,
            ..notices.list("a", 3)[0].clone()
        });
        assert!(!notices.clear_failures("a", 4));
        assert!(notices.clear_failures("a", 3));
        assert_eq!(notices.list("a", 3).len(), 1);
        assert!(notices.remaining(7, "a", 4).is_err());
        notices.consume(7, &[2], 1);
        assert!(notices.list("a", 3)[0]
            .message
            .contains("第 3 段，已提交插入"));
        assert_eq!(notices.remaining(7, "a", 3).unwrap().indices, vec![3]);
        notices.consume(7, &[3], 0);
        assert!(notices.list("a", 3)[0]
            .message
            .contains("第 4 段，插入结果待核对"));
        assert!(notices.remaining(7, "a", 3).is_err());
    }

    #[test]
    fn pending_results_are_scoped_and_acknowledged_individually() {
        let notices = DeliveryNotices::default();
        let item = |id, library: &str, epoch| Pending {
            id,
            library_id: library.into(),
            session_epoch: epoch,
            origin: "main".into(),
            status: "interrupted".into(),
            remaining: None,
            message: "请检查目标".into(),
        };
        notices.push(item(1, "a", 1));
        notices.push(item(2, "a", 1));
        notices.push(item(3, "b", 2));
        notices.dismiss(1, "b", 2);
        assert_eq!(notices.list("a", 1).len(), 2);
        notices.dismiss(1, "a", 1);
        assert_eq!(notices.list("a", 1)[0].id, 2);
        assert_eq!(notices.list("b", 2)[0].id, 3);
        assert!(notices.list("a", 2).is_empty());
    }

    #[test]
    fn duplicate_failed_notices_keep_latest_while_interrupted_stays_individual() {
        let notices = DeliveryNotices::default();
        let notice = |id, status: &str, message: &str| Pending {
            id,
            library_id: "a".into(),
            session_epoch: 1,
            origin: "main".into(),
            status: status.into(),
            remaining: None,
            message: message.into(),
        };
        notices.push(notice(
            1,
            "failed",
            "无法核对目标的文字输入光标，已停止发送。",
        ));
        notices.push(notice(
            2,
            "failed",
            "无法核对目标的文字输入光标，已停止发送。",
        ));
        notices.push(notice(3, "failed", "另一条失败"));
        notices.push(notice(4, "interrupted", "请先检查目标"));
        notices.push(notice(5, "interrupted", "请先检查目标"));
        let items = notices.list("a", 1);
        assert_eq!(
            items.iter().map(|item| item.id).collect::<Vec<_>>(),
            vec![2, 3, 4, 5]
        );
    }
}
