//! 更新任务归属于应用而非设置窗口。设备配置不参与个人同步，关闭窗口不会取消任务。
use crate::{
    model::Result,
    private_local,
    store::{db_error, Store},
    update_activity,
    update_protocol::{self as protocol, Channel, Config, Manifest, Release},
    AppState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager, State};
use tokio_util::sync::CancellationToken;

const CHECK_INTERVAL: u64 = 6 * 3600;
const REMINDER_INTERVAL: u64 = 24 * 3600;
const RETRIES: [u64; 3] = [15 * 60, 3600, 3 * 3600];
const META: &str = "githubUpdater";
const CACHE_PREFIX: &str = "QuickPhrase-update-cache-";
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Preferences {
    config: Config,
    last_check: u64,
    last_success: u64,
    reminders: std::collections::BTreeMap<String, u64>,
    cached: Option<CachedPackage>,
}
#[derive(Clone, Serialize, Deserialize)]
struct CachedPackage {
    directory: String,
    version: String,
    installer_pid: Option<u32>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    config: Config,
    phase: String,
    release: Option<Manifest>,
    downloaded: u64,
    total: Option<u64>,
    message: String,
    last_check: u64,
    revision: u64,
    manual_install_available: bool,
    prompt_due: bool,
    manual_only: bool,
    check_source: String,
    check_error: String,
}
struct ReadyPackage {
    directory: Option<tempfile::TempDir>,
    path: PathBuf,
}
struct Inner {
    preferences: Preferences,
    status: Status,
    release: Option<Release>,
    ready: Option<ReadyPackage>,
    manual_path: Option<PathBuf>,
    cancel: CancellationToken,
    next_check: u64,
    failures: usize,
}
/// 每次状态变化在同一把锁内递增序号，前端丢弃迟到的快照，避免进度倒退。
pub struct Updater(Mutex<Inner>, tokio::sync::Notify);
impl Updater {
    pub fn wake(&self) {
        self.1.notify_one();
    }
    pub fn new(store: &Store, version: &semver::Version) -> Self {
        let beta_build = Channel::Beta.accepts(version);
        let loaded = private_local::meta(store, META).and_then(|value| {
            let raw: serde_json::Value =
                serde_json::from_str(if value.is_empty() { "{}" } else { &value })
                    .map_err(|_| "更新设置无法读取。".to_string())?;
            let legacy = raw["config"].get("channel").is_none();
            let mut prefs: Preferences =
                serde_json::from_value(raw).map_err(|_| "更新设置无法读取。".to_string())?;
            // 从商店手动安装 Beta 时沿用原线路和自动检查偏好；主动切回正式版的选择优先。
            if legacy && beta_build {
                prefs.config.channel = Channel::Beta;
                if prefs.config.store_url.trim().is_empty() {
                    prefs.config.store_url = Config::default().store_url;
                }
            }
            prefs.config = prefs.config.normalize()?;
            Ok(prefs)
        });
        let message = if loaded.is_err() {
            log::warn!("更新设置无法读取，已暂停自动检查，请在关于页重新保存设置。");
            "更新设置无法读取，已暂停自动检查，请重新保存设置。".to_string()
        } else {
            String::new()
        };
        let preferences = loaded.unwrap_or_else(|_| Preferences {
            config: Config {
                automatic: false,
                channel: if beta_build {
                    Channel::Beta
                } else {
                    Channel::Stable
                },
                ..Config::default()
            },
            ..Preferences::default()
        });
        Self(
            Mutex::new(Inner {
                status: Status {
                    config: preferences.config.clone(),
                    phase: if preferences.cached.is_some() {
                        "checking"
                    } else {
                        "idle"
                    }
                    .into(),
                    release: None,
                    downloaded: 0,
                    total: None,
                    message,
                    last_check: preferences.last_check,
                    revision: 0,
                    manual_install_available: false,
                    prompt_due: false,
                    manual_only: !version.pre.is_empty() && !beta_build,
                    check_source: String::new(),
                    check_error: String::new(),
                },
                preferences,
                release: None,
                ready: None,
                manual_path: None,
                cancel: CancellationToken::new(),
                next_check: 0,
                failures: 0,
            }),
            tokio::sync::Notify::new(),
        )
    }
}
impl Inner {
    fn automatic(&self) -> bool {
        !self.status.manual_only && self.preferences.config.automatic
    }
    fn reminder_at(&self) -> Option<u64> {
        if !self.automatic() || !matches!(self.status.phase.as_str(), "available" | "ready") {
            return None;
        }
        let version = &self.status.release.as_ref()?.version;
        Some(
            self.preferences
                .reminders
                .get(version)
                .map_or(0, |time| time.saturating_add(REMINDER_INTERVAL)),
        )
    }
    fn wait_seconds(&self, at: u64) -> Option<u64> {
        if !self.automatic() || self.busy() {
            return None;
        }
        // 已发布的到期提醒由主窗等到空闲再展示，不能导致后台计时器反复立即唤醒。
        let deadline = self
            .reminder_at()
            .filter(|_| !self.status.prompt_due)
            .map_or(self.next_check, |due| due.min(self.next_check));
        Some(deadline.saturating_sub(at))
    }
    fn checked(&mut self, at: u64, success: bool) {
        let delay = if success {
            self.preferences.last_success = at;
            self.failures = 0;
            // 分散同一批开机的客户端请求，重试时间仍按固定退避计算。
            CHECK_INTERVAL + (std::process::id() as u64 % 121)
        } else {
            let delay = RETRIES
                .get(self.failures)
                .copied()
                .unwrap_or(CHECK_INTERVAL);
            self.failures = (self.failures + 1).min(RETRIES.len());
            delay
        };
        self.next_check = at.saturating_add(delay);
    }
    fn busy(&self) -> bool {
        ["checking", "downloading", "verifying", "installing"].contains(&self.status.phase.as_str())
    }
    fn publish(&mut self, app: &tauri::AppHandle) -> Status {
        self.status.prompt_due = self.reminder_at().is_some_and(|due| due <= now());
        if !self.busy() {
            app.state::<AppState>().updater.wake();
        }
        self.status.revision += 1;
        let _ = app.emit("update-state", &self.status);
        self.status.clone()
    }
    fn persist(&self, store: &Store) -> Result<()> {
        let tx = store.conn.unchecked_transaction().map_err(db_error)?;
        let json = serde_json::to_string(&self.preferences).map_err(db_error)?;
        tx.execute("INSERT INTO sync_meta VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [META, &json]).map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    fn set_cache(
        &mut self,
        store: &Store,
        cached: Option<CachedPackage>,
    ) -> Result<Option<CachedPackage>> {
        let previous = std::mem::replace(&mut self.preferences.cached, cached);
        if let Err(error) = self.persist(store) {
            self.preferences.cached = previous;
            return Err(error);
        }
        Ok(previous)
    }
}

fn is_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

impl CachedPackage {
    fn directory(&self, root: &Path) -> Result<PathBuf> {
        if !self
            .directory
            .strip_prefix(CACHE_PREFIX)
            .is_some_and(|suffix| {
                !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
            })
        {
            return Err("更新缓存目录无效。".into());
        }
        let directory = root.join(&self.directory);
        let metadata = fs::symlink_metadata(&directory).map_err(db_error)?;
        if !metadata.is_dir() || is_reparse(&metadata) {
            return Err("更新缓存目录无效。".into());
        }
        Ok(directory)
    }

