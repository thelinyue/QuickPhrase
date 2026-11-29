//! 仅在用户发起时运行。进程只申请查询和读取权限，数据库、WAL 和解密结果均不写盘。
use super::{
    crypto::{self, Cipher, MAX_DB, PAGE},
    parse, PersonalReplies, PersonalReplyReader,
};
use crate::model::Result;
use std::{
    collections::HashSet,
    ffi::OsStr,
    fs,
    io::Read,
    mem::size_of,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime},
};
use windows::{
    core::{w, PCWSTR, PWSTR},
    Win32::{
        Foundation::*,
        System::{
            Com::CoTaskMemFree,
            Diagnostics::{Debug::ReadProcessMemory, ToolHelp::*},
            Memory::*,
            Registry::*,
            RestartManager::*,
            Threading::*,
        },
        UI::Shell::*,
    },
};
use zeroize::{Zeroize, Zeroizing};

pub struct NativeReader;
struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
struct Session(u32);
impl Drop for Session {
    fn drop(&mut self) {
        unsafe {
            let _ = RmEndSession(self.0);
        }
    }
}
#[derive(Clone, PartialEq, Eq)]
struct Source {
    account: String,
    path: PathBuf,
    pid: u32,
    start: u64,
}
fn wide(s: impl AsRef<OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(Some(0)).collect()
}
fn timestamp(t: FILETIME) -> u64 {
    (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime)
}
fn access(e: impl std::fmt::Display) -> String {
    format!("无法以普通用户权限只读访问企业微信进程，请使用当前 Windows 用户登录企业微信后重试。系统错误：{e}")
}

