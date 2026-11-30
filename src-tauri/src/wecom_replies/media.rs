//! 优先精确资源映射，缺失时补查当前账号缓存；候选始终通过来源大小和 MD5 校验。
//! 映射可能指向用户原文件；预览冻结字节后，确认不再访问该路径。
use super::{crypto::Cipher, MediaIssue, PersonalReplies, ReplyMedia};
use crate::model::Result;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf, Prefix},
};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
};

fn file_error(action: &str, error: &io::Error) -> String {
    let reason = match error.kind() {
        io::ErrorKind::NotFound => "文件或目录不存在",
        io::ErrorKind::PermissionDenied => "无权读取，请检查当前用户的文件权限",
        _ => "无法读取，请检查文件是否被占用或已移动",
    };
    // 只保留系统错误码，不把可能含用户名或业务信息的原始路径带入报告。
    let code = error
        .raw_os_error()
        .map(|code| format!("（Windows 错误码 {code}）"))
        .unwrap_or_default();
    format!("{action}{reason}{code}。")
}

fn is_reparse(metadata: &fs::Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
}

fn local_metadata(path: &Path) -> Result<fs::Metadata> {
    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        || path.components().any(|c| matches!(c, Component::ParentDir))
    {
        return Err("素材路径不受支持，仅支持本地磁盘普通文件。".into());
    }
    // 映射可指向用户原文件，逐级排除联接和符号链接，避免补查进入其他账号或网络目录。
    for ancestor in path.ancestors() {
        let metadata = fs::symlink_metadata(ancestor).map_err(|e| file_error("素材路径", &e))?;
        if is_reparse(&metadata) {
            return Err("素材路径包含目录联接或符号链接，已跳过。".into());
        }
    }
    fs::symlink_metadata(path).map_err(|e| file_error("素材文件", &e))
}

#[derive(Default)]
struct CacheIndex {
    paths: HashMap<u64, HashSet<PathBuf>>,
    problem: Option<String>,
}

impl CacheIndex {
    fn insert(&mut self, path: PathBuf, metadata: &fs::Metadata, sizes: &HashSet<u64>) {
        let key = metadata.len();
        if metadata.is_file() && !is_reparse(metadata) && sizes.contains(&key) {
            self.paths.entry(key).or_default().insert(path);
        }
    }
}

