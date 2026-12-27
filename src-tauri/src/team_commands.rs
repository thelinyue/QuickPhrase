//! 共享话术 IPC 接口。这里只负责本地类型转换，权限最终由服务端逐次决定。
use crate::{model::*, team, AppState};
use reqwest::Method;
use shanyu_team_model as wire;
use tauri::{Manager, State};

#[tauri::command]
pub fn get_team_status(state: State<AppState>) -> team::Status {
    state.teams.status()
}
// 大库的视图构造和摘要裁剪放到后台，避免阻塞窗口绘制和切库操作。
#[tauri::command(async)]
pub fn get_team_view(
    state: State<AppState>,
    team_id: String,
    summary: Option<bool>,
) -> Result<team::View> {
    let mut view = state.teams.view(&team_id)?;
    if summary.unwrap_or(false) {
        for item in &mut view.phrases {
            item.phrase.retain_summary();
        }
    }
    Ok(view)
}
#[tauri::command]
pub async fn test_team_addresses(
    state: State<'_, AppState>,
    server: String,
    backup_server: String,
) -> Result<serde_json::Value> {
    state.teams.test_addresses(server, backup_server).await
}
#[tauri::command]
pub async fn set_team_backup(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    backup_server: String,
) -> Result<()> {
    state
        .teams
        .set_backup(&app, session_epoch, backup_server)
        .await
}
#[tauri::command]
pub async fn team_registration(
    state: State<'_, AppState>,
    server: String,
    backup_server: Option<String>,
) -> Result<serde_json::Value> {
    state
        .teams
        .registration_request(&server, backup_server, None)
        .await
}
#[tauri::command]
pub async fn team_register(
    state: State<'_, AppState>,
    server: String,
    backup_server: Option<String>,
    username: String,
    password: String,
    invitation: Option<String>,
    review: Option<bool>,
) -> Result<serde_json::Value> {
    // 仅在新版服务声明对应模式时增加字段，兼容拒绝未知字段的旧服务。
    let mut request = serde_json::json!({"username":username,"password":password});
    if let Some(code) = invitation {
        request["invitation"] = code.into();
    }
    if review == Some(true) {
        request["review"] = true.into();
    }
    state
        .teams
        .registration_request(&server, backup_server, Some(request))
        .await
}
#[tauri::command]
pub async fn team_login(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    server: String,
    backup_server: Option<String>,
    username: String,
    password: String,
) -> Result<team::Status> {
    let result = state
        .teams
        .login(&app, server, backup_server, username, password)
        .await?;
    state.private_sync.account_changed(&app)?;
    Ok(result)
}
#[tauri::command]
pub async fn team_logout(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<()> {
    state.teams.logout(&app).await
}
#[tauri::command]
pub async fn team_refresh(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<()> {
    state.teams.network_changed();
    state.teams.refresh_authorization(&app).await
}
#[tauri::command]
pub async fn team_change_password(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    request: wire::PasswordChange,
) -> Result<()> {
    state.teams.change_password(&app, request).await
}
#[tauri::command]
pub async fn save_team_phrase(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    draft: team::Draft,
) -> Result<()> {
    state.teams.save_phrase(&app, draft).await
}
#[tauri::command]
pub async fn save_team_category(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    team_id: String,
    expected_version: u64,
    expected_lifecycle_version: u64,
    category: Category,
) -> Result<()> {
    state
        .teams
        .save_category(
            &app,
            &team_id,
            expected_version,
            expected_lifecycle_version,
            category,
        )
        .await
}
#[tauri::command]
pub async fn delete_team_content(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    team_id: String,
    request: wire::DeleteRequest,
) -> Result<()> {
    state.teams.delete(&app, &team_id, request).await
}
#[tauri::command]
pub async fn get_team_recycle(
    state: State<'_, AppState>,
    team_id: String,
    query: Option<String>,
    session_epoch: Option<u64>,
    expected_lifecycle_version: Option<u64>,
) -> Result<Vec<wire::RecycleRecord>> {
    let mut rows = state
        .teams
        .recycle(&team_id, session_epoch, expected_lifecycle_version)
        .await?;
    rows.retain(|r| {
        crate::recycle::matches_query(
            &format!(
                "{} {} {}",
                r.label,
                r.categories
                    .iter()
                    .map(|c| c.name.as_str())
                    .collect::<Vec<_>>()
                    .join(" "),
                r.phrases
                    .iter()
                    .map(|p| format!(
                        "{} {}",
                        p.title,
                        p.segments
                            .iter()
                            .flat_map(|s| &s.blocks)
                            .map(|b| match b {
                                wire::Block::Text { text } => text.as_str(),
                                wire::Block::Image { name, .. }
                                | wire::Block::File { name, .. } => name.as_str(),
                            })
                            .collect::<Vec<_>>()
                            .join(" ")
                    ))
                    .collect::<Vec<_>>()
                    .join(" ")
            ),
            query.as_deref().unwrap_or(""),
        )
    });
    rows.sort_by_key(|r| std::cmp::Reverse(r.deleted_at));
    Ok(rows)
}
#[tauri::command]
pub async fn restore_team_record(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    team_id: String,
    id: String,
    expected_version: u64,
    expected_lifecycle_version: u64,
    session_epoch: Option<u64>,
) -> Result<()> {
    state
        .teams
        .restore(
            &app,
            &team_id,
            &id,
            expected_version,
            expected_lifecycle_version,
            session_epoch,
        )
        .await
}
#[tauri::command]
pub async fn purge_team_record(
    state: State<'_, AppState>,
    team_id: String,
    id: String,
    expected_lifecycle_version: u64,
    session_epoch: Option<u64>,
) -> Result<()> {
    state
        .teams
        .purge(&team_id, &id, expected_lifecycle_version, session_epoch)
        .await
}
#[tauri::command]
pub async fn empty_team_recycle(
    state: State<'_, AppState>,
    team_id: String,
    ids: Vec<String>,
    expected_lifecycle_version: u64,
    session_epoch: Option<u64>,
) -> Result<usize> {
    state
        .teams
        .empty_recycle(
            &team_id,
            wire::ClearRecycleRequest {
                ids,
                expected_lifecycle_version,
            },
            session_epoch,
        )
        .await
}
#[tauri::command]
pub async fn prepare_team_phrase(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<()> {
    state.teams.prepare(&app, &id).await
}
#[tauri::command]
pub fn preload_team_images(
    app: tauri::AppHandle,
    state: State<AppState>,
    team_id: String,
    ids: Vec<String>,
) {
    state.teams.preload(app, team_id, ids);
}
#[tauri::command]
pub async fn copy_team_to_private(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<()> {
    state.teams.copy_to_private(&app, &id).await
}
#[tauri::command]
pub async fn publish_private_to_team(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    team_id: String,
    id: String,
    kind: String,
) -> Result<()> {
    let mut library = state.store.lock().unwrap().library()?;
    library.phrases.retain(|p| {
        if kind == "phrase" {
            p.id == id
        } else {
            p.root_id == id
        }
    });
    if kind != "phrase" && kind != "category" {
        return Err("复制类型无效。".into());
    }
    library.categories.retain(|c| {
        if kind == "category" {
            c.id == id || c.parent_id.as_ref() == Some(&id)
        } else {
            library
                .phrases
                .iter()
                .any(|p| p.root_id == c.id || p.group_id.as_ref() == Some(&c.id))
        }
    });
    if library.categories.is_empty() {
        return Err("来源已不存在。".into());
    }
    library.files.clear();
    library.common_phrases.clear();
    state.teams.copy_from_private(&app, &team_id, library).await
}
#[tauri::command]
pub async fn team_admin(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    action: String,
    id: Option<String>,
    team_id: Option<String>,
    request: Option<serde_json::Value>,
    session_epoch: Option<u64>,
) -> Result<serde_json::Value> {
    let id = id.unwrap_or_default();
    let team = team_id.unwrap_or_default();
    for value in [&id, &team] {
        if !value.is_empty() && uuid::Uuid::parse_str(value).is_err() {
            return Err("账号或共享话术ID无效。".into());
        }
    }
    let (method, path) = match action.as_str() {
        "users" => (Method::GET, "users".into()),
        "registration" => (Method::GET, "registration".into()),
        "set-registration" => (Method::PUT, "registration".into()),
        "create-user" => (Method::POST, "users".into()),
        "update-user" => (Method::PUT, format!("users/{id}")),
        "create-team" => (Method::POST, "teams".into()),
        "update-team" => (Method::PUT, format!("teams/{team}")),
        "members" => (Method::GET, format!("teams/{team}/members")),
        "set-members" => (Method::PUT, format!("teams/{team}/members")),
        "lookup-member" => {
            let username = request
                .as_ref()
                .and_then(|r| r.get("username"))
                .and_then(|v| v.as_str())
                .ok_or("请填写完整用户名。")?;
            let mut url = reqwest::Url::parse("http://localhost/").unwrap();
            url.query_pairs_mut().append_pair("username", username);
            (
                Method::GET,
                format!("teams/{team}/member-lookup?{}", url.query().unwrap()),
            )
        }
        "transfer-manager" => (Method::POST, format!("teams/{team}/transfer-manager")),
        "leave-team" => (Method::POST, format!("teams/{team}/leave")),
        "delete-team" => (Method::POST, format!("teams/{team}/delete")),
        "deleted-teams" => (Method::GET, "deleted-teams".into()),
        "restore-team" => (Method::POST, format!("deleted-teams/{team}/restore")),
        "purge-team" => (Method::POST, format!("deleted-teams/{team}/purge")),
        "asset-cleanup" => (Method::GET, "asset-cleanup".into()),
        _ => return Err("共享话术管理操作无效。".into()),
    };
    let mutating = method != Method::GET;
    let (result, epoch) = state
        .teams
        .admin_request(method, &path, request, session_epoch)
        .await
        .map_err(|message| {
            if matches!(action.as_str(), "registration" | "set-registration")
                && (message.starts_with("404:") || message.starts_with("405:"))
            {
                "该闪云版本不支持自助注册，请联系管理员升级服务端。".to_owned()
            } else {
                message
            }
        })?;
    if action == "leave-team" || action == "delete-team" {
        state
            .teams
            .forget_team(&app, &team, epoch)
            .await
            .map_err(|e| format!("操作已提交，共享话术授权已撤下；本地缓存处理暂未完成：{e}"))?;
    }
    if mutating {
        // 操作已由服务端提交；授权刷新失败不应把成功的移交误报为失败、诱使用户重试。
        let _ = state.teams.refresh_authorization(&app).await;
    }
    Ok(result)
}
#[tauri::command]
pub async fn backup_team_server(state: State<'_, AppState>, path: String) -> Result<()> {
    state.teams.backup(std::path::Path::new(&path)).await
}

/// 快捷窗只补读滚动到的范围。下标仅用于定位，仍核对库、主键和修订。
#[tauri::command(async)]
pub fn quick_phrase_rows(
    state: State<AppState>,
    library_id: String,
    rows: Vec<(usize, String, u64)>,
) -> Result<Vec<crate::private_commands::CompactPhrase>> {
    let view = state.store.lock().unwrap().phrase_index()?;
    if view.library_id != library_id {
        return Err("个人库已切换，请重新搜索。".into());
    }
    rows.into_iter()
        .map(|(index, id, revision)| {
            let entry = view
                .entries
                .get(index)
                .filter(|e| e.phrase.id == id && e.revision == revision)
                .ok_or("话术已更新，请重新搜索。")?;
            Ok(crate::private_commands::CompactPhrase::new(entry, None))
        })
        .collect()
}

/// 主窗口和快捷搜索共用授权缓存，话术查询不读取独立文件库，不逐词请求云端目录。
/// 数据读取与按需拼音转换在工作线程执行，不阻塞 Windows 窗口消息。
#[tauri::command(async)]
pub fn search_scoped_content(
    state: State<AppState>,
    query: String,
    scope: String,
    team_id: Option<String>,
    summary_library_id: Option<String>,
    search_id: Option<u64>,
) -> Result<Vec<serde_json::Value>> {
    use std::sync::atomic::Ordering;
    // 输入顺序由各 WebView 给出。后台线程启动可能乱序，主窗与快捷搜索互不取消。
    let latest = &state.search_requests[usize::from(matches!(
        scope.as_str(),
        "phrases" | "quick-all" | "quick-files"
    ))];
    if let Some(id) = search_id {
        latest.fetch_max(id, Ordering::Relaxed);
    }
    let obsolete = || search_id.is_some_and(|id| latest.load(Ordering::Relaxed) != id);
    if obsolete() {
        return Ok(vec![]);
    }
    let epoch = state.teams.status().session_epoch;
    let (query, private) = {
        let store = state.store.lock().unwrap();
        let mut query =
            crate::search_match::SearchQuery::new(&query, store.settings()?.search_mode == "exact");
        if let Some(id) = search_id {
            query.track(latest, id);
        }
        let private = if matches!(scope.as_str(), "all" | "private" | "phrases" | "quick-all") {
            Some(store.phrase_index()?)
        } else {
            None
        };
        (query, private)
    };
    let mut hits = Vec::new();
    if let Some(view) = private {
        let library_id = &view.library_id;
        let quick =
            matches!(scope.as_str(), "phrases" | "quick-all") && summary_library_id.is_some();
        if quick && summary_library_id.as_ref() != Some(library_id) {
            return Err("个人库已切换，请重新打开快捷搜索。".into());
        }
        let mut found = Vec::new();
        for (index, entry) in view.entries.iter().enumerate() {
            if obsolete() {
                return Ok(vec![]);
            }
            if entry.matches(&query) {
                found.push((index, entry, entry.presentation(&query)));
            }
        }
        let references = found.len() > 100 && summary_library_id.as_ref() == Some(library_id);
        hits.reserve(found.len());
        // 首屏直接携带摘要。其余命中保留可选中的完整顺序，滚入视口时再批量补齐正文摘要。
        if quick {
            found.sort_by_key(|(_, _, presentation)| presentation.0);
        }
        for (position, (index, entry, (rank, snippet, matched))) in found.into_iter().enumerate() {
            if obsolete() {
                return Ok(vec![]);
            }
            let id = &entry.phrase.id;
            let revision = entry.revision;
            if quick {
                if position < 64 || !references {
                    let row = crate::private_commands::CompactPhrase::new(entry, None);
                    hits.push(serde_json::json!([row, snippet, matched, rank]));
                } else {
                    hits.push(serde_json::json!([
                        id,
                        revision,
                        snippet,
                        rank,
                        matched,
                        index,
                        entry.phrase.title
                    ]));
                }
                continue;
            }
            if references {
                hits.push(serde_json::json!([id, revision, snippet, rank, matched]));
                continue;
            }
            let mut phrase = serde_json::to_value(&entry.phrase).map_err(|e| e.to_string())?;
            phrase["contentRef"] = serde_json::json!({
                "source": "private", "libraryId": library_id, "id": id, "revision": revision
            });
            let mut result = serde_json::json!({
                "rank": rank, "snippet": snippet, "matched": matched, "id": id, "kind": "phrase", "file": null, "sourceLabel": "个人话术",
                "privateKey": format!("private:{library_id}:phrase:{id}:{revision}")
            });
            result["phrase"] = phrase;
            hits.push(result);
        }
    }
    if obsolete() {
        return Ok(vec![]);
    }
    if matches!(scope.as_str(), "all" | "private" | "phrases" | "quick-all") {
        hits.extend(state.teams.search_member(&query));
    }
    if matches!(scope.as_str(), "all" | "file" | "quick-all" | "quick-files") {
        hits.extend(crate::linked_files::cached_view(&state)?.into_iter().take_while(|_| !obsolete()).filter(|file| query.matches(&file.name)).map(|file| serde_json::json!({"id":file.id,"kind":"file","phrase":null,"sourceLabel":if file.cloud.is_some() {"云文件"} else {"本地文件"},"file":file})));
    }
    if obsolete() {
        return Ok(vec![]);
    }
    if matches!(scope.as_str(), "all" | "team" | "phrases" | "quick-all") {
        hits.extend(state.teams.search(
            &query,
            if scope == "team" {
                Some(team_id.as_deref().ok_or("请选择共享话术。")?)
            } else {
                None
            },
        ));
    }
    if obsolete() {
        return Ok(vec![]);
    }
    if let Some(expected) = summary_library_id {
        if crate::private_local::identity(&state.store.lock().unwrap())? != expected {
            return Err("个人库已切换，请重新搜索。".into());
        }
    }
    if state.teams.status().session_epoch != epoch {
        return Err("账号已变化，旧搜索结果已丢弃。".into());
    }
    hits.sort_by_key(|hit| {
        hit.get("rank")
            .or_else(|| hit.get(3))
            .and_then(|n| n.as_u64())
            .unwrap_or(7)
    });
    Ok(hits)
}

pub fn start(app: &tauri::AppHandle) {
    let teams = &app.state::<AppState>().teams;
    #[cfg(windows)]
    {
        use windows::Networking::Connectivity::{
            NetworkInformation, NetworkStatusChangedEventHandler,
        };
        let weak = std::sync::Arc::downgrade(teams);
        let _ = NetworkInformation::NetworkStatusChanged(&NetworkStatusChangedEventHandler::new(
            move |_| {
                if let Some(client) = weak.upgrade() {
                    client.network_changed();
                }
                Ok(())
            },
        ));
    }
    teams.start(app.clone());
}
