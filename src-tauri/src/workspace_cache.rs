//! 闪云目录和正文按会话分区保存。主窗和闪云中心读取同一份只读快照，搜索不经过网络。
use super::*;
use serde_json::{json, Value};
use tauri::State;
use wire::cloud_commands::{CloudCommand, CloudCommandQuery, CloudCommands};

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub(super) struct Space {
    team: String,
    kind: String,
}
#[derive(Deserialize)]
struct Head {
    #[serde(flatten)]
    space: Space,
    version: u64,
}
#[derive(Deserialize)]
struct Directory {
    version: u64,
    entries: Vec<(String, u64, u64)>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Snapshot {
    space: Space,
    owner: String,
    life: u64,
    membership: u64,
    commands: bool,
    version: u64,
    rows: Vec<Value>,
    #[serde(skip)]
    index: std::sync::OnceLock<Vec<SearchText>>,
}
pub(super) type Cache = HashMap<Space, Arc<Snapshot>>;
fn allowed(a: &Active) -> bool {
    !a.cancel.is_cancelled()
        && !a.authorization.user.disabled
        && !a.authorization.user.must_change_password
}
fn commands(a: &Active) -> bool {
    let u = &a.authorization.user;
    a.authorization.capabilities.cloud_commands && (u.admin || u.cloud_command_permissions.can_use)
}
impl Space {
    fn new(team: &str, kind: &str) -> Self {
        Self {
            team: team.into(),
            kind: kind.into(),
        }
    }
    fn scope(&self, a: &Active) -> Option<(u64, u64)> {
        if !allowed(a) || !(self.kind == "knowledge" || (self.kind == "command" && commands(a))) {
            return None;
        }
        if self.team == "public" {
            return Some((0, 0));
        }
        if uuid::Uuid::parse_str(&self.team).is_err() {
            return None;
        }
        a.authorization
            .teams
            .iter()
            .find(|t| t.team_id == self.team)
            .map(|t| (t.lifecycle_version, t.membership_version))
    }
    fn dir(&self, c: &TeamClient, a: &Active) -> PathBuf {
        c.team_dir(a, &self.team).join(&self.kind)
    }
}
impl Snapshot {
    fn indexed(&self) -> impl Iterator<Item = (&Value, &SearchText)> {
        self.rows.iter().zip(
            self.index
                .get_or_init(|| self.rows.iter().map(SearchText::new).collect()),
        )
    }
    fn valid(&self, a: &Active) -> bool {
        self.owner == a.authorization.user.id
            && self.space.scope(a) == Some((self.life, self.membership))
            && self.commands == commands(a)
    }
    fn file(&self, id: &str) -> Option<&Value> {
        self.rows
            .iter()
            .flat_map(|r| r["files"].as_array().into_iter().flatten())
            .find(|f| f["id"] == id)
    }
}
pub(super) fn reconcile(c: &TeamClient, inner: &mut Inner, a: &Active) -> bool {
    let old = inner.workspace.len();
    inner.workspace.retain(|space, s| {
        if s.valid(a) {
            return true;
        }
        let dir = space.dir(c, a);
        if dir.exists() && fs::remove_dir_all(dir).is_err() {
            log::warn!("闪云授权已变化，旧缓存清理失败，请检查数据目录权限。")
        }
        false
    });
    old != inner.workspace.len()
}
impl TeamClient {
    pub(super) fn restore_workspace(&self) {
        let mut inner = self.inner.lock().unwrap();
        let Some(a) = inner.active.clone() else {
            return;
        };
        for team in std::iter::once("public")
            .chain(a.authorization.teams.iter().map(|t| t.team_id.as_str()))
        {
            for kind in ["knowledge", "command"] {
                let space = Space::new(team, kind);
                if space.scope(&a).is_none() {
                    continue;
                }
                if let Some(s) = fs::File::open(space.dir(self, &a).join("snapshot.json"))
                    .ok()
                    .and_then(|file| {
                        serde_json::from_reader::<_, Snapshot>(std::io::BufReader::new(file)).ok()
                    })
                    .filter(|s| s.space == space && s.valid(&a))
                {
                    inner.workspace.insert(space, Arc::new(s));
                }
            }
        }
    }
    pub(super) fn start_workspace(self: &Arc<Self>, app: tauri::AppHandle, session: Active) {
        let client = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                if session.cancel.is_cancelled() {
                    return;
                }
                if let Some(a) = client
                    .active()
                    .ok()
                    .filter(|a| a.epoch == session.epoch && allowed(a) && !a.offline)
                {
                    let result = client.sync_workspace(&app, &a).await;
                    if let Some(e) = result
                        .err()
                        .filter(|e| !e.starts_with("404:") && !session.cancel.is_cancelled())
                    {
                        if e.starts_with("403:") || e.starts_with("401:") {
                            let _ = client.refresh_authorization(&app).await;
                        }
                        client.report_sync(&a, "pull");
                    }
                }
                tokio::select! {
                    _=session.cancel.cancelled()=>return,
                    _=client.workspace_wake.notified()=>(),
                    _=tokio::time::sleep(Duration::from_secs(60))=>()
                }
            }
        });
    }
    async fn sync_workspace(self: &Arc<Self>, app: &tauri::AppHandle, a: &Active) -> Result<()> {
        let result = self
            .request::<Vec<Head>>(a, Method::GET, "workspace/sync", None)
            .await;
        {
            let mut inner = self.inner.lock().unwrap();
            active(&inner, a.epoch)?;
            inner.legacy_workspace = matches!(&result, Err(e) if e.starts_with("404:"));
        }
        let heads = result?;
        let mut failure = None;
        let mut knowledge_changed = false;
        for head in heads {
            if head.space.scope(a).is_none() {
                continue;
            }
            let space = head.space.clone();
            match self.sync_space(app, a, head).await {
                Ok(true) => {
                    knowledge_changed |= space.kind == "knowledge";
                    let _ = app.emit("workspace-cache-changed", a.epoch);
                    let _ = app.emit(
                        if space.kind == "knowledge" {
                            "knowledge-changed"
                        } else {
                            "cloud-commands-changed"
                        },
                        a.epoch,
                    );
                }
                Ok(false) => (),
                Err(e) => {
                    failure = Some(e);
                }
            }
        }
        // 附件交给共享的后台素材队列，慢下载不能阻塞下一次撤回或命令更新。
        if knowledge_changed {
            crate::material_cache::wake(app);
        }
        failure.map_or(Ok(()), Err)
    }
    pub(crate) fn pending_knowledge_files(&self, epoch: u64) -> Vec<(String, String, u64)> {
        let (a, snapshots) = {
            let inner = self.inner.lock().unwrap();
            let Ok(a) = active(&inner, epoch) else {
                return vec![];
            };
            (a.clone(), inner.workspace.clone())
        };
        let mut jobs = Vec::new();
        for s in snapshots
            .values()
            .filter(|s| s.space.kind == "knowledge" && s.valid(&a))
        {
            let dir = s.space.dir(self, &a).join("files");
            for f in s
                .rows
                .iter()
                .flat_map(|r| r["files"].as_array().into_iter().flatten())
            {
                if let (Some(id), Some(size)) = (f["id"].as_str(), f["size"].as_u64()) {
                    if uuid::Uuid::parse_str(id).is_ok()
                        && !fs::metadata(dir.join(id)).is_ok_and(|m| m.is_file() && m.len() == size)
                    {
                        jobs.push((s.space.team.clone(), id.to_owned(), size));
                    }
                }
            }
        }
        jobs
    }
    pub(crate) async fn prepare_knowledge_file(
        &self,
        epoch: u64,
        team: &str,
        id: &str,
        size: u64,
    ) -> Result<()> {
        let a = self.active()?;
        if a.epoch != epoch || a.offline {
            return Err("账号已变化或离线。".into());
        }
        self.workspace_file(&a, team, id, size).await.map(|_| ())
    }
    async fn sync_space(&self, app: &tauri::AppHandle, a: &Active, head: Head) -> Result<bool> {
        let space = head.space;
        let (life, membership) = space.scope(a).ok_or("资料权限已变化。")?;
        let old = self.inner.lock().unwrap().workspace.get(&space).cloned();
        if old
            .as_ref()
            .is_some_and(|s| s.valid(a) && s.version >= head.version)
        {
            return Ok(false);
        }
        let base = format!("teams/{}/workspace/{}", space.team, space.kind);
        let directory: Directory = self
            .request(a, Method::GET, &format!("{base}/snapshot"), None)
            .await?;
        if directory.version < head.version {
            return Err("目录版本已过期。".into());
        }
        // 目录已确认的撤回和删除立即生效。即便其余新增项下载中断，也不能继续离线读取已撤回内容。
        if let Some(previous) = old.as_ref().filter(|s| s.valid(a)) {
            let live: std::collections::HashSet<_> = directory
                .entries
                .iter()
                .map(|(id, _, _)| id.as_str())
                .collect();
            let current = |r: &&Value| live.contains(text(r, "id"));
            if previous.rows.iter().any(|r| !current(&r)) {
                let partial = Snapshot {
                    space: space.clone(),
                    owner: previous.owner.clone(),
                    life,
                    membership,
                    commands: commands(a),
                    version: previous.version,
                    rows: previous.rows.iter().filter(current).cloned().collect(),
                    index: Default::default(),
                };
                let saved = self.commit_removals(a, previous, partial);
                let _ = app.emit("workspace-cache-changed", a.epoch);
                let _ = app.emit(
                    if space.kind == "knowledge" {
                        "knowledge-changed"
                    } else {
                        "cloud-commands-changed"
                    },
                    a.epoch,
                );
                saved?;
            }
        }
        let mut rows: HashMap<String, Value> = old
            .iter()
            .filter(|s| s.valid(a))
            .flat_map(|s| &s.rows)
            .filter_map(|r| Some((r["id"].as_str()?.to_owned(), r.clone())))
            .collect();
        let missing: Vec<_> = directory
            .entries
            .iter()
            .filter(|(id, rev, _)| rows.get(id).is_none_or(|r| r["revision"] != *rev))
            .map(|e| &e.0)
            .collect();
        for ids in missing.chunks(16) {
            let batch: Vec<Value> = self
                .request(
                    a,
                    Method::POST,
                    &format!("{base}/batch"),
                    Some(json!({"version":directory.version,"ids":ids})),
                )
                .await?;
            for mut row in batch {
                let id = row["id"].as_str().ok_or("资料编号无效。")?.to_owned();
                if space.kind == "knowledge" {
                    // 关联标题跟随目标快照变化，不把命令标题当成知识正文持久化。
                    row["links"] = Value::Null;
                }
                rows.insert(id, row);
            }
        }
        let mut ordered = Vec::with_capacity(directory.entries.len());
        for (id, rev, updated) in directory.entries {
            let mut row = rows
                .remove(&id)
                .filter(|r| {
                    r["revision"] == rev && r["deletedAt"].is_null() && r["deleted"] != true
                })
                .ok_or("资料版本已变化，请刷新。")?;
            if space.kind == "knowledge" {
                row["updated"] = json!(updated)
            }
            ordered.push(row);
        }
        let s = Snapshot {
            owner: a.authorization.user.id.clone(),
            life,
            membership,
            commands: commands(a),
            space: space.clone(),
            version: directory.version,
            rows: ordered,
            index: Default::default(),
        };
        self.commit_space(a, s)?;
        Ok(true)
    }
    // 落盘失败也必须撤下已确认删除的记录。只替换本次比对的旧快照，防止跨会话清理新数据。
    fn commit_removals(
        &self,
        a: &Active,
        previous: &Arc<Snapshot>,
        partial: Snapshot,
    ) -> Result<()> {
        let partial = Arc::new(partial);
        let result = self.persist_space(a, partial.clone());
        if result.is_err() {
            let mut inner = self.inner.lock().unwrap();
            if let Some(current) = inner
                .workspace
                .get_mut(&partial.space)
                .filter(|s| Arc::ptr_eq(s, previous))
            {
                let path = partial.space.dir(self, a).join("snapshot.json");
                if path.is_file() && fs::remove_file(path).is_err() {
                    log::warn!("已撤下失效资料，旧缓存文件清理失败，请检查数据目录权限。");
                }
                *current = partial;
            }
        }
        result
    }
    fn commit_space(&self, a: &Active, s: Snapshot) -> Result<()> {
        self.persist_space(a, Arc::new(s))
    }
    fn persist_space(&self, a: &Active, s: Arc<Snapshot>) -> Result<()> {
        let space = s.space.clone();
        let dir = space.dir(self, a);
        // 先在临时文件中序列化，最后核权和替换在同一把锁内，退出后不得重建分区。
        let mut temp = {
            let inner = self.inner.lock().unwrap();
            if !inner
                .active
                .as_ref()
                .is_some_and(|now| now.epoch == a.epoch && s.valid(now))
            {
                return Err("账号或授权已变化。".into());
            }
            fs::create_dir_all(&dir).map_err(io_error)?;
            tempfile::NamedTempFile::new_in(&dir).map_err(io_error)?
        };
        {
            use std::io::Write;
            let mut writer = std::io::BufWriter::new(&mut temp);
            serde_json::to_writer(&mut writer, &*s).map_err(io_error)?;
            writer.flush().map_err(io_error)?;
        }
        let mut inner = self.inner.lock().unwrap();
        if !inner
            .active
            .as_ref()
            .is_some_and(|now| now.epoch == a.epoch && s.valid(now))
        {
            return Err("账号或授权已变化。".into());
        }
        temp.persist(dir.join("snapshot.json")).map_err(io_error)?;
        if let Ok(files) = fs::read_dir(dir.join("files")) {
            let keep: std::collections::HashSet<_> = s
                .rows
                .iter()
                .flat_map(|r| r["files"].as_array().into_iter().flatten())
                .filter_map(|f| f["id"].as_str())
                .collect();
            for entry in files.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if uuid::Uuid::parse_str(&name).is_ok() && !keep.contains(name.as_ref()) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        inner.workspace.insert(space, s);
        Ok(())
    }
}

