//! 变量定义随原有文字块同步。只有用户发起投递或复制时在副本上展开，填写值不回写话术。
use crate::{
    model::{Block, Result, Segment},
    native,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{atomic::Ordering, Mutex},
};
use tauri::Manager;
use tokio::sync::oneshot;
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

mod clipboard;
use clipboard::Choices;

const PREFIX: &str = "⟦QP1:";
const INVALID: &str = "话术变量配置无效，请编辑话术后重试。";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Field {
    name: String,
    kind: String,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    fill: String,
    #[serde(default)]
    empty: String,
    #[serde(default)]
    hint: String,
    #[serde(default)]
    always: bool,
    #[serde(default)]
    initial: String,
    #[serde(default)]
    options: Vec<String>,
    #[serde(default)]
    custom: bool,
    #[serde(default)]
    multiline: bool,
    #[serde(default)]
    trim: bool,
    #[serde(default)]
    format: String,
    #[serde(default)]
    pattern: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    labels: String,
}

type Values = HashMap<String, String>;

// 只扫描原始文字一次，填入的内容即使与标记相同，也不会触发第二次展开。
fn replace(text: &str, mut value: impl FnMut(Field) -> Result<String>) -> Result<String> {
    let mut rest = text;
    let mut result = String::new();
    while let Some((before, token)) = rest.split_once(PREFIX) {
        let (json, tail) = token.split_once('⟧').ok_or(INVALID)?;
        let field = serde_json::from_str(json).map_err(|_| INVALID)?;
        result.push_str(before);
        result.push_str(&value(field)?);
        rest = tail;
    }
    result.push_str(rest);
    Ok(result)
}

pub(crate) fn summary(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains(PREFIX) {
        return text.into();
    }
    replace(text, |field| Ok(format!("⟦{}⟧", field.name)))
        .map(Into::into)
        .unwrap_or_else(|_| text.into())
}

pub(crate) fn has_variables(segments: &[Segment]) -> bool {
    segments
        .iter()
        .flat_map(|s| &s.blocks)
        .any(|b| matches!(b, Block::Text { text } if text.contains(PREFIX)))
}

fn fields(segments: &[Segment]) -> Result<Vec<Field>> {
    let mut fields: Vec<Field> = Vec::new();
    for block in segments.iter().flat_map(|segment| &segment.blocks) {
        if let Block::Text { text } = block {
            if !text.contains(PREFIX) {
                continue;
            }
            replace(text, |field| {
                if let Some(previous) = fields.iter().find(|f| f.name == field.name) {
                    if *previous != field {
                        return Err("同名变量的定义不一致，请在编辑器中统一修改。".into());
                    }
                } else {
                    validate_variable(&field)?;
                    fields.push(field);
                }
                Ok(String::new())
            })?;
        }
    }
    Ok(fields)
}

pub(crate) fn validate(segments: &[Segment]) -> Result<()> {
    fields(segments).map(|_| ())
}

fn pattern(source: &str) -> Result<regex::Regex> {
    regex::RegexBuilder::new(&format!(r"\A(?:{source})\z"))
        .size_limit(1024 * 1024)
        .build()
        .map_err(|_| "自定义格式无效或过于复杂，请检查正则表达式。".into())
}

