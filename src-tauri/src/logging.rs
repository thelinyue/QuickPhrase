//! 应用日志文件管理：过滤第三方库噪音、可读本地时间、按大小轮转及一键导出。
//! 严禁在日志中记录话术正文、会话标题、密码、外部文件路径或剪贴板载荷。
use crate::model::Result;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

pub const LOG_FILE: &str = "quickphrase.log";
pub const ROTATED_LOG_FILE: &str = "quickphrase.log.1";
pub const LEGACY_LOG_FILE: &str = "shanyu.log";
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

pub(crate) fn should_record(target: &str, level: log::Level) -> bool {
    if level <= log::Level::Warn {
        return true;
    }
    if level > log::Level::Info {
        return false;
    }
    ["quickphrase", "quickphrase_lib", "shanyu_team_model"]
        .iter()
        .any(|prefix| target == *prefix || target.starts_with(&format!("{prefix}::")))
}

pub(crate) fn local_timestamp() -> String {
    #[cfg(windows)]
    {
        let st = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
            st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds
        )
    }
    #[cfg(not(windows))]
    {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        format!("{}.{:03}", millis / 1000, millis % 1000)
    }
}

struct Sink {
    dir: PathBuf,
    file: File,
    size: u64,
    max_bytes: u64,
}

impl Sink {
    fn open(dir: &Path, max_bytes: u64) -> io::Result<Self> {
        let path = dir.join(LOG_FILE);
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self {
            dir: dir.to_path_buf(),
            file,
            size,
            max_bytes,
        })
    }

    fn write_line(&mut self, line: &str) {
        if self.size >= self.max_bytes {
            let _ = self.rotate();
        }
        if self.file.write_all(line.as_bytes()).is_ok() {
            self.size = self.size.saturating_add(line.len() as u64);
        }
    }

    fn rotate(&mut self) -> io::Result<()> {
        let _ = self.file.flush();
        let current = self.dir.join(LOG_FILE);
        let rotated = self.dir.join(ROTATED_LOG_FILE);
        // Windows 重命名前须释放原文件句柄，先切到临时空句柄再覆盖旧轮转档。
        let temp = self.dir.join("quickphrase.log.new");
        let fresh = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&temp)?;
        let old = std::mem::replace(&mut self.file, fresh);
        drop(old);
        let _ = fs::remove_file(&rotated);
        if fs::rename(&current, &rotated).is_ok() {
            drop(std::mem::replace(
                &mut self.file,
                OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&current)?,
            ));
            let _ = fs::remove_file(&temp);
            self.size = 0;
        } else {
            let _ = fs::remove_file(&temp);
            self.file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&current)?;
            self.size = self.file.metadata().map(|m| m.len()).unwrap_or(0);
        }
        Ok(())
    }
}

struct AppLogger(Mutex<Sink>);

impl log::Log for AppLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        should_record(metadata.target(), metadata.level())
    }
    fn log(&self, record: &log::Record<'_>) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let line = format!(
            "{} [{}] {}\n",
            local_timestamp(),
            record.level(),
            record.args()
        );
        if let Ok(mut sink) = self.0.lock() {
            sink.write_line(&line);
        }
    }
    fn flush(&self) {
        if let Ok(mut sink) = self.0.lock() {
            let _ = sink.file.flush();
        }
    }
}

/// 老版本日志文件名为 shanyu.log；升级后若目标新日志尚不存在，原地重命名保留完整记录。
pub(crate) fn migrate_legacy_log(dir: &Path) {
    let legacy = dir.join(LEGACY_LOG_FILE);
    let current = dir.join(LOG_FILE);
    if legacy.is_file() && !current.exists() {
        let _ = fs::rename(legacy, current);
    }
}

pub(crate) fn init(dir: &Path) {
    migrate_legacy_log(dir);
    if let Ok(sink) = Sink::open(dir, MAX_LOG_BYTES) {
        let _ = log::set_boxed_logger(Box::new(AppLogger(Mutex::new(sink))));
        log::set_max_level(log::LevelFilter::Info);
    }
}

/// 合并历史与当前诊断日志到指定路径，仅流式复制已脱敏的日志文件。
pub(crate) fn export(dir: &Path, destination: &Path, version: &str) -> Result<u64> {
    log::logger().flush();
    let sources = [
        dir.join(LEGACY_LOG_FILE),
        dir.join(ROTATED_LOG_FILE),
        dir.join(LOG_FILE),
    ];
    let existing: Vec<PathBuf> = sources.into_iter().filter(|p| p.is_file()).collect();
    if existing.is_empty() {
        return Err("当前还没有可导出的日志文件。".into());
    }
    if existing.iter().any(|src| same_path(src, destination)) {
        return Err("导出位置不能覆盖正在写入的日志文件，请选择其他位置。".into());
    }
    if let Some(parent) = destination.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("无法创建导出目录：{e}"))?;
        }
    }
    let mut output = File::create(destination).map_err(|e| format!("无法创建导出日志文件：{e}"))?;
    let header = format!(
        "# QuickPhrase v{version} 诊断日志\n# 导出时间：{}\n\n",
        local_timestamp()
    );
    output
        .write_all(header.as_bytes())
        .map_err(|e| format!("写入导出日志失败：{e}"))?;
    let mut total = header.len() as u64;
    for source in existing {
        let mut input = File::open(&source).map_err(|e| format!("读取日志文件失败：{e}"))?;
        total += io::copy(&mut input, &mut output).map_err(|e| format!("写入导出日志失败：{e}"))?;
    }
    output
        .flush()
        .map_err(|e| format!("保存导出日志失败：{e}"))?;
    Ok(total)
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_third_party_info_noise_while_keeping_warnings_and_app_logs() {
        assert!(should_record("quickphrase_lib::delivery", log::Level::Info));
        assert!(should_record("quickphrase", log::Level::Info));
        assert!(should_record("shanyu_team_model", log::Level::Info));
        assert!(!should_record(
            "quickphrase_lib::delivery",
            log::Level::Debug
        ));
        assert!(!should_record(
            "rmcp::transport::streamable_http_server",
            log::Level::Info
        ));
        assert!(!should_record("hyper::proto", log::Level::Info));
        assert!(should_record(
            "rmcp::transport::streamable_http_server",
            log::Level::Warn
        ));
        assert!(should_record("wry::webview", log::Level::Error));
    }

    #[test]
    fn rotates_log_and_exports_chronologically_including_legacy_file() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(LEGACY_LOG_FILE), "legacy-line\n").unwrap();
        migrate_legacy_log(dir.path());
        assert!(!dir.path().join(LEGACY_LOG_FILE).exists());
        assert_eq!(
            fs::read_to_string(dir.path().join(LOG_FILE)).unwrap(),
            "legacy-line\n"
        );

        let mut sink = Sink::open(dir.path(), 16).unwrap();
        sink.write_line("first-big-entry-12345\n");
        sink.write_line("second-entry\n");
        drop(sink);
        assert!(dir.path().join(ROTATED_LOG_FILE).is_file());
        assert!(dir.path().join(LOG_FILE).is_file());

        let dest = dir.path().join("exported.log");
        let bytes = export(dir.path(), &dest, "0.5.6").unwrap();
        assert!(bytes > 0);
        let content = fs::read_to_string(&dest).unwrap();
        assert!(content.starts_with("# QuickPhrase v0.5.6 诊断日志"));
        let first = content.find("first-big-entry-12345").unwrap();
        let second = content.find("second-entry").unwrap();
        assert!(first < second);
        assert!(export(dir.path(), &dir.path().join(LOG_FILE), "0.5.6").is_err());
    }
}
