mod backup;
mod cloud_commands;
mod common_menu;
mod company_commands;
mod data_directory;
mod delivery;
mod delivery_feedback;
mod delivery_notice;
mod file_library;
mod linked_files;
mod logging;
mod material_cache;
mod mcp;
mod mcp_credentials;
mod member_commands;
mod model;
mod native;
mod private_commands;
mod private_local;
mod private_sync;
mod quick_search;
mod recycle;
mod search_history;
mod search_history_confirm;
mod search_match;
mod settings_commands;
mod startup;
mod store;
mod team;
mod team_commands;
mod team_credentials;
mod team_preferences;
mod transfer;
mod update_activity;
mod update_protocol;
mod updater;
mod variables;
mod wecom_replies;
mod window_sessions;
mod window_size;
mod windows_theme;

use delivery::{DeliveryReport, Mode};
use model::*;
use native::{NativeState, TargetContext};
use std::{
    fs,
    path::Path,
    sync::{atomic::Ordering, Arc, Mutex},
};
use store::Store;
use tauri::{Emitter, Manager, State};

/// 应用状态按责任分开：数据库串行事务、待确认导入、发送锁和 Windows 服务。
/// 编辑窗口只提交完整话术，不直接修改数据库或驱动外部窗口。
struct AppState {
    mcp: mcp::Mcp,
    updater: updater::Updater,
    data_directory: Mutex<data_directory::DataDirectory>,
    store: Mutex<Store>,
    device_store: Mutex<Store>,
    private_sync: Arc<private_sync::PrivateSync>,
    material_cache: tokio::sync::Notify,
    cache_priority: Mutex<material_cache::Priority>,
    transfer: transfer::TransferState,
    delivery: Arc<delivery::DeliveryState>,
    last_click_write: Mutex<Option<ClickWrite>>,
    delivery_notices: delivery_notice::DeliveryNotices,
    native: Arc<NativeState>,
    teams: Arc<team::TeamClient>,
    sequence_generation: Mutex<u64>,
    member_shortcut_conflict: Mutex<Option<(u64, String)>>,
    search_requests: [Arc<std::sync::atomic::AtomicU64>; 2],
}
fn changed(app: &tauri::AppHandle, state: &AppState) -> Result<()> {
    refreshed(app, state)?;
    state.private_sync.wake();
    Ok(())
}
/// 远端落盘只刷新视图与绑定；再次唤醒同步会让空队列不断拉取快照。
fn refreshed(app: &tauri::AppHandle, state: &AppState) -> Result<()> {
    refresh_bindings(app, state)?;
    material_cache::wake(app);
    app.emit("library-changed", ())
        .map_err(|e| format!("界面刷新通知失败：{e}"))
}
fn refresh_bindings(app: &tauri::AppHandle, state: &AppState) -> Result<()> {
    let mut library = {
        let store = state.store.lock().unwrap();
        let device = state.device_store.lock().unwrap();
        let settings = private_commands::combined_settings(&store, &device)?;
        private_sync::binding_library(&store, settings)?
    };
    if *state.native.settings.read().unwrap() != library.settings {
        if let Err(error) = state.native.apply_settings(&library.settings) {
            let store = state.store.lock().unwrap();
            if !private_local::bound(&store) {
                return Err(error);
            }
            // 系统占用快捷键时只保留本机生效配置，不清空已同步的云端配置，也不阻塞正文。
            let applied = state.native.settings.read().unwrap().clone();
            let mut value = serde_json::to_value(store.settings()?).map_err(store::db_error)?;
            let old = serde_json::to_value(&applied).map_err(store::db_error)?;
            for key in private_local::setting_keys() {
                value[key] = old[key].clone();
            }
            store
                .conn
                .execute(
                    "UPDATE settings SET content=?1 WHERE id=1",
                    [value.to_string()],
                )
                .map_err(store::db_error)?;
            library = private_sync::binding_library(&store, applied)?;
            let _ = app.emit("native-error", error);
        }
    }
    // 成员正文仍由授权缓存提供，仅把本机个人快捷键加入活动候选。
    // 云端本人设置变化可能产生冲突，此时停用冲突的成员绑定，保留偏好供用户修改。
    let members = state.teams.member_view()?;
    library
        .categories
        .extend(members.categories.into_iter().map(|c| c.category));
    let mut conflict = None;
    for member in members.phrases {
        let phrase = member.phrase;
        if native::parse_shortcut(&phrase.shortcut).is_ok_and(|key| {
            !library.settings.shortcut_reserved(&key)
                && !library.phrases.iter().any(|p| {
                    native::parse_shortcut(&p.shortcut)
                        .is_ok_and(|existing| key.prefix_conflicts(&existing))
                })
        }) {
            library.phrases.push(phrase);
        } else if !phrase.shortcut.is_empty() && conflict.is_none() {
            conflict = Some((
                members.session_epoch,
                format!(
                    "共享话术快捷键「{}」冲突或无效，已保留设置，请重新指定快捷键。",
                    phrase.shortcut
                ),
            ));
        }
    }
    state
        .native
        .update_bindings(&library, Some(members.session_epoch))?;
    let mut previous = state.member_shortcut_conflict.lock().unwrap();
    if *previous != conflict {
        *previous = conflict.clone();
        drop(previous);
        if let Some((_, message)) = conflict {
            let _ = app.emit("native-error", message);
        }
    }
    Ok(())
}