fn roots() -> Result<Vec<PathBuf>> {
    let mut roots = vec![];
    let mut bytes = vec![0u16; 32768];
    let mut size = (bytes.len() * 2) as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            w!("Software\\Tencent\\WXWork"),
            w!("DataLocationPath"),
            RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ,
            None,
            Some(bytes.as_mut_ptr().cast()),
            Some(&mut size),
        )
    };
    if result == ERROR_SUCCESS {
        let end = bytes.iter().position(|n| *n == 0).unwrap_or(bytes.len());
        if end != 0 {
            roots.push(PathBuf::from(String::from_utf16_lossy(&bytes[..end])));
        }
    } else if result != ERROR_FILE_NOT_FOUND && result != ERROR_PATH_NOT_FOUND {
        return Err(format!(
            "读取企业微信数据目录配置失败，Windows 错误码 {}。",
            result.0
        ));
    }
    let documents = unsafe { SHGetKnownFolderPath(&FOLDERID_Documents, KF_FLAG_DEFAULT, None) }
        .map_err(|e| format!("无法定位当前用户的文档目录：{e}"))?;
    let documents_path = unsafe { documents.to_string() };
    unsafe {
        CoTaskMemFree(Some(documents.0.cast()));
    }
    let fallback =
        PathBuf::from(documents_path.map_err(|_| "当前用户文档目录编码无效。")?).join("WXWork");
    if !roots.contains(&fallback) {
        roots.push(fallback);
    }
    Ok(roots)
}
fn pids() -> Result<HashSet<u32>> {
    let snapshot =
        Handle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.map_err(access)?);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = HashSet::new();
    unsafe { Process32FirstW(snapshot.0, &mut entry) }.map_err(access)?;
    loop {
        let end = entry
            .szExeFile
            .iter()
            .position(|c| *c == 0)
            .unwrap_or(entry.szExeFile.len());
        if String::from_utf16_lossy(&entry.szExeFile[..end]).eq_ignore_ascii_case("WXWork.exe") {
            found.insert(entry.th32ProcessID);
        }
        match unsafe { Process32NextW(snapshot.0, &mut entry) } {
            Ok(()) => (),
            Err(e) if e.code() == ERROR_NO_MORE_FILES.to_hresult() => break,
            Err(e) => return Err(access(e)),
        }
    }
    Ok(found)
}
fn owners(path: &Path) -> Result<Vec<RM_PROCESS_INFO>> {
    let mut handle = 0;
    let mut key = [0u16; 33];
    unsafe { RmStartSession(&mut handle, None, PWSTR(key.as_mut_ptr())) }
        .ok()
        .map_err(|e| format!("无法查询 CRM 文件占用：{e}"))?;
    let session = Session(handle);
    let filename = wide(path);
    unsafe { RmRegisterResources(session.0, Some(&[PCWSTR(filename.as_ptr())]), None, None) }
        .ok()
        .map_err(|e| format!("无法查询 CRM 文件占用：{e}"))?;
    let mut needed = 0;
    let mut count = 0;
    let mut reasons = 0;
    let mut list = Vec::<RM_PROCESS_INFO>::new();
    for _ in 0..3 {
        let result = unsafe {
            RmGetList(
                session.0,
                &mut needed,
                &mut count,
                if list.is_empty() {
                    None
                } else {
                    Some(list.as_mut_ptr())
                },
                &mut reasons,
            )
        };
        if result == ERROR_SUCCESS {
            list.truncate(count as usize);
            return Ok(list);
        }
        if result != ERROR_MORE_DATA {
            return Err(format!(
                "查询 CRM 文件占用失败，Windows 错误码 {}。",
                result.0
            ));
        }
        list.resize(needed as usize, RM_PROCESS_INFO::default());
        count = needed;
    }
    Err("企业微信进程状态正在变化，请稍后重试。".into())
}
fn discover(check: &dyn Fn() -> Result<()>) -> Result<Vec<Source>> {
    check()?;
    let pids = pids()?;
    if pids.is_empty() {
        return Err("企业微信未运行，请先登录需要导入的账号。".into());
    }
    let mut current_session = 0;
    unsafe {
        windows::Win32::System::RemoteDesktop::ProcessIdToSessionId(
            GetCurrentProcessId(),
            &mut current_session,
        )
    }
    .map_err(access)?;
    let mut sources = Vec::<Source>::new();
    for root in roots()? {
        check()?;
        let entries = match fs::read_dir(root) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("无法读取企业微信数据目录：{e}")),
        };
        for entry in entries {
            check()?;
            let entry = entry.map_err(|e| format!("读取企业微信账号目录失败：{e}"))?;
            let kind = entry
                .file_type()
                .map_err(|e| format!("读取账号目录状态失败：{e}"))?;
            let account = entry.file_name().to_string_lossy().into_owned();
            if !kind.is_dir()
                || kind.is_symlink()
                || account.is_empty()
                || !account.bytes().all(|c| c.is_ascii_digit())
            {
                continue;
            }
            let path = entry.path().join("Data/crm.db");
            if !path.is_file() {
                continue;
            }
            for process in owners(&path)? {
                if pids.contains(&process.Process.dwProcessId)
                    && process.TSSessionId == current_session
                {
                    let source = Source {
                        account: account.clone(),
                        path: path.clone(),
                        pid: process.Process.dwProcessId,
                        start: timestamp(process.Process.ProcessStartTime),
                    };
                    if sources
                        .iter()
                        .any(|s| s.account == account && s.path != path)
                    {
                        return Err("多个数据目录存在相同的运行账号，无法确定来源。".into());
                    }
                    if !sources.contains(&source) {
                        sources.push(source);
                    }
                }
            }
        }
    }
    sources.sort_by(|a, b| a.account.cmp(&b.account).then(a.pid.cmp(&b.pid)));
    Ok(sources)
}
fn process(source: &Source) -> Result<Handle> {
    let handle = Handle(
        unsafe {
            OpenProcess(
                PROCESS_QUERY_INFORMATION | PROCESS_VM_READ,
                false,
                source.pid,
            )
        }
        .map_err(access)?,
    );
    let (mut created, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe { GetProcessTimes(handle.0, &mut created, &mut exit, &mut kernel, &mut user) }
        .map_err(access)?;
    if timestamp(created) != source.start {
        return Err("企业微信进程已变化，请重新读取。".into());
    }
    let mut machine = Default::default();
    unsafe { IsWow64Process2(handle.0, &mut machine, None) }.map_err(access)?;
    if machine != windows::Win32::System::SystemInformation::IMAGE_FILE_MACHINE_I386 {
        return Err("当前企业微信客户端架构尚未支持，首版仅验证 x86 客户端。".into());
    }
    let mut image = vec![0u16; 32768];
    let mut len = image.len() as u32;
    unsafe {
        QueryFullProcessImageNameW(
            handle.0,
            PROCESS_NAME_WIN32,
            PWSTR(image.as_mut_ptr()),
            &mut len,
        )
    }
    .map_err(access)?;
    let image = PathBuf::from(String::from_utf16_lossy(&image[..len as usize]));
    if !image
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("WXWork.exe"))
    {
        return Err("CRM 占用进程与企业微信不一致。".into());
    }
    Ok(handle)
}