fn active(inner: &Inner, epoch: u64) -> Result<&Active> {
    inner
        .active
        .as_ref()
        .filter(|a| a.epoch == epoch && allowed(a))
        .ok_or_else(|| "账号或授权已变化，请重新打开闪云中心。".into())
}
fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row[key].as_str().unwrap_or_default()
}
fn title(row: &Value) -> &str {
    if row["doc"].is_object() {
        text(&row["doc"], "title")
    } else {
        text(row, "name")
    }
}
// 索引随只读快照一起替换，只给标题生成拼音。命令正文不参与匹配。
struct SearchText {
    name: String,
    spelling: std::sync::OnceLock<(String, String)>,
    fields: String,
}
impl SearchText {
    fn new(row: &Value) -> Self {
        let doc = &row["doc"];
        let fields = if doc.is_object() {
            [text(doc, "folder"), text(doc, "body"), text(doc, "note")].join("\n")
        } else {
            [text(row, "category"), text(row, "description")].join("\n")
        };
        Self {
            name: title(row).to_lowercase(),
            spelling: Default::default(),
            fields: fields.to_lowercase(),
        }
    }
    fn score(&self, q: &str) -> Option<u8> {
        if self.name == q {
            return Some(0);
        }
        if self.name.starts_with(q) {
            return Some(1);
        }
        if self.name.contains(q) {
            return Some(2);
        }
        if q.is_ascii() {
            let (full, initials) = self
                .spelling
                .get_or_init(|| crate::search_match::spell(&self.name));
            if full.contains(q) || initials.contains(q) {
                return Some(3);
            }
        }
        self.fields.contains(q).then_some(4)
    }
}
impl TeamClient {
    // 首次同步未完成或失败时，绝不能把本地检索改成在线查询。仅明确不支持同步的旧服务沿用在线检索。
    pub(crate) fn check_online_query(&self, epoch: u64, query: &str) -> Result<()> {
        let inner = self.inner.lock().unwrap();
        active(&inner, epoch)?;
        if !query.trim().is_empty() && !inner.legacy_workspace {
            return Err("资料尚未同步完成，请稍后刷新。".into());
        }
        Ok(())
    }
    pub(super) fn cached_space(
        &self,
        epoch: u64,
        team: &str,
        kind: &str,
    ) -> Result<Option<Arc<Snapshot>>> {
        let inner = self.inner.lock().unwrap();
        let a = active(&inner, epoch)?;
        let space = Space::new(team, kind);
        space.scope(a).ok_or("已失去资料访问权限。")?;
        Ok(inner.workspace.get(&space).filter(|s| s.valid(a)).cloned())
    }
    pub(super) fn cached_articles(
        &self,
        epoch: u64,
        team: &str,
        q: &str,
        id: Option<&str>,
    ) -> Result<Option<Value>> {
        let Some(s) = self.cached_space(epoch, team, "knowledge")? else {
            return Ok(None);
        };
        let result = if let Some(id) = id {
            let mut row = s
                .rows
                .iter()
                .find(|r| r["id"] == id)
                .cloned()
                .ok_or("文章已撤回或尚未同步，请刷新。")?;
            let related = |rows: &[Value], key: &str| {
                let ids = row["doc"][key].as_array();
                rows.iter()
                    .filter(|r| ids.is_some_and(|ids| ids.contains(&r["id"])))
                    .map(|r| json!({"id":r["id"],"title":title(r)}))
                    .collect::<Vec<_>>()
            };
            let commands = if s.commands {
                self.cached_space(epoch, team, "command")?
            } else {
                None
            };
            row["links"] = json!({"articles":related(&s.rows,"articleIds"),"commands":commands.map(|c|related(&c.rows,"commandIds")).unwrap_or_default()});
            row
        } else {
            let q = q.trim().to_lowercase();
            Value::Array(s.indexed().filter(|(_,index)|index.score(&q).is_some()).map(|(r,_)|json!({
                "id":r["id"],"title":title(r),"folder":r["doc"]["folder"],"published":r["published"],"revision":r["revision"],"updated":r["updated"],"draft":false
            })).collect())
        };
        self.check_snapshot(epoch, &s)?;
        Ok(Some(result))
    }
    fn check_snapshot(&self, epoch: u64, s: &Arc<Snapshot>) -> Result<()> {
        let inner = self.inner.lock().unwrap();
        active(&inner, epoch)?;
        if inner
            .workspace
            .get(&s.space)
            .is_some_and(|current| Arc::ptr_eq(current, s))
        {
            Ok(())
        } else {
            Err("资料已变化，请刷新。".into())
        }
    }
    pub(crate) fn cached_commands(
        &self,
        epoch: u64,
        team: Option<&str>,
        q: &CloudCommandQuery,
    ) -> Result<Option<CloudCommands>> {
        let Some(s) = self.cached_space(epoch, team.unwrap_or("public"), "command")? else {
            return Ok(None);
        };
        if ![10, 20, 50].contains(&q.limit) || q.q.chars().count() > 200 {
            return Err("搜索条件或分页无效。".into());
        }
        let term = q.q.trim().to_lowercase();
        let categories = s
            .rows
            .iter()
            .map(|r| text(r, "category").to_string())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let mut commands = vec![];
        let mut total = 0;
        for (row, index) in s.indexed() {
            if q.category.as_ref().is_some_and(|c| row["category"] != *c)
                || index.score(&term).is_none()
            {
                continue;
            }
            if total >= q.offset && commands.len() < q.limit {
                commands.push(
                    serde_json::from_value::<CloudCommand>(row.clone())
                        .map_err(io_error)?
                        .summary,
                );
            }
            total += 1;
        }
        self.check_snapshot(epoch, &s)?;
        Ok(Some(CloudCommands {
            commands,
            total,
            categories,
        }))
    }
    pub(crate) fn cached_command(
        &self,
        epoch: u64,
        team: Option<&str>,
        id: &str,
    ) -> Result<Option<CloudCommand>> {
        let Some(s) = self.cached_space(epoch, team.unwrap_or("public"), "command")? else {
            return Ok(None);
        };
        let value = s
            .rows
            .iter()
            .find(|r| r["id"] == id)
            .ok_or("命令已回收或尚未同步，请刷新。")?;
        self.check_snapshot(epoch, &s)?;
        serde_json::from_value(value.clone())
            .map(Some)
            .map_err(io_error)
    }
    pub(crate) fn copy_offline_command(
        &self,
        epoch: u64,
        team: Option<&str>,
        id: &str,
        revision: u64,
        write: impl FnOnce(&str) -> Result<()>,
    ) -> Result<()> {
        let inner = self.inner.lock().unwrap();
        let a = active(&inner, epoch)?;
        let space = Space::new(team.unwrap_or("public"), "command");
        let row = inner
            .workspace
            .get(&space)
            .filter(|s| a.offline && s.valid(a))
            .and_then(|s| {
                s.rows
                    .iter()
                    .find(|r| r["id"] == id && r["revision"] == revision)
            })
            .ok_or("命令或授权已变化，请重新核对。")?;
        write(row["body"].as_str().ok_or("缓存不完整，请联网后刷新。")?)
    }
    async fn workspace_file(&self, a: &Active, team: &str, id: &str, size: u64) -> Result<PathBuf> {
        if size > LIMIT || uuid::Uuid::parse_str(id).is_err() {
            return Err("附件编号或大小无效。".into());
        }
        let lock = self
            .download_locks
            .lock()
            .unwrap()
            .entry(format!("knowledge:{}:{team}:{id}", a.epoch))
            .or_default()
            .clone();
        let _lock = lock.lock().await;
        let s = self
            .cached_space(a.epoch, team, "knowledge")?
            .ok_or("知识库尚未同步。")?;
        s.file(id)
            .filter(|f| f["size"] == size)
            .ok_or("附件已失效，请刷新。")?;
        let dir = s.space.dir(self, a).join("files");
        let path = dir.join(id);
        if fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() == size) {
            return Ok(path);
        }
        if a.offline {
            return Err("附件尚未缓存，请联网重试。".into());
        }
        let _slot = self.download_slot().await?;
        let response = self
            .response(a, Method::GET, &format!("teams/{team}/files/{id}"), None)
            .await?;
        if s.file(id).is_some_and(|f| f["image"] == true)
            && !response
                .headers()
                .get("content-type")
                .is_some_and(|v| v == "image/png")
        {
            return Err("图片格式无效。".into());
        }
        let temp = {
            let inner = self.inner.lock().unwrap();
            active(&inner, a.epoch)?;
            if !inner
                .workspace
                .get(&s.space)
                .is_some_and(|current| Arc::ptr_eq(current, &s))
            {
                return Err("资料已变化。".into());
            }
            fs::create_dir_all(&dir).map_err(io_error)?;
            tempfile::NamedTempFile::new_in(&dir).map_err(io_error)?
        };
        let mut file = tokio::fs::File::from_std(temp.reopen().map_err(io_error)?);
        let mut stream = response.bytes_stream();
        let mut received = 0;
        while let Some(chunk) = stream.next().await {
            self.check_snapshot(a.epoch, &s)?;
            let chunk = chunk.map_err(|_| "资料下载中断，请重试。")?;
            received += chunk.len() as u64;
            if received > size {
                return Err("文件大小已变化。".into());
            }
            file.write_all(&chunk).await.map_err(io_error)?;
        }
        file.flush().await.map_err(io_error)?;
        drop(file);
        if received != size {
            return Err("附件不完整，请重试。".into());
        }
        let inner = self.inner.lock().unwrap();
        active(&inner, a.epoch)?;
        if !inner
            .workspace
            .get(&s.space)
            .is_some_and(|current| Arc::ptr_eq(current, &s))
        {
            return Err("资料已变化。".into());
        }
        temp.persist(&path).map_err(io_error)?;
        Ok(path)
    }
    pub(super) async fn cached_attachment(
        &self,
        epoch: u64,
        team: &str,
        id: &str,
        size: u64,
        dest: Option<&str>,
    ) -> Result<Option<Vec<u8>>> {
        let Some(s) = self.cached_space(epoch, team, "knowledge")? else {
            return Ok(None);
        };
        if dest.is_none()
            && (size > 12 * 1024 * 1024 || !s.file(id).is_some_and(|f| f["image"] == true))
        {
            return Err("该文件不支持预览，请另存后查看。".into());
        }
        let a = self.active()?;
        if a.epoch != epoch {
            return Err("账号已变化。".into());
        }
        let path = self.workspace_file(&a, team, id, size).await?;
        if let Some(dest) = dest {
            let temp = tempfile::NamedTempFile::new_in(
                Path::new(dest).parent().ok_or("请选择保存目录。")?,
            )
            .map_err(io_error)?;
            if tokio::fs::copy(path, temp.path()).await.map_err(io_error)? != size {
                return Err("附件不完整。".into());
            }
            let inner = self.inner.lock().unwrap();
            active(&inner, epoch)?;
            if !inner
                .workspace
                .get(&s.space)
                .is_some_and(|current| Arc::ptr_eq(current, &s))
            {
                return Err("资料已变化。".into());
            }
            temp.persist_noclobber(dest)
                .map_err(|_| "文件已存在或无法写入，请选择新文件名。")?;
            Ok(Some(vec![]))
        } else {
            let data = tokio::fs::read(path).await.map_err(io_error)?;
            self.check_snapshot(epoch, &s)?;
            Ok(Some(data))
        }
    }
}