    fn restore(&self, root: &Path, public_key: &str) -> Result<(Release, ReadyPackage)> {
        let directory = self.directory(root)?;
        let mut files = Vec::new();
        for (name, limit) in protocol::SIGNED_FILES {
            let path = directory.join(name);
            let metadata = fs::symlink_metadata(&path).map_err(db_error)?;
            if !metadata.is_file() || is_reparse(&metadata) || metadata.len() > limit {
                return Err("更新缓存校验材料无效。".into());
            }
            let mut bytes = Vec::new();
            fs::File::open(path)
                .map_err(db_error)?
                .take(limit + 1)
                .read_to_end(&mut bytes)
                .map_err(db_error)?;
            if bytes.len() as u64 > limit {
                return Err("更新缓存校验材料过大。".into());
            }
            files.push(bytes);
        }
        let release =
            protocol::verify_metadata(public_key, &files[0], &files[1], &files[2], &self.version)?;
        let name = release.manifest.installer();
        let path = [
            directory.join(&name),
            directory.join(format!("ugreen_{name}")),
        ]
        .into_iter()
        .find(|path| {
            fs::symlink_metadata(path)
                .is_ok_and(|metadata| metadata.is_file() && !is_reparse(&metadata))
        })
        .ok_or("更新安装包已丢失。")?;
        let _file = verified_installer(&path, &release.hash)?;
        Ok((
            release,
            ReadyPackage {
                directory: None,
                path,
            },
        ))
    }

