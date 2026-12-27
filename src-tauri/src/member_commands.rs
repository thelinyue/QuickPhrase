//! 成员分享入口只接受账号、一级分类和版本；授权范围由来源本人在 Hub 事务中确认。
use crate::{model::Result, team, AppState};
use reqwest::Method;
use shanyu_team_model::member as wire;
use tauri::{Emitter, State};

#[tauri::command]
pub fn get_member_view(
    state: State<AppState>,
    summary: Option<bool>,
    status_only: Option<bool>,
) -> Result<team::member::View> {
    let mut view = state.teams.member_view()?;
    if status_only.unwrap_or(false) {
        view.phrases.clear();
        view.categories.clear();
    } else if summary.unwrap_or(false) {
        for item in &mut view.phrases {
            item.phrase.retain_summary();
        }
    }
    Ok(view)
}

#[tauri::command]
pub async fn get_member_overview(
    state: State<'_, AppState>,
    session_epoch: u64,
) -> Result<team::member::Overview> {
    state.teams.member_overview(session_epoch).await
}

#[tauri::command]
pub async fn save_member_share(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    request: wire::ShareWrite,
) -> Result<wire::Grant> {
    let grant = state
        .teams
        .member_request(
            session_epoch,
            Method::PUT,
            "me/phrase-sharing",
            Some(serde_json::to_value(request).map_err(|e| e.to_string())?),
        )
        .await?;
    let _ = app.emit("member-content-changed", ());
    Ok(grant)
}

#[tauri::command]
pub async fn set_member_subscription(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    request: wire::Subscribe,
) -> Result<wire::Subscription> {
    state
        .teams
        .member_subscribe(
            &app,
            session_epoch,
            "me/phrase-subscription",
            serde_json::json!(request),
        )
        .await
}

#[tauri::command]
pub async fn set_member_sources(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    grant_ids: Vec<String>,
    hidden_ids: Vec<String>,
    expected_version: u64,
) -> Result<wire::Subscription> {
    state.teams.member_subscribe(&app,session_epoch,"me/phrase-subscriptions",
        serde_json::json!({"grantIds":grant_ids,"hiddenIds":hidden_ids,"expectedVersion":expected_version}))
        .await
}

#[tauri::command]
pub async fn download_member_materials(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    ids: Vec<String>,
    attachments: bool,
) -> Result<()> {
    state.teams.prepare_member(&app, ids, attachments).await
}