// 广播只携带变化范围。主窗从当前库重读对应行，窗口重载、切库或通知重叠时回退全量刷新。
fn notify_edit(
    app: &tauri::AppHandle,
    state: &AppState,
    library_id: Option<String>,
    route: &str,
    id: &str,
) -> Result<()> {
    state.private_sync.wake();
    app.emit(
        "library-changed",
        serde_json::json!({"libraryId": library_id,"route":route,"id":id}),
    )
    .map_err(|e| format!("界面刷新通知失败：{e}"))
}
fn shortcut_conflict(settings: &Settings, phrases: &[Phrase]) -> Result<()> {
    for p in phrases.iter().filter(|p| !p.shortcut.is_empty()) {
        let s = native::parse_shortcut(&p.shortcut)?;
        if settings.shortcut_reserved(&s) {
            return Err("话术快捷键与导航或已启用的序号快捷键冲突，请先修改。".into());
        }
    }
    Ok(())
}
#[tauri::command]
async fn get_library(
    state: State<'_, AppState>,
    cached: Option<bool>,
    summary: Option<bool>,
    compact: Option<bool>,
) -> Result<private_commands::ClientLibrary> {
    let epoch = state.teams.status().session_epoch;
    let mut library =
        private_commands::library(&state, compact.unwrap_or(false) && summary.unwrap_or(false))?;
    if summary.unwrap_or(false) {
        for phrase in &mut library.library.phrases {
            phrase.retain_summary();
        }
    }
    library.library.files = if cached.unwrap_or(false) {
        linked_files::cached_view(&state)?
    } else {
        linked_files::view(&state).await?
    };
    if state.teams.status().session_epoch != epoch {
        return Err("账号已变化，旧资料已丢弃。".into());
    }
    Ok(library)
}
#[tauri::command]
async fn refresh_linked_files(state: State<'_, AppState>) -> Result<Vec<model::LinkedFile>> {
    linked_files::view(&state).await
}
#[tauri::command]
fn search_content(state: State<AppState>, query: String) -> Result<Vec<store::SearchHit>> {
    let status = state.teams.status();
    let store = state.store.lock().unwrap();
    let mut hits = store.search(&query)?;
    let device = state.device_store.lock().unwrap();
    if store.dir != device.dir {
        hits.extend(
            device
                .search(&query)?
                .into_iter()
                .filter(|hit| hit.kind == "file"),
        );
    }
    hits.retain(|hit| {
        hit.file
            .as_ref()
            .is_none_or(|file| linked_files::visible(file, &status))
    });
    Ok(hits)
}
/// 编辑器确认快捷键只校验、不写库；完整保存在事务中再次检查，防止其他窗口并发修改。
#[tauri::command]
fn validate_phrase_shortcut(
    state: State<AppState>,
    id: String,
    shortcut: String,
) -> Result<String> {
    checked_phrase_shortcut(&state, &id, &shortcut)
}
fn checked_phrase_shortcut(state: &AppState, id: &str, shortcut: &str) -> Result<String> {
    if shortcut.trim().is_empty() {
        return Ok(String::new());
    }
    let parsed = native::parse_shortcut(shortcut)?;
    let canonical = parsed.canonical();
    let members = state.teams.member_view()?;
    for phrase in members
        .phrases
        .iter()
        .map(|p| &p.phrase)
        .filter(|p| p.id != id)
    {
        if native::parse_shortcut(&phrase.shortcut).is_ok_and(|key| parsed.prefix_conflicts(&key)) {
            return Err("该快捷键与成员话术的快捷键前缀冲突，请更换。".into());
        }
    }
    let store = state.store.lock().unwrap();
    if let Some(conflict) = store::shortcut_collision(&store.conn, id, &parsed)? {
        return Err(format!(
            "快捷键「{canonical}」与话术「{conflict}」冲突，请更换。"
        ));
    }
    let settings = state.native.settings.read().unwrap();
    if settings.shortcut_reserved(&parsed) {
        return Err("该快捷键与导航或已启用的序号快捷键冲突，请更换。".into());
    }
    Ok(canonical)
}
#[tauri::command(async)]
fn save_member_shortcut(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    shortcut: String,
    session_epoch: u64,
) -> Result<()> {
    let shortcut = checked_phrase_shortcut(&state, &id, &shortcut)?;
    state
        .teams
        .save_member_shortcut(session_epoch, &id, &shortcut)?;
    state.native.cancel_candidates();
    refreshed(&app, &state)?;
    app.emit("member-content-changed", ())
        .map_err(|e| format!("快捷键刷新失败：{e}"))
}
/// 搜索仅允许配置好的序号组合键；编辑、录入和模态输入暂停业务快捷键。
#[tauri::command]
fn set_shortcut_input(
    state: State<AppState>,
    window: tauri::Window,
    active: bool,
    search: Option<bool>,
) -> Result<()> {
    #[cfg(windows)]
    {
        let handle = window
            .hwnd()
            .map_err(|e| format!("无法暂停快捷键录入监听：{e}"))?
            .0 as i64;
        // WebView2 失去原生前台时可能仍报告 document.hasFocus；后台通知不得重新暂停贴边收起。
        let active = active
            && unsafe {
                windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as i64 == handle
            };
        if active {
            state.native.shortcut_input.store(handle, Ordering::Release);
        } else {
            let _ = state.native.shortcut_input.compare_exchange(
                handle,
                0,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }
        if active && search.unwrap_or(false) {
            state.native.search_input.store(handle, Ordering::Release);
        } else {
            let _ = state.native.search_input.compare_exchange(
                handle,
                0,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
        }
        match window.label() {
            "company-files" => state
                .native
                .management_windows
                .company
                .store(handle, Ordering::Release),
            "settings" => state
                .native
                .management_windows
                .settings
                .store(handle, Ordering::Release),
            "team-management" => state
                .native
                .management_windows
                .teams
                .store(handle, Ordering::Release),
            "user-management" => state
                .native
                .management_windows
                .users
                .store(handle, Ordering::Release),
            _ => {}
        }
        if active && !search.unwrap_or(false) {
            state.native.cancel_candidates();
        }
    }
    Ok(())
}
#[tauri::command(async)]
fn sync_sequence_map(
    state: State<AppState>,
    window: tauri::Window,
    ids: Vec<Option<String>>,
    loading: bool,
    generation: Option<u64>,
) -> Result<()> {
    if window.label() != "main" {
        return Err("序号列表只能由主窗口同步。".into());
    }
    let mut current = state.sequence_generation.lock().unwrap();
    if let Some(generation) = generation {
        if generation < *current {
            return Ok(());
        }
        *current = generation;
    }
    let ids = ids
        .into_iter()
        .take(10)
        .map(|id| {
            id.filter(|id| {
                if id.starts_with("member:") {
                    return state.teams.member_phrase(id, false).is_ok();
                }
                shanyu_team_model::ContentRef::from_key(id).is_none()
                    || state.teams.phrase(id, false).is_ok()
            })
        })
        .collect();
    *state.native.sequence_map.write().unwrap() = (ids, loading);
    Ok(())
}
#[tauri::command]
fn get_shortcut_candidates(state: State<AppState>) -> Option<native::CandidatePayload> {
    state.native.check_candidates();
    state.native.candidate_payload()
}
#[tauri::command]
fn select_shortcut_candidate(state: State<AppState>, index: usize) -> Result<()> {
    state.native.select_candidate(index)
}
#[tauri::command]
fn cancel_shortcut_candidates(state: State<AppState>) {
    state.native.cancel_candidates();
}
#[tauri::command]
fn resize_shortcut_candidates(
    state: State<AppState>,
    session_id: String,
    layout_key: String,
    width: f64,
    height: f64,
) -> Result<()> {
    state
        .native
        .resize_candidates(&session_id, &layout_key, width, height)
}

/// 原生候选提交复用普通话术发送链路；重新读取活动记录，删除或改绑的旧候选不会发送。
#[tauri::command]
async fn submit_shortcut_candidate(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    index: usize,
    mode: Mode,
) -> Result<DeliveryReport> {
    // 先取走候选，再核对活动记录；已删除或改绑的候选失败后也能退出，长按不会重复提交。
    let (id, payload) = state.native.take_candidate(index)?;
    {
        let current = if id.starts_with("member:") {
            state.teams.member_phrase(&id, false)?
        } else {
            let store = state.store.lock().unwrap();
            let resolved = private_local::resolve_key(&store, &id, "phrase")?;
            store.phrase(&resolved)?
        };
        if !native::parse_shortcut(&current.shortcut)
            .is_ok_and(|shortcut| shortcut.canonical() == payload.shortcut)
        {
            return Err("候选话术的快捷键已变化，请重新触发。".into());
        }
    }
    deliver_content_checked(
        app,
        state,
        id,
        "phrase".into(),
        mode,
        payload.target,
        (
            None,
            payload.member_epoch,
            payload.replacement,
            DeliveryOrigin::Shortcut(payload.previews.get(&payload.phrases[index].id)),
        ),
    )
    .await
}
pub(crate) fn queue_candidate_delivery(app: tauri::AppHandle, index: usize, mode: Mode) {
    tauri::async_runtime::spawn(async move {
        let result =
            submit_shortcut_candidate(app.clone(), app.state::<AppState>(), index, mode).await;
        shortcut_delivery_result(&app, result);
    });
}
pub(crate) fn queue_shortcut_delivery(
    app: tauri::AppHandle,
    id: String,
    mode: Mode,
    target: TargetContext,
) {
    tauri::async_runtime::spawn(async move {
        let result = deliver_content_checked(
            app.clone(),
            app.state::<AppState>(),
            id,
            "phrase".into(),
            mode,
            target,
            (None, None, None, DeliveryOrigin::Window("sequence")),
        )
        .await;
        shortcut_delivery_result(&app, result);
    });
}
fn shortcut_delivery_result(app: &tauri::AppHandle, result: Result<DeliveryReport>) {
    match result {
        Ok(report) => {
            let _ = app.emit("shortcut-delivery", &report);
        }
        Err(error) => {
            log::warn!("快捷键提交失败，原因={}", delivery::failure_reason(&error));
            let _ = app.emit_to(delivery_feedback_window(app), "delivery-click-error", error);
        }
    }
}
#[tauri::command]
fn set_common_dock_height(
    state: State<AppState>,
    window: tauri::Window,
    height: i32,
    above_height: Option<i32>,
) -> Result<()> {
    let above_height = above_height.unwrap_or(0);
    if window.label() != "common-dock"
        || !(28..=420).contains(&height)
        || !(0..=height - 28).contains(&above_height)
    {
        return Err("常用短语横条高度无效。".into());
    }
    *state.native.common_geometry.lock().unwrap() = (height, above_height);
    Ok(())
}
/// 浮层只接受列表窗口的悬停请求，内容从本地库按 ID 读取，前端不能伪造发送或修改数据。
#[tauri::command]
async fn show_phrase_preview(
    state: State<'_, AppState>,
    window: tauri::Window,
    id: String,
    anchor: native::PreviewAnchor,
    source: Option<String>,
) -> Result<()> {
    if !["main", "common-dock", "quick-search"].contains(&window.label()) {
        return Err("当前窗口不能打开话术预览。".into());
    }
    #[cfg(windows)]
    {
        let request = {
            let mut preview = state.native.preview.lock().unwrap();
            preview.request = preview.request.wrapping_add(1);
            let row_id = if id.starts_with("private:") {
                id.rsplit(':').nth(1).unwrap_or(&id)
            } else {
                &id
            };
            preview.pending = Some(row_id.to_owned());
            preview.request
        };
        let app = window.app_handle().clone();
        // 在接收 IPC 时先记录顺序。数据库、共享缓存与附件元数据查询可能等待磁盘，不能阻塞窗口消息。
        tauri::async_runtime::spawn_blocking(move || -> Result<()> {
            let started = std::time::Instant::now();
            let state = app.state::<AppState>();
            if state.native.preview.lock().unwrap().request != request {
                return Ok(());
            }
            if window.label() == "quick-search" {
                quick_search::check_preview_source(&state, &window)?;
            }
            let mut source = source;
            let phrase = if id.starts_with("member:") {
                state.teams.member_phrase(&id, false)?
            } else if shanyu_team_model::ContentRef::from_key(&id).is_some() {
                state.teams.phrase(&id, false)?
            } else {
                let store = state.store.lock().unwrap();
                let id = private_local::resolve_key(&store, &id, "phrase")?;
                let phrase = store.phrase(&id)?;
                if source.is_some() {
                    source = Some(phrase.preview_source("个人话术", store.categories()?.iter()));
                }
                phrase
            };

            let sizes = NativeState::preview_sizes(&phrase);
            if started.elapsed().as_secs() >= 1 {
                log::warn!("读取话术预览耗时 {} 毫秒", started.elapsed().as_millis());
            }
            if state.native.preview.lock().unwrap().request != request {
                return Ok(());
            }
            state.cache_priority.lock().unwrap().preview = Some(id);
            let native = state.native.clone();
            app.run_on_main_thread(move || {
                if native.preview.lock().unwrap().request != request
                    || native.busy.load(Ordering::Acquire)
                {
                    return;
                }
                if let Err(error) =
                    native.show_preview(&window, phrase, anchor, source, request, sizes)
                {
                    log::warn!("显示预览失败：{error}");
                }
            })
            .map_err(|_| "无法刷新预览窗口。".to_string())
        })
        .await
        .map_err(|_| "读取话术预览失败。".to_string())?
    }
    #[cfg(not(windows))]
    Err("话术预览仅支持 Windows。".into())
}
#[tauri::command]
fn get_phrase_preview(
    state: State<AppState>,
    window: tauri::Window,
) -> Result<Option<native::PreviewPayload>> {
    if window.label() != "phrase-preview" {
        return Err("当前窗口不能读取话术预览。".into());
    }
    #[cfg(windows)]
    return Ok(state.native.preview.lock().unwrap().payload.clone());
    #[cfg(not(windows))]
    Ok(None)
}
#[tauri::command]
fn resize_phrase_preview(
    state: State<AppState>,
    window: tauri::Window,
    id: String,
    width: f64,
    height: f64,
) -> Result<()> {
    if window.label() != "phrase-preview" {
        return Err("当前窗口不能调整话术预览。".into());
    }
    #[cfg(windows)]
    return state.native.resize_preview(&id, width, height);
    #[cfg(not(windows))]
    Ok(())
}
#[tauri::command]
fn hide_phrase_preview(state: State<AppState>, id: Option<String>) {
    #[cfg(windows)]
    state.native.hide_preview(id.as_deref());
}
#[tauri::command]
fn save_phrase(
    app: tauri::AppHandle,
    state: State<AppState>,
    phrase: Phrase,
    after_id: Option<String>,
    expected_revision: Option<u64>,
    library_id: Option<String>,
) -> Result<String> {
    checked_phrase_shortcut(&state, &phrase.id, &phrase.shortcut)?;
    shortcut_conflict(
        &state.native.settings.read().unwrap(),
        std::slice::from_ref(&phrase),
    )?;
    let mut store = private_commands::active_store(&state, library_id.as_deref())?;
    if expected_revision.is_some_and(|v| {
        private_local::revision(&store, "phrase", &phrase.id).is_ok_and(|r| r != v)
    }) {
        return Err("话术已更新，请核对新版；当前草稿已保留。".into());
    }
    let editing = !phrase.id.is_empty();
    let library_id = Some(private_local::identity(&store)?);
    let binding_changed = (!editing && after_id.is_some())
        || !phrase.shortcut.is_empty()
        || (editing
            && store
                .conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM phrases WHERE id=?1 AND shortcut<>'')",
                    [&phrase.id],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(store::db_error)?);
    let has_materials = phrase
        .segments
        .iter()
        .flat_map(|s| &s.blocks)
        .any(|b| !matches!(b, Block::Text { .. }));
    let id = store.save_phrase(phrase, after_id.as_deref())?;
    drop(store);
    if binding_changed {
        refresh_bindings(&app, &state)?;
    }
    if has_materials {
        material_cache::wake(&app);
    }
    if editing || after_id.is_none() {
        let route = if editing {
            "phrase-row"
        } else {
            "phrase-added"
        };
        notify_edit(&app, &state, library_id, route, &id)?;
    } else {
        // 新增可能向中间插入并改变其他行的顺序和修订。
        state.private_sync.wake();
        app.emit("library-changed", ())
            .map_err(|e| format!("界面刷新通知失败：{e}"))?;
    }
    Ok(id)
}
/// 列表只携带摘要。快捷键和背景色更新在同一库和修订下读回完整正文，避免把摘要写入数据库。
#[tauri::command]
fn change_phrase_metadata(
    app: tauri::AppHandle,
    state: State<AppState>,
    key: String,
    shortcut: Option<String>,
    background: Option<String>,
) -> Result<String> {
    let (mut phrase, revision, library_id) = {
        let store = state.store.lock().unwrap();
        let id = private_local::resolve_key(&store, &key, "phrase")?;
        (
            store.phrase(&id)?,
            private_local::revision(&store, "phrase", &id)?,
            private_local::identity(&store)?,
        )
    };
    if let Some(value) = shortcut {
        phrase.shortcut = value;
    }
    if let Some(value) = background {
        phrase.background = value;
    }
    save_phrase(app, state, phrase, None, Some(revision), Some(library_id))
}
#[tauri::command]
fn save_category(
    app: tauri::AppHandle,
    state: State<AppState>,
    category: Category,
    library_id: Option<String>,
    color_source: Option<String>,
) -> Result<String> {
    let id = if category.kind == "file" {
        state
            .device_store
            .lock()
            .unwrap()
            .save_category_with_color(category, color_source.as_deref())?
    } else {
        private_commands::active_store(&state, library_id.as_deref())?
            .save_category_with_color(category, color_source.as_deref())?
    };
    notify_edit(&app, &state, library_id, "categories", &id)?;
    Ok(id)
}
#[tauri::command]
fn review_category_colors(
    app: tauri::AppHandle,
    state: State<AppState>,
    library_id: String,
    kind: String,
    items: Vec<store::ColorReview>,
) -> Result<()> {
    match kind.as_str() {
        "file" => state
            .device_store
            .lock()
            .unwrap()
            .review_category_colors(&kind, &items)?,
        "phrase" => private_commands::active_store(&state, Some(&library_id))?
            .review_category_colors(&kind, &items)?,
        _ => return Err("请选择个人话术或文件分类。".into()),
    }
    changed(&app, &state)
}
#[tauri::command]
fn save_common_phrase(
    app: tauri::AppHandle,
    state: State<AppState>,
    phrase: CommonPhrase,
    library_id: Option<String>,
    expected_revision: Option<u64>,
) -> Result<String> {
    let store = private_commands::active_store(&state, library_id.as_deref())?;
    if expected_revision
        .is_some_and(|rev| private_local::revision(&store, "common", &phrase.id).ok() != Some(rev))
    {
        return Err("短语已更新，请核对后重试；草稿已保留。".into());
    }
    let id = store.save_common_phrase(phrase)?;
    drop(store);
    changed(&app, &state)?;
    Ok(id)
}
#[tauri::command]
fn reorder_common_phrases(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
    library_id: Option<String>,
) -> Result<()> {
    private_commands::active_store(&state, library_id.as_deref())?.reorder_common(&ids)?;
    changed(&app, &state)
}
#[tauri::command]
fn delete_category(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    keep_phrases: Option<bool>,
    target_id: Option<String>,
    recycle: Option<bool>,
    library_id: Option<String>,
) -> Result<()> {
    linked_files::check_category_removal(&state, &id)?;
    private_commands::category_store(&state, &id, library_id.as_deref())?.delete_category(
        &id,
        keep_phrases.unwrap_or(false),
        target_id.as_deref(),
        recycle.unwrap_or(true),
    )?;
    changed(&app, &state)
}
#[tauri::command]
fn move_copy_category(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    target_id: String,
    copy: bool,
    library_id: Option<String>,
) -> Result<usize> {
    let count = private_commands::category_store(&state, &id, library_id.as_deref())?
        .move_copy_category(&id, &target_id, copy)?;
    changed(&app, &state)?;
    Ok(count)
}
#[tauri::command]
fn reorder_categories(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
    kind: String,
    parent_id: Option<String>,
    original: Option<Vec<String>>,
    library_id: Option<String>,
) -> Result<()> {
    if kind == "file" {
        state
            .device_store
            .lock()
            .unwrap()
            .reorder_categories(&ids, &kind, parent_id.as_deref())?;
    } else {
        private_commands::active_store(&state, library_id.as_deref())?.reorder_categories_checked(
            &ids,
            &kind,
            parent_id.as_deref(),
            original.as_deref(),
        )?;
    }
    changed(&app, &state)
}
#[tauri::command]
fn reorder_phrases(
    app: tauri::AppHandle,
    state: State<AppState>,
    root_id: String,
    group_id: Option<String>,
    ids: Vec<String>,
    original: Vec<String>,
    library_id: Option<String>,
) -> Result<()> {
    private_commands::active_store(&state, library_id.as_deref())?.reorder_phrases(
        &root_id,
        group_id.as_deref(),
        &ids,
        &original,
    )?;
    changed(&app, &state)
}
#[tauri::command]
fn delete_item(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    kind: String,
    recycle: Option<bool>,
    library_id: Option<String>,
) -> Result<()> {
    if kind == "file" {
        linked_files::check_visible(&state, std::slice::from_ref(&id))?;
        state
            .device_store
            .lock()
            .unwrap()
            .delete_item(&id, &kind, false)?;
    } else {
        private_commands::active_store(&state, library_id.as_deref())?.delete_item(
            &id,
            &kind,
            recycle.unwrap_or(true),
        )?;
    }
    changed(&app, &state)
}
// 大回收站要解码历史记录，后台读库让主线程仍能响应换页和窗口关闭。
#[tauri::command(async)]
fn get_recycle_bin(
    state: State<AppState>,
    query: Option<String>,
    library_id: Option<String>,
) -> Result<Vec<RecycleItem>> {
    private_commands::active_store(&state, library_id.as_deref())?
        .recycle_items(query.as_deref().unwrap_or(""))
}

#[tauri::command]
fn delete_local_content(
    app: tauri::AppHandle,
    state: State<AppState>,
    kind: String,
    ids: Vec<String>,
    recycle: Option<bool>,
    library_id: Option<String>,
    category_ids: Option<Vec<String>>,
) -> Result<usize> {
    let category_ids = if kind == "phrase" {
        category_ids.ok_or("请重新打开删除确认窗口，核对话术及分类后重试。")?
    } else {
        Vec::new()
    };
    let count = if kind == "file" {
        state
            .device_store
            .lock()
            .unwrap()
            .delete_local_content(&kind, &ids, false, &[])?
    } else {
        private_commands::active_store(&state, library_id.as_deref())?.delete_local_content(
            &kind,
            &ids,
            recycle.unwrap_or(true),
            &category_ids,
        )?
    };
    changed(&app, &state)?;
    Ok(count)
}
#[tauri::command(async)]
fn get_recycle_detail(
    state: State<AppState>,
    id: String,
    library_id: Option<String>,
) -> Result<RecycleRecord> {
    private_commands::active_store(&state, library_id.as_deref())?.recycle_record(&id)
}

#[tauri::command]
fn restore_recycled(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
    without_shortcuts: Option<bool>,
    library_id: Option<String>,
) -> Result<usize> {
    let count = private_commands::active_store(&state, library_id.as_deref())?
        .restore_recycled(&ids, without_shortcuts.unwrap_or(false))?;
    changed(&app, &state)?;
    Ok(count)
}
#[tauri::command]
fn remove_recycled(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
    library_id: Option<String>,
) -> Result<()> {
    private_commands::active_store(&state, library_id.as_deref())?.remove_recycled(&ids)?;
    changed(&app, &state)
}
#[tauri::command]
fn empty_recycle(
    app: tauri::AppHandle,
    state: State<AppState>,
    library_id: Option<String>,
    ids: Option<Vec<String>>,
) -> Result<usize> {
    let count = {
        let mut store = private_commands::active_store(&state, library_id.as_deref())?;
        let ids = match ids {
            Some(ids) => ids,
            None => store.recycle_records()?.into_iter().map(|r| r.id).collect(),
        };
        store.clear_recycle_records(&ids)?
    };
    changed(&app, &state)?;
    Ok(count)
}

#[tauri::command]
fn rename_linked_file(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    name: String,
) -> Result<()> {
    linked_files::check_visible(&state, std::slice::from_ref(&id))?;
    state.device_store.lock().unwrap().rename_file(&id, &name)?;
    changed(&app, &state)
}
#[tauri::command]
fn move_linked_files(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
    category_id: String,
) -> Result<()> {
    linked_files::check_visible(&state, &ids)?;
    state
        .device_store
        .lock()
        .unwrap()
        .move_files(&ids, &category_id)?;
    changed(&app, &state)
}
#[tauri::command]
fn remove_linked_files(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
) -> Result<()> {
    linked_files::check_visible(&state, &ids)?;
    state.device_store.lock().unwrap().remove_files(&ids)?;
    changed(&app, &state)
}
#[tauri::command]
fn reorder_files(
    app: tauri::AppHandle,
    state: State<AppState>,
    ids: Vec<String>,
    category_id: String,
) -> Result<()> {
    linked_files::check_visible(&state, &ids)?;
    let status = state.teams.status();
    let all = state.device_store.lock().unwrap().library()?.files;
    let category_files: Vec<_> = all
        .iter()
        .filter(|f| f.category_id == category_id)
        .collect();
    let visible: Vec<_> = category_files
        .iter()
        .filter(|f| linked_files::visible(f, &status))
        .map(|f| f.id.clone())
        .collect();
    if visible.len() != ids.len()
        || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        || ids.iter().any(|id| !visible.contains(id))
    {
        return Err("文件列表已变化，请刷新后重新排序。".into());
    }
    let mut ordered = ids.iter();
    let ids: Vec<_> = category_files
        .iter()
        .map(|f| {
            if linked_files::visible(f, &status) {
                ordered.next().unwrap().clone()
            } else {
                f.id.clone()
            }
        })
        .collect();

    state
        .device_store
        .lock()
        .unwrap()
        .reorder_files(&ids, &category_id)?;
    changed(&app, &state)
}
#[tauri::command]
async fn copy_linked_files(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
) -> Result<()> {
    let _guard = state.delivery.acquire()?;
    let epoch = state.teams.status().session_epoch;
    let files = linked_files::resolve(&app, &state, &ids, None).await?;
    let ctx = if files.iter().any(|f| f.cloud.is_some()) {
        Some(state.teams.company_cached_context(epoch)?)
    } else {
        None
    };
    let paths = files.into_iter().map(|f| f.path).collect::<Vec<_>>();
    let owner = app
        .get_webview_window("main")
        .ok_or("主窗口不存在。")?
        .hwnd()
        .map_err(|e| e.to_string())?
        .0 as i64;
    if let Some(ctx) = ctx {
        state
            .teams
            .with_account(&ctx, || native::copy_files(owner, &paths))
    } else {
        native::copy_files(owner, &paths)
    }
}
#[tauri::command]
async fn open_linked_file(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    reveal: Option<bool>,
) -> Result<()> {
    let epoch = state.teams.status().session_epoch;
    let files = linked_files::resolve(&app, &state, &[id], None).await?;
    if files[0].cloud.is_some() {
        let ctx = state.teams.company_cached_context(epoch)?;
        state.teams.with_account(&ctx, || {
            native::open_file(&files[0].path, reveal.unwrap_or(false))
        })
    } else {
        native::open_file(&files[0].path, reveal.unwrap_or(false))
    }
}
#[tauri::command]
fn move_copy_phrase(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    root_id: String,
    group_id: Option<String>,
    copy: bool,
    library_id: Option<String>,
) -> Result<String> {
    let id = private_commands::active_store(&state, library_id.as_deref())?
        .move_copy(&id, root_id, group_id, copy)?;
    changed(&app, &state)?;
    Ok(id)
}
#[tauri::command]
fn move_phrases(
    app: tauri::AppHandle,
    state: State<AppState>,
    request: store::PhraseMove,
    library_id: Option<String>,
) -> Result<()> {
    private_commands::active_store(&state, library_id.as_deref())?.move_phrases(request)?;
    changed(&app, &state)
}
#[tauri::command]
fn sort_item(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    kind: String,
    position: usize,
    library_id: Option<String>,
) -> Result<()> {
    if kind == "file" {
        linked_files::check_visible(&state, std::slice::from_ref(&id))?;
        state
            .device_store
            .lock()
            .unwrap()
            .sort(&id, &kind, position)?;
    } else {
        private_commands::active_store(&state, library_id.as_deref())?
            .sort(&id, &kind, position)?;
    }
    changed(&app, &state)
}
#[tauri::command]
fn add_files(
    app: tauri::AppHandle,
    state: State<AppState>,
    category_id: String,
    paths: Vec<String>,
) -> Result<()> {
    if paths.is_empty() {
        return Err("请先选择文件。".into());
    }
    state
        .device_store
        .lock()
        .unwrap()
        .add_files(&category_id, paths)?;
    changed(&app, &state)
}
#[tauri::command]
fn relink_file(
    app: tauri::AppHandle,
    state: State<AppState>,
    id: String,
    path: String,
    category_id: String,
) -> Result<()> {
    linked_files::check_visible(&state, std::slice::from_ref(&id))?;
    state
        .device_store
        .lock()
        .unwrap()
        .relink(&id, &path, &category_id)?;
    changed(&app, &state)
}
#[tauri::command(async)]
fn import_images(
    state: State<AppState>,
    paths: Vec<String>,
    library_id: Option<String>,
) -> Result<Vec<Block>> {
    let dir = private_commands::active_store(&state, library_id.as_deref())?
        .dir
        .clone();
    backup::import_images(&dir, &paths)
}
#[tauri::command(async)]
fn import_pasted_images(
    state: State<AppState>,
    images: Vec<Vec<u8>>,
    library_id: Option<String>,
) -> Result<Vec<Block>> {
    let dir = private_commands::active_store(&state, library_id.as_deref())?
        .dir
        .clone();
    backup::import_pasted_images(&dir, &images)
}
#[tauri::command(async)]
fn get_file_icon(state: State<AppState>, path: String) -> Result<String> {
    native::file_icon(&path, &state.store.lock().unwrap().dir)
}
#[tauri::command]
fn delivery_target_status(state: State<AppState>) -> String {
    state.native.delivery_target_status()
}
#[tauri::command]
async fn diagnose_dock(window: tauri::WebviewWindow, state: State<'_, AppState>) -> Result<String> {
    if window.label() != "settings" {
        return Err("请从吸附设置检测窗口。".into());
    }
    let settings = state.native.settings.read().unwrap().clone();
    tauri::async_runtime::spawn_blocking(move || unsafe {
        native::dock_target::diagnose(&settings)
    })
    .await
    .map_err(|_| "窗口检测失败，请重试。")?
}
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClickTarget {
    #[serde(flatten)]
    target: TargetContext,
    #[serde(skip_serializing_if = "Option::is_none")]
    clipboard_sequence: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_epoch: Option<u64>,
}

/// 多个已受理单击可能在第一条执行前就固定了相同序号。只承认紧邻的、同一
/// 目标上的成功点击留下的写入，不能把用户新复制或其他操作的写入当成队列的一部分。
struct ClickWrite {
    operation: u64,
    target: TargetContext,
    initial: u32,
    written: u32,
}
impl ClickWrite {
    fn matches(&self, operation: u64, target: &TargetContext, initial: u32, current: u32) -> bool {
        self.operation + 1 == operation
            && self.target == *target
            && self.initial == initial
            && self.written == current
    }
}

#[tauri::command]
fn get_target(
    app: tauri::AppHandle,
    state: State<AppState>,
    prepare_id: Option<String>,
    for_click: Option<bool>,
) -> Option<ClickTarget> {
    let for_click = for_click.unwrap_or(false);
    let input_epoch = for_click.then(native::delivery_click::input_epoch);
    let clipboard_sequence = for_click.then(native::clipboard_sequence);
    let target = resolve_delivery_target(&state)?;
    if let Some(key) = prepare_id {
        material_cache::prepare_click(app, key);
    }
    Some(ClickTarget {
        target,
        clipboard_sequence,
        input_epoch,
    })
}

#[tauri::command]
fn double_click_time() -> u32 {
    unsafe { windows::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime() }
}

fn resolve_delivery_target(state: &AppState) -> Option<TargetContext> {
    state.native.delivery_target()
}
#[tauri::command]
fn set_delivery_buttons(
    window: tauri::Window,
    state: State<AppState>,
    map: native::DeliveryButtons,
    visible_materials: Option<Vec<String>>,
) -> Result<()> {
    let index = match window.label() {
        "main" => 0,
        "common-dock" => 1,
        _ => return Err("此窗口没有投递按钮。".into()),
    };
    if index == 0 {
        state.cache_priority.lock().unwrap().visible =
            visible_materials.unwrap_or_default().into_iter().collect();
    }
    *state.native.delivery_buttons[index].write().unwrap() = map;
    Ok(())
}
#[tauri::command]
fn native_status(state: State<AppState>) -> Option<String> {
    state.native.error.lock().unwrap().clone().or_else(|| {
        state
            .member_shortcut_conflict
            .lock()
            .unwrap()
            .as_ref()
            .map(|(_, message)| message.clone())
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn deliver_content(
    window: tauri::Window,
    state: State<'_, AppState>,
    id: String,
    kind: String,
    mode: Mode,
    target: Option<ClickTarget>,
    trigger_key: Option<u32>,
    ticket: Option<u64>,
) -> Result<DeliveryReport> {
    let label = window.label();
    let clicked = target
        .as_ref()
        .and_then(|t| t.clipboard_sequence.zip(t.input_epoch));
    let target = target.map(|t| t.target);
    let binding = if label == "main" && kind == "phrase" && mode == Mode::Send {
        state.native.main_dock_binding()?
    } else {
        None
    };
    let (target, origin) = if let Some(binding) = binding {
        let target = match target {
            Some(target) if (target.hwnd, target.pid) == binding => target,
            None if ticket.is_none() => state.native.main_dock_focus(binding)?,
            _ => return Err("点击后的吸附目标已变化，请重新选择话术。".into()),
        };
        (target, DeliveryOrigin::MainDock(ticket))
    } else {
        let target = target
            .or_else(|| resolve_delivery_target(&state))
            .ok_or("请先聚焦目标输入区，再返回闪语使用话术。")?;
        let origin = match ticket {
            Some(ticket) => DeliveryOrigin::Button(label, ticket),
            None => DeliveryOrigin::Window(label),
        };
        (target, origin)
    };
    let origin = match (clicked, ticket) {
        (Some((clipboard, input_epoch)), None) => DeliveryOrigin::RowClick {
            label,
            clipboard,
            input_epoch,
            docked: binding.is_some(),
        },
        _ => origin,
    };
    deliver_content_checked(
        window.app_handle().clone(),
        state,
        id,
        kind,
        mode,
        target,
        (trigger_key, None, None, origin),
    )
    .await
}
enum DeliveryOrigin<'a> {
    Shortcut(Option<&'a variables::Candidate>),
    Window(&'a str),
    RowClick {
        label: &'a str,
        clipboard: u32,
        input_epoch: u64,
        docked: bool,
    },
    Recovery {
        label: &'a str,
        notice: u64,
        indices: &'a [usize],
    },
    Button(&'a str, u64),
    MainDock(Option<u64>),
    QuickSearch {
        session: &'a str,
        library: &'a str,
    },
}

/// 内部候选携带触发时的账号；普通点击沿用既有接口，投递仍统一取得发送锁并核验目标。
async fn deliver_content_checked(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
    kind: String,
    mode: Mode,
    target: TargetContext,
    trigger: (
        Option<u32>,
        Option<u64>,
        Option<native::TriggerInput>,
        DeliveryOrigin<'_>,
    ),
) -> Result<DeliveryReport> {
    let (trigger_key, member_epoch, replacement, origin) = trigger;
    use delivery_feedback::{Phase, Progress, Session};
    use std::time::Instant;
    let started = Instant::now();
    let docked = matches!(
        origin,
        DeliveryOrigin::MainDock(_) | DeliveryOrigin::RowClick { docked: true, .. }
    );
    let clicked = match &origin {
        DeliveryOrigin::RowClick { clipboard, .. } => Some(*clipboard),
        _ => None,
    };
    let button = matches!(
        origin,
        DeliveryOrigin::Button(..) | DeliveryOrigin::MainDock(Some(_))
    );
    let guard = state.delivery.acquire()?;
    state.native.hide_preview(None);
    if !button {
        native::delivery_click::invalidate();
    }
    let operation = guard.operation();
    let recovery = match &origin {
        DeliveryOrigin::Recovery {
            notice, indices, ..
        } => {
            let rest = remaining_for(&state, *notice)?;
            if rest.key != id
                || indices.is_empty()
                || !indices.windows(2).all(|pair| pair[0] < pair[1])
                || !indices.iter().all(|index| rest.indices.contains(index))
            {
                return Err("部分段落已经处理，请重新查看回执。".into());
            }
            Some((*notice, *indices))
        }
        _ => None,
    };
    let candidate = match &origin {
        DeliveryOrigin::Shortcut(value) => *value,
        _ => None,
    };
    let label = match &origin {
        DeliveryOrigin::Shortcut(_) => "shortcut",
        DeliveryOrigin::MainDock(_) => "main",
        DeliveryOrigin::QuickSearch { .. } => quick_search::LABEL,
        DeliveryOrigin::Recovery { label, .. }
        | DeliveryOrigin::RowClick { label, .. }
        | DeliveryOrigin::Window(label)
        | DeliveryOrigin::Button(label, _) => *label,
    };
    let origin_label = match &origin {
        DeliveryOrigin::Shortcut(_) => "快捷键候选",
        DeliveryOrigin::MainDock(Some(_)) => "主窗吸附按钮",
        DeliveryOrigin::MainDock(None) => "主窗吸附",
        DeliveryOrigin::Button("common-dock", _) => "吸附底栏按钮",
        DeliveryOrigin::Button(..) => "主窗按钮",
        DeliveryOrigin::RowClick {
            label: "common-dock",
            ..
        } => "吸附底栏短语",
        DeliveryOrigin::RowClick { .. } if kind == "common" => "主窗常用短语",
        DeliveryOrigin::RowClick { .. } => "主窗话术行",
        DeliveryOrigin::QuickSearch { .. } => "快捷搜索",
        DeliveryOrigin::Recovery { .. } => "中断恢复",
        DeliveryOrigin::Window("sequence") => "序号快捷键",
        DeliveryOrigin::Window(_) => "窗口触发",
    };
    let session = Session(Progress::new(&app, operation, mode));
    let progress = &session.0;
    progress.stage(Phase::Target, 0, 0);
    let _ = app.emit("delivery-busy", true);
    let notice_library = private_local::identity(&state.store.lock().unwrap()).ok();
    let notice_epoch = state.teams.session_epoch();
    if let Some(library) = &notice_library {
        if state.delivery_notices.clear_failures(library, notice_epoch) {
            let _ = app.emit("delivery-notices-changed", ());
        }
    }
    native::consume_delivery_key(trigger_key);
    // 快捷搜索使用会话在触发时固定的窗口和控件；主窗口巡检的最近目标可能是过渡窗口。
    // 实际还焦、等待和每次投递均由驱动核验该会话的 HWND、PID 和真实输入焦点。
    let quick = matches!(origin, DeliveryOrigin::QuickSearch { .. });
    if !quick && !docked && !button && state.native.target.lock().unwrap().as_ref() != Some(&target)
    {
        return Err("目标上下文已变化，请重新聚焦输入区后返回闪语。".into());
    }
    let owner = app
        .get_webview_window("main")
        .ok_or("主窗口已关闭。")?
        .hwnd()
        .map_err(|e| e.to_string())?
        .0 as i64;
    let cancelled = state.delivery.cancelled.clone();
    // 在网络等待前固定剪贴板序号与候选输入，不能把等待期间的新复制当成投递前的初始状态。
    let mut driver = native::WindowsDriver::new(owner, target.clone(), cancelled.clone());
    if let Some(initial) = clicked {
        let current = driver.initial_sequence();
        if initial != current
            && !state
                .last_click_write
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|last| last.matches(operation, &target, initial, current))
        {
            log::warn!("操作编号={operation}，入口={origin_label}，点击后剪贴板已变化，未执行投递");
            return Err("点击后剪贴板已变化，已停止投递并保留新复制。".into());
        }
    }
    driver.set_progress(progress.clone());
    driver.set_origin(origin_label);
    driver.set_trigger_input(replacement);
    // 仅允许当前前台的闪云中心交回焦点，不能借用其他管理窗口或旧的窗口句柄。
    let source = if label == "company-files" && mode == Mode::Insert {
        let center = app.get_webview_window(label).ok_or("闪云中心已关闭。")?;
        let handle = center.hwnd().map_err(|e| e.to_string())?.0 as i64;
        if unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as i64 }
            != handle
        {
            return Err("闪云中心已失焦，请重新选择话术。".into());
        }
        Some(handle)
    } else {
        state.native.delivery_source()
    };
    if let Err(error) =
        driver.configure_chat(docked, source, state.native.clone(), guard.operation())
    {
        log::warn!(
            "投递目标配置失败（{}，模式={}），原因={}",
            driver.diagnostic_context(),
            if mode == Mode::Send {
                "直发"
            } else {
                "插入"
            },
            delivery::failure_reason(&error)
        );
        return Err(error);
    }
    // 快捷搜索可能已经把前台交还给目标，失焦后浮窗会关闭。失败仍须能在主窗或底栏查看。
    let quick_failure = |error: &str| {
        if let (true, Some(library_id)) = (quick, &notice_library) {
            state.delivery_notices.push(delivery_notice::Pending {
                id: operation,
                library_id: library_id.clone(),
                session_epoch: notice_epoch,
                origin: quick_search::LABEL.into(),
                status: "failed".into(),
                remaining: None,
                message: error.to_owned(),
            });
            let _ = app.emit("delivery-notices-changed", ());
        }
    };
    let accepted = (|| -> Result<String> {
        Ok(match origin {
            DeliveryOrigin::RowClick { input_epoch, .. }
                if input_epoch != native::delivery_click::input_epoch() =>
            {
                return Err("点击后会话或输入位置已变化，请核对目标后重新选择。".into());
            }
            DeliveryOrigin::Window(_)
            | DeliveryOrigin::RowClick { .. }
            | DeliveryOrigin::Shortcut(_)
            | DeliveryOrigin::MainDock(None)
            | DeliveryOrigin::Recovery { .. } => label,
            DeliveryOrigin::Button(_, ticket) | DeliveryOrigin::MainDock(Some(ticket)) => {
                driver.bind_click(native::delivery_click::consume(
                    ticket,
                    label,
                    &state.native,
                    &target,
                    docked,
                    mode,
                )?)?;
                label
            }
            DeliveryOrigin::QuickSearch { session, library } => {
                if notice_library.as_deref() != Some(library) || member_epoch != Some(notice_epoch)
                {
                    return Err("账号或个人库已切换，请重新呼出搜索。".into());
                }
                quick_search::accept_delivery(&state, session, guard.operation(), &mut driver)?;
                quick_search::LABEL
            }
        }
        .to_owned())
    })();
    let origin = accepted.inspect_err(|error| {
        log::warn!(
            "投递未受理（{}），原因={}",
            driver.diagnostic_context(),
            delivery::failure_reason(error)
        );
        quick_failure(error);
    })?;
    let remote = id.starts_with("member:") || id.starts_with("team:");
    let selected_indices = recovery.map(|(_, indices)| indices);
    let prepared = delivery::await_preparation(
        delivery_feedback::ACTIVE_DOWNLOAD.scope(progress.download_feedback(), async {
            let phrase = if kind == "phrase" {
                Some(
                    prepare_phrase_delivery(
                        &app,
                        &state,
                        &id,
                        member_epoch,
                        selected_indices,
                        progress,
                    )
                    .await?,
                )
            } else {
                None
            };
            let linked = if kind == "file" {
                Some(
                    linked_files::resolve(&app, &state, std::slice::from_ref(&id), Some(progress))
                        .await?
                        .remove(0),
                )
            } else {
                None
            };
            if linked.as_ref().is_some_and(|f| f.cloud.is_some()) {
                state.teams.begin_company_delivery(notice_epoch)?;
            }
            let store = state.store.lock().unwrap();
            let settings = store.settings()?;
            let segments = match kind.as_str() {
                "phrase" => phrase.ok_or("话术已不存在。")?.segments,
                "common" => {
                    let id = private_local::resolve_key(&store, &id, "common")?;
                    let phrase = store
                        .common_phrases()?
                        .into_iter()
                        .find(|p| p.id == id)
                        .ok_or("常用短语已不存在。")?;
                    vec![Segment {
                        blocks: vec![Block::Text { text: phrase.text }],
                    }]
                }
                "file" => {
                    let file = linked.ok_or("文件关联已不存在。")?;
                    vec![Segment {
                        blocks: vec![Block::File {
                            path: file.path,
                            name: file.name,
                        }],
                    }]
                }
                _ => return Err("内容类型无效。".into()),
            };
            Ok((settings, segments))
        }),
        || {
            if state.teams.session_epoch() != notice_epoch {
                return Err("账号已变化，本次投递已停止，请重新选择话术。".into());
            }
            if docked {
                if state.native.main_dock_binding()? != Some((target.hwnd, target.pid)) {
                    return Err("主窗口吸附目标已变化，本次投递已停止。".into());
                }
            } else if !quick && state.native.target.lock().unwrap().as_ref() != Some(&target) {
                return Err("目标上下文已变化，请重新聚焦输入区后返回闪语。".into());
            }
            driver.check_preparation()
        },
    )
    .await;
    let downloaded = progress.waiting_for_download();
    // 填写期间继续监听原目标和剪贴板。用户主动核对表单的时间不计入后台素材等待。
    let mut filling = std::time::Duration::ZERO;
    let dynamic = kind == "phrase"
        && prepared
            .as_ref()
            .is_ok_and(|(_, segments)| variables::has_variables(segments));
    let mut confirmation =
        dynamic.then(|| variables::Confirmation::new(operation, notice_epoch, &id, &target, mode));
    let prepared = match (prepared, confirmation.as_mut()) {
        (Ok((settings, mut segments)), Some(form)) => {
            let before = Instant::now();
            progress.stage(Phase::Filling, 0, 0);
            let result = delivery::await_preparation(
                variables::fill(
                    &app,
                    &state,
                    owner,
                    &mut segments,
                    Some(form),
                    remote,
                    candidate,
                ),
                || {
                    if state.teams.session_epoch() != notice_epoch {
                        return Err("账号已切换，请重新选择话术。".into());
                    }
                    driver.check_preparation()
                },
            )
            .await;
            filling = before.elapsed();
            // 表单返回时顶层窗口和输入控件可能分两步激活。交接结束前保留表单，
            // 避免销毁 WebView 时系统自行选择下一个窗口，或轮询误判中间的空焦点。
            match result {
                Ok(Some(panel)) => {
                    progress.stage(Phase::Focus, 0, 0);
                    driver
                        .resume_from_form(&app, panel.handle)
                        .await
                        .map(|()| (settings, segments))
                }
                Ok(None) => Ok((settings, segments)),
                Err(error) => Err(error),
            }
        }
        (other, _) => other,
    };
    // 复用发送锁直到阻塞工作线程完成，取消后不让旧任务与新操作共享剪贴板或进度。
    let prepared = match prepared {
        Ok((settings, mut segments)) => {
            let media = segments
                .iter()
                .flat_map(|s| &s.blocks)
                .any(|b| !matches!(b, Block::Text { .. }));
            let result = if media {
                progress.stage(Phase::Assets, 0, 0);
                let app = app.clone();
                let task = tauri::async_runtime::spawn_blocking(move || {
                    let result = driver.prepare_assets(&mut segments, mode, &app);
                    (driver, result.map(|()| (settings, segments)))
                })
                .await;
                match task {
                    Ok((returned, result)) => {
                        driver = returned;
                        result
                    }
                    Err(_) => {
                        state.teams.end_delivery();
                        return Err("素材准备失败，已停止投递。".into());
                    }
                }
            } else {
                driver
                    .prepare_assets(&mut segments, mode, &app)
                    .map(|()| (settings, segments))
            };
            result.and_then(|content| {
                driver.check_preparation()?;
                driver.check_after_wait(downloaded, started.elapsed().saturating_sub(filling))?;
                if state.teams.session_epoch() != notice_epoch {
                    return Err("账号已切换，投递已停止。".into());
                }
                if docked && state.native.main_dock_binding()? != Some((target.hwnd, target.pid)) {
                    return Err("主窗口吸附目标已变化，本次投递已停止。".into());
                }
                if dynamic || media || recovery.is_some() {
                    if id.starts_with("private:") {
                        private_local::resolve_key(&state.store.lock().unwrap(), &id, &kind)?;
                    } else if id.starts_with("member:") {
                        state
                            .teams
                            .member_phrase_segments(&id, true, selected_indices)?;
                    } else if remote {
                        state.teams.phrase_segments(&id, true, selected_indices)?;
                    }
                }
                Ok(content)
            })
        }
        Err(error) => Err(error),
    };
    let prepared = match prepared {
        Ok(content) if driver.needs_chat_activation() => {
            progress.stage(Phase::Focus, 0, 0);
            let (tx, rx) = tokio::sync::oneshot::channel();
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
            let dispatched = app.run_on_main_thread(move || {
                if tx.is_closed() || std::time::Instant::now() >= deadline {
                    return;
                }
                let result = driver.activate_chat();
                let _ = tx.send((driver, result));
            });
            match if dispatched.is_ok() {
                tokio::time::timeout(std::time::Duration::from_millis(500), rx)
                    .await
                    .ok()
                    .and_then(|reply| reply.ok())
            } else {
                None
            } {
                Some((returned_driver, result)) => {
                    driver = returned_driver;
                    result.map(|()| content)
                }
                None => {
                    state.delivery.cancel(Some(guard.operation()));
                    state.teams.end_delivery();
                    return Err("无法请求切换目标焦点。".into());
                }
            }
        }
        other => other,
    };
    let (settings, segments) = match prepared {
        Ok(content) => content,
        Err(error) => {
            log::warn!(
                "投递准备未完成（{}，模式={}，下载={downloaded}，耗时={}ms），原因={}",
                driver.diagnostic_context(),
                if mode == Mode::Send {
                    "直发"
                } else {
                    "插入"
                },
                started.elapsed().as_millis(),
                delivery::failure_reason(&error)
            );
            state.teams.end_delivery();
            if let Some(form) = confirmation {
                form.retain(&app);
            }
            quick_failure(&error);
            return Err(error);
        }
    };
    let event_app = app.clone();
    let prepared_ms = started.elapsed().saturating_sub(filling).as_millis();
    let mut result = tauri::async_runtime::spawn_blocking(move || {
        // 隔离宿主的投递耗时测试只需要素材就绪时间，不采集内容或键盘事件。
        #[cfg(debug_assertions)]
        if test_data_dir().is_some() {
            if let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
                log::info!("隔离投递就绪 {}", now.as_millis());
            }
        }
        let report = delivery::execute(&segments, mode, &settings, &mut driver, &cancelled);
        if report.status != "submitted" {
            log::warn!("操作编号={operation}，结果={}，准备耗时={prepared_ms}ms，下载={downloaded}，填写耗时={}ms", report.status, filling.as_millis());
        }
        (report, driver.written_sequence())
    })
    .await
    .map(|(report, written)| {
        if let (Some(initial), Some(written), "submitted") =
            (clicked, written, report.status.as_str())
        {
            *state.last_click_write.lock().unwrap() = Some(ClickWrite {
                operation,
                target,
                initial,
                written,
            });
        }
        report
    })
    .map_err(|e| format!("发送任务无法完成：{e}"));

    state.teams.end_delivery();
    if let (Some(form), Ok(report)) = (confirmation, &result) {
        if report.status == "failed" && report.last_step == "none" {
            form.retain(&event_app);
        } else if report.touched_segments > 0 {
            form.consume_copy();
        }
    }
    if let Some((notice, indices)) = recovery {
        let touched = result
            .as_ref()
            .map_or(indices.len(), |report| report.touched_segments);
        state.delivery_notices.consume(
            notice,
            &indices[..touched.min(indices.len())],
            result
                .as_ref()
                .map_or(0, |report| report.completed_segments),
        );
        let _ = event_app.emit("delivery-notices-changed", ());
    }
    if let Some(library_id) = notice_library {
        let notice = match &mut result {
            Ok(report) if report.status != "submitted" => {
                report.notice_stored = true;
                report.notice_id = Some(operation);
                Some((
                    report.status.clone(),
                    report
                        .error
                        .clone()
                        .unwrap_or_else(|| "操作已停止。".into()),
                ))
            }
            Err(error) if quick => Some((
                "interrupted".into(),
                format!("{error}。请检查目标输入区后再操作。"),
            )),
            _ => None,
        };
        if let Some((status, message)) = notice {
            let remaining = result.as_ref().ok().and_then(|report| {
                (recovery.is_none()
                    && kind == "phrase"
                    && report.status == "interrupted"
                    && (remote || id.starts_with("private:"))
                    && report.touched_segments < report.total_segments)
                    .then(|| delivery_notice::Remaining {
                        key: id.clone(),
                        indices: (report.touched_segments..report.total_segments).collect(),
                    })
            });
            state.delivery_notices.push(delivery_notice::Pending {
                remaining,
                id: operation,
                library_id,
                session_epoch: notice_epoch,
                origin,
                status,
                message,
            });
            let _ = event_app.emit("delivery-notices-changed", ());
        }
    }
    result
}

/// 主窗口可见时统一使用其底栏，吸附短语栏只在主窗口收起时承接结果。
fn delivery_feedback_window(app: &tauri::AppHandle) -> &'static str {
    delivery_recipient(
        feedback_window_visible(app, "main"),
        feedback_window_visible(app, "common-dock"),
    )
}

fn feedback_window_visible(app: &tauri::AppHandle, label: &str) -> bool {
    app.get_webview_window(label).is_some_and(|window| {
        window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
    })
}
fn delivery_recipient(main_visible: bool, dock_visible: bool) -> &'static str {
    if main_visible {
        "main"
    } else if dock_visible {
        "common-dock"
    } else {
        "main"
    }
}

#[cfg(test)]
mod delivery_feedback_tests {
    use super::{delivery_recipient, ClickTarget, ClickWrite, TargetContext};

    #[test]
    fn only_the_previous_row_can_account_for_a_changed_clipboard() {
        let target = TargetContext {
            hwnd: 7,
            focus: 9,
            pid: 1,
        };
        let last = ClickWrite {
            operation: 4,
            target: target.clone(),
            initial: 21,
            written: 24,
        };
        assert!(last.matches(5, &target, 21, 24));
        assert!(!last.matches(5, &target, 21, 25));
        assert!(!last.matches(5, &target, 20, 24));
        assert!(!last.matches(6, &target, 21, 24));
        assert!(!last.matches(
            5,
            &TargetContext {
                focus: 8,
                ..target.clone()
            },
            21,
            24
        ));
        let plain: ClickTarget =
            serde_json::from_value(serde_json::to_value(&target).unwrap()).unwrap();
        assert_eq!(plain.target, target);
        assert_eq!(plain.clipboard_sequence, None);
        assert_eq!(plain.input_epoch, None);
    }

    #[test]
    fn visible_main_window_owns_feedback_with_dock_fallback() {
        assert_eq!(delivery_recipient(true, true), "main");
        assert_eq!(delivery_recipient(true, false), "main");
        assert_eq!(delivery_recipient(false, true), "common-dock");
        assert_eq!(delivery_recipient(false, false), "main");
    }
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct CommonDeliveryFeedback {
    scope: String,
    kind: String,
    message: String,
    title: Option<String>,
}

#[tauri::command]
fn show_common_delivery_feedback(
    app: tauri::AppHandle,
    window: tauri::Window,
    feedback: CommonDeliveryFeedback,
) -> Result<bool> {
    if window.label() != "common-dock"
        || !matches!(feedback.kind.as_str(), "success" | "warning" | "error")
    {
        return Err("当前窗口无法转交短语操作提示。".into());
    }
    Ok(feedback_window_visible(&app, "main")
        && app
            .emit_to("main", "common-delivery-feedback", feedback)
            .is_ok())
}

#[derive(serde::Serialize)]
struct VisibleDeliveryNotice {
    id: u64,
    remaining: usize,
    recipient: &'static str,
    status: String,
    message: String,
}

#[tauri::command]
fn pending_delivery_notices(
    app: tauri::AppHandle,
    state: State<AppState>,
) -> Result<Vec<VisibleDeliveryNotice>> {
    let library = private_local::identity(&state.store.lock().unwrap())?;
    let epoch = state.teams.status().session_epoch;
    let recipient = delivery_feedback_window(&app);
    Ok(state
        .delivery_notices
        .list(&library, epoch)
        .into_iter()
        .map(|item| VisibleDeliveryNotice {
            id: item.id,
            remaining: item.remaining.as_ref().map_or(0, |r| r.indices.len()),
            recipient,
            status: item.status,
            message: item.message,
        })
        .collect())
}

fn remaining_for(state: &AppState, notice: u64) -> Result<delivery_notice::Remaining> {
    let library = private_local::identity(&state.store.lock().unwrap())?;
    state
        .delivery_notices
        .remaining(notice, &library, state.teams.session_epoch())
}

#[tauri::command]
fn preview_remaining(
    state: State<AppState>,
    window: tauri::Window,
    notice: u64,
) -> Result<Vec<(usize, Segment)>> {
    if !matches!(window.label(), "main" | "common-dock") {
        return Err("当前窗口无法查看回执。".into());
    }
    let rest = remaining_for(&state, notice)?;
    let phrase = if rest.key.starts_with("member:") {
        state.teams.member_phrase(&rest.key, false)?
    } else if rest.key.starts_with("team:") {
        state.teams.phrase(&rest.key, false)?
    } else {
        let store = state.store.lock().unwrap();
        let id = private_local::resolve_key(&store, &rest.key, "phrase")?;
        store.phrase(&id)?
    };
    remaining_for(&state, notice)?;
    rest.indices
        .into_iter()
        .map(|i| {
            phrase
                .segments
                .get(i)
                .cloned()
                .map(|segment| (i, segment))
                .ok_or_else(|| "话术已变更，请重新选择。".into())
        })
        .collect()
}

#[tauri::command]
async fn insert_remaining(
    window: tauri::Window,
    state: State<'_, AppState>,
    notice: u64,
    indices: Vec<usize>,
) -> Result<DeliveryReport> {
    let label = window.label();
    if !matches!(label, "main" | "common-dock") {
        return Err("当前窗口无法处理回执。".into());
    }
    let rest = remaining_for(&state, notice)?;
    let target = resolve_delivery_target(&state).ok_or("请先聚焦目标输入框，再选择插入。")?;
    deliver_content_checked(
        window.app_handle().clone(),
        state,
        rest.key,
        "phrase".into(),
        Mode::Insert,
        target,
        (
            None,
            None,
            None,
            DeliveryOrigin::Recovery {
                label,
                notice,
                indices: &indices,
            },
        ),
    )
    .await
}

#[tauri::command]
fn dismiss_delivery_notice(app: tauri::AppHandle, state: State<AppState>, id: u64) -> Result<()> {
    let library = private_local::identity(&state.store.lock().unwrap())?;
    let epoch = state.teams.status().session_epoch;
    state.delivery_notices.dismiss(id, &library, epoch);
    let _ = app.emit("delivery-notices-changed", ());
    Ok(())
}
#[tauri::command]
fn cancel_delivery(state: State<AppState>, operation_id: Option<u64>) {
    state.delivery.cancel(operation_id);
}

fn clipboard_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf> {
    app.path()
        .app_cache_dir()
        .map(|dir| dir.join("clipboard"))
        .map_err(|_| "无法确定剪贴板素材目录。".into())
}

#[tauri::command]
async fn copy_phrase(app: tauri::AppHandle, state: State<'_, AppState>, id: String) -> Result<()> {
    use delivery_feedback::{Phase, Progress, Session};
    let guard = state.delivery.acquire()?;
    let epoch = state.teams.session_epoch();
    let sequence = native::clipboard_sequence();
    let id = if id.starts_with("member:") || shanyu_team_model::ContentRef::from_key(&id).is_some()
    {
        id
    } else {
        let store = state.store.lock().unwrap();
        let id = private_local::resolve_key(&store, &id, "phrase")?;
        private_local::content_key(&store, "phrase", &id)?
    };
    let owner = app
        .get_webview_window("main")
        .ok_or("主窗口不存在。")?
        .hwnd()
        .map_err(|e| e.to_string())?
        .0 as i64;
    let temp = clipboard_dir(&app)?;
    let session = Session(Progress::new(&app, guard.operation(), Mode::Insert));
    let progress = &session.0;
    progress.stage(Phase::Target, 0, 0);
    let _ = app.emit("delivery-busy", true);
    let prepared = delivery::await_preparation(
        async {
            let mut phrase =
                prepare_phrase_delivery(&app, &state, &id, Some(epoch), None, progress).await?;
            variables::fill(
                &app,
                &state,
                owner,
                &mut phrase.segments,
                None,
                id.starts_with("member:") || id.starts_with("team:"),
                None,
            )
            .await?;
            Ok(phrase)
        },
        || check_phrase_copy(&state, epoch, sequence),
    )
    .await;
    let result = match prepared {
        Ok(phrase) => {
            progress.stage(Phase::Assets, 0, 0);
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = handle.state::<AppState>();
                native::copy_phrase(
                    owner,
                    &phrase.segments,
                    &temp,
                    &state.delivery.cancelled,
                    || check_phrase_copy(&state, epoch, sequence),
                    || {
                        if id.starts_with("member:") {
                            state.teams.member_phrase(&id, true)?;
                        } else if shanyu_team_model::ContentRef::from_key(&id).is_some() {
                            state.teams.phrase(&id, true)?;
                        } else {
                            private_local::resolve_key(
                                &state.store.lock().unwrap(),
                                &id,
                                "phrase",
                            )?;
                        }
                        Ok(())
                    },
                )
            })
            .await
            .unwrap_or_else(|_| Err("无法准备话术剪贴板，请重试。".into()))
        }
        Err(error) => Err(error),
    };
    state.teams.end_delivery();
    if result.is_ok() {
        native::consume_copy(sequence);
    }
    result
}