    fn remove(self, root: &Path) {
        // 只回收本次更新器登记的固定文件。用户添加的文件和重解析目录不递归处理。
        let Ok(directory) = self.directory(root) else {
            return;
        };
        let Ok(version) = semver::Version::parse(&self.version) else {
            return;
        };
        let name = format!("QuickPhrase-Setup-{version}-x64.exe");
        for name in protocol::SIGNED_FILES
            .map(|(name, _)| name.to_owned())
            .into_iter()
            .chain([format!("ugreen_{name}"), name])
        {
            let _ = fs::remove_file(directory.join(name));
        }
        let _ = fs::remove_dir(directory);
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
#[tauri::command]
pub fn get_update_status(state: State<AppState>) -> Status {
    state.updater.0.lock().unwrap().status.clone()
}

#[tauri::command]
pub fn save_update_config(
    app: tauri::AppHandle,
    state: State<AppState>,
    config: Config,
) -> Result<Status> {
    let config = config.normalize()?;
    let mut inner = state.updater.0.lock().unwrap();
    if inner.busy() {
        return Err("请等待检查完成，或取消下载后再修改线路。".into());
    }
    let previous = inner.preferences.clone();
    let route_changed = previous.config.route != config.route
        || previous.config.custom_proxy != config.custom_proxy
        || previous.config.store_url != config.store_url
        || previous.config.external_store_url != config.external_store_url;
    let channel_changed = previous.config.channel != config.channel;
    if channel_changed {
        inner.preferences.cached = None;
        inner.preferences.last_check = 0;
    }
    inner.preferences.config = config.clone();
    if let Err(e) = inner.persist(&state.device_store.lock().unwrap()) {
        inner.preferences = previous;
        return Err(e);
    }
    inner.status.config = config;
    if channel_changed {
        // 配置和缓存登记在同一事务成功后才释放旧包，防止换通道后仍可安装旧候选。
        inner.ready = None;
        inner.manual_path = None;
        inner.status.manual_install_available = false;
        inner.status.last_check = 0;
        inner.status.check_source.clear();
        if let Some(old) = previous.cached {
            old.remove(&state.device_store.lock().unwrap().dir);
        }
    }
    // 已验证的完整安装包与线路设置独立；未下载的候选需按新线路重新检查。
    if (route_changed || channel_changed) && inner.ready.is_none() && inner.manual_path.is_none() {
        inner.release = None;
        inner.status.release = None;
        inner.status.phase = "idle".into();
        inner.status.message.clear();
    }
    if !previous.config.automatic && inner.automatic() {
        inner.next_check = now() + CHECK_INTERVAL;
    }
    inner.status.check_error.clear();
    Ok(inner.publish(&app))
}

#[tauri::command]
pub async fn probe_update_store(state: State<'_, AppState>) -> Result<String> {
    let config = state.updater.0.lock().unwrap().preferences.config.clone();
    protocol::probe(&config).await
}

#[tauri::command]
pub async fn check_update(app: tauri::AppHandle) -> Result<Status> {
    start_check(&app, false).await
}
fn prefer_cached(cached: &semver::Version, candidate: &semver::Version) -> bool {
    // 已发现转正包时优先转正，包括之前已经下载更高 Beta 的情形。
    if cached.pre.is_empty() != candidate.pre.is_empty() {
        return cached.pre.is_empty();
    }
    cached >= candidate
}

async fn start_check(app: &tauri::AppHandle, automatic: bool) -> Result<Status> {
    let state = app.state::<AppState>();
    let (config, previous_message) = {
        let mut inner = state.updater.0.lock().unwrap();
        if inner.busy() || (automatic && (!inner.automatic() || inner.next_check > now())) {
            return Ok(inner.status.clone());
        }
        inner.preferences.last_check = now();
        inner.status.last_check = inner.preferences.last_check;
        // 检查期间保留已验签候选和角标，只有成功确认无新版才撤下。
        let message = std::mem::take(&mut inner.status.message);
        inner.status.check_error.clear();
        inner.status.check_source.clear();
        inner.status.phase = "checking".into();
        inner.status.downloaded = 0;
        inner.status.total = None;
        inner.publish(app);
        (inner.preferences.config.clone(), message)
    };
    let mut source = "";
    let result = protocol::check(
        &config,
        &app.package_info().version.to_string(),
        &mut source,
    )
    .await;
    let mut inner = state.updater.0.lock().unwrap();
    inner.checked(now(), result.is_ok());
    if let Err(error) = inner.persist(&state.device_store.lock().unwrap()) {
        log::warn!("保存更新检查时间失败：{error}");
    }
    inner.status.check_source = source.into();
    let cached = inner.ready.is_some() || inner.manual_path.is_some();
    match result {
        Ok(candidate)
            if cached
                && candidate.as_ref().is_none_or(|candidate| {
                    let current = inner.release.as_ref().unwrap();
                    current
                        .manifest
                        .version()
                        .ok()
                        .zip(candidate.manifest.version().ok())
                        .is_some_and(|(cached, next)| prefer_cached(&cached, &next))
                }) =>
        {
            inner.status.phase = "ready".into();
            inner.status.message = previous_message;
        }
        Ok(Some(release)) => {
            inner.ready = None;
            inner.manual_path = None;
            inner.status.manual_install_available = false;
            inner.status.release = Some(release.manifest.clone());
            inner.release = Some(release);
            inner.status.phase = "available".into();
            inner.status.message = "发现新版本。".into();
        }
        Ok(None) => {
            inner.release = None;
            inner.status.release = None;
            inner.status.phase = "current".into();
            inner.status.message = if previous_message.starts_with("已升级到 ") {
                previous_message
            } else if config.channel == Channel::Beta {
                "工具商店暂无可用更新。".into()
            } else {
                "此来源暂无更新的正式版。".into()
            };
        }
        Err(e) => {
            inner.status.check_error = e.clone();
            inner.status.phase = if cached {
                "ready"
            } else if inner.release.is_some() {
                "available"
            } else {
                "error"
            }
            .into();
            inner.status.message =
                if inner.release.is_some() || previous_message.starts_with("已升级到 ") {
                    previous_message
                } else {
                    e
                };
        }
    }
    Ok(inner.publish(app))
}

pub fn start_background(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        restore_cache(&app).await;
        // 隔离验收恢复本地状态，但不访问外网。
        #[cfg(debug_assertions)]
        if std::env::var_os("SHANYU_TEST_DATA_DIR").is_some() {
            return;
        }
        // 一个进程只有一个调度任务。按墙钟计算到期时间，唤醒、还原和任务完成只触发复核。
        let state = app.state::<AppState>();
        let updater = &state.updater;
        loop {
            let wait = {
                let mut inner = updater.0.lock().unwrap();
                let at = now();
                let wait = inner.wait_seconds(at);
                if wait == Some(0) && inner.next_check > at {
                    inner.publish(&app);
                    continue;
                }
                wait
            };
            match wait {
                None => updater.1.notified().await,
                Some(0) => {
                    let _ = start_check(&app, true).await;
                }
                Some(seconds) => {
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(seconds)) => {},
                        _ = updater.1.notified() => {},
                    }
                }
            }
        }
    });
}

#[cfg(windows)]
fn installer_running(pid: u32, version: &str) -> bool {
    use windows::{
        core::PWSTR,
        Win32::{
            Foundation::CloseHandle,
            System::Threading::{
                GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };
    // 核对进程名和退出状态，避免退出后复用的 PID 阻挡重试。
    unsafe {
        let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return false;
        };
        let mut code = 0;
        let mut path = [0u16; 4096];
        let mut length = path.len() as u32;
        let active = GetExitCodeProcess(process, &mut code).is_ok()
            && code == 259
            && QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(path.as_mut_ptr()),
                &mut length,
            )
            .is_ok();
        let _ = CloseHandle(process);
        if !active {
            return false;
        }
        let path = String::from_utf16_lossy(&path[..length as usize]);
        let name = format!("QuickPhrase-Setup-{version}-x64.exe");
        Path::new(&path)
            .file_name()
            .is_some_and(|file| file == name.as_str() || file == format!("ugreen_{name}").as_str())
    }
}

