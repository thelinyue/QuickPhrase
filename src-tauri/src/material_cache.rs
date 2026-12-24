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
    Company(String),
}

#[derive(Default)]
pub(crate) struct Priority {
    pub preview: Option<String>,
    pub visible: std::collections::HashSet<String>,
}

impl Job {
    fn key(&self) -> &str {
        match self {
            Self::Private(key) | Self::Team(key) | Self::Member(key) | Self::Company(key) => key,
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
                if let Ok(library) = store.library() {
                    jobs.extend(library.phrases.iter().filter_map(|phrase| {
                        (!private_local::materials_ready(&store, phrase))
                            .then(|| private_local::content_key(&store, "phrase", &phrase.id).ok())
                            .flatten()
                            .map(Job::Private)
                    }));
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
                                .map(|entry| Job::Company(entry.file.asset_id)),
                        );
                    }
                }
            }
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
                    let result = background(async {
                        match job {
                            Job::Private(key) => state
                                .private_sync
                                .prepare_delivery(&app, &key, None)
                                .await
                                .map(|_| ()),
                            Job::Team(key) => state.teams.prepare(&app, &key).await,
                            Job::Member(key) => {
                                state.teams.prepare_member(&app, vec![key], true).await
                            }
                            Job::Company(id) => state
                                .teams
                                .company_download(&app, epoch, &id)
                                .await
                                .map(|_| ()),
                        }
                    })
                    .await;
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
