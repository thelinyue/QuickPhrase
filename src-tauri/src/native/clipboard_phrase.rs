use super::*;
use base64::{display::Base64Display, engine::general_purpose::STANDARD};
use std::{fmt::Write, fs, io::Read, path::PathBuf};
use tempfile::TempDir;

const STAGING_PREFIX: &str = "phrase-copy-";

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn push_text(html: &mut String, text: &str) {
    html.push_str(
        &escape_html(text)
            .replace("\r\n", "\n")
            .replace('\n', "<br>"),
    );
}

fn push_image(html: &mut String, bytes: &[u8], format: image::ImageFormat) {
    // 部分接收端只提取 alt 文字，不能把图片文件名混入用户正文。
    let _ = write!(
        html,
        "<img alt=\"\" src=\"data:{};base64,{}\">",
        format.to_mime_type(),
        Base64Display::new(bytes, &STANDARD)
    );
}

fn html_format(html: &str) -> Result<(u32, Vec<u8>)> {
    let format = unsafe { RegisterClipboardFormatW(windows::core::w!("HTML Format")) };
    if format == 0 {
        return Err("无法注册图文剪贴板格式。".into());
    }
    Ok((format, clipboard_html(html)))
}

fn clipboard_html(fragment: &str) -> Vec<u8> {
    const HEAD: &str = "<html><body><!--StartFragment-->";
    const TAIL: &str = "<!--EndFragment--></body></html>";
    let header = |html: usize, end: usize, start_fragment: usize, end_fragment: usize| {
        format!(
            "Version:1.0\r\nStartHTML:{html:010}\r\nEndHTML:{end:010}\r\nStartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n"
        )
    };
    let start = header(0, 0, 0, 0).len();
    let start_fragment = start + HEAD.len();
    let end_fragment = start_fragment + fragment.len();
    let end = end_fragment + TAIL.len();
    let mut result = header(start, end, start_fragment, end_fragment);
    result.push_str(HEAD);
    result.push_str(fragment);
    result.push_str(TAIL);
    result.push('\0');
    result.into_bytes()
}

/// CF_HDROP 由接收程序稍后读取。缓存路径名与原名不一致时，物化一份原名副本；
/// 同名素材放在不同子目录，发送缓存及用户原件无需改名。
fn named_file(
    source: &Path,
    name: &str,
    staging: &mut Option<TempDir>,
    temp_root: &Path,
    index: usize,
) -> Result<PathBuf> {
    if source.file_name().is_some_and(|old| old == name) {
        return Ok(source.to_owned());
    }
    let folder = staging_root(staging, temp_root)?.join(index.to_string());
    fs::create_dir(&folder).map_err(|_| "无法创建剪贴板素材目录。")?;
    let target = folder.join(name);
    fs::copy(source, &target).map_err(|_| "无法准备剪贴板素材，请检查可用空间和文件权限。")?;
    Ok(target)
}

fn staging_root<'a>(staging: &'a mut Option<TempDir>, temp_root: &Path) -> Result<&'a Path> {
    let staging = match staging {
        Some(dir) => dir,
        slot @ None => {
            fs::create_dir_all(temp_root).map_err(|_| "无法创建剪贴板素材目录。")?;
            slot.insert(
                tempfile::Builder::new()
                    .prefix(STAGING_PREFIX)
                    .tempdir_in(temp_root)
                    .map_err(|_| "无法创建剪贴板素材目录。")?,
            )
        }
    };
    Ok(staging.path())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RichFormat {
    WeCom,
    DingTalk,
}

pub(super) struct LocalImage {
    path: String,
    width: u32,
    height: u32,
}