#[cfg(not(windows))]
fn installer_running(_: u32, _: &str) -> bool {
    false
}

async fn restore_cache(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let Some(cached) = state.updater.0.lock().unwrap().preferences.cached.clone() else {
        return;
    };
    let root = state.device_store.lock().unwrap().dir.clone();
    let current = &app.package_info().version;
    let target = semver::Version::parse(&cached.version).ok();
    let installed = target.as_ref().is_some_and(|version| version <= current);
    if let Some(pid) = cached.installer_pid {
        while installer_running(pid, &cached.version) {
            {
                let mut inner = state.updater.0.lock().unwrap();
                if inner.status.phase != "installing" {
                    inner.status.phase = "installing".into();
                    inner.status.message = "安装向导仍在运行。".into();
                    inner.publish(app);
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    let channel = state.updater.0.lock().unwrap().preferences.config.channel;
    // 订阅 Beta 时缓存也可能是商店提供的转正包，按目标版本选择实际签名公钥。
    let signing_channel = target.as_ref().and_then(|version| {
        [Channel::Stable, channel]
            .into_iter()
            .find(|candidate| candidate.accepts(version))
    });
    let result = if let Some(signing_channel) = signing_channel.filter(|_| !installed) {
        let cached = cached.clone();
        let root = root.clone();
        Some(
            tauri::async_runtime::spawn_blocking(move || {
                cached.restore(&root, signing_channel.key())
            })
            .await,
        )
    } else {
        None
    };
    let mut inner = state.updater.0.lock().unwrap();
    if let Some(Ok(Ok((release, package)))) = result {
        inner.status.release = Some(release.manifest.clone());
        inner.release = Some(release);
        inner.ready = Some(package);
        inner.status.phase = "ready".into();
        inner.status.message = if cached.installer_pid.is_some() {
            "闪语仍在运行原版本，可以继续更新。"
        } else {
            "安装包已通过校验，可以立即更新。"
        }
        .into();
    } else {
        inner.status.phase = "idle".into();
        inner.status.message = if !installed {
            "已保存的更新包不可用，请重新检查并下载。".into()
        } else if cached.installer_pid.is_some() && target.as_ref() == Some(current) {
            format!("已升级到 v{current}。")
        } else {
            String::new()
        };
        if let Ok(Some(previous)) = inner.set_cache(&state.device_store.lock().unwrap(), None) {
            previous.remove(&root);
        }
    }
    inner.publish(app);
}

#[tauri::command]
pub fn download_update(app: tauri::AppHandle) -> Result<Status> {
    let state = app.state::<AppState>();
    let mut inner = state.updater.0.lock().unwrap();
    if inner.busy() {
        return Ok(inner.status.clone());
    }
    inner.cancel = CancellationToken::new();
    let cancel = inner.cancel.clone();
    if inner.ready.is_some() || inner.manual_path.is_some() {
        inner.status.phase = "verifying".into();
        inner.status.message = "正在校验安装包。".into();
        let status = inner.publish(&app);
        drop(inner);
        tauri::async_runtime::spawn(async move { finish_update(&app).await });
        return Ok(status);
    }
    let release = inner.release.clone().ok_or("请先检查更新。")?;
    let config = inner.preferences.config.clone();
    let root = state.device_store.lock().unwrap().dir.clone();
    inner.status.phase = "downloading".into();
    inner.status.message.clear();
    inner.status.downloaded = 0;
    inner.status.total = None;
    let status = inner.publish(&app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let download = async {
            let mut verified = tokio::select! { biased;
                _ = cancel.cancelled() => return Err("下载已取消。".into()),
                result = protocol::refresh(&config, &release) => result?,
            };
            if verified.hash != release.hash {
                return Err("该版本安装器已变化，请重新检查更新。".to_string());
            }
            let dir = tempfile::Builder::new()
                .prefix(CACHE_PREFIX)
                .tempdir_in(&root)
                .map_err(|_| "无法创建更新缓存目录。".to_string())?;
            let mut tick = std::time::Instant::now();
            let path = protocol::download(
                &config,
                &mut verified,
                dir.path(),
                &cancel,
                |done, total| {
                    if done != 0
                        && tick.elapsed() < Duration::from_millis(150)
                        && Some(done) != total
                    {
                        return;
                    }
                    tick = std::time::Instant::now();
                    let state = app.state::<AppState>();
                    let mut inner = state.updater.0.lock().unwrap();
                    inner.status.downloaded = done;
                    inner.status.total = total;
                    inner.publish(&app);
                },
            )
            .await?;
            for ((name, _), bytes) in protocol::SIGNED_FILES
                .into_iter()
                .zip(&verified.signed_files)
            {
                tokio::fs::write(dir.path().join(name), bytes)
                    .await
                    .map_err(db_error)?;
            }
            Ok::<_, String>((dir, path, verified))
        };
        let result = download.await;
        let (superseded, install) = {
            let state = app.state::<AppState>();
            let mut inner = state.updater.0.lock().unwrap();
            let mut superseded = None;
            if cancel.is_cancelled() {
                inner.status.phase = "available".into();
                inner.status.message = "下载已取消。".into();
            } else {
                match result {
                    Ok((dir, path, verified)) => {
                        let cache = CachedPackage {
                            directory: dir
                                .path()
                                .file_name()
                                .unwrap()
                                .to_string_lossy()
                                .into_owned(),
                            version: verified.manifest.version.clone(),
                            installer_pid: None,
                        };
                        match inner.set_cache(&state.device_store.lock().unwrap(), Some(cache)) {
                            Ok(previous) => {
                                let _ = dir.keep();
                                superseded = previous;
                                inner.status.release = Some(verified.manifest.clone());
                                inner.release = Some(verified);
                                inner.ready = Some(ReadyPackage {
                                    directory: None,
                                    path,
                                });
                                inner.status.phase = "verifying".into();
                                inner.status.message = "正在校验安装包。".into();
                            }
                            Err(error) => {
                                inner.status.phase = "error".into();
                                inner.status.message = format!("无法保存更新安装包。{error}");
                            }
                        }
                    }
                    Err(e) => {
                        inner.status.phase = "error".into();
                        inner.status.message = e;
                    }
                }
            }
            inner.publish(&app);
            (superseded, inner.status.phase == "verifying")
        };
        if let Some(previous) = superseded {
            previous.remove(&root);
        }
        if install {
            finish_update(&app).await;
        }
    });
    Ok(status)
}
#[tauri::command]
pub fn cancel_update(state: State<AppState>) {
    let inner = state.updater.0.lock().unwrap();
    if inner.status.phase == "downloading" {
        inner.cancel.cancel();
    }
}

async fn finish_update(app: &tauri::AppHandle) {
    if let Err(error) = install_ready(app, true).await {
        let state = app.state::<AppState>();
        let mut inner = state.updater.0.lock().unwrap();
        // 验证和启动失败已更新状态，此处只处理交接尚未开始的失败。
        if inner.status.phase == "verifying" {
            inner.status.phase = "ready".into();
            inner.status.message = error;
            inner.publish(app);
        }
    }
}
#[tauri::command]
pub fn ensure_update_idle() -> Result<()> {
    update_activity::ensure_idle()
}

fn can_prompt(app: &tauri::AppHandle, source: &tauri::Window, version: &str) -> bool {
    let state = app.state::<AppState>();
    let sessions = app.state::<crate::window_sessions::Sessions>();
    if source.label() != "main"
        || !source.is_visible().unwrap_or(false)
        || !source.is_focused().unwrap_or(false)
        || state.native.busy.load(std::sync::atomic::Ordering::Acquire)
        || state.native.management_windows.is_open()
        || state.native.candidates.lock().unwrap().payload.is_some()
        || app
            .webview_windows()
            .keys()
            .any(|label| sessions.blocks_restart(label))
    {
        return false;
    }
    let inner = state.updater.0.lock().unwrap();
    inner.reminder_at().is_some_and(|due| due <= now())
        && inner
            .status
            .release
            .as_ref()
            .is_some_and(|release| release.version == version)
}

// 只在窗口真正显示后登记。手动查看和自动提醒共用本机记录，升级后无需迁移原设置。
fn viewed(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    let mut inner = state.updater.0.lock().unwrap();
    let Some(version) = inner.status.release.as_ref().map(|r| r.version.clone()) else {
        return;
    };
    let at = now();
    inner
        .preferences
        .reminders
        .retain(|_, last| at.saturating_sub(*last) < REMINDER_INTERVAL);
    inner.preferences.reminders.insert(version, at);
    if let Err(error) = inner.persist(&state.device_store.lock().unwrap()) {
        log::warn!("更新提醒时间未能保存：{error}");
    }
    inner.publish(app);
}

#[tauri::command]
pub async fn open_update_window(
    app: tauri::AppHandle,
    source: tauri::Window,
    automatic_version: Option<String>,
) -> Result<()> {
    const LABEL: &str = "update";
    let deferred = || {
        automatic_version
            .as_deref()
            .is_some_and(|version| !can_prompt(&app, &source, version))
    };
    if deferred() {
        return Ok(());
    }
    if let Some(window) = app.get_webview_window(LABEL) {
        if automatic_version.is_some() {
            return Ok(());
        }
        window.unminimize().map_err(db_error)?;
        window.show().map_err(db_error)?;
        window.set_focus().map_err(db_error)?;
        viewed(&app);
        return Ok(());
    }
    let monitor = app
        .get_webview_window("main")
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| source.current_monitor().ok().flatten());
    let available = monitor.as_ref().map(|monitor| {
        let work = monitor.work_area();
        let scale = monitor.scale_factor();
        (
            work.size.width as f64 / scale,
            work.size.height as f64 / scale,
        )
    });
    let (width, height) = available.unwrap_or((520.0, 440.0));
    // 短说明压缩初始高度，长说明和下载进度仍由窗口内的滚动区承载。
    let compact = app
        .state::<AppState>()
        .updater
        .0
        .lock()
        .unwrap()
        .status
        .release
        .as_ref()
        .is_some_and(|release| {
            release.notes.lines().count() <= 4 && release.notes.chars().count() <= 100
        });
    let initial_height = if compact { 320.0 } else { 440.0 };
    let frame = crate::startup::first_frame(&app, LABEL);
    let window = tauri::WebviewWindowBuilder::new(
        &app,
        LABEL,
        tauri::WebviewUrl::App("index.html#update".into()),
    )
    .title("闪语更新")
    .transparent(true)
    .no_redirection_bitmap(true)
    .background_color(tauri::window::Color(0, 0, 0, 0))
    .inner_size(width.min(520.0), height.min(initial_height))
    .min_inner_size(width.min(360.0), height.min(320.0))
    .decorations(false)
    .maximizable(false)
    .focused(false)
    .visible(false)
    .general_autofill_enabled(false)
    .browser_accelerator_keys(false)
    .build()
    .map_err(db_error)?;
    let _ = frame.await;
    let show = || -> Result<()> {
        if let Some(monitor) = monitor {
            let work = monitor.work_area();
            // 先移动到主窗口所在屏幕，按该屏幕 DPI 和任务栏后的可用区域居中。
            window.set_position(work.position).map_err(db_error)?;
            let size = window.outer_size().map_err(db_error)?;
            let offset = |available: u32, size: u32| (available.saturating_sub(size) / 2) as i32;
            window
                .set_position(tauri::PhysicalPosition::new(
                    work.position.x + offset(work.size.width, size.width),
                    work.position.y + offset(work.size.height, size.height),
                ))
                .map_err(db_error)?;
        } else {
            window.center().map_err(db_error)?;
        }
        window.show().map_err(db_error)?;
        window.set_focus().map_err(db_error)
    };
    // WebView 首帧加载期间可能已开始发消息，展示前再次确认前台与操作状态。
    if deferred() {
        let _ = window.destroy();
        return Ok(());
    }
    let result = show();
    if result.is_err() {
        let _ = window.destroy();
    } else {
        viewed(&app);
    }
    result
}

/// 验证时禁止其他进程写入/删除安装器；文件句柄一直保留到安装器进程创建成功。
fn verified_installer(path: &std::path::Path, expected: &str) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1);
    }
    let mut file = options
        .open(path)
        .map_err(|_| "更新安装包已丢失或被占用，请重新下载。")?;
    if !file.metadata().is_ok_and(|metadata| {
        metadata.is_file() && !is_reparse(&metadata) && metadata.len() <= protocol::MAX_INSTALLER
    }) {
        return Err("更新安装包无效，请重新下载。".into());
    }
    let mut hash = Sha256::new();
    let mut buffer = [0_u8; 65536];
    loop {
        let n = file.read(&mut buffer).map_err(|_| "无法读取更新安装包。")?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    if protocol::finish_sha256(hash) != expected {
        return Err("安装包已变化，已拒绝执行，请重新下载。".into());
    }
    Ok(file)
}

