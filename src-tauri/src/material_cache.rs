//! 同步和目录更新只唤醒一个后台缓存任务；素材共用既有下载锁与两个网络名额，不触发投递。
use crate::{private_local, AppState};
use futures_util::StreamExt;
use tauri::{Emitter, Manager};

// 标志随本次异步预取的轮询传播。每个素材在取得同一文件的互斥锁后才申请后台名额，
// 不持有后台名额等另一个下载；主动请求仍可复用进行中的同一素材。
tokio::task_local! { static PREFETCH: (); }
pub(crate) async fn background<T>(work: impl std::future::Future<Output = T>) -> T {
    PREFETCH.scope((), work).await
}
pub(crate) fn prefetching() -> bool {
    PREFETCH.try_with(|_| ()).is_ok()
}

enum Job {
    Private(String),
    Team(String),
    Member(String),
    Company(String, u64),
    Knowledge(String, String, u64, u64),
}

#[derive(Default)]
pub(crate) struct Priority {
    pub preview: Option<String>,
    pub visible: std::collections::HashSet<String>,
}

// 首击只预取缺失素材。正式投递重新校验目标、账号和修订，下载锁复用已开始的工作。
pub fn prepare_click(app: tauri::AppHandle, key: String) {
    let job = if key.starts_with("private:") {
        Job::Private(key)
    } else if key.starts_with("member:") {
        Job::Member(key)
    } else if shanyu_team_model::ContentRef::from_key(&key).is_some() {
        Job::Team(key)
    } else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        let Ok(_activity) = crate::update_activity::Activity::enter() else {
            return;
        };
        let _ = background(job.prepare(&app)).await;
    });
}

impl Job {
    async fn prepare(self, app: &tauri::AppHandle) -> crate::model::Result<()> {
        let state = app.state::<AppState>();
        match self {
            Self::Private(key) => state
                .private_sync
                .prepare_delivery(app, &key, None, None)
                .await
                .map(|_| ()),
            Self::Team(key) => state.teams.prepare(app, &key).await,
            Self::Member(key) => state.teams.prepare_member(app, vec![key], true).await,
            Self::Knowledge(id, team, size, epoch) => {
                state
                    .teams
                    .prepare_knowledge_file(epoch, &team, &id, size)
                    .await
            }
            Self::Company(id, epoch) => state
                .teams
                .company_download(app, epoch, &id)
                .await
                .map(|_| ()),
        }
    }
    fn key(&self) -> &str {
        match self {
            Self::Private(key)
            | Self::Team(key)
            | Self::Member(key)
            | Self::Company(key, _)
            | Self::Knowledge(key, ..) => key,
        }
    }
}

pub fn wake(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.material_cache.notify_one();
    }
}

pub fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let state = app.state::<AppState>();
            state.material_cache.notified().await;
            let status = state.teams.status();
            if status.offline
                || !status
                    .user
                    .as_ref()
                    .is_some_and(|user| !user.disabled && !user.must_change_password)
            {
                continue;
            }
            let epoch = status.session_epoch;
            let mut jobs = vec![];
            {
                let store = state.store.lock().unwrap();
                if let (Ok(index), Ok(mut ready)) = (
                    store.phrase_index(),
                    private_local::material_snapshot(&store),
                ) {
                    drop(store);
                    for entry in &index.entries {
                        if !ready(&entry.phrase) {
                            jobs.push(Job::Private(format!(
                                "private:{}:phrase:{}:{}",
                                index.library_id, entry.phrase.id, entry.revision
                            )));
                        }
                    }
                }
            }
            for team in status.teams {
                if let Ok(view) = state.teams.view(&team.team_id) {
                    jobs.extend(
                        view.phrases
                            .into_iter()
                            .filter(|phrase| !phrase.ready)
                            .map(|phrase| Job::Team(phrase.phrase.id)),
                    );
                }
            }
            if let Ok(view) = state.teams.member_view() {
                jobs.extend(
                    view.phrases
                        .into_iter()
                        .filter(|phrase| !phrase.ready)
                        .map(|phrase| Job::Member(phrase.phrase.id)),
                );
            }
            if status.company_files {
                if let Ok(view) = state.teams.company_view(epoch, false, String::new()).await {
                    if !view.offline {
                        jobs.extend(
                            view.files
                                .into_iter()
                                .filter(|entry| !entry.cached && entry.file.deleted_at.is_none())
                                .map(|entry| Job::Company(entry.file.asset_id, epoch)),
                        );
                    }
                }
            }
            jobs.extend(
                state
                    .teams
                    .pending_knowledge_files(epoch)
                    .into_iter()
                    .map(|(team, id, size)| Job::Knowledge(id, team, size, epoch)),
            );
            // 同步期间的新通知合并到下一轮；每个任务开始前再核对账号，旧队列不能跨会话下载。
            // 只重排本批尚未启动的任务。每项最多取出一次，频繁切换预览不会饿死其他任务。
            let mut pending = std::collections::VecDeque::from(jobs);
            let mut visible = std::collections::HashSet::new();
            let next = std::iter::from_fn(|| {
                let mut priority = state.cache_priority.lock().unwrap();
                if visible != priority.visible {
                    visible.clone_from(&priority.visible);
                    pending
                        .make_contiguous()
                        .sort_by_key(|job| !visible.contains(job.key()));
                }
                if let Some(key) = priority.preview.take() {
                    if let Some(index) = pending.iter().position(|job| job.key() == key) {
                        return pending.remove(index);
                    }
                }
                pending.pop_front()
            });
            futures_util::stream::iter(next.map(|job| {
                let app = app.clone();
                async move {
                    let state = app.state::<AppState>();
                    let current = state.teams.status();
                    if current.session_epoch != epoch || current.offline {
                        return;
                    }
                    let Ok(_activity) = crate::update_activity::Activity::enter() else {
                        return;
                    };
                    let key = job.key().to_string();
                    let _ = app.emit_to("main", "material-status", (&key, "下载中", epoch));
                    let result = background(job.prepare(&app)).await;
                    let status = if result.is_ok() { "" } else { "下载失败" };
                    let _ = app.emit_to("main", "material-status", (&key, status, epoch));
                    if result.is_err() {
                        log::warn!("后台缓存未完成，后续同步或使用时可重新下载。");
                    }
                }
            }))
            .buffer_unordered(2)
            .collect::<Vec<_>>()
            .await;
        }
    });
}