#[derive(PartialEq, Eq)]
struct Stamp {
    len: u64,
    modified: SystemTime,
}
fn stamp(path: &Path) -> std::io::Result<Option<Stamp>> {
    match fs::metadata(path) {
        Ok(m) => Ok(Some(Stamp {
            len: m.len(),
            modified: m.modified()?,
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}
fn read_file(path: &Path, optional: bool) -> std::io::Result<Vec<u8>> {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if optional && e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e),
    };
    let mut data = Vec::new();
    file.take(MAX_DB as u64 + 1).read_to_end(&mut data)?;
    if data.len() > MAX_DB {
        return Err(std::io::Error::other("CRM 文件超过首版支持的 512 MiB 限制"));
    }
    Ok(data)
}
struct Snapshot {
    db: Vec<u8>,
    wal: Vec<u8>,
}
fn snapshot(path: &Path, check: &dyn Fn() -> Result<()>) -> Result<Snapshot> {
    let wal = path.with_file_name("crm.db-wal");
    for attempt in 0..3 {
        check()?;
        let take = || -> std::io::Result<Option<Snapshot>> {
            let before = (stamp(path)?, stamp(&wal)?);
            let db = read_file(path, false)?;
            let log = read_file(&wal, true)?;
            let middle = (stamp(path)?, stamp(&wal)?);
            if before != middle {
                return Ok(None);
            }
            let again = read_file(path, false)?;
            let log_again = read_file(&wal, true)?;
            let after = (stamp(path)?, stamp(&wal)?);
            Ok((before == after && db == again && log == log_again)
                .then_some(Snapshot { db, wal: log }))
        };
        match take() {
            Ok(Some(s)) => return Ok(s),
            Ok(None) => (),
            Err(e) if attempt == 2 => return Err(format!("无法读取 CRM 快照：{e}")),
            Err(_) => (),
        }
    }
    Err("CRM 数据库或 WAL 在复制期间持续变化，三次快照均不一致，请稍后重新读取。".into())
}

struct Candidates(HashSet<[u8; 16]>);
impl Drop for Candidates {
    fn drop(&mut self) {
        for mut key in self.0.drain() {
            key.zeroize();
        }
    }
}
fn ensure_running(handle: HANDLE) -> Result<()> {
    let mut code = 0;
    unsafe { GetExitCodeProcess(handle, &mut code) }.map_err(access)?;
    if code != STILL_ACTIVE.0 as u32 {
        return Err("企业微信进程已退出，请重新登录后读取。".into());
    }
    Ok(())
}
fn find_key(
    handle: &Handle,
    page: &[u8],
    cipher: &Cipher,
    check: &dyn Fn() -> Result<()>,
) -> Result<Zeroizing<[u8; 16]>> {
    let start = Instant::now();
    let mut regions = vec![];
    let mut address = 0usize;
    while address < 0x1_0000_0000 {
        check()?;
        let mut info = MEMORY_BASIC_INFORMATION::default();
        if unsafe {
            VirtualQueryEx(
                handle.0,
                Some(address as *const _),
                &mut info,
                size_of::<MEMORY_BASIC_INFORMATION>(),
            )
        } == 0
        {
            break;
        }
        let base = info.BaseAddress as usize;
        let end = base
            .checked_add(info.RegionSize)
            .ok_or("进程内存区域溢出。")?
            .min(0x1_0000_0000);
        if end <= address {
            return Err("进程内存区域无效。".into());
        }
        if info.State == MEM_COMMIT && [2, 4, 8, 32, 64, 128].contains(&info.Protect.0) {
            regions.push((base, end - base, info.Type == MEM_PRIVATE));
        }
        address = end;
    }
    regions.sort_by_key(|(base, _, private)| (!private, *base));
    let mut seen = Candidates(HashSet::new());
    let mut failures = 0;
    let mut verify = |key: Zeroizing<[u8; 16]>| -> Option<Zeroizing<[u8; 16]>> {
        if key.iter().copied().collect::<HashSet<_>>().len() < 6 || !seen.0.insert(*key) {
            return None;
        }
        cipher.decrypt(&key, page, 1).is_ok().then_some(key)
    };
    for (base, size, _) in regions {
        for delta in (0..size).step_by(4 * 1024 * 1024) {
            check()?;
            if start.elapsed() > Duration::from_secs(60) {
                return Err("数据库密钥查找超时，请确认账号已登录并稍后重试。".into());
            }
            let mut data = Zeroizing::new(vec![0; (size - delta).min(4 * 1024 * 1024 + 128)]);
            let mut received = 0;
            if unsafe {
                ReadProcessMemory(
                    handle.0,
                    (base + delta) as *const _,
                    data.as_mut_ptr().cast(),
                    data.len(),
                    Some(&mut received),
                )
            }
            .is_err()
            {
                failures += 1;
                ensure_running(handle.0)?;
            }
            data.truncate(received);
            for (offset, header) in data.windows(8).enumerate() {
                if offset % 65536 == 0 {
                    check()?;
                }
                if (base + delta + offset) % 4 == 0
                    && offset + 52 <= data.len()
                    && header[0] <= 2
                    && header[1..4] == [0, 0, 0]
                    && (([1, 2].contains(&header[4]) && header[5..] == [0, 0, 0])
                        || (header[4] == 0
                            && [16, 32, 64].contains(&header[5])
                            && header[6..] == [0, 0]))
                {
                    let candidate =
                        Zeroizing::new(data[offset + 8..offset + 24].try_into().unwrap());
                    if let Some(key) = verify(candidate) {
                        return Ok(key);
                    }
                }
                if header[..2] == *b"x'" {
                    let tail = &data[offset + 2..];
                    let length = tail
                        .iter()
                        .take(97)
                        .take_while(|c| c.is_ascii_hexdigit())
                        .count();
                    if !(32..=96).contains(&length)
                        || length % 2 != 0
                        || tail.get(length) != Some(&b'\'')
                    {
                        continue;
                    }
                    let hex = |c: u8| {
                        if c <= b'9' {
                            c - b'0'
                        } else {
                            c.to_ascii_lowercase() - b'a' + 10
                        }
                    };
                    for begin in [0, length - 32] {
                        let mut key = Zeroizing::new([0; 16]);
                        for (i, pair) in tail[begin..begin + 32]
                            .as_chunks::<2>()
                            .0
                            .iter()
                            .enumerate()
                        {
                            key[i] = (hex(pair[0]) << 4) | hex(pair[1]);
                        }
                        if let Some(key) = verify(key) {
                            return Ok(key);
                        }
                    }
                }
            }
        }
    }
    ensure_running(handle.0)?;
    Err(if failures == 0 {
        "未找到能通过目标 CRM 首页验证的密钥，请确认账号已登录并打开过快捷回复。".into()
    } else {
        format!("未找到通过 CRM 验证的密钥，有 {failures} 个进程内存块无法完整读取。请确认企业微信仍在当前用户会话中运行。")
    })
}

impl PersonalReplyReader for NativeReader {
    fn accounts(&self, check: &dyn Fn() -> Result<()>) -> Result<Vec<String>> {
        let sources = discover(check)?;
        let mut accounts = vec![];
        for source in sources {
            process(&source)?;
            if !accounts.contains(&source.account) {
                accounts.push(source.account);
            }
        }
        if accounts.is_empty() {
            return Err(
                "未找到当前会话中正在使用 CRM 数据库的企业微信账号，请先登录并打开快捷回复。"
                    .into(),
            );
        }
        Ok(accounts)
    }
    fn read_personal(
        &self,
        account: &str,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<PersonalReplies> {
        let sources = discover(check)?;
        let sources: Vec<_> = sources
            .into_iter()
            .filter(|s| s.account == account)
            .collect();
        if sources.is_empty() {
            return Err("所选企业微信账号已退出或来源已变化，请重新选择。".into());
        }
        let initial = snapshot(&sources[0].path, check)?;
        if initial.db.len() < PAGE || initial.db.len() % PAGE != 0 {
            return Err("CRM 数据库页面格式不匹配。".into());
        }
        let cipher = Cipher::new()?;
        let mut found = None;
        let mut last_error = String::new();
        for source in &sources {
            let result = process(source)
                .and_then(|handle| find_key(&handle, &initial.db[..PAGE], &cipher, check));
            match result {
                Ok(key) => {
                    found = Some((source, key));
                    break;
                }
                Err(e) => {
                    check()?;
                    last_error = e;
                }
            }
        }
        let (source, key) = found.ok_or(last_error)?;
        drop(initial);
        check()?;
        // 扫描期间可能发生切号或重启，解密前后均重新核对文件占用及进程身份。
        if !discover(check)?.contains(source) {
            return Err("企业微信来源账号或进程已变化，请重新读取。".into());
        }
        let fresh = snapshot(&source.path, check)?;
        let plain = crypto::reconstruct(&cipher, &key, &fresh.db, &fresh.wal, check)?;
        drop(key);
        drop(fresh);
        let mut db = rusqlite::Connection::open_in_memory().map_err(|_| "无法创建内存数据库。")?;
        db.deserialize_read_exact(rusqlite::MAIN_DB, plain.as_slice(), plain.len(), true)
            .map_err(|_| "无法载入解密后的内存数据库。")?;
        drop(plain);
        db.execute_batch(
            "PRAGMA temp_store=MEMORY; PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;",
        )
        .map_err(|_| "无法设置内存数据库只读模式。")?;
        check()?;
        let integrity = db
            .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .map_err(|_| "CRM 数据库完整性检查失败，请重新读取。")?;
        if integrity != "ok" {
            return Err("CRM 数据库完整性检查未通过，请重新读取。".into());
        }
        let mut data = parse::read(&db, account, check)?;
        let account_dir = source
            .path
            .parent()
            .and_then(Path::parent)
            .ok_or("企业微信账号目录无效。")?;
        super::media::load(&mut data, account_dir, &cipher, check)?;
        if !discover(check)?.contains(source) {
            return Err("企业微信来源账号或进程已变化，请重新读取。".into());
        }
        check()?;
        Ok(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_reader_stops_before_windows_access_and_missing_process_reports_access() {
        let stop = || Err("操作已取消。".into());
        assert!(NativeReader.accounts(&stop).unwrap_err().contains("取消"));
        assert!(NativeReader
            .read_personal("123", &stop)
            .err()
            .unwrap()
            .contains("取消"));
        let source = Source {
            account: "123".into(),
            path: PathBuf::new(),
            pid: 0,
            start: 0,
        };
        assert!(process(&source).err().unwrap().contains("只读访问"));
    }

    #[test]
    fn exited_process_is_reported_without_changing_the_wecom_process() {
        use std::os::windows::{io::AsRawHandle, process::CommandExt};
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "exit", "0"])
            .creation_flags(CREATE_NO_WINDOW.0)
            .spawn()
            .unwrap();
        child.wait().unwrap();
        assert!(ensure_running(HANDLE(child.as_raw_handle()))
            .unwrap_err()
            .contains("已退出"));
    }

    #[test]
    fn snapshot_reads_optional_wal_and_does_not_touch_original_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("crm.db");
        fs::write(&path, b"encrypted fixture").unwrap();
        let first = snapshot(&path, &|| Ok(())).unwrap();
        assert_eq!(first.db, b"encrypted fixture");
        assert!(first.wal.is_empty());
        fs::write(path.with_file_name("crm.db-wal"), b"committed fixture").unwrap();
        let second = snapshot(&path, &|| Ok(())).unwrap();
        assert_eq!(second.wal, b"committed fixture");
        assert_eq!(fs::read(&path).unwrap(), first.db);
        assert!(snapshot(&path, &|| Err("取消".into()))
            .err()
            .unwrap()
            .contains("取消"));
    }
}