/// 隔离验收只从指定测试数据目录读取夹具，仍强制使用产品公钥验证；正式构建不包含此入口。
#[cfg(debug_assertions)]
#[tauri::command]
pub fn qa_load_update(app: tauri::AppHandle, state: State<AppState>) -> Result<Status> {
    let root = std::env::var_os("SHANYU_TEST_DATA_DIR").ok_or("仅允许隔离验收。")?;
    let root = fs::canonicalize(root).map_err(db_error)?;
    if root != fs::canonicalize(&state.device_store.lock().unwrap().dir).map_err(db_error)? {
        return Err("隔离数据目录不匹配。".into());
    }
    let fixture = root.join("update-fixture");
    let manifest = fs::read(fixture.join("release-manifest.json")).map_err(db_error)?;
    let candidate: Manifest = serde_json::from_slice(&manifest).map_err(db_error)?;
    if !Channel::Stable.accepts(&candidate.version()?)
        || candidate.version()? <= app.package_info().version
    {
        return Err("夹具版本必须高于当前版本。".into());
    }
    let release = protocol::verify_metadata(
        protocol::PUBLIC_KEY,
        &fs::read(fixture.join("SHA256SUMS.txt")).map_err(db_error)?,
        &fs::read(fixture.join("SHA256SUMS.txt.minisig")).map_err(db_error)?,
        &manifest,
        &candidate.version,
    )?;
    let mut inner = state.updater.0.lock().unwrap();
    if inner.busy() {
        return Err("请先完成当前更新操作。".into());
    }
    let dir = tempfile::Builder::new()
        .prefix("QuickPhrase-update-qa-")
        .tempdir()
        .map_err(db_error)?;
    let path = dir.path().join(release.manifest.installer());
    fs::copy(fixture.join(release.manifest.installer()), &path).map_err(db_error)?;
    let _file = verified_installer(&path, &release.hash)?;
    inner.status.release = Some(release.manifest.clone());
    inner.release = Some(release);
    inner.ready = Some(ReadyPackage {
        directory: Some(dir),
        path,
    });
    inner.manual_path = None;
    inner.status.manual_install_available = false;
    inner.status.phase = "ready".into();
    inner.status.message = "隔离夹具已通过真实签名和文件校验。".into();
    Ok(inner.publish(&app))
}

