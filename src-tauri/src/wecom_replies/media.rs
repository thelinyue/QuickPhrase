//! 只信任当前账号映射中的精确资源标识，并校验来源提供的大小和 MD5。
//! 映射可能指向用户原文件；预览冻结字节后，确认不再访问该路径。
use super::{crypto::Cipher, MediaIssue, PersonalReplies, ReplyMedia};
use crate::model::Result;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::{
    fs,
    io::Read,
    path::{Component, Path, Prefix},
};

pub fn load(
    data: &mut PersonalReplies,
    root: &Path,
    cipher: &Cipher,
    check: &dyn Fn() -> Result<()>,
) -> Result<()> {
    if !data
        .groups
        .iter()
        .flat_map(|g| &g.replies)
        .any(|r| !r.media.is_empty())
    {
        return Ok(());
    }
    let mut mappings = Vec::new();
    let mut mapping_problem = "素材未缓存或原文件不可用，请在企业微信中下载后重新读取。".to_owned();
    match fs::read_dir(root.join("CacheMapping")) {
        Ok(entries) => {
            for entry in entries {
                check()?;
                let path = match entry {
                    Ok(entry) => entry.path(),
                    Err(_) => {
                        mapping_problem = "无法读取部分素材映射，请稍后重新读取。".into();
                        continue;
                    }
                };
                if path
                    .extension()
                    .is_none_or(|s| !s.eq_ignore_ascii_case("db"))
                {
                    continue;
                }
                let db = Connection::open_with_flags(
                    path,
                    OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
                );
                match db {
                    Ok(db)
                        if db
                            .execute_batch(
                                "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;",
                            )
                            .is_ok() =>
                    {
                        mappings.push(db)
                    }
                    _ => mapping_problem = "无法只读打开部分素材映射，请稍后重新读取。".into(),
                }
            }
        }
        Err(_) => {
            mapping_problem = "素材映射目录不可用，请在企业微信中打开并下载素材后重新读取。".into()
        }
    }
    let mut total = 0u64;
    for group in &mut data.groups {
        for reply in &mut group.replies {
            for media in &mut reply.media {
                check()?;
                media.bytes.clear();
                total += media.size;
                if total > 512 * 1024 * 1024 {
                    return Err("本次企业微信素材总量超过 512MB，暂不能直接导入。".into());
                }
                let load_one = || -> Result<Vec<u8>> {
                    let mut candidates = Vec::new();
                    let mut problem = mapping_problem.clone();
                    for db in &mappings {
                        let result = db
                            .query_row(
                                "SELECT file_name FROM mapping WHERE type=?1 AND key=?2",
                                rusqlite::params![
                                    if media.image { 2 } else { 1 },
                                    media.source_key
                                ],
                                |r| r.get::<_, String>(0),
                            )
                            .optional();
                        match result {
                            Ok(Some(path)) => {
                                let path = Path::new(&path);
                                // 拒绝网络或设备路径，读取范围是当前 Windows 会话可用的本地普通文件。
                                if path.is_absolute()
                                    && matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
                                    && !candidates.contains(&path.to_path_buf())
                                {
                                    candidates.push(path.to_path_buf());
                                }
                            }
                            Ok(None) => {}
                            Err(_) => problem = "部分素材映射格式尚未支持。".into(),
                        }
                    }
                    for path in candidates {
                        match read(&path, media, cipher, check) {
                            Ok(bytes) => {
                                if media.image && crate::backup::decode_image(&bytes).is_err() {
                                    problem = "图片格式无效，请在企业微信中重新下载原图。".into();
                                    continue;
                                }
                                return Ok(bytes);
                            }
                            Err(e) => {
                                check()?;
                                problem = e;
                            }
                        }
                    }
                    Err(problem)
                };
                match load_one() {
                    Ok(bytes) => media.bytes = bytes,
                    Err(reason) => {
                        // 取消始终传播为整次读取终止，不生成“素材缺失”的降级结果。
                        check()?;
                        reply.issues.push(MediaIssue {
                            name: media.name.clone(),
                            reason,
                        });
                    }
                }
            }
        }
    }
    Ok(())
}