/// 两端都会延后读取图片。只向编辑器交付本次预检过的本地副本，避免缓存回收影响异步读取。
pub(super) fn local_image(
    path: &str,
    staging: &mut Option<TempDir>,
    temp_root: &Path,
    index: usize,
    remaining: &mut usize,
) -> Result<LocalImage> {
    let bytes = WindowsDriver::read_image(path)?;
    let decoded = crate::backup::decode_image(&bytes)?;
    WindowsDriver::reserve_image(&decoded, remaining)?;
    // 钉钉提交时会合并同名图片，即使位于不同目录。每份不同素材使用独立文件名。
    let format = image::guess_format(&bytes).map_err(|_| "无法识别话术图片的格式。")?;
    let extension = if format == image::ImageFormat::Jpeg {
        "jpg"
    } else {
        "png"
    };
    let file = staging_root(staging, temp_root)?.join(format!("image-{index}.{extension}"));
    if matches!(format, image::ImageFormat::Png | image::ImageFormat::Jpeg) {
        fs::write(&file, bytes).map_err(|_| "无法准备图文中的图片，请检查磁盘空间。")?;
    } else {
        decoded
            .save(&file)
            .map_err(|_| "无法转换图文中的图片，请检查图片及磁盘空间。")?;
    }
    Ok(LocalImage {
        path: crate::model::external_path(&file),
        width: decoded.width(),
        height: decoded.height(),
    })
}

/// 钉钉接收 HTML 时草稿可见图片，但提交后只剩文字。使用本地草稿的 markdown 结构，
/// 仅传本地图片和尺寸；企微用带本地 URI 的 CF_HTML。两者均不混入会优先被读取的文件列表。
pub(super) fn rich_formats(
    kind: RichFormat,
    blocks: &[Block],
    images: &HashMap<String, LocalImage>,
) -> Result<Formats> {
    use serde_json::json;
    let mut html = String::new();
    let mut items = Vec::new();
    let mut plain = String::new();
    let mut after_image = false;
    for block in blocks {
        match block {
            Block::Text { text } if text.is_empty() => continue,
            Block::Text { text } => {
                let text = text.replace("\r\n", "\n");
                plain.push_str(&text);
                match kind {
                    RichFormat::WeCom => push_text(&mut html, &text),
                    RichFormat::DingTalk => {
                        if after_image && !text.starts_with('\n') {
                            items.push(json!({"type":"newLine"}));
                        }
                        for (index, line) in text.split('\n').enumerate() {
                            if index > 0 {
                                items.push(json!({"type":"newLine"}));
                            }
                            if !line.is_empty() {
                                items.push(json!({"type":"text", "data":{"text":line}}));
                            }
                        }
                    }
                }
                after_image = false;
            }
            Block::Image { path, .. } => {
                let image = images.get(path).ok_or("图文中的图片尚未准备好。")?;
                WindowsDriver::readable_file(&image.path)?;
                match kind {
                    RichFormat::WeCom => {
                        let uri = tauri::Url::from_file_path(&image.path)
                            .map_err(|_| "无法定位图文中的图片。")?;
                        let _ = write!(html, "<img src=\"{}\" />", escape_html(uri.as_str()));
                    }
                    RichFormat::DingTalk => {
                        if items.last().is_some_and(|item| item["type"] != "newLine") {
                            items.push(json!({"type":"newLine"}));
                        }
                        let filename = Path::new(&image.path)
                            .file_name()
                            .and_then(|s| s.to_str())
                            .ok_or("图片路径无效。")?;
                        items.push(
                            json!({"type":"image", "data":{"path":image.path, "filename":filename},
                            "style":{"mode":1, "height":image.height, "width":image.width}}),
                        );
                    }
                }
                after_image = true;
            }
            Block::File { .. } => return Err("图文不能包含附件列表。".into()),
        }
    }
    let rich = match kind {
        RichFormat::WeCom => html_format(&html)?,
        RichFormat::DingTalk => {
            let format = unsafe { RegisterClipboardFormatW(windows::core::w!("json")) };
            if format == 0 {
                return Err("无法注册钉钉图文格式。".into());
            }
            let value =
                json!({"contents":[{"type":"markdown", "text":{"version":"2.0", "items":items}}]});
            let mut bytes = value.to_string().into_bytes();
            bytes.push(0);
            (format, bytes)
        }
    };
    let mut formats = vec![rich];
    if !plain.is_empty() {
        formats.push((13, text_bytes(&plain)));
        formats.push((delivery_format(), vec![1]));
    }
    Ok(formats)
}

pub(super) fn attachment(
    path: &str,
    name: &str,
    staging: &mut Option<TempDir>,
    temp_root: &Path,
    index: usize,
) -> Result<String> {
    WindowsDriver::readable_file(path)?;
    let name = crate::team::safe_filename(name);
    let file = named_file(Path::new(path), &name, staging, temp_root, index)?;
    Ok(crate::model::external_path(&file))
}

