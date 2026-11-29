//! 按需读取「我的快捷回复」，再交给现有个人库导入事务。来源账号参与预览校验。
#[cfg(windows)]
mod crypto;
#[cfg(windows)]
mod media;
#[cfg(windows)]
pub mod native;
mod parse;
use crate::{
    backup::{ImportPreview, PendingImport, SettingsScope},
    model::*,
};

/// 每次预览读取当前内容，确认只使用已冻结的批次。
pub trait PersonalReplyReader: Send + Sync {
    fn accounts(&self, check: &dyn Fn() -> Result<()>) -> Result<Vec<String>>;
    fn read_personal(
        &self,
        account: &str,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<PersonalReplies>;
}

pub struct ReplySource(pub std::sync::Arc<dyn PersonalReplyReader>);

pub struct PersonalReplies {
    pub account: String,
    pub groups: Vec<ReplyGroup>,
    pub issues: Vec<ReplyIssue>,
}

pub struct ReplyGroup {
    pub id: String,
    pub name: String,
    pub replies: Vec<Reply>,
}

pub struct Reply {
    pub id: String,
    pub group_id: String,
    pub title: Option<String>,
    /// 字段 6 的个人记录范围；图片和文件类型由字段 8 的素材描述判断。
    pub content_type: Option<u64>,
    pub text: String,
    pub media: Vec<ReplyMedia>,
    pub ordinal: usize,
    pub issues: Vec<MediaIssue>,
}

/// 文件标识仅用于本次本地映射查询；导入批次使用新标识，不保存企微资源标识。
pub struct ReplyMedia {
    pub image: bool,
    pub source_key: String,
    pub name: String,
    pub size: u64,
    pub md5: String,
    pub bytes: Vec<u8>,
}

/// 问题只包含定位所需的分组、序号和素材名，不携带正文或企微资源标识。
#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyIssue {
    pub group: String,
    pub ordinal: usize,
    pub material: Option<String>,
    pub reason: String,
}

