//! 知识只在线读取。账号、团队生命周期与成员版本全部匹配才交付结果，不写入共享话术离线缓存。
use super::*;
use serde_json::Value;
use tauri::State;

fn checked_id(id: &str) -> Result<()> {
    uuid::Uuid::parse_str(id).map_err(|_| "请重新选择团队或资料。".to_owned())?;
    Ok(())
}

impl TeamClient {
    fn workspace_session(&self, epoch: u64) -> Result<Active> {
        let active = self.active()?;
        if active.epoch != epoch
            || active.offline
            || active.cancel.is_cancelled()
            || active.authorization.user.disabled
            || active.authorization.user.must_change_password
        {
            return Err("请联网登录闪云并完成初始改密。".into());
        }
        Ok(active)
    }
    fn knowledge_context(&self, epoch: u64, team: &str) -> Result<Context> {
        let active = self.workspace_session(epoch)?;
        // 全员知识的权限来自登录会话，不能向普通团队缓存注册虚构的成员关系。
        if team == "public" {
            return Ok(Context {
                active,
                team: team.to_owned(),
                generation: String::new(),
                lifecycle_version: 1,
                company_asset_ids: Vec::new(),
            });
        }
        checked_id(team)?;
        let ctx = self.context(team)?;
        if ctx.active.epoch != epoch {
            return Err("账号已切换。".into());
        }
        Ok(ctx)
    }
    fn check_knowledge(&self, ctx: &Context, inner: &Inner) -> Result<()> {
        let member_version = |a: &Active| {
            a.authorization
                .teams
                .iter()
                .find(|t| t.team_id == ctx.team)
                .map(|t| t.membership_version)
        };
        if (ctx.team != "public" && !Self::valid(inner, ctx))
            || !inner.active.as_ref().is_some_and(|a| {
                a.epoch == ctx.active.epoch
                    && a.authorization.user.id == ctx.active.authorization.user.id
                    && !a.cancel.is_cancelled()
                    && !a.authorization.user.disabled
                    && !a.offline
                    && !a.authorization.user.must_change_password
                    && a.authorization.user.cloud_command_permissions
                        == ctx.active.authorization.user.cloud_command_permissions
                    && member_version(a) == member_version(&ctx.active)
            })
        {
            return Err("团队授权已变化，请重新读取资料。".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn cloud_workspace(state: State<'_, AppState>, session_epoch: u64) -> Result<Value> {
    let active = state.teams.workspace_session(session_epoch)?;
    let response = state
        .teams
        .request::<Value>(&active, Method::GET, "workspace", None)
        .await;
    state.teams.workspace_session(session_epoch)?;
    match response {
        Ok(data) => Ok(
            serde_json::json!({"knowledge":data["knowledge"]==true,"publicKnowledge":data["publicKnowledge"]==true,"teamCommands":data["teamCommands"]==true,"web":data["web"]==true}),
        ),
        Err(e) if e.starts_with("404:") => Ok(Value::Null),
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub async fn open_cloud_workspace(state: State<'_, AppState>, session_epoch: u64) -> Result<()> {
    let active = state.teams.workspace_session(session_epoch)?;
    let url = active.endpoint(&state.teams.client).await?;
    state.teams.workspace_session(session_epoch)?;
    crate::open_web_page(&url)
}

#[tauri::command]
pub async fn get_team_knowledge(
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: String,
    query: Option<String>,
    article: Option<String>,
) -> Result<Value> {
    let client = &state.teams;
    let ctx = client.knowledge_context(session_epoch, &team_id)?;
    let path = if let Some(id) = article {
        checked_id(&id)?;
        format!("teams/{team_id}/knowledge/{id}")
    } else {
        let mut url = Url::parse("http://localhost").unwrap();
        url.query_pairs_mut()
            .append_pair("q", &query.unwrap_or_default());
        format!("teams/{team_id}/knowledge?{}", url.query().unwrap())
    };
    let data = client
        .request(&ctx.active, Method::GET, &path, None)
        .await?;
    client.check_knowledge(&ctx, &client.inner.lock().unwrap())?;
    Ok(data)
}

#[tauri::command]
pub async fn knowledge_file(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    session_epoch: u64,
    team_id: String,
    id: String,
    size: u64,
    path: Option<String>,
) -> Result<tauri::ipc::Response> {
    let _activity = crate::update_activity::Activity::enter()?;
    let client = &state.teams;
    checked_id(&id)?;
    let ctx = client.knowledge_context(session_epoch, &team_id)?;
    let response = client
        .response(
            &ctx.active,
            Method::GET,
            &format!("teams/{team_id}/files/{id}"),
            None,
        )
        .await?;
    let mut temp = if let Some(dest) = path.as_deref() {
        let parent = Path::new(dest).parent().ok_or("请选择保存目录。")?;
        let temp = tempfile::NamedTempFile::new_in(parent).map_err(|_| "无法写入保存目录。")?;
        let file = tokio::fs::File::from_std(temp.reopen().map_err(io_error)?);
        Some((temp, file))
    } else {
        if size > 12 * 1024 * 1024
            || !response
                .headers()
                .get("content-type")
                .is_some_and(|v| v == "image/png")
        {
            return Err("该文件不支持预览，请另存后查看。".into());
        }
        None
    };
    let mut preview = Vec::new();
    let mut received = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        client.check_knowledge(&ctx, &client.inner.lock().unwrap())?;
        let data = chunk.map_err(|_| "资料下载中断，请重试。")?;
        received += data.len() as u64;
        if received > size {
            return Err("文件大小已变化，请刷新。".into());
        }
        if let Some((_, file)) = &mut temp {
            file.write_all(&data).await.map_err(io_error)?
        } else {
            preview.extend_from_slice(&data)
        }
    }
    if received != size {
        return Err("文件不完整，请重试。".into());
    }
    client.refresh_authorization(&app).await?;
    if let (Some((tmp, mut file)), Some(dest)) = (temp, path) {
        file.flush().await.map_err(io_error)?;
        drop(file);
        let inner = client.inner.lock().unwrap();
        client.check_knowledge(&ctx, &inner)?;
        tmp.persist_noclobber(dest)
            .map_err(|_| "文件已存在或无法写入，请选择新文件名。")?;
    }
    client.check_knowledge(&ctx, &client.inner.lock().unwrap())?;
    Ok(tauri::ipc::Response::new(preview))
}

#[tauri::command]
pub async fn search_cloud_catalog(
    state: State<'_, AppState>,
    session_epoch: u64,
    query: String,
    kind: String,
) -> Result<Value> {
    let client = &state.teams;
    let active = client.workspace_session(session_epoch)?;
    if !matches!(kind.as_str(), "knowledge" | "command" | "all") {
        return Err("搜索范围无效。".into());
    }
    let mut url = Url::parse("http://localhost").unwrap();
    url.query_pairs_mut()
        .append_pair("kind", if kind == "all" { "desktop" } else { &kind })
        .append_pair("q", &query);
    let path = format!("workspace/search?{}", url.query().unwrap());
    let results = client
        .request::<Value>(&active, Method::GET, &path, None)
        .await;
    let current = client.workspace_session(session_epoch)?;
    let versions = |a: &Active| {
        a.authorization
            .teams
            .iter()
            .map(|t| (t.team_id.clone(), t.lifecycle_version, t.membership_version))
            .collect::<Vec<_>>()
    };
    if versions(&active) != versions(&current)
        || active.authorization.user.cloud_command_permissions
            != current.authorization.user.cloud_command_permissions
    {
        return Err("团队或命令权限已变化，请重新搜索。".into());
    }
    match results {
        Err(e) if e.starts_with("404:") => Ok(serde_json::json!([])),
        other => other,
    }
}