fn validate_variable(field: &Field) -> Result<()> {
    let choice = matches!(field.kind.as_str(), "single" | "multiple");
    if !matches!(field.fill.as_str(), "" | "free" | "blank")
        || (field.required && !field.fill.is_empty())
        || !matches!(field.empty.as_str(), "" | "name" | "prompt" | "custom")
        || (field.empty == "custom" && (field.hint.trim().is_empty() || field.hint.contains('\0')))
        || field.name.trim().is_empty()
        || field.name.contains(['\n', '\r', '⟦', '⟧'])
        || !matches!(
            field.kind.as_str(),
            "text" | "clipboard" | "single" | "multiple" | "datetime"
        )
        || (choice
            && (field.options.is_empty()
                || field
                    .options
                    .iter()
                    .any(|v| v.trim().is_empty() || v.contains('、'))))
    {
        return Err(INVALID.into());
    }
    if field.format == "custom" {
        if field.pattern.is_empty() {
            return Err("请输入自定义格式。".into());
        }
        pattern(&field.pattern)?;
    }
    if !field.initial.is_empty() {
        check_value(field, &field.initial)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn check_variable(field: Field) -> Result<()> {
    validate_variable(&field)
}

fn check_value(field: &Field, value: &str) -> Result<()> {
    if value.trim().is_empty() {
        return if field.required {
            Err(format!("请填写「{}」。", field.name))
        } else {
            Ok(())
        };
    }
    let valid = match field.kind.as_str() {
        "single" => field.custom || field.options.iter().any(|item| item == value),
        "multiple" => {
            field.custom
                || value
                    .split('、')
                    .all(|v| field.options.iter().any(|item| item == v))
        }
        "datetime" => match field.format.as_str() {
            "time" => pattern(r"(?:[01]\d|2[0-3]):[0-5]\d")?.is_match(value),
            "date" => pattern(r"\d{4}-\d{2}-\d{2}")?.is_match(value),
            "datetime" => pattern(r"\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d")?.is_match(value),
            _ => false,
        },
        _ => match field.format.as_str() {
            "" | "any" => true,
            "digits" => value.bytes().all(|c| c.is_ascii_digit()),
            "alphanumeric" => value.bytes().all(|c| c.is_ascii_alphanumeric()),
            "phone" => pattern(r"1[3-9][0-9]{9}")?.is_match(value),
            "email" => pattern(r"[^@\s]+@[^@\s]+\.[^@\s]+")?.is_match(value),
            "url" => tauri::Url::parse(value)
                .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host()),
            "custom" => pattern(&field.pattern)?.is_match(value),
            _ => false,
        },
    };
    if !valid || value.contains('\0') {
        return Err(format!("「{}」格式不正确，请检查后重试。", field.name));
    }
    Ok(())
}

impl Field {
    fn reads_clipboard(&self) -> bool {
        self.kind == "clipboard" && self.fill != "blank"
    }

    fn needs_input(&self, value: &str) -> bool {
        // 旧版选填项没有 fill，沿用已就绪直接执行的行为。
        self.always
            || (self.fill != "blank"
                && ((self.fill == "free" && value.trim().is_empty())
                    || check_value(self, value).is_err()))
    }

    fn output(&self, value: &str) -> String {
        if self.fill != "blank" && (!value.trim().is_empty() || self.fill.is_empty()) {
            return value.to_owned();
        }
        match self.empty.as_str() {
            "name" => format!("【{}】", self.name),
            "prompt" => "【请填写】".into(),
            "custom" => format!("【{}】", self.hint.trim()),
            _ => String::new(),
        }
    }
}

fn defaults(fields: &[Field], clipboard: Option<&str>) -> (Values, Choices) {
    let now = unsafe { GetLocalTime() };
    let date = format!("{:04}-{:02}-{:02}", now.wYear, now.wMonth, now.wDay);
    let time = format!("{:02}:{:02}", now.wHour, now.wMinute);
    let source = clipboard::Source::parse(clipboard.unwrap_or_default());
    let mut choices = Choices::new();
    let values = fields
        .iter()
        .map(|f| {
            let value = match f.kind.as_str() {
                _ if f.fill == "blank" => String::new(),
                "clipboard" => source.resolve(f, &mut choices),
                "datetime" if f.initial.is_empty() => match f.format.as_str() {
                    "time" => time.clone(),
                    "date" => date.clone(),
                    _ => format!("{date} {time}"),
                },
                _ => f.initial.clone(),
            };
            (f.name.clone(), value)
        })
        .collect();
    (values, choices)
}

// 已编辑的文字块只包含普通文本和仍然联动的字段名。附件、段落和字段定义由原模板决定。
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum Part {
    Text(String),
    Reference { field: String },
}

type Edits = HashMap<String, Vec<Part>>;

#[derive(Clone, Serialize)]
struct Answer {
    #[serde(skip)]
    used_copy: bool,
    values: Values,
    edits: Edits,
    choices: Choices,
}

fn render_edit(parts: &[Part], outputs: &Values) -> Result<String> {
    let mut rendered = String::new();
    let mut remaining = 5000usize;
    for part in parts {
        let value = match part {
            Part::Text(value) => value,
            Part::Reference { field } => outputs.get(field).ok_or(INVALID)?,
        };
        if value.contains('\0') {
            return Err("预览正文包含空字符，请修改。".into());
        }
        remaining = remaining
            .checked_sub(value.chars().count())
            .ok_or("预览正文超过 5000 字，请缩短内容。")?;
        rendered.push_str(value);
    }
    Ok(rendered)
}

fn expand(segments: &mut [Segment], values: &Values, edits: &Edits) -> Result<()> {
    let mut count = 0;
    let mut applied = 0;
    for (si, segment) in segments.iter_mut().enumerate() {
        for (bi, block) in segment.blocks.iter_mut().enumerate() {
            if let Block::Text { text } = block {
                let edit = if edits.is_empty() {
                    None
                } else {
                    edits.get(&format!("{si}:{bi}"))
                };
                let mut outputs = HashMap::new();
                let original = replace(text, |field| {
                    let value = field.output(values.get(&field.name).ok_or(INVALID)?);
                    if edit.is_some() {
                        outputs.insert(field.name, value.clone());
                    }
                    Ok(value)
                })?;
                *text = if let Some(parts) = edit {
                    applied += 1;
                    render_edit(parts, &outputs)?
                } else {
                    original
                };
                count += text.chars().count();
                if count > 5000 {
                    return Err("填入变量后话术超过 5000 字，请缩短内容。".into());
                }
            }
        }
        segment
            .blocks
            .retain(|block| !matches!(block, Block::Text { text } if text.is_empty()));
        if segment
            .blocks
            .iter()
            .all(|block| matches!(block, Block::Text { text } if text.trim().is_empty()))
        {
            return Err("填入变量后存在空段，请补充内容。".into());
        }
    }
    if applied != edits.len() {
        return Err(INVALID.into());
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct Candidate {
    pub(crate) text: String,
    pub(crate) sequence: Option<u32>,
    used_copy: bool,
    values: Values,
    choices: Choices,
}

/// 键盘钩子不打开剪贴板。后台只读一次本次候选共用的文本，提交时复用预览值并复核序号。
pub(crate) fn preview_candidates(
    phrases: &[crate::model::Phrase],
    owner: i64,
) -> HashMap<String, Candidate> {
    let mut previews = HashMap::new();
    let sequence = native::clipboard_sequence();
    let clipboard = std::cell::OnceCell::new();
    for phrase in phrases {
        let Ok(fields) = fields(&phrase.segments) else {
            continue;
        };
        if fields.is_empty() {
            continue;
        }
        let uses_clipboard = fields.iter().any(Field::reads_clipboard);
        let input = if uses_clipboard {
            clipboard
                .get_or_init(|| native::variable_text(owner, true))
                .as_deref()
        } else {
            None
        };
        let (values, choices) = defaults(&fields, input);
        let mut preview = phrase.clone();
        for block in preview.segments.iter_mut().flat_map(|s| &mut s.blocks) {
            if let Block::Text { text } = block {
                if let Ok(rendered) = replace(text, |field| {
                    let value = &values[&field.name];
                    Ok(
                        if choices.contains_key(&field.name)
                            || (field.fill.is_empty() && value.is_empty())
                        {
                            format!("⟦{}⟧", field.name)
                        } else {
                            field.output(value)
                        },
                    )
                }) {
                    *text = rendered;
                }
            }
        }
        previews.insert(
            phrase.id.clone(),
            Candidate {
                text: preview.text(),
                sequence: uses_clipboard.then_some(sequence),
                used_copy: input.is_some(),
                values,
                choices,
            },
        );
    }
    previews
}

pub(crate) async fn fill<'a>(
    app: &'a tauri::AppHandle,
    state: &'a crate::AppState,
    owner: i64,
    segments: &mut [Segment],
    delivery: Option<&mut Confirmation>,
    shared: bool,
    candidate: Option<&Candidate>,
) -> Result<Option<Panel<'a>>> {
    let fields = fields(segments)?;
    if fields.is_empty() {
        return Ok(None);
    }
    let uses_clipboard = fields.iter().any(Field::reads_clipboard);
    if let Some(candidate) = candidate {
        if candidate.sequence.is_some_and(|seq| {
            seq != native::clipboard_sequence() || (candidate.used_copy && !native::fresh_copy(seq))
        }) || fields
            .iter()
            .any(|f| !candidate.values.contains_key(&f.name))
        {
            return Err("候选内容或剪贴板已变化，请重新触发话术。".into());
        }
    }
    let retry = delivery.as_ref().and_then(|d| d.retry(app, segments));
    let retrying = retry.is_some();
    let mut answer = if let Some(answer) = retry {
        answer
    } else if let Some(candidate) = candidate {
        Answer {
            used_copy: candidate.used_copy,
            values: candidate.values.clone(),
            choices: candidate.choices.clone(),
            edits: Edits::new(),
        }
    } else {
        let clipboard = if uses_clipboard {
            tauri::async_runtime::spawn_blocking(move || native::variable_text(owner, true))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        let (values, choices) = defaults(&fields, clipboard.as_deref());
        Answer {
            used_copy: clipboard.is_some(),
            values,
            choices,
            edits: Edits::new(),
        }
    };
    // 他人可修改的模板不能悄悄把本机剪贴板拼进消息，需由使用者查看最终正文。
    let mut panel = None;
    if retrying
        || !answer.choices.is_empty()
        || (shared && uses_clipboard)
        || fields
            .iter()
            .any(|f| f.needs_input(&answer.values[&f.name]))
    {
        let mode = delivery.as_ref().map(|d| d.mode);
        let (window, confirmed) = prompt(
            app,
            state,
            Form {
                segments: segments.to_vec(),
                defaults: retrying.then(|| defaults(&fields, None).0),
                fields,
                answer,
                sequence: native::clipboard_sequence(),
                action: match mode {
                    Some(crate::Mode::Send) => "发送",
                    Some(crate::Mode::Insert) => "插入",
                    None => "复制",
                }
                .into(),
            },
            delivery.as_ref().map(|request| request.target.hwnd),
        )
        .await?;
        if let Some(delivery) = delivery {
            delivery.answer = Some((segments.to_vec(), confirmed.clone()));
        }
        answer = confirmed;
        panel = Some(window);
    }
    expand(segments, &answer.values, &answer.edits)?;
    Ok(panel)
}

#[derive(Clone, Serialize)]
pub(crate) struct Form {
    segments: Vec<Segment>,
    #[serde(skip)]
    sequence: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    defaults: Option<Values>,
    fields: Vec<Field>,
    #[serde(flatten)]
    answer: Answer,
    action: String,
}

struct Pending {
    label: String,
    form: Form,
    answer: oneshot::Sender<Answer>,
}
#[derive(Default)]
pub(crate) struct Prompts {
    pending: Mutex<Option<Pending>>,
    retry: Mutex<Option<Confirmation>>,
}

/// 只允许紧接着的同一次话术重选带回填写值，始终再次确认。切库、切账号、
/// 更换目标、复制新内容或提交过粘贴后都不能沿用。填写值只短暂保存在内存。
pub(crate) struct Confirmation {
    operation: u64,
    epoch: u64,
    key: String,
    target: native::TargetContext,
    mode: crate::Mode,
    sequence: u32,
    answer: Option<(Vec<Segment>, Answer)>,
}

impl Confirmation {
    pub fn new(
        operation: u64,
        epoch: u64,
        key: &str,
        target: &native::TargetContext,
        mode: crate::Mode,
    ) -> Self {
        Self {
            operation,
            epoch,
            key: key.to_owned(),
            target: target.clone(),
            mode,
            sequence: native::clipboard_sequence(),
            answer: None,
        }
    }

    fn retry(&self, app: &tauri::AppHandle, segments: &[Segment]) -> Option<Answer> {
        let last = app.state::<Prompts>().retry.lock().unwrap().take()?;
        let (previous, answer) = last.answer?;
        (last.operation + 1 == self.operation
            && last.epoch == self.epoch
            && last.key == self.key
            && last.target == self.target
            && last.mode == self.mode
            && last.sequence == self.sequence
            && (!answer.used_copy || native::fresh_copy(self.sequence))
            && previous == segments)
            .then_some(answer)
    }

    pub fn retain(self, app: &tauri::AppHandle) {
        if self.answer.is_none() || self.sequence != native::clipboard_sequence() {
            return;
        }
        let operation = self.operation;
        *app.state::<Prompts>().retry.lock().unwrap() = Some(self);
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            let prompts = app.state::<Prompts>();
            let mut last = prompts.retry.lock().unwrap();
            if last.as_ref().is_some_and(|d| d.operation == operation) {
                last.take();
            }
        });
    }

    pub fn consume_copy(&self) {
        native::consume_copy(self.sequence);
    }
}

