use serde::{Deserialize, Serialize};

pub type Result<T> = std::result::Result<T, String>;
pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Rust 的规范路径可能带有扩展前缀，Shell 图标与目标剪贴板消费者通常需要普通盘符或 UNC 路径。
pub fn external_path(path: &std::path::Path) -> String {
    let text = path.to_string_lossy();
    if let Some(unc) = text.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{unc}")
    } else {
        text.strip_prefix("\\\\?\\").unwrap_or(&text).to_owned()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub parent_id: Option<String>,
    pub position: i64,
    /// 标签背景色属于单个分类，空字符串使用默认配色；兼容没有此字段的旧备份。
    #[serde(default)]
    pub background: String,
}

/// 分段内使用有序内容块。文字、图片与文件共享同一顺序，避免附件被统一挪到末尾。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Block {
    Text { text: String },
    Image { path: String, name: String },
    File { path: String, name: String },
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Segment {
    pub blocks: Vec<Block>,
}

/// 回执使用原话术的段号。先核对索引，再解析素材，避免未选中的失效附件阻止恢复。
pub(crate) fn delivery_segments<'a, T>(
    segments: &'a [T],
    indices: Option<&'a [usize]>,
) -> Result<impl Iterator<Item = &'a T>> {
    if let Some(indices) = indices {
        if indices.last().is_none_or(|&i| i >= segments.len())
            || !indices.windows(2).all(|pair| pair[0] < pair[1])
        {
            return Err("段落已变化，请重新查看回执。".into());
        }
    }
    let count = indices.map_or(segments.len(), <[usize]>::len);
    Ok((0..count).map(move |i| &segments[indices.map_or(i, |selected| selected[i])]))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Phrase {
    pub id: String,
    pub root_id: String,
    pub group_id: Option<String>,
    pub title: String,
    pub color: String,
    pub background: String,
    pub shortcut: String,
    pub position: i64,
    pub segments: Vec<Segment>,
}
impl Phrase {
    pub(crate) fn preview_source<'a>(
        &self,
        name: &str,
        categories: impl Iterator<Item = &'a Category> + Clone,
    ) -> String {
        let mut path = vec![name];
        for id in [Some(&self.root_id), self.group_id.as_ref()]
            .into_iter()
            .flatten()
        {
            if let Some(category) = categories.clone().find(|category| category.id == *id) {
                path.push(&category.name);
            }
        }
        path.join(" / ")
    }

    /// 主列表仅展示单行摘要和素材类型、数量。编辑、预览、搜索和发送各自读取原文。
    pub(crate) fn retain_summary(&mut self) {
        let segment_count = self.segments.len();
        let blocks = self.summary_blocks();
        self.segments.clear();
        self.segments.push(Segment { blocks });
        // 摘要正文只保留一次，仍需向三个列表投影提供真实分段数。
        self.segments
            .resize_with(segment_count, || Segment { blocks: vec![] });
    }

    pub(crate) fn summary_blocks(&self) -> Vec<Block> {
        let summary: String = self
            .text()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(160)
            .collect();
        let mut blocks = vec![Block::Text { text: summary }];
        for block in self.segments.iter().flat_map(|segment| &segment.blocks) {
            match block {
                Block::Text { .. } => {}
                Block::Image { name, .. } => blocks.push(Block::Image {
                    path: String::new(),
                    name: name.clone(),
                }),
                Block::File { name, .. } => blocks.push(Block::File {
                    path: String::new(),
                    name: name.clone(),
                }),
            }
        }
        blocks
    }

    pub fn text(&self) -> String {
        self.segments
            .iter()
            .map(|s| {
                s.blocks
                    .iter()
                    .filter_map(|b| match b {
                        Block::Text { text } => Some(crate::variables::summary(text)),
                        _ => None,
                    })
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    pub fn label(&self) -> String {
        if self.title.is_empty() {
            self.text().chars().take(35).collect()
        } else {
            self.title.clone()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedFile {
    pub id: String,
    pub category_id: String,
    pub path: String,
    pub name: String,
    pub position: i64,
    #[serde(default)]
    pub missing: bool,
    #[serde(default)]
    pub cloud: Option<CloudFileReference>,
    #[serde(default)]
    pub custom_name: bool,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub can_rename: bool,
    #[serde(default)]
    pub source_name: String,
}

/// 本机文件关联只保存云端身份，不保存凭据或缓存路径；账号切换不能复用另一账号的引用。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CloudFileReference {
    pub server: String,
    pub user_id: String,
    pub asset_id: String,
}

/// 常用短语是独立的有序文字集合，不依赖一级分类，也不包含图片或附件。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommonPhrase {
    pub id: String,
    pub text: String,
    pub position: i64,
}

pub fn validate_common_text(text: &str) -> Result<()> {
    if text.trim().is_empty() {
        return Err("常用短语内容不能为空。".into());
    }
    if text.chars().count() > 16 {
        return Err("常用短语最多16个字。".into());
    }
    if text.contains(['\r', '\n']) {
        return Err("常用短语只能输入单行文字。".into());
    }
    Ok(())
}

/// 仅保留旧库和备份的设置读写兼容，发送时直接使用用户选择的操作。
#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DraftPolicy {
    #[default]
    Append,
    Insert,
    Stop,
}

/// 明暗属于本机显示偏好，旧设置仍默认浅色，主题色与外观分别保存。
#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    #[default]
    Light,
    Dark,
    System,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MainTab {
    Personal,
    File,
    Shared,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CategoryLayout {
    Auto,
    OneRow,
    TwoRows,
    Left,
    Right,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub startup: bool,
    pub tray: bool,
    /// 主动最小化后的恢复入口独立于托盘；旧库和旧备份缺字段时默认开启。
    pub show_floating_on_minimize: bool,
    #[serde(default)]
    pub draft_policy: DraftPolicy,
    pub enter: String,
    pub interval: u64,
    pub exit_search: bool,
    /// 兼容旧设置和备份；新版吸附始终完整展示，不再按闲置时间收成细条。
    pub auto_hide: bool,
    pub hide_delay: u64,
    /// 独立窗口左右贴边隐藏，与旧版聊天侧栏收窄设置分开；缺字段的新装和升级默认开启。
    pub edge_auto_hide: bool,
    pub edge_reveal_delay: u64,
    pub show_numbers: bool,
    pub show_preview: bool,
    pub show_title: bool,
    pub double_line_phrases: bool,
    pub show_search: bool,
    pub show_common: bool,
    pub dock_common: bool,
    pub font_size: u8,
    pub expand: bool,
    pub dock: bool,
    pub dock_wecom: bool,
    pub dock_ding_talk: bool,
    pub dock_side: String,
    pub custom_dock_height: bool,
    pub search_mode: String,
    pub search_hotkey: String,
    pub quick_search_hotkey: String,
    pub window_hotkey: String,
    pub common_hotkey: String,
    pub custom_hotkeys: bool,
    pub global_phrase_hotkeys: bool,
    /// 序号动作独立开关，共用全局范围；空绑定表示该槽位关闭，旧设置默认不启用。
    pub sequence_hotkeys: bool,
    pub sequence_direct_send: bool,
    pub sequence_bindings: [String; 10],
    pub pinned: bool,
    /// 一级分类栏的显示设置不改变分类归属；旧设置与旧备份自动使用默认值。
    pub category_height: u16,
    pub category_layout: CategoryLayout,
    pub category_sidebar_width: u16,
    /// 话术双击仍可配置；常用短语始终单击插入。
    pub phrase_double_click: String,
    /// 仅兼容旧设置、备份和同步协议，不再控制交互或作为待应用偏好显示。
    pub common_single_click: String,
    pub free_resize: bool,
    pub remember_dock: bool,
    pub theme: String,
    /// 系统配色以设备为单位，保留既有云同步主题字段的兼容值。
    #[serde(default)]
    pub windows_theme: bool,
    /// 本机全局磨砂强度，0 使用实色。旧配置由 Settings::default 补齐。
    pub main_blur: u8,
    #[serde(default)]
    pub appearance: Appearance,
    /// 全局默认颜色与单条话术、单个分类的独立配色分开保存。
    pub title_color: String,
    pub phrase_category_color: String,
    pub auto_group_color: bool,
    pub group_color_mode: String,
    pub auto_phrase_background: bool,
    pub file_category_color: String,
    pub files_first: bool,
    /// 旧版的两组显示顺序用于首次读取新版导航布局。
    pub teams_first: bool,
    /// 入口排序属于设备布局，沿用个人设置协议的现有字段。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub main_tab_order: Option<[MainTab; 3]>,
    pub file_category_height: u16,
    pub common_height: u16,
    /// 0 为自适应，1—3 为限制可见行数；超出内容仍可滚动访问。
    pub dock_common_rows: u8,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            startup: false,
            tray: true,
            show_floating_on_minimize: true,
            draft_policy: DraftPolicy::Insert,
            enter: "enter".into(),
            interval: 500,
            exit_search: true,
            auto_hide: true,
            hide_delay: 500,
            edge_auto_hide: true,
            edge_reveal_delay: 500,
            show_numbers: true,
            show_preview: true,
            show_title: true,
            double_line_phrases: false,
            show_search: true,
            show_common: true,
            dock_common: true,
            font_size: 14,
            expand: true,
            dock: true,
            dock_wecom: true,
            dock_ding_talk: false,
            dock_side: "right".into(),
            custom_dock_height: false,
            search_mode: "fuzzy".into(),
            search_hotkey: "Q".into(),
            quick_search_hotkey: "Slash".into(),
            window_hotkey: "W".into(),
            common_hotkey: "E".into(),
            custom_hotkeys: true,
            global_phrase_hotkeys: false,
            sequence_hotkeys: false,
            sequence_direct_send: false,
            sequence_bindings: std::array::from_fn(|i| format!("Ctrl+{}", (i + 1) % 10)),
            pinned: false,
            category_height: 31,
            category_layout: CategoryLayout::Auto,
            category_sidebar_width: 92,
            phrase_double_click: "insert".into(),
            common_single_click: "insert".into(),
            free_resize: true,
            remember_dock: true,
            theme: "default".into(),
            windows_theme: true,
            main_blur: 60,
            appearance: Appearance::System,
            title_color: "#ff5100".into(),
            phrase_category_color: String::new(),
            auto_group_color: false,
            group_color_mode: "soft".into(),
            auto_phrase_background: false,
            file_category_color: String::new(),
            files_first: false,
            teams_first: false,
            main_tab_order: None,
            file_category_height: 31,
            common_height: 144,
            dock_common_rows: 0,
        }
    }
}
#[test]
fn draft_policy_distinguishes_new_devices_from_legacy_settings() {
    assert_eq!(Settings::default().draft_policy, DraftPolicy::Insert);
    let old: Settings = serde_json::from_str("{}").unwrap();
    assert_eq!(old.draft_policy, DraftPolicy::Append);
    assert!(serde_json::from_str::<Settings>(r#"{"draftPolicy":"invalid"}"#).is_err());
}
impl Settings {
    pub fn dock_active(&self) -> bool {
        self.dock && (self.dock_wecom || self.dock_ding_talk)
    }

    pub fn effective_theme(&self) -> &str {
        if self.windows_theme {
            "windows"
        } else {
            &self.theme
        }
    }

    pub fn validate(&self) -> Result<()> {
        if let Some([first, second, third]) = self.main_tab_order {
            if first == second || first == third || second == third {
                return Err("主窗口的三个入口必须各出现一次。".into());
            }
        }
        if ![0, 500, 1000].contains(&self.edge_reveal_delay) {
            return Err("贴边展开等待时间应为不等待、0.5秒或1秒。".into());
        }
        if !["enter", "ctrl-enter"].contains(&self.enter.as_str()) || self.interval > 10_000 {
            return Err("发送按键或分段间隔无效（间隔应为0—10000毫秒）。".into());
        }
        if self.main_blur > 100 {
            return Err("全局磨砂强度应为 0—100。".into());
        }
        if !(10..=18).contains(&self.font_size)
            || !["left", "right"].contains(&self.dock_side.as_str())
            || !["fuzzy", "exact"].contains(&self.search_mode.as_str())
        {
            return Err("界面或吸附设置无效。".into());
        }
        if !(31..=200).contains(&self.category_height) {
            return Err("一级分类区域高度应为31—200像素。".into());
        }
        if !(64..=240).contains(&self.category_sidebar_width) {
            return Err("左侧分类栏宽度应为64—240像素。".into());
        }
        if !(31..=200).contains(&self.file_category_height)
            || !(28..=300).contains(&self.common_height)
            || self.dock_common_rows > 3
        {
            return Err("文件分类高度应为31—200像素，侧边短语高度应为28—300像素，底部短语请选择1—3行或自适应。".into());
        }
        if !["insert", "send"].contains(&self.phrase_double_click.as_str())
            || !["select", "insert", "send"].contains(&self.common_single_click.as_str())
        {
            return Err("请选择有效的话术双击或常用短语单击方式。".into());
        }
        if ![
            "default", "green", "blue", "black", "pink", "lavender", "orange",
        ]
        .contains(&self.theme.as_str())
        {
            return Err("请选择有效的主题风格。".into());
        }
        if !matches!(
            self.group_color_mode.as_str(),
            "light" | "soft" | "vivid" | "mixed"
        ) {
            return Err("请选择有效的分类配色偏好。".into());
        }
        for color in [
            &self.title_color,
            &self.phrase_category_color,
            &self.file_category_color,
        ] {
            if !color.is_empty()
                && !(color.len() == 7
                    && color.starts_with('#')
                    && color[1..].bytes().all(|b| b.is_ascii_hexdigit()))
            {
                return Err("请选择有效的标题字体颜色或分类背景色。".into());
            }
        }
        if !self.show_title && !self.show_preview {
            return Err("话术列表至少显示标题或内容。".into());
        }
        let keys = [&self.window_hotkey, &self.common_hotkey];
        if keys
            .iter()
            .any(|k| k.len() != 1 || !k.as_bytes()[0].is_ascii_alphanumeric())
            || keys[0].eq_ignore_ascii_case(keys[1])
        {
            return Err("侧栏和常用短语快捷键必须使用不同的单个英文字母或数字。".into());
        }
        if !self.search_hotkey.is_empty()
            && shanyu_team_model::search_shortcut::parse(&self.search_hotkey)?.contextual()
        {
            return Err("主窗口搜索请使用 F 键或 Ctrl／Alt／Win 组合键。".into());
        }
        let navigation = self.navigation_shortcuts()?;
        if navigation
            .iter()
            .enumerate()
            .any(|(i, key)| navigation[..i].contains(key))
        {
            return Err("搜索快捷键与其他导航快捷键重复，请更换。".into());
        }
        let mut sequence = Vec::new();
        for (index, value) in self.sequence_bindings.iter().enumerate() {
            if value.is_empty() {
                continue;
            }
            let shortcut = crate::native::parse_shortcut(value)?;
            if shortcut.next_key.is_some() || shortcut.modifiers == 0 {
                return Err(format!("序号{}请使用单个组合键，例如 Ctrl+1。", index + 1));
            }
            if sequence
                .iter()
                .any(|s: &crate::native::Shortcut| s.conflicts(&shortcut))
            {
                return Err(format!("序号{}的快捷键与其他序号重复，请更换。", index + 1));
            }
            if navigation
                .iter()
                .any(|key| key.modifiers == shortcut.modifiers && key.key == shortcut.key)
            {
                return Err(format!(
                    "序号{}的快捷键与导航快捷键冲突，请更换。",
                    index + 1
                ));
            }
            sequence.push(shortcut);
        }
        Ok(())
    }

    pub fn navigation_shortcuts(
        &self,
    ) -> Result<Vec<shanyu_team_model::search_shortcut::SearchShortcut>> {
        [
            &self.search_hotkey,
            &self.window_hotkey,
            &self.common_hotkey,
            &self.quick_search_hotkey,
        ]
        .into_iter()
        .filter(|key| !key.is_empty())
        .map(|key| shanyu_team_model::search_shortcut::parse(key))
        .collect()
    }

    /// 已启用的序号键保留完整首键，防止自定义候选吞掉序号动作。
    pub fn shortcut_reserved(&self, shortcut: &crate::native::Shortcut) -> bool {
        self.navigation_shortcuts().is_ok_and(|keys| {
            keys.iter()
                .any(|key| key.modifiers == shortcut.modifiers && key.key == shortcut.key)
        }) || (self.sequence_hotkeys
            && self
                .sequence_bindings
                .iter()
                .filter(|s| !s.is_empty())
                .any(|s| {
                    crate::native::parse_shortcut(s)
                        .is_ok_and(|reserved| reserved.conflicts(shortcut))
                }))
    }
}

/// 只在旧配置缺字段时拆分，空字符串代表用户主动停用，不能被默认值覆盖。
pub fn migrate_search_settings(mut value: serde_json::Value) -> Result<Settings> {
    if !value.is_object() {
        return Err("设置内容必须是对象。".into());
    }
    let old = value.get("quickSearchHotkey").is_none();
    let punctuation = value
        .get("searchHotkey")
        .and_then(|v| v.as_str())
        .is_some_and(|v| {
            shanyu_team_model::search_shortcut::parse(v).is_ok_and(|s| s.contextual())
        });
    if old && punctuation {
        value["quickSearchHotkey"] = value["searchHotkey"].clone();
        value["searchHotkey"] = serde_json::json!("Q");
    }
    let mut settings: Settings =
        serde_json::from_value(value).map_err(|e| format!("设置无法读取：{e}"))?;
    if old {
        let added = if punctuation {
            &settings.search_hotkey
        } else {
            &settings.quick_search_hotkey
        };
        if let Ok(key) = shanyu_team_model::search_shortcut::parse(added) {
            let others = if punctuation {
                vec![
                    &settings.window_hotkey,
                    &settings.common_hotkey,
                    &settings.quick_search_hotkey,
                ]
            } else {
                vec![
                    &settings.window_hotkey,
                    &settings.common_hotkey,
                    &settings.search_hotkey,
                ]
            };
            let conflict = others
                .iter()
                .any(|v| shanyu_team_model::search_shortcut::parse(v).is_ok_and(|s| s == key))
                || settings.sequence_bindings.iter().any(|v| {
                    crate::native::parse_shortcut(v)
                        .is_ok_and(|s| s.key == key.key && s.modifiers == key.modifiers)
                });
            if conflict {
                if punctuation {
                    settings.search_hotkey.clear();
                } else {
                    settings.quick_search_hotkey.clear();
                }
            }
        }
    }
    Ok(settings)
}
fn deserialize_settings<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Settings, D::Error> {
    migrate_search_settings(serde_json::Value::deserialize(deserializer)?)
        .map_err(serde::de::Error::custom)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    pub categories: Vec<Category>,
    pub phrases: Vec<Phrase>,
    pub files: Vec<LinkedFile>,
    // 旧版备份没有此字段，读取时保持为空，不破坏已有话术与文件关联。
    #[serde(default)]
    pub common_phrases: Vec<CommonPhrase>,
    #[serde(deserialize_with = "deserialize_settings")]
    pub settings: Settings,
    pub data_dir: String,
}

/// 回收站保存删除时的话术和分类上下文，独立于正在使用的库。
/// 分类主键用于恢复原归属；保留分段与素材路径，绝不删除外部附件源文件。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecycleRecord {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub location: String,
    pub deleted_at: u64,
    pub categories: Vec<Category>,
    pub phrases: Vec<Phrase>,
}

/// 列表只读取摘要，完整内容由 Rust 在恢复事务中读取，前端不提交恢复数据。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecycleItem {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub location: String,
    pub deleted_at: u64,
    pub phrase_count: usize,
}

pub fn validate_phrase(p: &Phrase) -> Result<()> {
    crate::variables::validate(&p.segments)?;
    if p.title.chars().count() > 200 {
        return Err("标题不能超过200个字。".into());
    }
    let mut chars = 0;
    let mut images = 0;
    let mut files = 0;
    if p.segments.is_empty() {
        return Err("请至少添加一段话术。".into());
    }
    for (i, segment) in p.segments.iter().enumerate() {
        let mut filled = false;
        for b in &segment.blocks {
            match b {
                Block::Text { text } => {
                    chars += text.chars().count();
                    filled |= !text.trim().is_empty();
                }
                Block::Image { path, .. } => {
                    images += 1;
                    filled |= !path.is_empty();
                }
                Block::File { path, .. } => {
                    files += 1;
                    filled |= !path.is_empty();
                }
            }
        }
        if !filled {
            return Err(format!("第{}段没有内容，请填写或删除空段。", i + 1));
        }
    }
    if chars > 5000 {
        return Err("话术正文不能超过5000个字。".into());
    }
    if images > 9 || files > 9 {
        return Err("每条话术最多9张图片、9个文件。".into());
    }
    for color in [&p.color, &p.background] {
        if !color.is_empty()
            && !(color.len() == 7
                && color.starts_with('#')
                && color[1..].bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err("请选择有效的标题颜色。".into());
        }
    }
    if !p.shortcut.is_empty() {
        crate::native::parse_shortcut(&p.shortcut)?;
    }
    Ok(())
}

#[cfg(test)]
mod edge_settings_tests {
    use super::*;
    #[test]
    fn split_search_migrates_legacy_and_preserves_explicit_disabled_keys() {
        let old = migrate_search_settings(
            serde_json::json!({"searchHotkey":"Shift+Slash", "dockSearch":true}),
        )
        .unwrap();
        assert_eq!(old.search_hotkey, "Q");
        assert_eq!(old.quick_search_hotkey, "Shift+Slash");
        assert!(serde_json::to_value(&old)
            .unwrap()
            .get("dockSearch")
            .is_none());
        let old = migrate_search_settings(serde_json::json!({"searchHotkey":"Ctrl+F2"})).unwrap();
        assert_eq!(old.search_hotkey, "Ctrl+F2");
        assert_eq!(old.quick_search_hotkey, "Slash");
        let conflict = migrate_search_settings(
            serde_json::json!({"searchHotkey":"Slash", "windowHotkey":"Q"}),
        )
        .unwrap();
        assert_eq!(conflict.search_hotkey, "");
        conflict.validate().unwrap();
        let disabled =
            migrate_search_settings(serde_json::json!({"searchHotkey":"", "quickSearchHotkey":""}))
                .unwrap();
        assert!(disabled.search_hotkey.is_empty() && disabled.quick_search_hotkey.is_empty());
        disabled.validate().unwrap();
        for key in ["Slash", "Shift+Equal", "F2", "Ctrl+F2", ""] {
            Settings {
                quick_search_hotkey: key.into(),
                ..Settings::default()
            }
            .validate()
            .unwrap();
        }
        assert!(Settings {
            quick_search_hotkey: "Alt+Q".into(),
            ..Settings::default()
        }
        .validate()
        .is_err());
        assert!(Settings {
            search_hotkey: "Slash".into(),
            ..Settings::default()
        }
        .validate()
        .is_err());
    }
    #[test]
    fn search_navigation_supports_symbols_and_reserves_actual_keys() {
        for key in ["Q", "Alt+Q", "F2", "Ctrl+Shift+Q", ""] {
            let settings = Settings {
                search_hotkey: key.into(),
                ..Settings::default()
            };
            settings.validate().unwrap();
        }
        let settings = Settings {
            search_hotkey: "Ctrl+F2".into(),
            ..Settings::default()
        };
        assert!(settings.shortcut_reserved(&crate::native::parse_shortcut("Ctrl+F2").unwrap()));
        assert!(!settings.shortcut_reserved(&crate::native::parse_shortcut("Alt+F2").unwrap()));
        assert!(Settings {
            search_hotkey: "Alt+W".into(),
            ..Settings::default()
        }
        .validate()
        .is_err());
        assert!(Settings {
            search_hotkey: "／".into(),
            ..Settings::default()
        }
        .validate()
        .is_err());
    }
    #[test]
    fn minimization_float_defaults_on_and_round_trips_independently_of_tray() {
        assert!(
            serde_json::from_str::<Settings>(r#"{"tray":false}"#)
                .unwrap()
                .show_floating_on_minimize
        );
        for tray in [false, true] {
            for show_floating_on_minimize in [false, true] {
                let settings = Settings {
                    tray,
                    show_floating_on_minimize,
                    ..Settings::default()
                };
                let dir = tempfile::tempdir().unwrap();
                let store = crate::store::Store::open(dir.path()).unwrap();
                store.save_settings(&settings).unwrap();
                drop(store);
                assert_eq!(
                    crate::store::Store::open(dir.path())
                        .unwrap()
                        .settings()
                        .unwrap(),
                    settings
                );
            }
        }
    }
    #[test]
    fn legacy_settings_enable_independent_edges_without_reusing_old_dock_flags() {
        let settings: Settings =
            serde_json::from_str(r#"{"autoHide":false,"hideDelay":123}"#).unwrap();
        assert!(settings.edge_auto_hide);
        assert_eq!(settings.edge_reveal_delay, 500);
        assert!(!settings.auto_hide);
        assert_eq!(settings.hide_delay, 123);
        settings.validate().unwrap();
        let saved: Settings = serde_json::from_value(
            serde_json::json!({"edgeAutoHide":false,"edgeRevealDelay":1000}),
        )
        .unwrap();
        assert!(!saved.edge_auto_hide);
        assert_eq!(saved.edge_reveal_delay, 1000);
        for delay in [0, 500, 1000, 501] {
            let settings = Settings {
                edge_reveal_delay: delay,
                ..Settings::default()
            };
            assert_eq!(settings.validate().is_ok(), delay != 501);
        }
    }
}
