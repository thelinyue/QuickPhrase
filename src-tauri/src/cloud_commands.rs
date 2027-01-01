//! 只提供命令目录、管理及纯文本复制 IPC，不关联发送目标，也不调用脚本或终端。
use crate::{model::Result, AppState};
use shanyu_team_model::cloud_commands::*;
use tauri::{Manager, State};

#[tauri::command]
pub async fn get_cloud_commands(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: Option<String>,
    query: CloudCommandQuery,
) -> Result<CloudCommands> {
    if !query.recycled {
        if let Some(data) =
            state
                .teams
                .cached_commands(session_epoch, team_id.as_deref(), &query)?
        {
            return Ok(data);
        }
        state.teams.check_online_query(session_epoch, &query.q)?;
    }
    state
        .teams
        .cloud_commands(&app, session_epoch, team_id.as_deref(), query)
        .await
}
#[tauri::command]
pub async fn get_cloud_command(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: Option<String>,
    id: String,
    recycled: Option<bool>,
) -> Result<CloudCommand> {
    if !recycled.unwrap_or(false) {
        if let Some(data) = state
            .teams
            .cached_command(session_epoch, team_id.as_deref(), &id)?
        {
            return Ok(data);
        }
    }
    state
        .teams
        .cloud_command(&app, session_epoch, &id, team_id.as_deref(), None)
        .await
}
#[tauri::command]
pub async fn save_cloud_command(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: Option<String>,
    id: Option<String>,
    request: CloudCommandWrite,
) -> Result<CloudCommand> {
    let result = state
        .teams
        .save_cloud_command(&app, session_epoch, id, team_id.as_deref(), request)
        .await?;
    state.teams.workspace_wake.notify_one();
    Ok(result)
}
#[tauri::command]
pub async fn manage_cloud_command(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: Option<String>,
    id: String,
    operation: String,
    request: CloudCommandRevision,
) -> Result<()> {
    state
        .teams
        .manage_cloud_command(
            &app,
            session_epoch,
            &id,
            &operation,
            team_id.as_deref(),
            request,
        )
        .await?;
    state.teams.workspace_wake.notify_one();
    Ok(())
}
#[tauri::command]
pub async fn copy_cloud_command(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: Option<String>,
    id: String,
    expected_revision: u64,
) -> Result<()> {
    let status = state.teams.status();
    let owner = app
        .get_webview_window("company-files")
        .ok_or("闪云中心已关闭。")?
        .hwnd()
        .map_err(|e| e.to_string())?
        .0 as i64;
    if status.offline {
        return state.teams.copy_offline_command(
            session_epoch,
            team_id.as_deref(),
            &id,
            expected_revision,
            |body| crate::native::copy_text_exact(owner, body),
        );
    }
    let version = status
        .user
        .ok_or("请先登录闪云。")?
        .cloud_command_permissions
        .version;
    let scope = if let Some(id) = team_id.as_deref() {
        let info = status
            .teams
            .iter()
            .find(|t| t.team_id == id)
            .ok_or("请重新选择团队。")?;
        Some((id, info.lifecycle_version, info.membership_version))
    } else {
        None
    };
    let command = state
        .teams
        .cloud_command(
            &app,
            session_epoch,
            &id,
            team_id.as_deref(),
            Some(expected_revision),
        )
        .await?;
    // 最后一次会话核对与写剪贴板共用账号锁，避免切号落在两者之间。
    state
        .teams
        .with_cloud_commands(session_epoch, version, scope, || {
            crate::native::copy_text_exact(owner, &command.body)
        })
}