fn check_phrase_copy(state: &AppState, epoch: u64, sequence: u32) -> Result<()> {
    if native::clipboard_sequence() != sequence {
        return Err("检测到新的复制操作，已保留新的剪贴板内容。".into());
    }
    if state.teams.session_epoch() != epoch {
        return Err("账号已切换，请重新选择要复制的话术。".into());
    }
    if state.delivery.cancelled.load(Ordering::Acquire) {
        return Err("话术复制已停止，请重新选择话术后再试。".into());
    }
    Ok(())
}

/// 复制和投递遵守同一套素材权限、话术版本及下载规则，只有投递入口切换目标及发按键。
async fn prepare_phrase_delivery(
    app: &tauri::AppHandle,
    state: &AppState,
    id: &str,
    member_epoch: Option<u64>,
    indices: Option<&[usize]>,
    progress: &delivery_feedback::Progress,
) -> Result<Phrase> {
    if id.starts_with("member:") {
        state
            .teams
            .check_member_delivery(app, id, member_epoch, indices, progress)
            .await
    } else if shanyu_team_model::ContentRef::from_key(id).is_some() {
        state.teams.check_delivery(app, id, indices, progress).await
    } else {
        state
            .private_sync
            .prepare_delivery(app, id, indices, Some(progress))
            .await
    }
}
#[tauri::command]
fn save_settings(
    app: tauri::AppHandle,
    state: State<AppState>,
    settings: Settings,
    library_id: Option<String>,
) -> Result<()> {
    let members = state.teams.member_view()?;
    let store = private_commands::active_store(&state, library_id.as_deref())?;
    let old = store.settings()?;
    settings.validate()?;
    let mut reserved = settings.clone();
    if settings.sequence_bindings != old.sequence_bindings {
        reserved.sequence_hotkeys = true;
    }
    shortcut_conflict(&reserved, &store.shortcut_phrases()?)?;
    shortcut_conflict(
        &reserved,
        &members
            .phrases
            .into_iter()
            .map(|p| p.phrase)
            .collect::<Vec<_>>(),
    )?;
    state.native.apply_settings(&settings)?;
    if let Err(e) = store.save_settings(&settings) {
        let _ = state.native.apply_settings(&old);
        return Err(e);
    }
    {
        let device = state.device_store.lock().unwrap();
        if device.dir != store.dir {
            let mut values = serde_json::to_value(device.settings()?).map_err(store::db_error)?;
            let incoming = serde_json::to_value(&settings).map_err(store::db_error)?;
            for (key, value) in incoming.as_object().unwrap() {
                if !private_local::is_setting(key) {
                    values[key] = value.clone();
                }
            }
            let device_settings: Settings =
                serde_json::from_value(values).map_err(store::db_error)?;
            device.save_settings(&device_settings)?;
        }
    }
    drop(store);
    changed(&app, &state)
}
#[tauri::command(async)]
fn export_template(path: String) -> Result<()> {
    backup::excel_template(Path::new(&path))
}
#[tauri::command]
fn cache_info(state: State<AppState>) -> u64 {
    let dir = state.store.lock().unwrap().dir.clone();
    ["thumbnails", "temp"]
        .iter()
        .flat_map(|name| fs::read_dir(dir.join(name)).into_iter().flatten())
        .filter_map(|e| e.ok())
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .sum()
}
#[tauri::command(async)]
fn clear_cache(state: State<AppState>, kind: String) -> Result<()> {
    if !["thumbnails", "temp"].contains(&kind.as_str()) {
        return Err("只能清理缩略图和临时文件。".into());
    }
    let root = state
        .store
        .lock()
        .unwrap()
        .dir
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let path = root.join(&kind);
    if path.canonicalize().map_err(|e| e.to_string())? != path {
        return Err("缓存目录指向了其他位置，未执行清理。".into());
    }
    fs::remove_dir_all(&path).map_err(|e| format!("缓存清理失败：{e}"))?;
    fs::create_dir_all(path).map_err(|e| format!("缓存目录无法重建：{e}"))?;
    Ok(())
}
const PROJECT_URL: &str = "https://github.com/thelinyue/QuickPhrase";