fn clean_old_copies(root: &Path, keep: Option<&Path>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    // 只在剪贴板已成功替换后清理本应用的旧副本，给已开始的文件粘贴留出读取时间。
    for entry in entries.flatten() {
        let path = entry.path();
        if keep == Some(path.as_path())
            || !entry
                .file_name()
                .to_string_lossy()
                .starts_with(STAGING_PREFIX)
            || !entry.file_type().is_ok_and(|ty| ty.is_dir())
        {
            continue;
        }
        let age = entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
            .and_then(|time| time.elapsed().ok());
        if age.is_some_and(|age| age > Duration::from_secs(86_400)) {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// 原名副本随准备失败自动移除。写入成功后即使按键未提交，也要留给系统剪贴板。
pub(super) struct PreparedPhrase {
    pub(super) formats: Formats,
    pub(super) staging: Option<TempDir>,
}

pub(super) fn keep_files(staging: Option<TempDir>) {
    if let Some(staging) = staging {
        let path = staging.keep();
        if let Some(root) = path.parent() {
            clean_old_copies(root, Some(&path));
        }
    }
}

fn is_image_extension(name: &str, path: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .or_else(|| Path::new(path).extension())
        .and_then(|ext| ext.to_str())
        .unwrap_or("");
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif"
    )
}

/// 附件块指向常见静态图片扩展名且文件头可识别为图片时，企微与钉钉 9 插入模式按图文/位图处理。
pub(super) fn is_insertable_image_file(path: &str, name: &str) -> bool {
    if !is_image_extension(name, path) {
        return false;
    }
    let Ok(file) = WindowsDriver::readable_file(path) else {
        return false;
    };
    let mut head = Vec::with_capacity(64);
    if file.take(64).read_to_end(&mut head).is_err() {
        return false;
    }
    image::guess_format(&head).is_ok()
}

/// 企微插入含非图片附件且同时包含其他内容（文字、图片或图片附件）时，需分组粘贴以避免丢失正文。
pub(super) fn needs_grouped_wecom_insert(segments: &[Segment]) -> bool {
    let mut has_non_image_file = false;
    let mut has_other_content = false;
    for block in segments.iter().flat_map(|segment| &segment.blocks) {
        match block {
            Block::Text { text } if !text.is_empty() => has_other_content = true,
            Block::Image { .. } => has_other_content = true,
            Block::File { path, name } => {
                if is_insertable_image_file(path, name) {
                    has_other_content = true;
                } else {
                    has_non_image_file = true;
                }
            }
            Block::Text { .. } => {}
        }
    }
    has_non_image_file && has_other_content
}

/// 企微与钉钉 9 的「添加到输入区」在不包含非图片附件时沿用各自原生图文/位图格式，
/// 并把可解码的图片附件一并提升为图文/位图，排除 CF_HDROP，避免只贴图片丢文字或弹出文件确认框。
pub(super) fn prepare_insert_formats(
    segments: &[Segment],
    rich: Option<RichFormat>,
    temp_root: &Path,
    cancelled: &AtomicBool,
    progress: Option<&crate::delivery_feedback::Progress>,
    mut check: impl FnMut() -> Result<()>,
) -> Result<PreparedPhrase> {
    let Some(kind) = rich else {
        return prepare_formats(segments, temp_root, cancelled, progress, check);
    };
    let mut images = 0usize;
    let mut has_non_image_files = false;
    let mut has_text = false;
    for block in segments.iter().flat_map(|segment| &segment.blocks) {
        match block {
            Block::Text { text } if !text.is_empty() => has_text = true,
            Block::Image { .. } => images += 1,
            Block::File { path, name } => {
                if is_insertable_image_file(path, name) {
                    images += 1;
                } else {
                    has_non_image_files = true;
                }
            }
            Block::Text { .. } => {}
        }
    }
    if has_non_image_files || images == 0 {
        return prepare_formats(segments, temp_root, cancelled, progress, check);
    }
    let mut remaining = IMAGE_BUDGET;
    if images == 1 && !has_text {
        check()?;
        if let Some(progress) = progress {
            progress.stage(Phase::Image, 1, 1);
        }
        let path = segments
            .iter()
            .flat_map(|segment| &segment.blocks)
            .find_map(|block| match block {
                Block::Image { path, .. } => Some(path.as_str()),
                Block::File { path, name } if is_insertable_image_file(path, name) => {
                    Some(path.as_str())
                }
                _ => None,
            })
            .ok_or("图片尚未准备好。")?;
        let formats = WindowsDriver::image_formats(path, &mut remaining, cancelled)?;
        check()?;
        return Ok(PreparedPhrase {
            formats,
            staging: None,
        });
    }
    let mut merged = Vec::new();
    let mut staging = None;
    let mut local_images = HashMap::new();
    let mut image_index = 0;
    for (segment_index, segment) in segments.iter().enumerate() {
        if segment_index > 0 {
            merged.push(Block::Text { text: "\n".into() });
        }
        for block in &segment.blocks {
            check()?;
            match block {
                Block::Text { text } => {
                    if text.contains('\0') {
                        return Err("话术含无法粘贴的空字符。".into());
                    }
                    if !text.is_empty() {
                        merged.push(Block::Text { text: text.clone() });
                    }
                }
                Block::Image { path, name } | Block::File { path, name } => {
                    image_index += 1;
                    if let Some(progress) = progress {
                        progress.stage(Phase::Image, image_index, images);
                    }
                    if !local_images.contains_key(path) {
                        let prepared = local_image(
                            path,
                            &mut staging,
                            temp_root,
                            image_index,
                            &mut remaining,
                        )?;
                        local_images.insert(path.clone(), prepared);
                    }
                    merged.push(Block::Image {
                        path: path.clone(),
                        name: name.clone(),
                    });
                }
            }
        }
    }
    check()?;
    let formats = rich_formats(kind, &merged, &local_images)?;
    Ok(PreparedPhrase { formats, staging })
}

pub(super) fn prepare_formats(
    segments: &[Segment],
    temp_root: &Path,
    cancelled: &AtomicBool,
    progress: Option<&crate::delivery_feedback::Progress>,
    mut check: impl FnMut() -> Result<()>,
) -> Result<PreparedPhrase> {
    let mut formats = Formats::new();
    let mut files = Vec::new();
    let mut staging = None;
    let blocks = segments.iter().flat_map(|segment| &segment.blocks);
    let images = blocks
        .clone()
        .filter(|block| matches!(block, Block::Image { .. }))
        .count();
    let attachments = blocks
        .clone()
        .any(|block| matches!(block, Block::File { .. }));
    let has_text = blocks
        .clone()
        .any(|block| matches!(block, Block::Text { text } if !text.is_empty()));
    let single_image = images == 1 && !attachments && !has_text;
    let mut html = String::new();
    let mut remaining = IMAGE_BUDGET;
    let mut image_index = 0;
    let mut plain_segments = Vec::with_capacity(segments.len());

    for segment in segments {
        let mut text_segment = String::new();
        if images > 0 {
            html.push_str("<div style=\"white-space:pre-wrap\">");
        }
        for block in &segment.blocks {
            check()?;
            match block {
                Block::Text { text } => {
                    if text.contains('\0') {
                        return Err("话术含无法复制的空字符。".into());
                    }
                    text_segment.push_str(text);
                    if images > 0 {
                        push_text(&mut html, text);
                    }
                }
                Block::Image { path, name } => {
                    image_index += 1;
                    if let Some(progress) = progress {
                        progress.stage(Phase::Image, image_index, images);
                    }
                    let mut bytes = Vec::new();
                    WindowsDriver::readable_file(path)?
                        .take(remaining as u64 + 1)
                        .read_to_end(&mut bytes)
                        .map_err(|_| "无法读取图片。")?;
                    remaining = remaining
                        .checked_sub(bytes.len())
                        .ok_or("剪贴板图片超过 128 MiB，请压缩后再复制。")?;
                    let format =
                        image::guess_format(&bytes).map_err(|_| "无法识别话术图片的格式。")?;
                    // 图片头有效也可能缺少像素数据。整条话术可读后才允许改写剪贴板。
                    let decoded = crate::backup::decode_image(&bytes)?;
                    if single_image {
                        let mut bitmap_budget = IMAGE_BUDGET;
                        formats.extend(WindowsDriver::bitmap_formats(
                            decoded,
                            &mut bitmap_budget,
                            cancelled,
                        )?);
                    }
                    let name = crate::team::safe_filename(name);
                    let ext = Path::new(&name)
                        .extension()
                        .and_then(|ext| ext.to_str())
                        .unwrap_or("");
                    let name = if format
                        .extensions_str()
                        .iter()
                        .any(|value| value.eq_ignore_ascii_case(ext))
                    {
                        name
                    } else {
                        let stem = Path::new(&name)
                            .file_stem()
                            .and_then(|stem| stem.to_str())
                            .unwrap_or("图片");
                        format!(
                            "{stem}.{}",
                            format.extensions_str().first().unwrap_or(&"png")
                        )
                    };
                    push_image(&mut html, &bytes, format);
                    check()?;
                    let file =
                        named_file(Path::new(path), &name, &mut staging, temp_root, files.len())?;
                    files.push(crate::model::external_path(&file));
                }
                Block::File { path, name } => {
                    files.push(attachment(
                        path,
                        name,
                        &mut staging,
                        temp_root,
                        files.len(),
                    )?);
                }
            }
        }
        if images > 0 {
            if segment.blocks.is_empty() {
                html.push_str("<br>");
            }
            html.push_str("</div>");
        }
        plain_segments.push(text_segment);
    }
    if images > 0 {
        formats.push(html_format(&html)?);
    }
    if !files.is_empty() {
        formats.push((
            15,
            file_bytes(&files).map_err(|_| "话术素材已失效，请检查后重新复制。")?,
        ));
    }
    if has_text {
        formats.push((13, text_bytes(&plain_segments.join("\n"))));
    }
    if formats.is_empty() {
        return Err("这条话术没有可复制的内容。".into());
    }
    Ok(PreparedPhrase { formats, staging })
}

pub(crate) fn copy_phrase(
    owner: i64,
    segments: &[Segment],
    temp_root: &Path,
    cancelled: &AtomicBool,
    mut check: impl FnMut() -> Result<()>,
    validate_phrase: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let phrase = prepare_formats(segments, temp_root, cancelled, None, &mut check)?;
    // 打开剪贴板之前完成全部格式与内存准备；等待系统锁时继续核对用户是否另行复制。
    let payload = ClipboardPayload::new(&phrase.formats)?;
    let lock = ClipboardLock::open_for_delivery(hwnd(owner), &mut check, || {})?;
    validate_phrase()?;
    check()?;
    payload.publish(&lock)?;
    drop(lock);
    if phrase.staging.is_none() {
        clean_old_copies(temp_root, None);
    }
    keep_files(phrase.staging);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clipboard_html_offsets_count_utf8_bytes() {
        let fragment = format!("<div>{}</div>", escape_html("中文 <&>\""));
        let bytes = clipboard_html(&fragment);
        let text = std::str::from_utf8(&bytes).unwrap();
        let offset = |key| {
            text.lines()
                .find_map(|line| line.strip_prefix(key))
                .unwrap()
                .parse::<usize>()
                .unwrap()
        };
        assert_eq!(
            &text[offset("StartFragment:")..offset("EndFragment:")],
            "<div>中文 &lt;&amp;&gt;&quot;</div>"
        );
        assert!(text[offset("StartHTML:")..offset("EndHTML:")].ends_with("</body></html>"));
        assert_eq!(bytes[offset("EndHTML:")], 0);
    }

    #[test]
    fn chat_formats_keep_local_images_text_and_blank_lines_in_one_payload() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.png");
        image::RgbaImage::new(3, 2).save(&source).unwrap();
        let mut staging = None;
        let mut budget = IMAGE_BUDGET;
        let prepared = local_image(
            source.to_str().unwrap(),
            &mut staging,
            &dir.path().join("中文 图片"),
            0,
            &mut budget,
        )
        .unwrap();
        assert_ne!(Path::new(&prepared.path), source);
        image::RgbaImage::new(4, 3).save(&source).unwrap();
        let second = local_image(
            source.to_str().unwrap(),
            &mut staging,
            &dir.path().join("中文 图片"),
            1,
            &mut budget,
        )
        .unwrap();
        let images = HashMap::from([("a".into(), prepared), ("b".into(), second)]);
        let picture = Block::Image {
            path: "a".into(),
            name: "原图.png".into(),
        };
        let blocks = [
            Block::Text {
                text: "之前<&\r\n\r\n".into(),
            },
            picture,
            Block::Image {
                path: "b".into(),
                name: "原图.png".into(),
            },
            Block::Text {
                text: "\n之后".into(),
            },
        ];
        let html = rich_formats(RichFormat::WeCom, &blocks, &images).unwrap();
        assert!(!html.iter().any(|(format, _)| *format == 15));
        let fragment = std::str::from_utf8(&html[0].1).unwrap();
        assert!(fragment.contains("之前&lt;&amp;<br><br><img"));
        assert_eq!(fragment.matches("file:///").count(), 2);
        assert!(fragment.contains("%20"));
        assert!(fragment.contains("<br>之后"));
        let json = rich_formats(RichFormat::DingTalk, &blocks, &images).unwrap();
        assert_eq!(html[1..], json[1..]);
        let data = &json[0].1;
        assert_eq!(data.last(), Some(&0));
        let draft: serde_json::Value = serde_json::from_slice(&data[..data.len() - 1]).unwrap();
        let items = draft["contents"][0]["text"]["items"].as_array().unwrap();
        let kinds: Vec<_> = items.iter().map(|i| i["type"].as_str().unwrap()).collect();
        assert_eq!(
            kinds,
            ["text", "newLine", "newLine", "image", "newLine", "image", "newLine", "text"]
        );
        assert_eq!(items[3]["style"]["width"], 3);
        assert_eq!(items[3]["data"]["path"], images["a"].path);
        assert_eq!(items[5]["data"]["path"], images["b"].path);
        assert_ne!(items[3]["data"]["filename"], items[5]["data"]["filename"]);
        drop(staging);
        assert!(rich_formats(RichFormat::DingTalk, &blocks, &images).is_err());
    }

    #[test]
    fn mixed_phrase_prepares_text_images_and_actual_attachments_together() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("cache.png");
        image::RgbaImage::new(2, 2).save(&image_path).unwrap();
        let file = dir.path().join("cache.txt");
        fs::write(&file, "资料正文").unwrap();
        let segments = [
            Segment {
                blocks: vec![
                    Block::Text {
                        text: "之前\n第二行".into(),
                    },
                    Block::Image {
                        path: crate::model::external_path(&image_path),
                        name: "图一.png".into(),
                    },
                    Block::File {
                        path: crate::model::external_path(&file),
                        name: "资料.txt".into(),
                    },
                    Block::Image {
                        path: crate::model::external_path(&image_path),
                        name: "图二.jpg".into(),
                    },
                ],
            },
            Segment {
                blocks: vec![Block::Text {
                    text: "之后".into(),
                }],
            },
        ];
        let cancelled = AtomicBool::new(false);
        let PreparedPhrase { formats, staging } =
            prepare_formats(&segments, dir.path(), &cancelled, None, || Ok(())).unwrap();
        let root = staging.unwrap();
        let paths =
            [("0", "图一.png"), ("1", "资料.txt"), ("2", "图二.png")].map(|(folder, file)| {
                crate::model::external_path(&root.path().join(folder).join(file))
            });
        assert_eq!(formats[1], (15, file_bytes(&paths).unwrap()));
        assert_eq!(formats[2], (13, text_bytes("之前\n第二行\n之后")));
        let html = std::str::from_utf8(&formats[0].1).unwrap();
        assert!(html.find("之前<br>第二行").unwrap() < html.find("<img").unwrap());
        assert!(html.rfind("<img").unwrap() < html.find("之后").unwrap());
        assert!(!html.contains("图一.png"));
        assert!(!html.contains("资料.txt"));
        assert_eq!(html.matches("data:image/png;base64,").count(), 2);
        assert_eq!(fs::read_to_string(&paths[1]).unwrap(), "资料正文");
    }

    #[test]
    fn single_image_has_a_native_bitmap_and_missing_attachment_rejects_the_whole_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("图.png");
        image::RgbaImage::new(2, 2).save(&path).unwrap();
        let mut segments = [Segment {
            blocks: vec![Block::Image {
                path: crate::model::external_path(&path),
                name: "图.png".into(),
            }],
        }];
        let cancelled = AtomicBool::new(false);
        let PreparedPhrase { formats, staging } =
            prepare_formats(&segments, dir.path(), &cancelled, None, || Ok(())).unwrap();
        assert_eq!(formats[0].0, 17); // CF_DIBV5
        assert_eq!(formats[1].0, 8); // CF_DIB
        assert!(staging.is_none());
        segments[0].blocks.push(Block::File {
            path: crate::model::external_path(&dir.path().join("失效.txt")),
            name: "失效.txt".into(),
        });
        assert!(prepare_formats(&segments, dir.path(), &cancelled, None, || Ok(())).is_err());
    }

    #[test]
    fn chat_insert_excludes_hdrop_for_rich_and_single_image_but_keeps_it_for_attachments() {
        let dir = tempfile::tempdir().unwrap();
        let img1 = dir.path().join("img1.png");
        let img2 = dir.path().join("img2.png");
        let file = dir.path().join("doc.txt");
        image::RgbaImage::new(3, 2).save(&img1).unwrap();
        image::RgbaImage::new(4, 3).save(&img2).unwrap();
        fs::write(&file, "附件内容").unwrap();
        let cancelled = AtomicBool::new(false);

        // 多段图文（无附件）：企微与钉钉均不含 CF_HDROP，保留段间换行与本地图片。
        let mixed = [
            Segment {
                blocks: vec![
                    Block::Text {
                        text: "第一段文字".into(),
                    },
                    Block::Image {
                        path: crate::model::external_path(&img1),
                        name: "一.png".into(),
                    },
                ],
            },
            Segment {
                blocks: vec![
                    Block::Text {
                        text: "第二段文字".into(),
                    },
                    Block::Image {
                        path: crate::model::external_path(&img2),
                        name: "二.png".into(),
                    },
                ],
            },
        ];
        let wecom = prepare_insert_formats(
            &mixed,
            Some(RichFormat::WeCom),
            dir.path(),
            &cancelled,
            None,
            || Ok(()),
        )
        .unwrap();
        assert!(!wecom.formats.iter().any(|(f, _)| *f == 15));
        assert!(wecom.formats.iter().any(|(f, _)| *f == 13));
        let html = std::str::from_utf8(&wecom.formats[0].1).unwrap();
        assert!(html.contains("第一段文字<img"));
        assert!(html.contains("<br>第二段文字<img"));
        assert_eq!(html.matches("file:///").count(), 2);

        let ding = prepare_insert_formats(
            &mixed,
            Some(RichFormat::DingTalk),
            dir.path(),
            &cancelled,
            None,
            || Ok(()),
        )
        .unwrap();
        assert!(!ding.formats.iter().any(|(f, _)| *f == 15));
        let data = &ding.formats[0].1;
        let draft: serde_json::Value = serde_json::from_slice(&data[..data.len() - 1]).unwrap();
        let items = draft["contents"][0]["text"]["items"].as_array().unwrap();
        assert!(items.iter().any(|i| i["data"]["text"] == "第一段文字"));
        assert!(items.iter().any(|i| i["data"]["text"] == "第二段文字"));
        assert_eq!(items.iter().filter(|i| i["type"] == "image").count(), 2);

        // 单张纯图片：企微与钉钉均只写位图，不含 CF_HDROP。
        let single = [Segment {
            blocks: vec![Block::Image {
                path: crate::model::external_path(&img1),
                name: "一.png".into(),
            }],
        }];
        for kind in [RichFormat::WeCom, RichFormat::DingTalk] {
            let prepared = prepare_insert_formats(
                &single,
                Some(kind),
                dir.path(),
                &cancelled,
                None,
                || Ok(()),
            )
            .unwrap();
            assert_eq!(
                prepared.formats.iter().map(|(f, _)| *f).collect::<Vec<_>>(),
                [17, 8]
            );
            assert!(prepared.staging.is_none());
        }

        // 含附件：沿用通用格式，保留 CF_HDROP。
        let with_file = [Segment {
            blocks: vec![
                Block::Text {
                    text: "带附件".into(),
                },
                Block::Image {
                    path: crate::model::external_path(&img1),
                    name: "一.png".into(),
                },
                Block::File {
                    path: crate::model::external_path(&file),
                    name: "doc.txt".into(),
                },
            ],
        }];
        let attached = prepare_insert_formats(
            &with_file,
            Some(RichFormat::WeCom),
            dir.path(),
            &cancelled,
            None,
            || Ok(()),
        )
        .unwrap();
        assert!(attached.formats.iter().any(|(f, _)| *f == 15));
    }

    #[test]
    fn chat_insert_promotes_image_attachments_to_rich_and_bitmap_without_hdrop() {
        let dir = tempfile::tempdir().unwrap();
        let img = dir.path().join("photo.png");
        let file = dir.path().join("doc.txt");
        image::RgbaImage::new(3, 2).save(&img).unwrap();
        fs::write(&file, "普通文档").unwrap();
        let img_path = crate::model::external_path(&img);
        let file_path = crate::model::external_path(&file);
        let cancelled = AtomicBool::new(false);

        // 1段/文+图片附件：企微和钉钉 9 均转为图文格式，排除 CF_HDROP（15）。
        let text_and_img_file = [Segment {
            blocks: vec![
                Block::Text {
                    text: "日志说明".into(),
                },
                Block::File {
                    path: img_path.clone(),
                    name: "截图.png".into(),
                },
            ],
        }];
        assert!(!needs_grouped_wecom_insert(&text_and_img_file));
        let wecom = prepare_insert_formats(
            &text_and_img_file,
            Some(RichFormat::WeCom),
            dir.path(),
            &cancelled,
            None,
            || Ok(()),
        )
        .unwrap();
        assert!(!wecom.formats.iter().any(|(f, _)| *f == 15));
        let html = std::str::from_utf8(&wecom.formats[0].1).unwrap();
        assert!(html.contains("日志说明<img"));
        assert_eq!(html.matches("file:///").count(), 1);

        let ding = prepare_insert_formats(
            &text_and_img_file,
            Some(RichFormat::DingTalk),
            dir.path(),
            &cancelled,
            None,
            || Ok(()),
        )
        .unwrap();
        assert!(!ding.formats.iter().any(|(f, _)| *f == 15));
        let data = &ding.formats[0].1;
        let draft: serde_json::Value = serde_json::from_slice(&data[..data.len() - 1]).unwrap();
        let items = draft["contents"][0]["text"]["items"].as_array().unwrap();
        assert!(items.iter().any(|i| i["data"]["text"] == "日志说明"));
        assert_eq!(items.iter().filter(|i| i["type"] == "image").count(), 1);

        // 纯单张图片附件：转为位图格式 [17, 8]，不含 CF_HDROP。
        let single_img_file = [Segment {
            blocks: vec![Block::File {
                path: img_path.clone(),
                name: "单图.png".into(),
            }],
        }];
        for kind in [RichFormat::WeCom, RichFormat::DingTalk] {
            let prepared = prepare_insert_formats(
                &single_img_file,
                Some(kind),
                dir.path(),
                &cancelled,
                None,
                || Ok(()),
            )
            .unwrap();
            assert_eq!(
                prepared.formats.iter().map(|(f, _)| *f).collect::<Vec<_>>(),
                [17, 8]
            );
            assert!(prepared.staging.is_none());
        }

        // 文+非图片附件：保留 CF_HDROP 供通用/分组路径使用，且触发企微分组插入判定。
        let text_and_doc = [Segment {
            blocks: vec![
                Block::Text {
                    text: "请查收".into(),
                },
                Block::File {
                    path: file_path.clone(),
                    name: "doc.txt".into(),
                },
            ],
        }];
        assert!(needs_grouped_wecom_insert(&text_and_doc));
        let doc_only = [Segment {
            blocks: vec![Block::File {
                path: file_path,
                name: "doc.txt".into(),
            }],
        }];
        assert!(!needs_grouped_wecom_insert(&doc_only));
        let prepared_doc = prepare_insert_formats(
            &text_and_doc,
            Some(RichFormat::WeCom),
            dir.path(),
            &cancelled,
            None,
            || Ok(()),
        )
        .unwrap();
        assert!(prepared_doc.formats.iter().any(|(f, _)| *f == 15));
    }
}