#[tauri::command]
pub(crate) fn variable_form(window: tauri::Window, state: tauri::State<Prompts>) -> Result<Form> {
    state
        .pending
        .lock()
        .unwrap()
        .as_ref()
        .filter(|p| p.label == window.label())
        .map(|p| p.form.clone())
        .ok_or_else(|| "本次填写已结束。".into())
}

#[tauri::command]
pub(crate) fn fill_from_clipboard(
    window: tauri::Window,
    state: tauri::State<Prompts>,
    name: String,
) -> Result<serde_json::Value> {
    let mut pending = state.pending.lock().unwrap();
    let form = &mut pending
        .as_mut()
        .filter(|p| p.label == window.label())
        .ok_or("本次填写已结束。")?
        .form;
    let mut field = form
        .fields
        .iter()
        .find(|f| f.name == name && f.reads_clipboard())
        .ok_or(INVALID)?
        .clone();
    let owner = window.hwnd().map_err(|_| "无法获取填写窗口。")?.0 as i64;
    let text = native::variable_text(owner, false).ok_or("剪贴板中没有可用文本，请手动填写。")?;
    if form.sequence != native::clipboard_sequence() {
        return Err("剪贴板已更新，请重新触发话术。".into());
    }
    // 主动填入仍按模板识别，匹配失败时不以默认值覆盖手填内容。
    field.initial.clear();
    let mut choices = Choices::new();
    let value = clipboard::Source::parse(&text).resolve(&field, &mut choices);
    if value.is_empty() && choices.is_empty() {
        return Err("剪贴板中没有匹配的内容，请手动填写。".into());
    }
    form.answer.choices.extend(choices);
    Ok(serde_json::json!({ "value": value, "options": form.answer.choices.get(&name) }))
}