// 关于页只允许打开项目主页，避免向 WebView 暴露任意协议或文件的启动入口。
#[tauri::command]
fn open_project_homepage() -> Result<()> {
    open_web_page(PROJECT_URL)
}

fn open_web_page(url: &str) -> Result<()> {
    use windows::{
        core::{w, HSTRING},
        Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(url),
            None,
            None,
            SW_SHOWNORMAL,
        )
    };
    let code = result.0 as isize;
    if code <= 32 {
        return Err(format!(
            "无法打开网页（Windows 错误码 {code}），请复制地址后在浏览器中打开。"
        ));
    }
    Ok(())
}

#[tauri::command]
fn copy_project_address(window: tauri::Window, state: State<AppState>) -> Result<()> {
    let _guard = state.delivery.acquire()?;
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as i64;
    native::copy_text_exact(owner, PROJECT_URL)
}

#[tauri::command]
fn open_directory(state: State<AppState>, kind: String) -> Result<()> {
    let path = if kind == "cache" {
        state.store.lock().unwrap().dir.join("thumbnails")
    } else {
        state.data_directory.lock().unwrap().root()
    };
    std::process::Command::new("explorer.exe")
        .arg(path)
        .spawn()
        .map_err(|e| format!("文件夹无法打开：{e}"))?;
    Ok(())
}
#[tauri::command]
fn get_data_directory(state: State<AppState>) -> data_directory::DirectoryInfo {
    state.data_directory.lock().unwrap().info()
}
/// 更换只保存离线迁移请求；未保存的窗口草稿及主动系统操作完成后才允许重启。
#[tauri::command(async)]
fn change_data_directory(
    app: tauri::AppHandle,
    state: State<AppState>,
    path: String,
) -> Result<()> {
    let handoff = update_activity::InstallHandoff::begin()?;
    let sessions = app.state::<crate::window_sessions::Sessions>();
    if app
        .webview_windows()
        .keys()
        .any(|label| label == "search-history-confirm" || sessions.blocks_restart(label))
    {
        return Err("请先保存并关闭编辑、排序或管理窗口。".into());
    }
    if state.delivery.busy.load(Ordering::Acquire)
        || state.transfer.is_active()
        || state.teams.has_active_company_transfers()
    {
        return Err("请等待发送、导入导出和文件传输完成。".into());
    }
    state
        .data_directory
        .lock()
        .unwrap()
        .prepare(Path::new(&path))?;
    handoff.commit();
    app.request_restart();
    Ok(())
}
#[tauri::command]
fn preview_window_blur(
    window: tauri::Window,
    state: State<AppState>,
    level: Option<u8>,
) -> Result<()> {
    if window.label() != "settings" || level.is_some_and(|value| value > 100) {
        return Err("请在界面设置中调整全局磨砂，范围为 0 到 100。".into());
    }
    state.native.preview_blur(window.app_handle(), level);
    Ok(())
}