#[tauri::command]
pub fn open_update_download_directory(app: tauri::AppHandle, state: State<AppState>) -> Result<()> {
    let mut inner = state.updater.0.lock().unwrap();
    let path = inner
        .manual_path
        .clone()
        .ok_or("没有可手动安装的更新包。")?;
    let hash = inner
        .release
        .as_ref()
        .ok_or("请重新检查更新。")?
        .hash
        .clone();
    match verified_installer(&path, &hash) {
        Ok(_file) => crate::native::open_file(&crate::model::external_path(&path), true),
        Err(error) => {
            inner.manual_path = None;
            inner.status.manual_install_available = false;
            inner.status.phase = "error".into();
            inner.status.message = error.clone();
            inner.publish(&app);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> Result<()> {
    install_ready(&app, false).await
}

async fn install_ready(app: &tauri::AppHandle, automatic: bool) -> Result<()> {
    let handoff = update_activity::InstallHandoff::begin_update()?;
    let (path, hash) = {
        let state = app.state::<AppState>();
        let mut inner = state.updater.0.lock().unwrap();
        let expected = if automatic { "verifying" } else { "ready" };
        if inner.status.phase != expected {
            return Err("请等待更新下载及校验完成。".into());
        }
        let release = inner.release.as_ref().ok_or("请先下载更新。")?;
        let path = inner
            .manual_path
            .clone()
            .or_else(|| inner.ready.as_ref().map(|package| package.path.clone()))
            .ok_or("请先下载更新。")?;
        let hash = release.hash.clone();
        if !automatic {
            inner.status.phase = "verifying".into();
            inner.status.message = "正在校验安装包。".into();
            inner.publish(app);
        }
        (path, hash)
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        verified_installer(&path, &hash).map(|file| (path, file))
    })
    .await
    .map_err(|_| "更新安装检查被中断。".to_string())
    .and_then(|v| v);
    let verification_failed = result.is_err();
    if !verification_failed {
        let state = app.state::<AppState>();
        let mut inner = state.updater.0.lock().unwrap();
        inner.status.phase = "installing".into();
        inner.status.message = "正在启动安装，完成后将重新打开闪语。".into();
        inner.publish(app);
    }
    let launch_failed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let failed = launch_failed.clone();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    // 安装器进程创建成功后才走正常退出流程。失败时继续保留应用与现有窗口。
    let scheduled = app.run_on_main_thread(move || {
        let result = result.and_then(|(path, _locked_file)| {
            let child = std::process::Command::new(path)
                .args(["/SP-", "/VERYSILENT", "/NORESTART", "/QUICKPHRASEUPDATE=1"])
                .spawn()
                .map_err(|_| {
                    failed.store(true, std::sync::atomic::Ordering::Release);
                    "无法启动安装器，请检查系统权限或安全软件后重试。".to_string()
                })?;
            Ok(child.id())
        });
        let _ = sender.send(result);
    });
    let result = if scheduled.is_err() {
        Err("无法启动安装流程，请重试。".into())
    } else {
        receiver
            .await
            .unwrap_or_else(|_| Err("安装流程已中断。".into()))
    };
    let state = app.state::<AppState>();
    let mut inner = state.updater.0.lock().unwrap();
    match result {
        Ok(pid) => {
            // 安装器仍需要源文件，不能随 Rust 状态析构删除；系统临时目录由系统后续回收。
            if let Some(directory) = inner.ready.take().and_then(|package| package.directory) {
                let _ = directory.keep();
            }
            if let Some(mut cached) = inner.preferences.cached.clone().filter(|cache| {
                inner
                    .status
                    .release
                    .as_ref()
                    .is_some_and(|release| release.version == cache.version)
            }) {
                cached.installer_pid = Some(pid);
                if let Err(error) =
                    inner.set_cache(&state.device_store.lock().unwrap(), Some(cached))
                {
                    log::warn!("无法保存升级交接结果：{error}");
                }
                inner.status.message = "正在安装，完成后将重新打开闪语。".into();
                inner.publish(app);
            }
            handoff.commit();
            drop(inner);
            state.delivery.cancel(None);
            crate::exit_application(app, &state);
            Ok(())
        }
        Err(e) => {
            inner.status.phase = "ready".into();
            inner.status.message = e.clone();
            if launch_failed.load(std::sync::atomic::Ordering::Acquire) {
                if let Some(package) = inner.ready.take() {
                    if let Some(directory) = package.directory {
                        let _ = directory.keep();
                    }
                    inner.manual_path = Some(package.path);
                }
                inner.status.manual_install_available = inner.manual_path.is_some();
            } else if verification_failed {
                inner.ready = None;
                inner.manual_path = None;
                inner.status.manual_install_available = false;
                inner.status.phase = "error".into();
                let store = state.device_store.lock().unwrap();
                if let Ok(Some(previous)) = inner.set_cache(&store, None) {
                    previous.remove(&store.dir);
                }
            }
            inner.publish(app);
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cached_beta_does_not_mask_a_promotion() {
        let stable = semver::Version::new(1, 2, 3);
        let beta = semver::Version::parse("1.3.0-beta.2").unwrap();
        assert!(!prefer_cached(&beta, &stable));
        assert!(prefer_cached(&stable, &beta));
        assert!(prefer_cached(&beta, &beta));
        assert!(!prefer_cached(
            &beta,
            &semver::Version::parse("1.3.0-beta.3").unwrap()
        ));
    }

    #[test]
    fn cached_installer_survives_reopen_and_rechecks_signed_files() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path()).unwrap();
        let cached = CachedPackage {
            directory: format!("{CACHE_PREFIX}fixture"),
            version: "1.2.3".into(),
            installer_pid: Some(123),
        };
        let directory = root.path().join(&cached.directory);
        fs::create_dir(&directory).unwrap();
        let (key, sums, signature, manifest) = protocol::tests::fixture();
        for ((name, _), bytes) in protocol::SIGNED_FILES
            .into_iter()
            .zip([sums, signature, manifest])
        {
            fs::write(directory.join(name), bytes).unwrap();
        }
        let installer = directory.join("ugreen_QuickPhrase-Setup-1.2.3-x64.exe");
        fs::write(&installer, b"installer").unwrap();
        Updater::new(&store, &semver::Version::new(1, 0, 0))
            .0
            .lock()
            .unwrap()
            .set_cache(&store, Some(cached))
            .unwrap();
        let reopened = Updater::new(&store, &semver::Version::new(1, 0, 0));
        let saved = reopened
            .0
            .lock()
            .unwrap()
            .preferences
            .cached
            .clone()
            .unwrap();
        assert_eq!(saved.installer_pid, Some(123));
        let (release, package) = saved.restore(root.path(), &key).unwrap();
        assert_eq!(package.path, installer);
        assert_eq!(release.manifest.notes, "新版说明");
        fs::write(&installer, b"tampered").unwrap();
        assert!(saved.restore(root.path(), &key).is_err());
        fs::write(&installer, b"installer").unwrap();
        fs::write(directory.join("release-manifest.json"), b"tampered").unwrap();
        assert!(saved.restore(root.path(), &key).is_err());
        fs::write(directory.join("user-data"), b"keep").unwrap();
        saved.remove(root.path());
        assert!(directory.join("user-data").is_file());
        assert!(!installer.exists());
    }

    #[test]
    fn beta_first_start_and_explicit_channel_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let version = semver::Version::parse("0.5.5-beta.1").unwrap();
        let updater = Updater::new(&store, &version);
        let mut inner = updater.0.lock().unwrap();
        assert_eq!(inner.status.config.channel, Channel::Beta);
        assert!(!inner.status.manual_only);
        inner.preferences.config.channel = Channel::Stable;
        inner.persist(&store).unwrap();
        assert_eq!(
            Updater::new(&store, &version)
                .0
                .lock()
                .unwrap()
                .status
                .config
                .channel,
            Channel::Stable
        );
    }

    #[test]
    fn automatic_schedule_retries_and_reminders_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let version = semver::Version::new(1, 0, 0);
        let updater = Updater::new(&store, &version);
        let mut inner = updater.0.lock().unwrap();
        let mut at = 100_000;
        assert_eq!(inner.wait_seconds(at), Some(0));
        for _ in 0..12 {
            inner.checked(at, true);
            assert!((CHECK_INTERVAL..=CHECK_INTERVAL + 120).contains(&(inner.next_check - at)));
            assert_eq!(inner.wait_seconds(inner.next_check - 1), Some(1));
            at = inner.next_check;
            assert_eq!(inner.wait_seconds(at), Some(0));
        }
        // 睡眠跨过多个周期只补查一次，任务进行中不并发排队。
        at += 2 * CHECK_INTERVAL;
        assert_eq!(inner.wait_seconds(at), Some(0));
        inner.status.phase = "checking".into();
        assert_eq!(inner.wait_seconds(at), None);
        inner.checked(at, true);
        inner.status.phase = "current".into();
        assert!(inner.wait_seconds(at).unwrap() >= CHECK_INTERVAL);
        let success = inner.preferences.last_success;
        for delay in [900, 3600, 10800, 21600] {
            inner.checked(at, false);
            assert_eq!(inner.next_check, at + delay);
            assert_eq!(inner.preferences.last_success, success);
            at = inner.next_check;
        }
        inner.preferences.reminders.insert("1.1.0".into(), at);
        inner.persist(&store).unwrap();
        drop(inner);
        let reopened = Updater::new(&store, &version);
        let mut inner = reopened.0.lock().unwrap();
        inner.status.phase = "available".into();
        inner.status.release = Some(Manifest {
            version: "1.1.0".into(),
            rid: "win-x64".into(),
            release_channel: "stable".into(),
            artifacts: vec![],
            notes: String::new(),
        });
        assert_eq!(inner.reminder_at(), Some(at + 86400));
        inner.next_check = at + 86500;
        assert_eq!(inner.wait_seconds(at + 86399), Some(1));
        assert_eq!(inner.wait_seconds(at + 86400), Some(0));
        inner.status.prompt_due = true;
        assert_eq!(inner.wait_seconds(at + 86400), Some(100));
        inner.status.release.as_mut().unwrap().version = "1.2.0".into();
        assert_eq!(inner.reminder_at(), Some(0));
        inner.preferences.config.automatic = false;
        assert_eq!(inner.wait_seconds(inner.next_check), None);
        assert_eq!(inner.reminder_at(), None);
        inner.preferences.config.automatic = true;
        inner.status.manual_only = true;
        assert_eq!(inner.reminder_at(), None);
    }
    #[test]
    fn preference_roundtrip_is_device_local_and_failed_package_cannot_execute() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        let updater = Updater::new(&store, &semver::Version::new(1, 0, 0));
        let mut inner = updater.0.lock().unwrap();
        inner.preferences.config.route = "direct".into();
        inner.preferences.config.automatic = false;
        inner.preferences.last_check = 123;
        inner.persist(&store).unwrap();
        drop(inner);
        let reopened = Updater::new(&store, &semver::Version::new(1, 0, 0));
        let loaded = reopened.0.lock().unwrap();
        assert_eq!(loaded.preferences.last_check, 123);
        assert!(!loaded.preferences.config.automatic);
        assert_eq!(loaded.preferences.config.route, "direct");
        let file = dir.path().join("setup.exe");
        fs::write(&file, b"valid bytes").unwrap();
        let hash = protocol::sha256(b"valid bytes");
        assert!(verified_installer(&file, &hash).is_ok());
        fs::write(&file, b"tampered").unwrap();
        assert!(verified_installer(&file, &hash).is_err());
        store
            .conn
            .execute("UPDATE sync_meta SET value='broken' WHERE key=?1", [META])
            .unwrap();
        let damaged = Updater::new(&store, &semver::Version::new(1, 0, 0));
        assert!(!damaged.0.lock().unwrap().preferences.config.automatic);
    }
}