pub struct MediaIssue {
    pub name: String,
    pub reason: String,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ImportReport {
    pub issues: Vec<ReplyIssue>,
    pub partial_ids: Vec<String>,
    pub skipped: usize,
}

/// 所有候选共用已冻结的副本 ID 与素材，选择模式仅筛选内容，不重新读取源文件。
pub fn selected(pending: &PendingImport, include_partial: bool) -> PendingImport {
    let mut selected = pending.clone();
    if let Some(report) = &pending.wecom {
        if !include_partial {
            selected
                .library
                .phrases
                .retain(|p| !report.partial_ids.contains(&p.id));
        }
    }
    crate::backup::recount(&mut selected);
    selected
}

pub fn pending(account: &str, data: PersonalReplies) -> Result<PendingImport> {
    if account.is_empty() || data.account != account {
        return Err("企业微信来源账号已变化，请重新选择。".into());
    }
    let mut report = ImportReport {
        skipped: data.issues.len(),
        issues: data.issues,
        ..Default::default()
    };
    let mut categories = Vec::new();
    let mut phrases = Vec::new();
    let mut materials = std::collections::HashMap::new();
    let material_dir = if data
        .groups
        .iter()
        .flat_map(|g| &g.replies)
        .any(|r| !r.media.is_empty())
    {
        Some(std::sync::Arc::new(
            tempfile::tempdir().map_err(|_| "无法准备企业微信导入素材目录。")?,
        ))
    } else {
        None
    };
    for group in data.groups {
        if group.id.is_empty() || group.name.trim().is_empty() || group.name.chars().count() > 40 {
            return Err(format!(
                "企业微信第 {} 个分组编号或名称无效，名称应为 1 至 40 个字。",
                categories.len() + 1
            ));
        }
        for reply in group.replies {
            if reply.group_id != group.id {
                return Err(format!(
                    "分组「{}」有话术归属不一致，请重新读取。",
                    group.name
                ));
            }
            if reply.content_type != Some(1) {
                return Err(format!(
                    "分组「{}」的个人记录类型无效，请重新读取。",
                    group.name
                ));
            }
            if reply.id.is_empty() {
                return Err(format!("分组「{}」有话术缺少编号。", group.name));
            }
            let mut problems = reply.issues;
            let mut blocks = Vec::new();
            if !reply.text.is_empty() {
                blocks.push(Block::Text { text: reply.text });
            }
            for media in reply.media {
                if media.bytes.is_empty() || media.bytes.len() as u64 != media.size {
                    if !problems.iter().any(|p| p.name == media.name) {
                        problems.push(MediaIssue {
                            name: media.name,
                            reason: "素材未完整读取，请在企业微信中下载后重新读取。".into(),
                        });
                    }
                    continue;
                }
                let key = format!("wecom-media:{}", id());
                let path = material_dir
                    .as_ref()
                    .ok_or("企业微信素材目录未准备。")?
                    .path()
                    .join(id());
                std::fs::write(&path, &media.bytes)
                    .map_err(|_| "无法准备企业微信导入素材，请检查临时目录空间。")?;
                materials.insert(key.clone(), path);
                blocks.push(if media.image {
                    Block::Image {
                        path: key,
                        name: media.name,
                    }
                } else {
                    Block::File {
                        path: key,
                        name: media.name,
                    }
                });
            }
            let phrase = Phrase {
                id: reply.id,
                root_id: group.id.clone(),
                group_id: None,
                title: reply.title.unwrap_or_default(),
                color: String::new(),
                background: String::new(),
                shortcut: String::new(),
                position: phrases.len() as i64,
                segments: vec![Segment { blocks }],
            };
            for problem in &problems {
                report.issues.push(ReplyIssue {
                    group: group.name.clone(),
                    ordinal: reply.ordinal,
                    material: Some(problem.name.clone()),
                    reason: problem.reason.clone(),
                });
            }
            if let Err(reason) = validate_phrase(&phrase) {
                report.skipped += 1;
                report.issues.push(ReplyIssue {
                    group: group.name.clone(),
                    ordinal: reply.ordinal,
                    material: None,
                    reason,
                });
                continue;
            }
            if !problems.is_empty() {
                report.partial_ids.push(phrase.id.clone());
            }
            phrases.push(phrase);
        }
        categories.push(Category {
            id: group.id,
            name: group.name,
            kind: "phrase".into(),
            parent_id: None,
            position: categories.len() as i64,
            background: String::new(),
        });
    }
    if categories.is_empty() {
        return Err("此账号没有可导入的个人快捷回复分组。".into());
    }
    Ok(PendingImport {
        preview: ImportPreview {
            id: id(),
            kind: "wecom".into(),
            filename: format!("企业微信 · {account}"),
            categories: categories.len(),
            phrases: phrases.len(),
            common_phrases: 0,
            files: 0,
            images: 0,
            recycled: 0,
            rows: vec![],
            notes: vec!["再次从企业微信发起导入会生成独立副本，已有话术可能重复。".into()],
        },
        library: Library {
            categories,
            phrases,
            files: vec![],
            common_phrases: vec![],
            settings: Settings::default(),
            data_dir: String::new(),
        },
        images: Default::default(),
        recycle_bin: vec![],
        materials,
        material_dir,
        settings_scope: SettingsScope::None,
        wecom: Some(report),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backup, store::Store};

    fn group(id: &str, text: &str) -> ReplyGroup {
        ReplyGroup {
            id: id.into(),
            name: "同名分组".into(),
            replies: vec![Reply {
                id: format!("item-{id}"),
                group_id: id.into(),
                content_type: Some(1),
                title: None,
                text: text.into(),
                media: vec![],
                ordinal: 1,
                issues: vec![],
            }],
        }
    }

    fn snapshot(groups: Vec<ReplyGroup>) -> PersonalReplies {
        PersonalReplies {
            account: "account-a".into(),
            groups,
            issues: vec![],
        }
    }

    #[test]
    fn previews_then_imports_distinct_groups_and_verbatim_text_once() {
        let first = "  第一行\r\n\r\n第二行 🌿\n ";
        let second = "第二个分组\n中的回复";
        let mut batch = pending(
            "account-a",
            snapshot(vec![group("7", first), group("8", second)]),
        )
        .unwrap();
        backup::prepare_ids(&mut batch).unwrap();
        backup::recount(&mut batch);
        assert_eq!(batch.preview.rows[0].text, first);
        assert_eq!((batch.preview.categories, batch.preview.phrases), (2, 2));
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(dir.path()).unwrap();
        assert!(store.library().unwrap().phrases.is_empty());
        backup::apply_prepared(&mut store, &batch, false, false, false).unwrap();
        drop(store);
        let mut store = Store::open(dir.path()).unwrap();
        backup::apply_prepared(&mut store, &batch, false, false, false).unwrap();
        let lib = store.library().unwrap();
        assert_eq!((lib.categories.len(), lib.phrases.len()), (2, 2));
        for (index, expected) in [first, second].into_iter().enumerate() {
            let phrase = lib
                .phrases
                .iter()
                .find(|p| p.id == batch.library.phrases[index].id)
                .unwrap();
            assert_eq!(phrase.root_id, batch.library.categories[index].id);
            assert!(phrase.title.is_empty());
            assert_eq!(phrase.text(), expected);
        }
    }

    #[test]
    fn rejects_changed_source_or_invalid_reply_before_preparing_a_batch() {
        let problem = |data| pending("account-a", data).err().unwrap();
        let mut changed = snapshot(vec![group("7", "正文")]);
        changed.account = "account-b".into();
        assert!(problem(changed).contains("账号已变化"));
        for (text, content_type, reason) in
            [("正文", Some(2), "记录类型"), ("正文", None, "记录类型")]
        {
            let mut bad = group("7", text);
            bad.replies[0].content_type = content_type;
            let error = problem(snapshot(vec![bad]));
            assert!(error.contains("同名分组") && error.contains(reason));
        }
        let mut wrong_group = group("7", "正文");
        wrong_group.replies[0].group_id = "8".into();
        assert!(problem(snapshot(vec![wrong_group])).contains("归属不一致"));
    }

    #[test]
    fn freezes_mixed_media_and_imports_owned_files_with_text_and_order_preserved() {
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(2, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let image_bytes = png.into_inner();
        let file_bytes = b"%PDF-test attachment".to_vec();
        let mut source = group("media", "原文\r\n\r\nhttps://example.com");
        for (image, name, bytes) in [
            (true, "原图.png", image_bytes),
            (false, "文件.pdf", file_bytes.clone()),
        ] {
            source.replies[0].media.push(ReplyMedia {
                image,
                source_key: "source-only".into(),
                name: name.into(),
                size: bytes.len() as u64,
                md5: String::new(),
                bytes,
            });
        }
        let mut batch = pending("account-a", snapshot(vec![source])).unwrap();
        backup::prepare_ids(&mut batch).unwrap();
        backup::recount(&mut batch);
        assert_eq!(batch.preview.images, 1);
        assert_eq!(batch.materials.len(), 2);
        let dir = tempfile::tempdir().unwrap();
        backup::freeze_materials(&mut batch, &dir.path().join("frozen"), &|| Ok(())).unwrap();
        assert!(batch.material_dir.is_none());
        let mut store = Store::open(&dir.path().join("library")).unwrap();
        backup::apply_prepared(&mut store, &batch, false, false, false).unwrap();
        backup::apply_prepared(&mut store, &batch, false, false, false).unwrap();
        let library = store.library().unwrap();
        assert_eq!(library.phrases.len(), 1);
        assert_eq!(library.phrases[0].text(), "原文\r\n\r\nhttps://example.com");
        let blocks = &library.phrases[0].segments[0].blocks;
        assert!(matches!(blocks[0], Block::Text { .. }));
        assert!(matches!(blocks[1], Block::Image { .. }));
        if let Block::File { path, name } = &blocks[2] {
            assert_eq!(name, "文件.pdf");
            assert_eq!(std::fs::read(path).unwrap(), file_bytes);
        } else {
            panic!("应保留文件块及顺序");
        }
    }
    #[test]
    fn skips_empty_and_oversized_replies_without_truncating_other_content() {
        let data = snapshot(vec![
            group("empty", " \r\n"),
            group("long", &"字".repeat(5001)),
            group("valid", "原文\r\n\r\n尾行"),
        ]);
        let pending = pending("account-a", data).unwrap();
        assert_eq!(pending.library.phrases.len(), 1);
        let report = pending.wecom.as_ref().unwrap();
        assert_eq!(report.skipped, 2);
        assert!(report.issues.iter().any(|i| i.reason.contains("5000")));
        assert_eq!(pending.library.phrases[0].text(), "原文\r\n\r\n尾行");
        let empty = pending.library.phrases[0].clone();
        assert!(empty.id.contains("valid"));
    }

    #[test]
    fn frozen_partial_selection_survives_restart_and_rolls_back_then_retries_once() {
        let mut partial = group("partial", "原文\r\n\r\nhttps://example.com");
        partial.replies[0].media = vec![
            ReplyMedia {
                image: true,
                source_key: "missing".into(),
                name: "未缓存.png".into(),
                size: 3,
                md5: String::new(),
                bytes: vec![],
            },
            ReplyMedia {
                image: false,
                source_key: "file".into(),
                name: "可用.txt".into(),
                size: 5,
                md5: String::new(),
                bytes: b"hello".to_vec(),
            },
        ];
        let mut pure_missing = group("missing", "");
        pure_missing.replies[0].media.push(ReplyMedia {
            image: true,
            source_key: "missing".into(),
            name: "未缓存.png".into(),
            size: 3,
            md5: String::new(),
            bytes: vec![],
        });
        let mut batch = pending(
            "account-a",
            snapshot(vec![group("complete", "完整"), partial, pure_missing]),
        )
        .unwrap();
        assert_eq!(batch.wecom.as_ref().unwrap().skipped, 1);
        backup::prepare_ids(&mut batch).unwrap();
        assert_eq!(
            batch.wecom.as_ref().unwrap().partial_ids,
            vec![batch.library.phrases[1].id.clone()]
        );
        let dir = tempfile::tempdir().unwrap();
        backup::freeze_materials(&mut batch, &dir.path().join("frozen"), &|| Ok(())).unwrap();
        let batch: PendingImport =
            serde_json::from_slice(&serde_json::to_vec(&batch).unwrap()).unwrap();
        let complete = selected(&batch, false);
        let available = selected(&batch, true);
        assert_eq!(
            (complete.preview.phrases, available.preview.phrases),
            (1, 2)
        );
        assert_eq!(available.preview.images, 0);
        assert!(available.preview.rows[1].partial);
        assert_eq!(
            available.library.phrases[0].id,
            complete.library.phrases[0].id
        );
        for (mode, selection) in [("complete", complete), ("available", available)] {
            let mut store = Store::open(&dir.path().join(mode)).unwrap();
            store.conn.execute_batch("CREATE TRIGGER reject_phrase BEFORE INSERT ON phrases BEGIN SELECT RAISE(ABORT,'模拟失败'); END;").unwrap();
            assert!(backup::apply_prepared(&mut store, &selection, false, false, false).is_err());
            assert!(store.library().unwrap().phrases.is_empty());
            assert!(store.categories().unwrap().is_empty());
            assert!(!store.imported(&selection.preview.id).unwrap());
            store
                .conn
                .execute_batch("DROP TRIGGER reject_phrase;")
                .unwrap();
            backup::apply_prepared(&mut store, &selection, false, false, false).unwrap();
            backup::apply_prepared(&mut store, &selection, false, false, false).unwrap();
            let lib = store.library().unwrap();
            assert_eq!(lib.phrases.len(), selection.preview.phrases);
            if mode == "available" {
                let phrase = lib
                    .phrases
                    .iter()
                    .find(|p| p.id == selection.library.phrases[1].id)
                    .unwrap();
                assert_eq!(phrase.text(), "原文\r\n\r\nhttps://example.com");
                let Block::File { path, .. } = &phrase.segments[0].blocks[1] else {
                    panic!("应保留可用附件");
                };
                assert_eq!(std::fs::read(path).unwrap(), b"hello");
            }
        }
    }

    #[test]
    fn all_skipped_and_legacy_batch_reports_remain_readable() {
        let batch = pending("account-a", snapshot(vec![group("empty", "")])).unwrap();
        assert_eq!(selected(&batch, false).preview.phrases, 0);
        assert_eq!(selected(&batch, true).preview.phrases, 0);
        let mut old = serde_json::to_value(&batch).unwrap();
        old.as_object_mut().unwrap().remove("wecom");
        let old: PendingImport = serde_json::from_value(old).unwrap();
        assert!(old.wecom.is_none());
    }
}