/// 首帧只取本机外观，避免排在读库锁之后，也不向占位界面传递业务内容。
#[tauri::command]
fn get_window_layout(state: State<AppState>) -> serde_json::Value {
    let settings = state.native.settings.read().unwrap();
    serde_json::json!({
        "theme": settings.theme,
        "windowsTheme": settings.windows_theme,
        "appearance": settings.appearance,
        "mainBlur": settings.main_blur,
        "glass": state.native.glass(settings.main_blur),
        "fontSize": settings.font_size,
        "showTitle": settings.show_title,
        "showPreview": settings.show_preview,
        "doubleLinePhrases": settings.double_line_phrases,
        "categoryHeight": settings.category_height,
        "categoryLayout": settings.category_layout,
        "categorySidebarWidth": settings.category_sidebar_width,
        "showSearch": settings.show_search,
        "showCommon": settings.show_common,
        "mainTabOrder": settings.main_tab_order,
        "filesFirst": settings.files_first,
        "teamsFirst": settings.teams_first,
    })
}
/// 悬浮页不读取整份库。永久隐藏只修改设备设置，持锁读取最新值，避免覆盖并发设置。
#[tauri::command]
fn hide_minimized_float(
    app: tauri::AppHandle,
    state: State<AppState>,
    permanent: bool,
) -> Result<()> {
    if permanent {
        let store = state.store.lock().unwrap();
        let device = state.device_store.lock().unwrap();
        let previous = private_commands::combined_settings(&store, &device)?;
        let mut next = previous.clone();
        next.show_floating_on_minimize = false;
        let mut device_settings = device.settings()?;
        device_settings.show_floating_on_minimize = false;
        state.native.apply_settings(&next)?;
        if let Err(error) = device.save_settings(&device_settings) {
            let _ = state.native.apply_settings(&previous);
            return Err(error);
        }
        drop(device);
        drop(store);
        refreshed(&app, &state)?;
    }
    state.native.hide_float();
    Ok(())
}
#[tauri::command]
fn window_action(
    app: tauri::AppHandle,
    state: State<AppState>,
    action: String,
    search_id: Option<u64>,
) -> Result<()> {
    match action.as_str() {
        "hide" => state.native.hide(),
        "search" | "common" | "settings" => state.native.show(&action),
        "move-left" | "move-right" => state.native.move_side(action == "move-left"),
        "finish-search" => state
            .native
            .finish_search(search_id.ok_or("搜索已结束，请重新打开。")?),
        "show" => state.native.show("show"),
        "start-using" => {
            if let Some(guide) = app.get_webview_window("usage-guide") {
                let native = state.native.clone();
                // 关闭前台窗口会触发 Windows 焦点还原；销毁后再唤起，避免还原覆盖主窗口激活。
                guide.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        native.show("show");
                    }
                });
                guide.close().map_err(|_| "使用指引暂时无法关闭。")?;
            } else {
                state.native.show("show");
            }
        }
        "minimize" => state.native.minimize(),
        "exit" => {
            exit_application(&app, &state);
        }
        _ => return Err("窗口操作无效。".into()),
    }
    Ok(())
}
fn exit_application(app: &tauri::AppHandle, state: &AppState) {
    state.native.persist_float_position();
    state.teams.stop_company_uploads();
    state.native.running.store(false, Ordering::Release);
    app.exit(0);
}
#[tauri::command]
fn report_error(message: String) {
    log::error!(
        "客户端错误：{}",
        message.chars().take(2000).collect::<String>()
    );
}
#[tauri::command(async)]
fn export_logs(app: tauri::AppHandle, state: State<AppState>, path: String) -> Result<u64> {
    let dir = state.data_directory.lock().unwrap().root();
    let version = app.package_info().version.to_string();
    logging::export(&dir, Path::new(&path), &version)
}