fn cache_index(
    root: &Path,
    mappings: &[Connection],
    sizes: &HashSet<u64>,
    check: &dyn Fn() -> Result<()>,
) -> Result<CacheIndex> {
    let mut index = CacheIndex::default();
    for db in mappings {
        check()?;
        let read_mapping = || -> rusqlite::Result<Vec<String>> {
            db.prepare("SELECT DISTINCT file_name FROM mapping WHERE type IN (1,2)")?
                .query_map([], |r| r.get(0))?
                .collect()
        };
        match read_mapping() {
            Ok(rows) => {
                for path in rows {
                    check()?;
                    let path = PathBuf::from(path);
                    // 其他资源的过期映射很常见，不用它覆盖目标资源的具体错误。
                    if let Ok(metadata) = local_metadata(&path) {
                        index.insert(path, &metadata, sizes);
                    }
                }
            }
            Err(_) => index.problem = Some("部分素材映射格式尚未支持。".into()),
        }
    }
    for folder in ["Cache/Image", "Cache/File"] {
        check()?;
        let folder = root.join(folder);
        if !folder.try_exists().unwrap_or(true) {
            continue;
        }
        if let Err(e) = local_metadata(&folder) {
            index.problem = Some(e);
            continue;
        }
        let mut directories = vec![folder];
        while let Some(directory) = directories.pop() {
            check()?;
            // 遍历前再次检查目录，处理索引期间目录被替换为联接的情况。
            if let Err(e) = local_metadata(&directory) {
                index.problem = Some(e);
                continue;
            }
            let entries = match fs::read_dir(directory) {
                Ok(entries) => entries,
                Err(e) => {
                    index.problem = Some(file_error("账号素材缓存目录", &e));
                    continue;
                }
            };
            for entry in entries {
                check()?;
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(e) => {
                        index.problem = Some(file_error("账号素材缓存", &e));
                        continue;
                    }
                };
                let path = entry.path();
                let metadata = match fs::symlink_metadata(&path) {
                    Ok(metadata) => metadata,
                    Err(e) => {
                        index.problem = Some(file_error("账号素材缓存", &e));
                        continue;
                    }
                };
                if is_reparse(&metadata) {
                    continue;
                }
                if metadata.is_dir() {
                    directories.push(path);
                } else {
                    index.insert(path, &metadata, sizes);
                }
            }
        }
    }
    Ok(index)
}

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
    let mut mapping_problem = "未找到素材映射，当前账号缓存中也未找到大小及 MD5 一致的完整原文件。请在企业微信中下载原文件后重新读取。".to_owned();
    let mapping_dir = root.join("CacheMapping");
    let mapping_entries = local_metadata(&mapping_dir)
        .and_then(|_| fs::read_dir(&mapping_dir).map_err(|e| file_error("读取素材映射", &e)));
    match mapping_entries {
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
                if let Err(e) = local_metadata(&path) {
                    mapping_problem = e;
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
        Err(e) => mapping_problem = format!("素材映射目录不可用。{e}"),
    }
    let sizes = data
        .groups
        .iter()
        .flat_map(|g| &g.replies)
        .flat_map(|r| &r.media)
        .map(|m| m.size)
        .collect();
    let total: u64 = data
        .groups
        .iter()
        .flat_map(|g| &g.replies)
        .flat_map(|r| &r.media)
        .map(|m| m.size)
        .sum();
    if total > 512 * 1024 * 1024 {
        return Err("本次企业微信素材总量超过 512MB，暂不能直接导入。".into());
    }
    // 只有精确映射失效时才建立补查索引，本批所有素材共享，正常读取不遍历缓存。
    let mut fallback = None;
    for group in &mut data.groups {
        for reply in &mut group.replies {
            for media in &mut reply.media {
                check()?;
                media.bytes.clear();
                let mut load_one = || -> Result<Vec<u8>> {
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
                                if !candidates.contains(&path.to_path_buf()) {
                                    candidates.push(path.to_path_buf());
                                }
                            }
                            Ok(None) => {}
                            Err(_) => problem = "部分素材映射格式尚未支持。".into(),
                        }
                    }
                    for path in &candidates {
                        match read(path, media, cipher, check) {
                            Ok(bytes) => {
                                return validate_image(bytes, media.image);
                            }
                            Err(e) => {
                                check()?;
                                problem = e;
                            }
                        }
                    }
                    if fallback.is_none() {
                        fallback = Some(cache_index(root, &mappings, &sizes, check)?);
                    }
                    let index = fallback.as_ref().unwrap();
                    if let Some(paths) = index.paths.get(&media.size) {
                        let mut paths: Vec<_> = paths.iter().collect();
                        let matches_name = |p: &Path| {
                            p.file_name().is_some_and(|n| {
                                let n = n.to_string_lossy();
                                n.eq_ignore_ascii_case(&media.name)
                                    || n.to_ascii_lowercase()
                                        .contains(&media.md5.to_ascii_lowercase())
                            })
                        };
                        // 名称只影响尝试顺序，接受条件仍是原始字节的大小、MD5 和图片解码。
                        paths.sort_by_key(|p| !matches_name(p));
                        for path in paths {
                            check()?;
                            if candidates.contains(path) {
                                continue;
                            }
                            match read(path, media, cipher, check) {
                                Ok(bytes) => return validate_image(bytes, media.image),
                                Err(e) if candidates.is_empty() && matches_name(path) => {
                                    problem = e
                                }
                                Err(_) => (),
                            }
                            check()?;
                        }
                    }
                    if let Some(warning) = &index.problem {
                        problem.push_str(warning);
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

fn validate_image(bytes: Vec<u8>, image: bool) -> Result<Vec<u8>> {
    if image && crate::backup::decode_image(&bytes).is_err() {
        return Err("图片格式无效或编码尚未支持，请在企业微信中下载原图后重新读取。".into());
    }
    Ok(bytes)
}

fn read(
    path: &Path,
    media: &ReplyMedia,
    cipher: &Cipher,
    check: &dyn Fn() -> Result<()>,
) -> Result<Vec<u8>> {
    local_metadata(path)?;
    let mut input = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
        .map_err(|e| file_error("素材文件", &e))?;
    let before = input
        .metadata()
        .map_err(|e| file_error("素材文件状态", &e))?;
    if !before.is_file() || is_reparse(&before) {
        return Err("素材不是本地普通文件，已跳过。".into());
    }
    if before.len() != media.size {
        return Err("大小与快捷回复记录不一致，请重新下载原文件。".into());
    }
    let mut bytes = Vec::with_capacity(media.size as usize);
    let mut buffer = [0u8; 64 * 1024];
    loop {
        check()?;
        let n = input
            .read(&mut buffer)
            .map_err(|e| file_error("素材文件", &e))?;
        if n == 0 {
            break;
        }
        if bytes.len() as u64 + n as u64 > media.size {
            return Err("读取期间发生变化，请重新读取。".into());
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
    let after = input
        .metadata()
        .map_err(|e| file_error("复核素材文件状态", &e))?;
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

    fn material(content: &[u8], image: bool, name: &str) -> ReplyMedia {
        ReplyMedia {
            image,
            source_key: name.into(),
            name: name.into(),
            size: content.len() as u64,
            md5: Cipher::new()
                .unwrap()
                .md5(content)
                .unwrap()
                .iter()
                .map(|n| format!("{n:02x}"))
                .collect(),
            bytes: vec![],
        }
    }

    fn snapshot(media: Vec<ReplyMedia>) -> PersonalReplies {
        PersonalReplies {
            account: "123".into(),
            issues: vec![],
            groups: vec![ReplyGroup {
                id: "g".into(),
                name: "图文文件".into(),
                replies: vec![Reply {
                    id: "r".into(),
                    group_id: "g".into(),
                    title: None,
                    content_type: Some(1),
                    text: "原文\r\n\r\nhttps://example.com".into(),
                    ordinal: 1,
                    issues: vec![],
                    media,
                }],
            }],
        }
    }

    fn mapping(root: &Path) -> Connection {
        fs::create_dir_all(root.join("CacheMapping")).unwrap();
        let db = Connection::open(root.join("CacheMapping/index.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE mapping(type INTEGER,key TEXT,file_name TEXT,PRIMARY KEY(type,key));",
        )
        .unwrap();
        db
    }

    #[test]
    fn stale_mapping_recovers_original_media_and_imports_frozen_bytes() {
        use crate::{backup, model::Block, store::Store};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("account");
        let files = root.join("Cache/File/month/nested");
        let images = root.join("Cache/Image/month");
        fs::create_dir_all(&files).unwrap();
        fs::create_dir_all(&images).unwrap();
        let db = mapping(&root);
        let file_bytes = b"original attachment";
        let mut png = io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(3, 2)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let image_bytes = png.into_inner();
        fs::write(files.join("renamed.cache"), file_bytes).unwrap();
        fs::write(files.join("文件.pdf"), vec![0; file_bytes.len()]).unwrap();
        fs::write(images.join("原图.png"), vec![0; image_bytes.len()]).unwrap();
        // 文件夹和后缀不保证素材类型，原图放在 File 缓存中仍应通过原始摘要找回。
        fs::write(files.join("original.cache"), &image_bytes).unwrap();
        db.execute(
            "INSERT INTO mapping VALUES(1,'文件.pdf',?1)",
            [root.join("removed.pdf").to_str().unwrap()],
        )
        .unwrap();
        let mut data = snapshot(vec![
            material(&image_bytes, true, "原图.png"),
            material(file_bytes, false, "文件.pdf"),
        ]);
        load(&mut data, &root, &Cipher::new().unwrap(), &|| Ok(())).unwrap();
        let reply = &data.groups[0].replies[0];
        assert!(reply.issues.is_empty());
        assert_eq!(reply.media[0].bytes, image_bytes);
        assert_eq!(reply.media[1].bytes, file_bytes);
        let mut batch = crate::wecom_replies::pending("123", data).unwrap();
        backup::prepare_ids(&mut batch).unwrap();
        backup::recount(&mut batch);
        assert_eq!(batch.preview.images, 1);
        assert_eq!(batch.preview.phrases, 1);
        assert!(batch.wecom.as_ref().unwrap().partial_ids.is_empty());
        assert_eq!(batch.materials.len(), 2);
        // 预览后移走原素材，确认仍使用冻结字节，保持文本及素材顺序。
        fs::remove_file(files.join("renamed.cache")).unwrap();
        fs::remove_file(files.join("original.cache")).unwrap();
        backup::freeze_materials(&mut batch, &dir.path().join("frozen"), &|| Ok(())).unwrap();
        let mut store = Store::open(&dir.path().join("library")).unwrap();
        backup::apply_prepared(&mut store, &batch, false, false, false).unwrap();
        backup::apply_prepared(&mut store, &batch, false, false, false).unwrap();
        let library = store.library().unwrap();
        assert_eq!(library.phrases.len(), 1);
        let phrase = &library.phrases[0];
        assert_eq!(phrase.text(), "原文\r\n\r\nhttps://example.com");
        let blocks = &phrase.segments[0].blocks;
        let Block::Image { path, .. } = &blocks[1] else {
            panic!("第二块应为原图");
        };
        let saved = backup::decode_image(&fs::read(path).unwrap()).unwrap();
        let original = backup::decode_image(&image_bytes).unwrap();
        assert_eq!(saved.to_rgba8(), original.to_rgba8());
        let Block::File { path, .. } = &blocks[2] else {
            panic!("第三块应为附件");
        };
        assert_eq!(fs::read(path).unwrap(), file_bytes);
    }

    #[test]
    fn alternate_mapping_and_cache_without_mapping_require_identical_content() {
        let dir = tempfile::tempdir().unwrap();
        let db = mapping(dir.path());
        let original = dir.path().join("external-original");
        fs::write(&original, b"original").unwrap();
        db.execute(
            "INSERT INTO mapping VALUES(1,'different-resource-key',?1)",
            [original.to_str().unwrap()],
        )
        .unwrap();
        let cipher = Cipher::new().unwrap();
        let mut data = snapshot(vec![material(b"original", false, "attachment")]);
        load(&mut data, dir.path(), &cipher, &|| Ok(())).unwrap();
        assert_eq!(data.groups[0].replies[0].media[0].bytes, b"original");
        let no_mapping = tempfile::tempdir().unwrap();
        let cache = no_mapping.path().join("Cache/File/Temp");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("attachment"), b"modified").unwrap();
        load(&mut data, no_mapping.path(), &cipher, &|| Ok(())).unwrap();
        assert!(data.groups[0].replies[0].media[0].bytes.is_empty());
        data.groups[0].replies[0].issues.clear();
        fs::write(cache.join("unrelated-name"), b"original").unwrap();
        load(&mut data, no_mapping.path(), &cipher, &|| Ok(())).unwrap();
        assert_eq!(data.groups[0].replies[0].media[0].bytes, b"original");
        assert!(data.groups[0].replies[0].issues.is_empty());
    }

    #[test]
    fn fallback_stays_in_account_skips_junctions_and_propagates_cancellation() {
        use std::os::windows::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("account");
        let cache = root.join("Cache").join("File");
        let other = dir.path().join("other-account");
        fs::create_dir_all(&cache).unwrap();
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("attachment"), b"original").unwrap();
        let junction = cache.join("outside");
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&junction)
            .arg(&other)
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let mut data = snapshot(vec![material(b"original", false, "attachment")]);
        load(&mut data, &root, &Cipher::new().unwrap(), &|| Ok(())).unwrap();
        assert!(data.groups[0].replies[0].media[0].bytes.is_empty());
        assert!(local_metadata(&junction.join("attachment"))
            .unwrap_err()
            .contains("联接"));
        // 只移除本测试创建的联接，不递归操作联接目标。
        assert!(junction.starts_with(dir.path()));
        fs::remove_dir(&junction).unwrap();
        assert_eq!(fs::read(other.join("attachment")).unwrap(), b"original");
        let calls = std::cell::Cell::new(0);
        let error = cache_index(&root, &[], &HashSet::new(), &|| {
            calls.set(calls.get() + 1);
            if calls.get() >= 3 {
                Err("操作已取消。".into())
            } else {
                Ok(())
            }
        })
        .err()
        .unwrap();
        assert!(error.contains("取消"));
    }

    #[test]
    fn file_errors_keep_windows_codes_and_distinguish_invalid_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source");
        let cipher = Cipher::new().unwrap();
        let media = material(b"original", false, "source");
        assert!(read(&path, &media, &cipher, &|| Ok(()))
            .unwrap_err()
            .contains("不存在"));
        fs::write(&path, b"short").unwrap();
        assert!(read(&path, &media, &cipher, &|| Ok(()))
            .unwrap_err()
            .contains("大小"));
        fs::write(&path, b"modified").unwrap();
        assert!(read(&path, &media, &cipher, &|| Ok(()))
            .unwrap_err()
            .contains("内容校验失败"));
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let error = read(&path, &media, &cipher, &|| Ok(())).unwrap_err();
        assert!(error.contains("Windows 错误码 32"));
        drop(lock);
        let denied = file_error("素材文件", &io::Error::from_raw_os_error(5));
        assert!(denied.contains("无权读取") && denied.contains("Windows 错误码 5"));
        assert!(local_metadata(Path::new(r"\\server\share\file"))
            .unwrap_err()
            .contains("本地磁盘"));
    }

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
            .contains("未找到素材映射"));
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