fn read(
    path: &Path,
    media: &ReplyMedia,
    cipher: &Cipher,
    check: &dyn Fn() -> Result<()>,
) -> Result<Vec<u8>> {
    let mut input = fs::File::open(path)
        .map_err(|_| "未缓存或原文件已移动，请在企业微信中打开并下载后重试。")?;
    let before = input.metadata().map_err(|_| "无法读取文件状态。")?;
    if !before.is_file() || before.len() != media.size {
        return Err("大小与快捷回复记录不一致，请重新下载原文件。".into());
    }
    let mut bytes = Vec::with_capacity(media.size as usize);
    let mut buffer = [0u8; 64 * 1024];
    loop {
        check()?;
        let n = input
            .read(&mut buffer)
            .map_err(|_| "读取失败，请确认文件可访问。")?;
        if n == 0 {
            break;
        }
        if bytes.len() as u64 + n as u64 > media.size {
            return Err("读取期间发生变化，请重新读取。".into());
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
    let after = input.metadata().map_err(|_| "无法复核文件状态。")?;
    if bytes.len() as u64 != media.size
        || before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
    {
        return Err("读取期间发生变化，请重新读取。".into());
    }
    let digest: String = cipher
        .md5(&bytes)?
        .iter()
        .map(|n| format!("{n:02x}"))
        .collect();
    if !digest.eq_ignore_ascii_case(&media.md5) {
        return Err("内容校验失败，原文件可能已修改，请在企业微信中重新下载后再导入。".into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wecom_replies::{Reply, ReplyGroup};

    #[test]
    fn exact_mapping_accepts_uppercase_digest_and_rejects_modified_or_missing_source() {
        let dir = tempfile::tempdir().unwrap();
        let mapping = dir.path().join("CacheMapping");
        fs::create_dir(&mapping).unwrap();
        let db = Connection::open(mapping.join("fixture.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE mapping(type INTEGER,key TEXT,file_name TEXT,PRIMARY KEY(type,key));",
        )
        .unwrap();
        let file = dir.path().join("原文件.pdf");
        let content = b"%PDF-fixture";
        fs::write(&file, content).unwrap();
        let cipher = Cipher::new().unwrap();
        let md5 = cipher
            .md5(content)
            .unwrap()
            .iter()
            .map(|n| format!("{n:02X}"))
            .collect();
        db.execute(
            "INSERT INTO mapping VALUES(1,'resource',?1)",
            [file.to_str().unwrap()],
        )
        .unwrap();
        let mut data = PersonalReplies {
            account: "123".into(),
            issues: vec![],
            groups: vec![ReplyGroup {
                id: "group".into(),
                name: "文件分组".into(),
                replies: vec![Reply {
                    id: "reply".into(),
                    group_id: "group".into(),
                    title: None,
                    content_type: Some(1),
                    text: String::new(),
                    ordinal: 1,
                    issues: vec![],
                    media: vec![ReplyMedia {
                        image: false,
                        source_key: "resource".into(),
                        name: "文件.pdf".into(),
                        size: content.len() as u64,
                        md5,
                        bytes: vec![],
                    }],
                }],
            }],
        };
        load(&mut data, dir.path(), &cipher, &|| Ok(())).unwrap();
        assert_eq!(data.groups[0].replies[0].media[0].bytes, content);
        fs::write(&file, b"%PDF-changed").unwrap();
        load(&mut data, dir.path(), &cipher, &|| Ok(())).unwrap();
        assert!(data.groups[0].replies[0].media[0].bytes.is_empty());
        assert!(data.groups[0].replies[0]
            .issues
            .last()
            .unwrap()
            .reason
            .contains("内容校验失败"));
        db.execute("UPDATE mapping SET key='resource_thumb'", [])
            .unwrap();
        load(&mut data, dir.path(), &cipher, &|| Ok(())).unwrap();
        assert!(data.groups[0].replies[0]
            .issues
            .last()
            .unwrap()
            .reason
            .contains("未缓存"));
        // 摘要与大小都正确的无效图片也只能作为缺失素材，不能流入冻结批次。
        db.execute("UPDATE mapping SET key='resource', type=2", [])
            .unwrap();
        fs::write(&file, content).unwrap();
        data.groups[0].replies[0].media[0].image = true;
        load(&mut data, dir.path(), &cipher, &|| Ok(())).unwrap();
        assert!(data.groups[0].replies[0].media[0].bytes.is_empty());
        assert!(data.groups[0].replies[0]
            .issues
            .last()
            .unwrap()
            .reason
            .contains("图片格式无效"));
        let missing_mapping = tempfile::tempdir().unwrap();
        data.groups[0].replies[0].text = "保留文字\r\n\r\n链接".into();
        data.groups[0].replies[0].issues.clear();
        load(&mut data, missing_mapping.path(), &cipher, &|| Ok(())).unwrap();
        assert!(data.groups[0].replies[0].issues[0]
            .reason
            .contains("映射目录不可用"));
        let batch = crate::wecom_replies::pending("123", data).unwrap();
        assert_eq!(
            crate::wecom_replies::selected(&batch, false)
                .preview
                .phrases,
            0
        );
        assert_eq!(
            crate::wecom_replies::selected(&batch, true).library.phrases[0].text(),
            "保留文字\r\n\r\n链接"
        );
        // 取消与总量限制保持整次失败，不能生成不完整但可确认的成功批次。
        let mut data = PersonalReplies {
            account: "123".into(),
            issues: vec![],
            groups: vec![ReplyGroup {
                id: "g".into(),
                name: "组".into(),
                replies: vec![Reply {
                    id: "r".into(),
                    group_id: "g".into(),
                    title: None,
                    content_type: Some(1),
                    text: "文字".into(),
                    ordinal: 1,
                    issues: vec![],
                    media: (0..5)
                        .map(|_| ReplyMedia {
                            image: false,
                            source_key: "missing".into(),
                            name: "large.bin".into(),
                            size: 128 * 1024 * 1024,
                            md5: "0".repeat(32),
                            bytes: vec![],
                        })
                        .collect(),
                }],
            }],
        };
        assert!(load(&mut data, dir.path(), &cipher, &|| Ok(()))
            .unwrap_err()
            .contains("512MB"));
        assert!(load(&mut data, dir.path(), &cipher, &|| Err("取消".into()))
            .unwrap_err()
            .contains("取消"));
    }
}