#[tauri::command]
pub(crate) fn submit_variables(
    window: tauri::Window,
    state: tauri::State<Prompts>,
    values: Values,
    edits: Option<Edits>,
) -> std::result::Result<(), serde_json::Value> {
    let mut pending = state.pending.lock().unwrap();
    let current = pending
        .as_ref()
        .filter(|p| p.label == window.label())
        .ok_or("本次填写已结束。")?;
    // 先验证整条话术，避免提交后才发现空段或超长而丢失本次填写。
    let mut errors = HashMap::new();
    for field in &current.form.fields {
        let value = values.get(&field.name).ok_or(INVALID)?;
        if field.fill != "blank" {
            if current.form.answer.choices.contains_key(&field.name) && value.trim().is_empty() {
                errors.insert(&field.name, "请选择或填写内容。".to_owned());
            } else if let Err(error) = check_value(field, value) {
                errors.insert(&field.name, error);
            }
        }
    }
    if !errors.is_empty() {
        return Err(serde_json::json!({ "fields": errors }));
    }
    let edits = edits.unwrap_or_default();
    expand(&mut current.form.segments.clone(), &values, &edits)?;
    native::consume_delivery_key(Some(0x0D));
    let pending = pending.take().unwrap();
    let _ = pending.answer.send(Answer {
        values,
        edits,
        ..pending.form.answer
    });
    Ok(())
}