#[tauri::command(async)]
pub fn search_cloud_catalog(
    state: State<'_, AppState>,
    session_epoch: u64,
    query: String,
    search_id: Option<u64>,
) -> Result<Vec<Value>> {
    let c = &state.teams;
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Ok(vec![]);
    }
    let latest = &state.search_requests[1];
    if let Some(id) = search_id {
        latest.fetch_max(id, Ordering::Relaxed);
    }
    let (a, cache) = {
        let inner = c.inner.lock().unwrap();
        (
            active(&inner, session_epoch)?.clone(),
            inner.workspace.clone(),
        )
    };
    let mut hits = vec![];
    for (space, s) in &cache {
        if !s.valid(&a) {
            continue;
        }
        let knowledge = space.kind == "knowledge";
        let source = if space.team == "public" {
            if knowledge {
                "全员知识"
            } else {
                "公共命令"
            }
        } else {
            a.authorization
                .teams
                .iter()
                .find(|t| t.team_id == space.team)
                .ok_or("团队授权已变化。")?
                .name
                .as_str()
        };
        for (row, index) in s.indexed() {
            if search_id.is_some_and(|id| latest.load(Ordering::Relaxed) != id) {
                return Ok(vec![]);
            }
            if let Some(rank) = index.score(&q) {
                let updated = if knowledge {
                    row["updated"].as_u64()
                } else {
                    row["updatedAt"].as_u64()
                };
                hits.push((!knowledge,rank,std::cmp::Reverse(updated),text(row,"id"),json!({"kind":space.kind,"title":title(row),"id":row["id"],"source":source,"teamId":if !knowledge&&space.team=="public"{""}else{space.team.as_str()}})));
            }
        }
    }
    hits.sort_by_key(|r| (r.0, r.1, r.2, r.3));
    for s in cache.values() {
        c.check_snapshot(session_epoch, s)?
    }
    Ok(hits.into_iter().map(|r| r.4).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_search_uses_publication_fields_and_never_indexes_scripts() {
        let article = SearchText::new(
            &json!({"doc":{"title":"售后流程","body":"请提供购买凭证","note":"内部备注","folder":"团队"}}),
        );
        assert_eq!(article.score("售后流程"), Some(0));
        assert_eq!(article.score("shlc"), Some(3));
        assert_eq!(article.score("shouhou"), Some(3));
        assert_eq!(article.score("凭证"), Some(4));
        assert_eq!(article.score("备注"), Some(4));
        let command = SearchText::new(
            &json!({"name":"检查","category":"运维","description":"端口","body":"脚本正文"}),
        );
        assert_eq!(command.score("端口"), Some(4));
        assert_eq!(command.score("脚本"), None);
    }
    #[test]
    fn offline_copy_requires_the_exact_saved_revision_and_current_permission() {
        let (_dir, c, _) = super::super::tests::setup();
        let a = {
            let mut inner = c.inner.lock().unwrap();
            let a = inner.active.as_mut().unwrap();
            a.authorization.capabilities.cloud_commands = true;
            a.authorization.user.cloud_command_permissions.can_use = true;
            a.clone()
        };
        let space = Space::new("public", "command");
        c.commit_space(
            &a,
            Snapshot {
                space: space.clone(),
                owner: a.authorization.user.id.clone(),
                life: 0,
                membership: 0,
                commands: true,
                version: 1,
                rows: vec![json!({"id":"one","revision":2,"body":"  example\r\n"})],
                index: Default::default(),
            },
        )
        .unwrap();
        c.inner.lock().unwrap().workspace.clear();
        c.restore_workspace();
        let mut copied = String::new();
        c.copy_offline_command(a.epoch, None, "one", 2, |body| {
            copied.push_str(body);
            Ok(())
        })
        .unwrap();
        assert_eq!(copied, "  example\r\n");
        assert!(c
            .copy_offline_command(a.epoch, None, "one", 1, |_| panic!())
            .is_err());
        let mut inner = c.inner.lock().unwrap();
        let next = inner.active.as_mut().unwrap();
        next.authorization.user.cloud_command_permissions.can_use = false;
        let next = next.clone();
        assert!(reconcile(&c, &mut inner, &next));
        drop(inner);
        assert!(!space.dir(&c, &a).exists());
        assert!(c
            .copy_offline_command(a.epoch, None, "one", 2, |_| panic!())
            .is_err());
    }
    #[test]
    fn corrupt_snapshot_is_ignored_and_failed_persistence_still_removes_withdrawn_rows() {
        let (_dir, c, ctx) = super::super::tests::setup();
        let a = &ctx.active;
        let space = Space::new("public", "knowledge");
        let snapshot = |rows| Snapshot {
            space: space.clone(),
            owner: a.authorization.user.id.clone(),
            life: 0,
            membership: 0,
            commands: false,
            version: 1,
            rows,
            index: Default::default(),
        };
        assert!(c.check_online_query(a.epoch, "未缓存").is_err());
        c.inner.lock().unwrap().legacy_workspace = true;
        assert!(c.check_online_query(a.epoch, "旧服务").is_ok());
        let path = space.dir(&c, a).join("snapshot.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"{").unwrap();
        c.restore_workspace();
        assert!(c.inner.lock().unwrap().workspace.is_empty());
        c.commit_space(a, snapshot(vec![json!({"id":"one"}), json!({"id":"two"})]))
            .unwrap();
        let old = c
            .cached_space(a.epoch, "public", "knowledge")
            .unwrap()
            .unwrap();
        // 让目标成为目录，模拟无法原子替换，无需修改文件权限。
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(c
            .commit_removals(a, &old, snapshot(vec![json!({"id":"two"})]))
            .is_err());
        let current = c
            .cached_space(a.epoch, "public", "knowledge")
            .unwrap()
            .unwrap();
        assert_eq!(current.rows, vec![json!({"id":"two"})]);
        fs::remove_dir(&path).unwrap();
        c.commit_space(a, snapshot(current.rows.clone())).unwrap();
        assert!(path.is_file());
    }
    #[test]
    fn stale_workspace_never_returns_after_membership_change_or_logout() {
        let (_dir, c, ctx) = super::super::tests::setup();
        let a = &ctx.active;
        let space = Space::new(&ctx.team, "knowledge");
        let (life, membership) = space.scope(a).unwrap();
        let snapshot = || Snapshot {
            space: space.clone(),
            owner: a.authorization.user.id.clone(),
            life,
            membership,
            commands: false,
            version: 1,
            rows: vec![json!({"id":"one","revision":1,"doc":{"title":"文章","body":"正文"}})],
            index: Default::default(),
        };
        c.commit_space(a, snapshot()).unwrap();
        let path = space.dir(&c, a).join("snapshot.json");
        assert!(path.exists());
        let mut inner = c.inner.lock().unwrap();
        let next = inner.active.as_mut().unwrap();
        next.authorization.teams[0].membership_version += 1;
        let next = next.clone();
        assert!(reconcile(&c, &mut inner, &next));
        drop(inner);
        assert!(!path.exists());
        assert!(c.commit_space(a, snapshot()).is_err());
        c.inner.lock().unwrap().active = None;
        assert!(c.commit_space(a, snapshot()).is_err());
        assert!(!path.exists());
    }
}