/// 隔离验收目录优先读取 QUICKPHRASE_TEST_DATA_DIR，并兼容旧环境变量 SHANYU_TEST_DATA_DIR。
pub(crate) fn test_data_dir() -> Option<std::ffi::OsString> {
    std::env::var_os("QUICKPHRASE_TEST_DATA_DIR")
        .or_else(|| std::env::var_os("SHANYU_TEST_DATA_DIR"))
}

pub fn run() {
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    // Debug 验收使用独立单实例标识与用户数据，避免接管正在运行的正式客户端。
    #[cfg(debug_assertions)]
    if test_data_dir().is_some() {
        context.config_mut().identifier.push_str(".qa");
    }
    // 显式使用稳定的 Windows 应用身份，让快捷方式、任务栏和通知识别同一产品。
    // 启动器造成的任务管理器父子分组仍由 Windows 决定，不为显示分组重启进程。
    #[cfg(windows)]
    {
        let identity: Vec<u16> = context
            .config()
            .identifier
            .encode_utf16()
            .chain(Some(0))
            .collect();
        if let Err(error) = unsafe {
            windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(
                windows::core::PCWSTR(identity.as_ptr()),
            )
        } {
            eprintln!("Windows 应用标识设置失败：{error}");
        }
    }
    let launch = Arc::new(startup::LaunchIntent::new(
        !std::env::args().any(|arg| arg == "--autostart"),
    ));
    let duplicate_launch = launch.clone();
    tauri::Builder::default()
        .manage(launch.clone())
        .manage(window_sessions::Sessions::default())
        // 重复手动启动复用现有窗口；自启不能解除用户的手动隐藏。
        .plugin(tauri_plugin_single_instance::init(move |app, args, _| {
            if !args.iter().any(|arg| arg == "--autostart") {
                duplicate_launch.request_show();
                startup::dispatch(app, &duplicate_launch);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .on_page_load(|_webview, _payload| {
            #[cfg(windows)]
            {
                native::apply_window_corners(&_webview.window());
                if matches!(_payload.event(), tauri::webview::PageLoadEvent::Started)
                    && _webview.label() != "main"
                {
                    if let (Some(state), Some(window)) = (
                        _webview.try_state::<AppState>(),
                        _webview.get_webview_window(_webview.label()),
                    ) {
                        let mut settings = state.native.settings.read().unwrap().clone();
                        settings.main_blur = state.native.glass(settings.main_blur).level;
                        windows_theme::prepare(&window, &settings);
                    }
                }
            }
        })
        .setup(move |app| {
            let frame = startup::first_frame(app.handle(), "main");
            #[cfg(windows)]
            windows_theme::observe(app.handle());
            #[cfg(windows)]
            app.manage(wecom_replies::ReplySource(Arc::new(
                wecom_replies::native::NativeReader,
            )));
            let dir = app.path().app_local_data_dir()?;
            #[cfg(debug_assertions)]
            let dir = test_data_dir().map(std::path::PathBuf::from).unwrap_or(dir);
            let window_size_dir = dir.clone();
            let mut data_directory =
                data_directory::DataDirectory::startup(&dir).map_err(std::io::Error::other)?;
            let dir = data_directory.root();
            logging::init(&dir);
            let fresh = !store::database_exists(&dir);
            let device_store = Store::open(&dir).map_err(std::io::Error::other)?;
            startup::initialize_guide(&device_store, fresh).map_err(std::io::Error::other)?;
            let private_sync = private_sync::PrivateSync::new(&dir);
            let store = private_sync
                .startup(&device_store)
                .map_err(std::io::Error::other)?;
            let settings = private_commands::combined_settings(&store, &device_store)
                .map_err(std::io::Error::other)?;
            app.asset_protocol_scope()
                .allow_directory(dir.join("images"), true)?;
            app.asset_protocol_scope()
                .allow_directory(dir.join("thumbnails"), true)?;
            app.asset_protocol_scope()
                .allow_directory(dir.join("private"), true)?;
            let delivery = Arc::new(delivery::DeliveryState::default());
            let native = Arc::new(NativeState::new(
                settings.clone(),
                delivery.busy.clone(),
                delivery.cancelled.clone(),
            ));
            let teams = team::TeamClient::new(&dir).map_err(std::io::Error::other)?;
            data_directory
                .finish_cleanup()
                .map_err(std::io::Error::other)?;
            let show_directory_result = data_directory.show_result;
            let updater = updater::Updater::new(&device_store, &app.package_info().version);
            app.manage(variables::Prompts::default());
            app.manage(AppState {
                mcp: mcp::Mcp::default(),
                updater,
                data_directory: Mutex::new(data_directory),
                store: Mutex::new(store),
                device_store: Mutex::new(device_store),
                private_sync: private_sync.clone(),
                material_cache: tokio::sync::Notify::new(),
                cache_priority: Mutex::default(),
                transfer: transfer::TransferState::default(),
                delivery,
                last_click_write: Mutex::default(),
                delivery_notices: delivery_notice::DeliveryNotices::default(),
                native: native.clone(),
                teams,
                sequence_generation: Mutex::new(0),
                member_shortcut_conflict: Mutex::default(),
                search_requests: Default::default(),
            });
            match native.window_size.lock().unwrap().load(window_size_dir) {
                Ok(Some(size)) => {
                    if let Some(window) = app.get_webview_window("main") {
                        window.set_size(tauri::LogicalSize::new(size.width, size.height))?;
                    }
                }
                Ok(None) => {}
                Err(error) => log::warn!("{error}"),
            }
            // 先恢复本机和离线成员绑定。利用预览、搜索窗口创建的时间准备主窗数据。
            refresh_bindings(app.handle(), &app.state::<AppState>())
                .map_err(std::io::Error::other)?;
            let preload = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let state = preload.state::<AppState>();
                let _ = state.store.lock().unwrap().phrase_index();
            });
            updater::start_background(app.handle().clone());
            mcp::start(app.handle().clone());
            // 无激活浮层可以滚动和关闭，查看正文不会替换当前聊天输入目标。
            let preview = tauri::WebviewWindowBuilder::new(
                app,
                "phrase-preview",
                tauri::WebviewUrl::App("index.html#phrase-preview".into()),
            )
            .title("话术预览 · 闪语")
            .transparent(true)
            .no_redirection_bitmap(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .inner_size(300.0, 160.0)
            .decorations(false)
            .shadow(false)
            .resizable(false)
            .skip_taskbar(true)
            .focused(false)
            .focusable(false)
            .always_on_top(true)
            .visible(false)
            .general_autofill_enabled(false)
            .browser_accelerator_keys(false)
            .build()?;
            let search =
                quick_search::prepare_window(app.handle()).map_err(std::io::Error::other)?;
            #[cfg(windows)]
            for window in [&preview, &search] {
                windows_theme::prepare(window, &settings);
            }
            material_cache::wake(app.handle());
            native.start(app.handle()).map_err(std::io::Error::other)?;
            team_commands::start(app.handle());
            private_sync.start(app.handle().clone());
            material_cache::start(app.handle().clone());
            if let Some(window) = app.get_webview_window("main") {
                native::install_webview_shortcuts(&window, native.clone())
                    .map_err(std::io::Error::other)?;
            }
            use tauri::{
                menu::{Menu, MenuItem},
                tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
            };
            let items = [
                MenuItem::with_id(app, "toggle", "显示／隐藏闪语", true, None::<&str>)?,
                MenuItem::with_id(app, "search", "搜索话术", true, None::<&str>)?,
                MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?,
                MenuItem::with_id(app, "exit", "退出闪语", true, None::<&str>)?,
            ];
            let menu = Menu::with_items(
                app,
                &items
                    .iter()
                    .map(|i| i as &dyn tauri::menu::IsMenuItem<_>)
                    .collect::<Vec<_>>(),
            )?;
            let mut tray = TrayIconBuilder::with_id("main-tray")
                .tooltip("闪语")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    let state = app.state::<AppState>();
                    match event.id.as_ref() {
                        "toggle" => state.native.toggle(),
                        "search" => state.native.show("search"),
                        "settings" => state.native.show("settings"),
                        "exit" => exit_application(app, &state),
                        _ => {}
                    }
                })
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        tray.app_handle().state::<AppState>().native.toggle();
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            if let Some(window) = app.get_webview_window("main") {
                window.set_always_on_top(settings.pinned)?;
                window.set_resizable(settings.free_resize)?;
                #[cfg(windows)]
                windows_theme::prepare(&window, &settings);
                // 主窗口为窄侧栏，配置中禁用最大化，避免标题栏双击与吸附定位分离外框和 WebView 尺寸。
                // 保留独立编辑／排序窗口的最大化能力，以及主窗口的拖动、拉宽和最小化。
                // 自启只跟随；手动启动通过同一原生队列恢复并显示，无目标时独立打开。
            }
            launch.services_ready();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = frame.await;
                launch.page_ready();
                handle
                    .state::<AppState>()
                    .native
                    .main_frame_ready
                    .store(true, std::sync::atomic::Ordering::Release);
                startup::dispatch(&handle, &launch);
            });
            log::info!(
                "闪语 v{} 已启动，用户数据目录：{}",
                app.package_info().version,
                dir.display()
            );
            if show_directory_result {
                let mut url = String::from("index.html#settings?tab=数据管理");
                if !cfg!(debug_assertions) || test_data_dir().is_none() {
                    url.push_str("&present=1");
                }
                window_sessions::settings_builder(app.handle(), url).build()?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            variables::window_event(window, event);
            search_history_confirm::window_event(window, event);
            quick_search::window_event(window, event);
            let sessions = window.state::<window_sessions::Sessions>();
            if matches!(event, tauri::WindowEvent::Destroyed) {
                sessions.destroyed(window.label());
            }
            if let Some(state) = window.try_state::<AppState>() {
                if window.label() == "settings" && matches!(event, tauri::WindowEvent::Destroyed) {
                    state.native.preview_blur(window.app_handle(), None);
                }
                if matches!(event, tauri::WindowEvent::Focused(false)) {
                    if let Ok(handle) = window.hwnd() {
                        // 原生失焦立即释放本窗口的输入标记，不清除另一窗口刚取得的输入锁。
                        for input in [&state.native.shortcut_input, &state.native.search_input] {
                            let _ = input.compare_exchange(
                                handle.0 as i64,
                                0,
                                Ordering::AcqRel,
                                Ordering::Acquire,
                            );
                        }
                    }
                }
                // 隐藏产生的失焦事件可能晚于会话结束，先清理输入标记，再跳过管理窗口登记。
                if sessions.idle(window.label()) {
                    return;
                }
                if window.label() == "file-editor" || window.label().starts_with("company-picker-")
                {
                    let mut files = state.native.management_windows.file_windows.lock().unwrap();
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        files.remove(window.label());
                    } else {
                        files.insert(window.label().to_owned());
                    }
                }
                let management_window = match window.label() {
                    "search-history-confirm" => {
                        Some(&state.native.management_windows.search_history_confirm)
                    }
                    "company-files" => Some(&state.native.management_windows.company),
                    "settings" => Some(&state.native.management_windows.settings),
                    "team-management" => Some(&state.native.management_windows.teams),
                    "user-management" => Some(&state.native.management_windows.users),
                    _ => None,
                };
                if let Some(management_window) = management_window {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        let handle = management_window.swap(0, Ordering::AcqRel);
                        let _ = state.native.shortcut_input.compare_exchange(
                            handle,
                            0,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        );
                        let _ = state.native.search_input.compare_exchange(
                            handle,
                            0,
                            Ordering::AcqRel,
                            Ordering::Acquire,
                        );
                    } else if let Ok(handle) = window.hwnd() {
                        management_window.store(handle.0 as i64, Ordering::Release);
                    }
                }
            }
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.state::<AppState>();
                    if state.native.settings.read().unwrap().tray {
                        api.prevent_close();
                        state.native.hide();
                    }
                }
            }
        })
        .invoke_handler(|invoke| {
            #[cfg(debug_assertions)]
            if invoke.message.command() == "qa_load_update" {
                let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool =
                    tauri::generate_handler![updater::qa_load_update];
                return handler(invoke);
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                quick_search::get_quick_search_session,
                quick_search::resize_quick_search,
                quick_search::close_quick_search,
                quick_search::deliver_quick_search,
                search_history_confirm::open_search_history_confirm,
                search_history_confirm::close_search_history_confirm,
                common_menu::open_common_menu,
                common_menu::close_common_menu,
                updater::get_update_status,
                updater::save_update_config,
                updater::probe_update_store,
                updater::check_update,
                updater::download_update,
                updater::open_update_window,
                updater::cancel_update,
                updater::install_update,
                updater::open_update_download_directory,
                updater::ensure_update_idle,
                search_history::get_search_history,
                search_history::record_search_history,
                search_history::clear_search_history,
                startup::get_usage_guide_state,
                startup::mark_usage_guide_shown,
                search_match::search_guide,
                cloud_commands::get_cloud_commands,
                cloud_commands::get_cloud_command,
                cloud_commands::save_cloud_command,
                cloud_commands::manage_cloud_command,
                cloud_commands::copy_cloud_command,
                company_commands::get_company_files,
                linked_files::add_cloud_files,
                linked_files::rename_company_file,
                company_commands::prepare_company_upload,
                company_commands::enqueue_company_uploads,
                company_commands::upload_company_file,
                company_commands::query_company_upload,
                company_commands::get_company_transfers,
                company_commands::clear_company_transfers,
                company_commands::download_company_file,
                company_commands::cancel_company_transfer,
                company_commands::manage_company_file,
                company_commands::save_company_private_phrase,
                company_commands::save_company_file_as,
                private_commands::get_private_status,
                private_commands::set_private_sync_interval,
                private_commands::get_private_settings,
                private_commands::preview_private_sync,
                private_commands::confirm_private_sync,
                private_commands::cancel_private_sync_preview,
                private_commands::pause_private_sync,
                private_commands::get_private_conflicts,
                private_commands::resolve_private_conflict,
                private_commands::apply_private_settings,
                private_commands::download_private_materials,
                private_commands::backup_private_server,
                team_commands::get_team_status,
                team::knowledge::cloud_workspace,
                team::knowledge::search_cloud_catalog,
                team::knowledge::open_cloud_workspace,
                team::knowledge::get_team_knowledge,
                team::knowledge::knowledge_file,
                team_preferences::get_default_team,
                team_preferences::set_default_team,
                team_commands::get_team_view,
                team_commands::team_login,
                team_commands::test_team_addresses,
                team_commands::set_team_backup,
                team_commands::team_registration,
                team_commands::team_register,
                team_commands::team_logout,
                team_commands::team_refresh,
                team_commands::team_change_password,
                team_commands::save_team_phrase,
                team_commands::save_team_category,
                team_commands::delete_team_content,
                team_commands::get_team_recycle,
                team_commands::restore_team_record,
                team_commands::purge_team_record,
                team_commands::empty_team_recycle,
                team_commands::prepare_team_phrase,
                team_commands::preload_team_images,
                team_commands::copy_team_to_private,
                team_commands::publish_private_to_team,
                team_commands::team_admin,
                team_commands::backup_team_server,
                team_commands::search_scoped_content,
                team_commands::quick_phrase_rows,
                member_commands::get_member_view,
                member_commands::get_member_overview,
                member_commands::save_member_share,
                member_commands::set_member_subscription,
                member_commands::set_member_sources,
                member_commands::download_member_materials,
                get_library,
                window_sessions::begin_window_session,
                window_sessions::open_settings_window,
                window_sessions::window_session,
                window_sessions::finish_window_session,
                window_sessions::release_idle_window,
                refresh_linked_files,
                private_commands::get_window_library,
                search_content,
                save_phrase,
                change_phrase_metadata,
                validate_phrase_shortcut,
                save_member_shortcut,
                set_shortcut_input,
                sync_sequence_map,
                get_window_layout,
                preview_window_blur,
                hide_minimized_float,
                get_shortcut_candidates,
                select_shortcut_candidate,
                submit_shortcut_candidate,
                cancel_shortcut_candidates,
                resize_shortcut_candidates,
                set_common_dock_height,
                show_phrase_preview,
                get_phrase_preview,
                resize_phrase_preview,
                hide_phrase_preview,
                save_category,
                review_category_colors,
                save_common_phrase,
                reorder_common_phrases,
                delete_category,
                move_copy_category,
                reorder_categories,
                reorder_phrases,
                delete_item,
                delete_local_content,
                get_recycle_bin,
                get_recycle_detail,
                restore_recycled,
                remove_recycled,
                empty_recycle,
                rename_linked_file,
                move_linked_files,
                remove_linked_files,
                reorder_files,
                copy_linked_files,
                open_linked_file,
                move_copy_phrase,
                move_phrases,
                sort_item,
                add_files,
                relink_file,
                import_images,
                import_pasted_images,
                get_file_icon,
                delivery_target_status,
                diagnose_dock,
                get_target,
                double_click_time,
                set_delivery_buttons,
                native_status,
                deliver_content,
                pending_delivery_notices,
                show_common_delivery_feedback,
                dismiss_delivery_notice,
                preview_remaining,
                insert_remaining,
                cancel_delivery,
                copy_phrase,
                variables::check_variable,
                variables::variable_form,
                variables::fill_from_clipboard,
                variables::submit_variables,
                save_settings,
                settings_commands::patch_settings,
                transfer::preview_import,
                transfer::has_legacy_private_content,
                transfer::preview_legacy_private_content,
                transfer::has_wecom_reply_source,
                transfer::wecom_reply_accounts,
                transfer::preview_wecom_replies,
                transfer::confirm_import,
                transfer::export_data,
                transfer::cancel_data_transfer,
                transfer::get_import_pending,
                transfer::discard_import,
                transfer::check_import_result,
                transfer::refresh_import_preview,
                export_template,
                cache_info,
                clear_cache,
                open_project_homepage,
                copy_project_address,
                open_directory,
                get_data_directory,
                change_data_directory,
                mcp::get_mcp_status,
                mcp::patch_mcp_settings,
                mcp::reset_mcp_token,
                mcp::get_mcp_connection,
                window_action,
                native::set_edge_color,
                windows_theme::apply_windows_theme,
                windows_theme::finish_window_frame,
                windows_theme::open_transparency_settings,
                export_logs,
                report_error
            ];
            handler(invoke)
        })
        .build(context)
        .unwrap_or_else(|error| {
            native::startup_error(&format!(
                "闪语启动失败：{error}\n请检查 WebView2 运行时及用户数据目录权限。"
            ));
            std::process::exit(1);
        })
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                if let Some(state) = app.try_state::<AppState>() {
                    state.native.remember_main_size(true);
                }
            }
        });
}