/// 系统关闭和页内取消都结束同一次请求。只等 WebView 销毁会让隐藏窗口一直占用发送锁。
pub(crate) fn window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if !window.label().starts_with("variables-") {
        return;
    }
    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
    } else if !matches!(event, tauri::WindowEvent::Destroyed) {
        return;
    }
    let state = window.state::<Prompts>();
    let mut pending = state.pending.lock().unwrap();
    if pending.as_ref().is_some_and(|p| p.label == window.label()) {
        pending.take();
    }
}

/// 等待中取消、切换账号、关闭窗口都要释放表单和原生输入例外。每次使用独立窗口身份，
/// 延迟到达的旧窗口消息不能读取或提交下一次操作的值。
pub(crate) struct Panel<'a> {
    pub handle: i64,
    state: &'a crate::AppState,
    prompts: tauri::State<'a, Prompts>,
    window: tauri::WebviewWindow,
}
impl Drop for Panel<'_> {
    fn drop(&mut self) {
        self.state
            .native
            .variable_window
            .store(0, Ordering::Release);
        self.prompts.pending.lock().unwrap().take();
        let _ = self.window.destroy();
    }
}

fn centered_position(
    work: windows::Win32::Foundation::RECT,
    size: tauri::PhysicalSize<u32>,
) -> tauri::PhysicalPosition<i32> {
    let x = (work.right - work.left - size.width as i32).max(0) / 2;
    let y = (work.bottom - work.top - size.height as i32).max(0) / 2;
    tauri::PhysicalPosition::new(work.left + x, work.top + y)
}

// 以本次锁定的聊天窗口选屏。先让隐藏 WebView 切入目标 DPI，再用实际外框尺寸居中。
fn position_form(window: &tauri::WebviewWindow, target: i64, height: f64) -> Result<()> {
    use windows::Win32::{Foundation::HWND, Graphics::Gdi::*};
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    let monitor = unsafe { MonitorFromWindow(HWND(target as *mut _), MONITOR_DEFAULTTONEAREST) };
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return window.center().map_err(crate::store::db_error);
    }
    let work = info.rcWork;
    window
        .set_position(tauri::PhysicalPosition::new(work.left, work.top))
        .map_err(crate::store::db_error)?;
    let scale = window.scale_factor().map_err(crate::store::db_error)?;
    let width = 400.0_f64.min((work.right - work.left) as f64 / scale);
    let height = height.min((work.bottom - work.top) as f64 / scale);
    window
        .set_min_size(Some(tauri::LogicalSize::new(
            width.min(300.0),
            height.min(220.0),
        )))
        .map_err(crate::store::db_error)?;
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(crate::store::db_error)?;
    let size = window.outer_size().map_err(crate::store::db_error)?;
    window
        .set_position(centered_position(work, size))
        .map_err(crate::store::db_error)
}

async fn prompt<'a>(
    app: &'a tauri::AppHandle,
    state: &'a crate::AppState,
    form: Form,
    target: Option<i64>,
) -> Result<(Panel<'a>, Answer)> {
    // 复制没有外部输入目标，菜单关闭期间系统前台可能为空，也无需激活先前窗口。
    let source = unsafe { GetForegroundWindow() }.0 as i64;
    if target.is_some() && source == 0 {
        return Err("请重新聚焦输入框后再试。".into());
    }
    let label = format!("variables-{}", crate::model::id());
    let list_height = if form.answer.choices.is_empty() {
        0.0
    } else {
        100.0
    };
    let height = (244.0 + form.fields.len() as f64 * 49.0 + list_height).min(520.0);
    let prompts = app.state::<Prompts>();
    let (tx, rx) = oneshot::channel();
    *prompts.pending.lock().unwrap() = Some(Pending {
        label: label.clone(),
        form,
        answer: tx,
    });
    let frame = crate::startup::first_frame(app, &label);
    let window = tauri::WebviewWindowBuilder::new(
        app,
        label,
        tauri::WebviewUrl::App("index.html#variables".into()),
    )
    .title("填写话术 · 闪语")
    .transparent(true)
    .no_redirection_bitmap(true)
    .background_color(tauri::window::Color(0, 0, 0, 0))
    .inner_size(400.0, height)
    .min_inner_size(300.0, 220.0)
    .decorations(false)
    .skip_taskbar(true)
    .always_on_top(true)
    .focused(false)
    .visible(false)
    .general_autofill_enabled(false)
    .browser_accelerator_keys(false)
    .build()
    .map_err(|_| {
        prompts.pending.lock().unwrap().take();
        "无法打开变量填写窗口，请重试。"
    })?;
    let mut panel = Panel {
        handle: 0,
        state,
        prompts,
        window,
    };
    let window = &panel.window;
    let handle = window.hwnd().map_err(|_| "无法定位填写窗口。")?.0 as i64;
    panel.handle = handle;
    // 隐藏加载期间用户可能切换会话，等首帧后再做原有焦点和取消检查。
    let _ = frame.await;
    let owner = target
        .or_else(|| {
            app.get_webview_window("main")
                .and_then(|main| main.hwnd().ok())
                .map(|handle| handle.0 as i64)
        })
        .unwrap_or(source);
    position_form(window, owner, height)?;
    if (target.is_some() && unsafe { GetForegroundWindow() }.0 as i64 != source)
        || state.delivery.cancelled.load(Ordering::Acquire)
    {
        return Err("目标已变化，请重新触发话术。".into());
    }
    state
        .native
        .variable_window
        .store(handle, Ordering::Release);
    window
        .show()
        .and_then(|_| window.set_focus())
        .map_err(|_| "无法激活填写窗口。")?;
    let values = rx.await.map_err(|_| "已取消填写。")?;
    // 保持窗口和键鼠例外有效，直到投递驱动确认原会话的输入控件已就绪。
    Ok((panel, values))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn form_uses_physical_work_area_including_negative_origins() {
        use windows::Win32::Foundation::RECT;
        let work = RECT {
            left: -1920,
            top: -1080,
            right: 0,
            bottom: -40,
        };
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let size = tauri::LogicalSize::new(400., 520.).to_physical::<u32>(scale);
            let point = centered_position(work, size);
            assert_eq!(point.x * 2 + size.width as i32, -1920);
            assert_eq!(point.y * 2 + size.height as i32, -1120);
        }
    }
    fn segment(text: &str) -> Segment {
        Segment {
            blocks: vec![Block::Text { text: text.into() }],
        }
    }
    #[test]
    fn substitution_preserves_media_and_never_reinterprets_values() {
        let marker = r#"⟦QP1:{"name":"姓名","kind":"text","required":true}⟧"#;
        let mut segments = vec![segment(&format!("您好 {marker}")), segment(marker)];
        let image = Block::Image {
            path: "image.png".into(),
            name: "图片".into(),
        };
        segments[0].blocks.push(image.clone());
        let original = serde_json::to_string(&segments).unwrap();
        let definitions = fields(&segments).unwrap();
        assert_eq!(definitions.len(), 1);
        assert!(check_value(&definitions[0], " ").is_err());
        assert_eq!(summary(marker), "⟦姓名⟧");
        expand(
            &mut segments,
            &Values::from([("姓名".into(), marker.into())]),
            &Edits::new(),
        )
        .unwrap();
        assert_eq!(segments[0].blocks[1], image);
        assert_eq!(serde_json::to_string(&segments).unwrap(), original);
        assert!(fields(&[segment("{{姓名}} 普通话术")]).unwrap().is_empty());
    }
    #[test]
    fn preview_edits_are_literal_and_keep_media_and_live_references() {
        let token = r#"⟦QP1:{"name":"编号","kind":"clipboard"}⟧"#;
        let image = Block::Image {
            name: "示例".into(),
            path: "image.png".into(),
        };
        let mut original = vec![segment(token), segment(token)];
        original[0].blocks.push(image.clone());
        let values = Values::from([("编号".into(), "ABC".into())]);
        let mut edits = Edits::from([(
            "0:0".into(),
            vec![
                Part::Text(token.into()),
                Part::Reference {
                    field: "编号".into(),
                },
            ],
        )]);
        let mut rendered = original.clone();
        expand(&mut rendered, &values, &edits).unwrap();
        assert_eq!(
            rendered[0].blocks[0],
            Block::Text {
                text: token.to_owned() + "ABC"
            }
        );
        assert_eq!(rendered[0].blocks[1], image);
        assert_eq!(rendered[1], segment("ABC"));
        for (key, part) in [
            ("0:1", Part::Text("不能替换图片".into())),
            ("1:0", Part::Text(" ".into())),
            ("1:0", Part::Text("字".repeat(5000))),
            ("1:0", Part::Text("无效\0字符".into())),
            (
                "1:0",
                Part::Reference {
                    field: "其他".into(),
                },
            ),
        ] {
            edits.insert(key.into(), vec![part]);
            assert!(expand(&mut original.clone(), &values, &edits).is_err());
            edits.remove(key);
        }
    }

    #[test]
    fn clipboard_and_choices_validate_without_system_input() {
        let segments = vec![segment(
            r#"⟦QP1:{"name":"编号","kind":"clipboard","required":true,"trim":true,"format":"custom","pattern":"[A-Z]{2}[0-9]{2}"}⟧⟦QP1:{"name":"状态","kind":"single","options":["开","关"],"initial":"开"}⟧⟦QP1:{"name":"内容","kind":"multiple","options":["甲","乙"]}⟧⟦QP1:{"name":"日期","kind":"datetime","format":"date"}⟧"#,
        )];
        let f = fields(&segments).unwrap();
        let (values, _) = defaults(&f, Some(" AB12\r\n"));
        assert_eq!(values["编号"], "AB12");
        assert_eq!(values["状态"], "开");
        assert!(check_value(&f[3], &values["日期"]).is_ok());
        assert!(check_value(&f[1], "其他").is_err());
        assert!(check_value(&f[2], "甲、乙").is_ok());
        assert!(check_value(&f[2], "甲、未知").is_err());
        assert_eq!(defaults(&f, Some("AB123")).0["编号"], "AB12");
        assert!(check_value(&f[0], "AB123").is_err());
        assert!(defaults(&f, None).0["编号"].is_empty());
    }
    #[test]
    fn synced_and_shared_text_round_trip_without_filled_values() {
        let token = r#"⟦QP1:{"name":"客户","kind":"text","initial":"访客"}⟧"#;
        let private: shanyu_team_model::private::Phrase = serde_json::from_value(serde_json::json!({
            "id":"p", "rootId":"root", "groupId":null, "title":"回访", "color":"", "background":"",
            "shortcut":"", "position":0, "segments":[segment(token),segment(token)]
        })).unwrap();
        let shared = private.content();
        shanyu_team_model::validate_phrase(&shared).unwrap();
        let mut segments: Vec<Segment> =
            serde_json::from_value(serde_json::to_value(&shared.segments).unwrap()).unwrap();
        assert_eq!(fields(&segments).unwrap().len(), 1);
        expand(
            &mut segments,
            &Values::from([("客户".into(), "本次填写".into())]),
            &Edits::new(),
        )
        .unwrap();
        assert_eq!(segments, vec![segment("本次填写"), segment("本次填写")]);
        assert!(!serde_json::to_string(&private)
            .unwrap()
            .contains("本次填写"));
        assert_eq!(shared.text(), format!("{token}\n{token}"));
    }

    #[test]
    fn free_and_auto_blank_use_the_same_output_in_every_segment() {
        let source = segment(
            r#"姓名：⟦QP1:{"name":"姓名","kind":"text","fill":"free"}⟧，序号：⟦QP1:{"name":"序号","kind":"clipboard","fill":"blank","empty":"name"}⟧
电话：⟦QP1:{"name":"电话","kind":"text","format":"phone","fill":"free","empty":"prompt"}⟧，日期：⟦QP1:{"name":"日期","kind":"datetime","fill":"blank","empty":"custom","hint":"请指定日期"}⟧"#,
        );
        let mut segments = vec![source.clone(), source];
        let f = fields(&segments).unwrap();
        let (mut values, _) = defaults(&f, Some("不能读取"));
        assert!(!f.iter().any(Field::reads_clipboard));
        assert!(values.values().all(String::is_empty));
        assert!(f[0].needs_input(""));
        assert!(!f[1].needs_input(""));
        assert!(check_value(&f[2], "123").is_err());
        assert_eq!(f[0].output(" "), "");
        values.insert("姓名".into(), "林".into());
        values.insert("序号".into(), "忽略".into());
        expand(&mut segments, &values, &Edits::new()).unwrap();
        let expected = segment("姓名：林，序号：【序号】\n电话：【请填写】，日期：【请指定日期】");
        assert_eq!(segments, vec![expected.clone(), expected]);
    }

    #[test]
    fn invalid_or_empty_templates_fail_before_paste() {
        assert!(fields(&[segment("⟦QP1:{")]).is_err());
        assert!(fields(&[segment(
            r#"⟦QP1:{"name":"一","kind":"text"}⟧⟦QP1:{"name":"一","kind":"clipboard"}⟧"#
        )])
        .is_err());
        let mut segments = vec![segment(r#"⟦QP1:{"name":"一","kind":"text"}⟧"#)];
        assert!(expand(
            &mut segments.clone(),
            &Values::from([("一".into(), "X".repeat(5001))]),
            &Edits::new(),
        )
        .is_err());
        assert!(expand(
            &mut segments,
            &Values::from([("一".into(), String::new())]),
            &Edits::new()
        )
        .is_err());
    }
}
