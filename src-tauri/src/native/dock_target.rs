use std::{
    path::Path,
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};
use windows::{
    core::{BOOL, PWSTR},
    Win32::{
        Foundation::{CloseHandle, HWND, LPARAM, RECT},
        System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetClassNameW, GetWindowRect, GetWindowThreadProcessId, IsIconic,
            IsWindow, IsWindowVisible,
        },
    },
};

const INTERVAL: Duration = Duration::from_millis(250);
const RESULT_LIFETIME: Duration = Duration::from_millis(750);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Target {
    window: i64,
    pid: u32,
    pub(super) fixture: bool,
    pub(super) ding_talk: bool,
}

impl Target {
    fn enabled(self, settings: &crate::model::Settings) -> bool {
        if self.ding_talk {
            settings.dock_ding_talk
        } else {
            settings.dock_wecom
        }
    }
}

/// 只传递句柄、进程身份和检测结论，不查询窗口标题或聊天内容。
/// revision 区分 A→B→A 的两次 A，防止慢查询把已作废的结果重新用于新前台。
#[derive(Default)]
struct Observation {
    target: Option<Target>,
    revision: u64,
    confirmed_at: Option<Instant>,
}
impl Observation {
    fn select(&mut self, target: Option<Target>) -> bool {
        if self.target == target {
            return false;
        }
        self.target = target;
        self.revision = self.revision.wrapping_add(1);
        self.confirmed_at = None;
        true
    }
    fn publish(&mut self, revision: u64, confirmed: bool, now: Instant) {
        if self.revision == revision {
            self.confirmed_at = confirmed.then_some(now);
        }
    }
    fn confirmed(&self, now: Instant) -> Option<Target> {
        self.confirmed_at
            .filter(|at| now.saturating_duration_since(*at) < RESULT_LIFETIME)
            .and(self.target)
    }
}

/// 企业微信 5.0.10 的聊天输入框不暴露 UIA 元数据，因此按进程和精确窗口类识别。
/// 主窗口内的通讯录和搜索仍跟随；登录、图片、视频及其他窗口类型不能继承聊天目标。
/// 独立线程周期复核窗口有效性，原生跟随与键盘监听只读取短锁内的结论。
/// 通知队列只保留一个唤醒信号，实际请求始终读取最新目标，退出时关闭发送端即可。
pub struct DockTargetProbe {
    observation: Arc<Mutex<Observation>>,
    wake: mpsc::SyncSender<()>,
    foreground: i64,
    retry_at: Option<Instant>,
}
impl Default for DockTargetProbe {
    fn default() -> Self {
        let observation = Arc::new(Mutex::new(Observation::default()));
        let shared = observation.clone();
        let (wake, rx) = mpsc::sync_channel(1);
        let monitor = std::thread::current();
        std::thread::spawn(move || unsafe { detect_loop(shared, rx, monitor) });
        Self {
            observation,
            wake,
            foreground: 0,
            retry_at: None,
        }
    }
}
impl DockTargetProbe {
    /// 闪语自身窗口和短暂空前台只能延续已确认的聊天关系。
    /// 外部窗口切换即清除结论；同一个 HWND 的可见性及身份由后台周期复核。
    pub unsafe fn observe(&mut self, foreground: HWND, extend: bool) {
        let window = foreground.0 as i64;
        if !extend
            && (window != self.foreground
                || window == 0
                || self.retry_at.is_some_and(|at| Instant::now() >= at))
        {
            let target = candidate(foreground);
            // 前台切换可能早于进程信息就绪。仅对命中聊天类的窗口限频重试。
            self.retry_at = (target.is_none()
                && window != 0
                && window_class(foreground)
                    .is_some_and(|class| accepted_class(&class, cfg!(debug_assertions))))
            .then(|| Instant::now() + INTERVAL);
            if self.observation.lock().unwrap().select(target) {
                let _ = self.wake.try_send(());
            }
        } else if !extend && window != 0 {
            // 恢复动画可能先切前台、再解除最小化。已识别但尚未可用的目标立即复核。
            let current = self.observation.lock().unwrap();
            if current.target.is_some_and(|t| t.window == window)
                && current.confirmed_at.is_none()
                && !IsIconic(foreground).as_bool()
                && IsWindowVisible(foreground).as_bool()
            {
                let _ = self.wake.try_send(());
            }
        }
        self.foreground = window;
    }
    /// 前台聊天优先。用户在设置里勾选另一款软件时，先尝试该软件，再沿用旧的展示目标。
    pub unsafe fn reconnect(
        &mut self,
        previous: Option<(i64, u32)>,
        foreground: HWND,
        old: &crate::model::Settings,
        settings: &crate::model::Settings,
    ) -> bool {
        struct Search<'a> {
            settings: &'a crate::model::Settings,
            old: &'a crate::model::Settings,
            best: Option<Target>,
        }
        unsafe extern "system" fn find(window: HWND, data: LPARAM) -> BOOL {
            let search = &mut *(data.0 as *mut Search<'_>);
            if IsWindowVisible(window).as_bool() && !IsIconic(window).as_bool() {
                if let Some(target) = candidate(window)
                    .filter(|t| t.enabled(search.settings) && valid_target(*t).unwrap_or(false))
                {
                    if !target.enabled(search.old) {
                        search.best = Some(target);
                        return BOOL(0);
                    }
                    search.best.get_or_insert(target);
                }
            }
            BOOL(1)
        }
        let target = candidate(foreground)
            .filter(|t| t.enabled(settings) && valid_target(*t).unwrap_or(false))
            .or_else(|| {
                let best = previous.and_then(|(window, pid)| {
                    candidate(HWND(window as *mut _)).filter(|t| {
                        t.pid == pid && t.enabled(settings) && valid_target(*t).unwrap_or(false)
                    })
                });
                let newly_enabled = (settings.dock_ding_talk && !old.dock_ding_talk)
                    || (settings.dock_wecom && !old.dock_wecom);
                if best.is_some() && !newly_enabled {
                    return best;
                }
                let mut search = Search {
                    settings,
                    old,
                    best,
                };
                let _ = EnumWindows(Some(find), LPARAM(std::ptr::addr_of_mut!(search) as isize));
                search.best
            });
        self.retry_at = None;
        let mut observation = self.observation.lock().unwrap();
        observation.select(target);
        observation.confirmed_at = target.map(|_| Instant::now());
        // 外部前台未命中时，下一轮须重新按真实前台探测。
        self.foreground = target.map_or(0, |target| target.window);
        target.is_some()
    }
    pub fn confirmed(&self, settings: &crate::model::Settings) -> Option<(i64, u32)> {
        self.observation
            .lock()
            .unwrap()
            .confirmed(Instant::now())
            .filter(|target| target.enabled(settings))
            .map(|target| (target.window, target.pid))
    }
}

unsafe fn process_id(window: HWND) -> u32 {
    let mut pid = 0;
    GetWindowThreadProcessId(window, Some(&mut pid));
    pid
}
pub(super) unsafe fn candidate(window: HWND) -> Option<Target> {
    let pid = process_id(window);
    if window.0.is_null() || pid == std::process::id() {
        return None;
    }
    let class = window_class(window)?;
    if !accepted_class(&class, cfg!(debug_assertions)) {
        return None;
    }
    let path = process_path(pid)?;
    let name = Path::new(&path).file_name()?.to_string_lossy();
    // 验收身份仅允许隔离 Debug 客户端使用，不能推广到正式企业微信。
    let isolated = crate::test_data_dir().is_some();
    let target = identify(&name, &class, isolated, window.0 as i64, pid)?;
    // 9.x 登录、会议、设置也有相同的 Qt 类，只有匹配聊天窗口结构才能建立吸附关系。
    if super::ding_talk::qt_class(&class) && !super::ding_talk::chat_window(window) {
        return None;
    }
    Some(target)
}

unsafe fn process_path(pid: u32) -> Option<String> {
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
    let mut path = [0u16; 4096];
    let mut len = path.len() as u32;
    let result = QueryFullProcessImageNameW(
        process,
        PROCESS_NAME_WIN32,
        PWSTR(path.as_mut_ptr()),
        &mut len,
    );
    let _ = CloseHandle(process);
    result.ok()?;
    Some(String::from_utf16_lossy(&path[..len as usize]))
}

pub(super) unsafe fn diagnostic_version(pid: u32) -> Option<String> {
    let version = file_version(&process_path(pid)?)?;
    (version.len() <= 48 && version.chars().all(|c| c.is_ascii_digit() || c == '.'))
        .then_some(version)
}

unsafe fn file_version(path: &str) -> Option<String> {
    use windows::{
        core::{w, PCWSTR},
        Win32::Storage::FileSystem::*,
    };
    let wide = super::platform::wide(path);
    let path = PCWSTR(wide.as_ptr());
    let size = GetFileVersionInfoSizeW(path, None);
    if size == 0 {
        return None;
    }
    let mut bytes = vec![0u8; size as usize];
    GetFileVersionInfoW(path, None, size, bytes.as_mut_ptr().cast()).ok()?;
    let mut info = std::ptr::null_mut();
    let mut len = 0;
    // 钉钉的构建号超过 16 位，固定版本结构中仅有日期片段，优先读取文件的完整版本串。
    if VerQueryValueW(
        bytes.as_ptr().cast(),
        w!("\\VarFileInfo\\Translation"),
        &mut info,
        &mut len,
    )
    .as_bool()
        && len >= 4
    {
        let [language, encoding] = info.cast::<[u16; 2]>().read_unaligned();
        let key = super::platform::wide(&format!(
            r"\StringFileInfo\{language:04x}{encoding:04x}\FileVersion"
        ));
        if VerQueryValueW(
            bytes.as_ptr().cast(),
            PCWSTR(key.as_ptr()),
            &mut info,
            &mut len,
        )
        .as_bool()
            && len > 1
        {
            let value = std::slice::from_raw_parts(info.cast::<u16>(), len as usize - 1);
            return Some(String::from_utf16_lossy(value));
        }
    }
    if !VerQueryValueW(bytes.as_ptr().cast(), w!("\\"), &mut info, &mut len).as_bool()
        || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
    {
        return None;
    }
    let version = info.cast::<VS_FIXEDFILEINFO>().read_unaligned();
    let (high, low) = (version.dwFileVersionMS, version.dwFileVersionLS);
    Some(format!(
        "{}.{}.{}.{}",
        high >> 16,
        high & 65535,
        low >> 16,
        low & 65535
    ))
}

/// 只检查用户主动切入的目标软件。诊断不包含路径、标题、控件文字或剪贴板内容。
pub(crate) unsafe fn diagnose(settings: &crate::model::Settings) -> crate::model::Result<String> {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let window = GetForegroundWindow();
        let pid = process_id(window);
        if pid != 0 && pid != std::process::id() {
            if let Some(path) = process_path(pid) {
                let name = Path::new(&path)
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy();
                if accepted_process(&name, false) {
                    let class = window_class(window).unwrap_or_default();
                    let version = file_version(&path).unwrap_or_else(|| "未知版本".into());
                    let focus = super::platform::capture_window(window, true)
                        .and_then(|target| window_class(super::platform::hwnd(target.focus)))
                        .unwrap_or_else(|| "无焦点".into());
                    let result = match candidate(window) {
                        None if !accepted_class(&class, false) => "未识别的窗口类",
                        None => "未匹配聊天窗口结构",
                        Some(target) if !target.enabled(settings) => "未勾选该软件",
                        Some(target) if !valid_target(target).unwrap_or(false) => {
                            "窗口不可见或已最小化"
                        }
                        Some(_) if !settings.dock => "已识别，侧栏吸附已关闭",
                        Some(_) => "已识别聊天窗口，可吸附",
                    };
                    if window == GetForegroundWindow() {
                        let toggle = |on| if on { "开启" } else { "关闭" };
                        return Ok(format!("{result}\n{name} {version}\n窗口 {class} · 焦点 {focus}\n侧栏 {} · 底栏 {}", toggle(settings.dock), toggle(settings.dock_common)));
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err("未检测到企业微信或钉钉，请重新检测并切换到聊天窗口。".into())
}

fn is_fixture_host(name: &str) -> bool {
    name.eq_ignore_ascii_case("QuickPhraseDockHost.exe")
        || name.eq_ignore_ascii_case("ShanyuDockHost.exe")
}

fn identify(name: &str, class: &str, isolated: bool, window: i64, pid: u32) -> Option<Target> {
    let fixture = is_fixture_host(name);
    let ding_talk = ding_class(class, fixture);
    (accepted_process(name, isolated)
        && (fixture || ding_talk == name.eq_ignore_ascii_case("DingTalk.exe"))
        && accepted_class(class, fixture))
    .then_some(Target {
        window,
        pid,
        fixture,
        ding_talk,
    })
}

/// 显式呼出允许即时核验，但键盘钩子只能使用后台已核验的快照。
pub(crate) unsafe fn accepts_search_window(window: HWND) -> bool {
    candidate(window).is_some()
}

/// 键盘撤回仅放行已识别的聊天输入宿主；不把全局快捷键扩展到未知自绘控件。
pub(super) unsafe fn supports_keyboard_replacement(window: HWND) -> bool {
    candidate(window).is_some()
}

unsafe fn detect_loop(
    shared: Arc<Mutex<Observation>>,
    rx: mpsc::Receiver<()>,
    monitor: std::thread::Thread,
) {
    let mut failed = false;
    loop {
        if matches!(
            rx.recv_timeout(INTERVAL),
            Err(mpsc::RecvTimeoutError::Disconnected)
        ) {
            return;
        }
        let (target, revision) = {
            let observation = shared.lock().unwrap();
            (observation.target, observation.revision)
        };
        let Some(target) = target else { continue };
        let result = valid_target(target);
        if result.is_err() && !failed {
            log::warn!("无法确认聊天窗口的位置，已停止自动吸附。");
        }
        failed = result.is_err();
        let mut current = shared.lock().unwrap();
        let previous = current.confirmed_at.is_some();
        current.publish(revision, result.unwrap_or(false), Instant::now());
        // 新结论立即应用，周期复核不引入额外的跟随循环。
        if current.confirmed_at.is_some() != previous {
            monitor.unpark();
        }
    }
}

fn accepted_process(name: &str, isolated: bool) -> bool {
    name.eq_ignore_ascii_case("WXWork.exe")
        || name.eq_ignore_ascii_case("DingTalk.exe")
        || (cfg!(debug_assertions) && isolated && is_fixture_host(name))
}

/// 主窗口与客户独立聊天类已实机核实，普通独立聊天类来自客服宝的识别表。
/// 不以标题或同进程关系放行其他窗口。
/// WinForms 会给注册类套上 WindowsForms10 和 app 后缀；只对已隔离的专用宿主去掉包装，
/// 随后仍使用同一份精确名单。正式企业微信不能借用宿主包装类名。
fn class_name(name: &str, fixture: bool) -> &str {
    if fixture {
        name.strip_prefix("WindowsForms10.")
            .and_then(|name| name.split_once(".app.").map(|parts| parts.0))
            .unwrap_or(name)
    } else {
        name
    }
}

// 7.x 使用专有类，9.x 的 Qt 类还要在 candidate 中核对控件树。
fn ding_class(name: &str, fixture: bool) -> bool {
    matches!(
        class_name(name, fixture),
        "StandardFrame_DingTalk" | "DingAloneChatWnd" | "DingTalkSeperateChatWindow"
    ) || super::ding_talk::qt_class(name)
}

pub(crate) unsafe fn is_ding_talk(window: HWND) -> bool {
    candidate(window).is_some_and(|target| target.ding_talk)
}

fn accepted_class(name: &str, fixture: bool) -> bool {
    ding_class(name, fixture)
        || matches!(
            class_name(name, fixture),
            "WeWorkWindow" | "WwStandaloneConversationWnd" | "CRMCustomerStandaloneWindow"
        )
}

pub(super) unsafe fn window_class(window: HWND) -> Option<String> {
    let mut name = [0u16; 256];
    let len = GetClassNameW(window, &mut name);
    (len > 0).then(|| String::from_utf16_lossy(&name[..len as usize]))
}

unsafe fn valid_target(target: Target) -> windows::core::Result<bool> {
    let window = HWND(target.window as usize as *mut std::ffi::c_void);
    if !IsWindow(Some(window)).as_bool()
        || !IsWindowVisible(window).as_bool()
        || IsIconic(window).as_bool()
        || process_id(window) != target.pid
        || !window_class(window).is_some_and(|name| {
            accepted_class(&name, target.fixture)
                && ding_class(&name, target.fixture) == target.ding_talk
        })
    {
        return Ok(false);
    }
    let mut rect = RECT::default();
    GetWindowRect(window, &mut rect)?;
    Ok(rect.right > rect.left && rect.bottom > rect.top)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn target(window: i64) -> Option<Target> {
        Some(Target {
            window,
            pid: 42,
            fixture: true,
            ding_talk: false,
        })
    }
    #[test]
    fn returning_to_same_window_rejects_old_async_result() {
        let mut observation = Observation::default();
        let now = Instant::now();
        observation.select(target(1));
        let revision = observation.revision;
        observation.publish(revision, true, now);
        assert_eq!(observation.confirmed(now), target(1));
        observation.select(target(2));
        assert_eq!(observation.confirmed(now), None);
        observation.select(target(1));
        observation.publish(revision, true, now);
        assert_eq!(observation.confirmed(now), None);
        observation.publish(observation.revision, true, now);
        assert_eq!(observation.confirmed(now), target(1));
        assert_eq!(observation.confirmed(now + RESULT_LIFETIME), None);
        observation.publish(observation.revision, false, now);
        assert_eq!(observation.confirmed(now), None);
    }
    #[test]
    fn absent_target_never_qualifies() {
        let mut observation = Observation::default();
        observation.publish(0, true, Instant::now());
        assert_eq!(observation.confirmed(Instant::now()), None);
    }
    #[test]
    fn only_main_and_standalone_wecom_classes_qualify() {
        for name in [
            "WeWorkWindow",
            "WwStandaloneConversationWnd",
            "CRMCustomerStandaloneWindow",
        ] {
            assert!(accepted_class(name, false));
            assert!(accepted_class(
                &format!("WindowsForms10.{name}.app.0.fixture"),
                true
            ));
            assert!(!accepted_class(
                &format!("WindowsForms10.{name}.app.0.fixture"),
                false
            ));
        }
        for name in [
            "",
            "WeChatLogin",
            "SearchResultWindow2",
            "PerryShadowWnd",
            "TitleBarWindow",
            "ImagePreview",
            "ImagePreviewWnd",
            "VideoPlayerWnd",
            "WeWorkWindowExtra",
            "CRMCustomerStandaloneWindowExtra",
            "weworkwindow",
            "WindowsForms10.Window.8.app.0",
        ] {
            assert!(!accepted_class(name, false), "{name}");
            assert!(!accepted_class(name, true), "{name}");
            assert!(
                !accepted_class(&format!("WindowsForms10.{name}.app.0.fixture"), true),
                "{name}"
            );
        }
    }
    #[test]
    fn ding_talk_requires_matching_process_class_and_software_setting() {
        let mut settings = crate::model::Settings::default();
        let wecom = identify("WXWork.exe", "WeWorkWindow", false, 1, 1).unwrap();
        assert!(wecom.enabled(&settings));
        let main = identify("DingTalk.exe", "StandardFrame_DingTalk", false, 2, 2).unwrap();
        assert!(!main.enabled(&settings));
        settings.dock_ding_talk = true;
        assert!(main.enabled(&settings));
        assert!(wecom.enabled(&settings));
        settings.dock_wecom = false;
        assert!(!wecom.enabled(&settings));
        settings.dock = true;
        settings.dock_ding_talk = false;
        assert!(!settings.dock_active());
        assert!(!main.enabled(&settings));
        settings.dock_ding_talk = true;
        assert!(settings.dock_active());
        for class in [
            "Qt51511QWindowIcon",
            "StandardFrame_DingTalk",
            "DingAloneChatWnd",
            "DingTalkSeperateChatWindow",
        ] {
            assert!(identify("dingtalk.EXE", class, false, 2, 2)
                .unwrap()
                .enabled(&settings));
            assert!(identify("WXWork.exe", class, false, 2, 2).is_none());
            assert!(identify("Other.exe", class, false, 2, 2).is_none());
        }
        for class in [
            "WeWorkWindow",
            "StandardFrame_PlgWnd",
            "DingTalkLogin",
            "StandardFrame_DingTalkExtra",
        ] {
            assert!(identify("DingTalk.exe", class, false, 2, 2).is_none());
        }
    }
    #[test]
    fn process_identity_is_required_and_fixture_is_isolated_debug_only() {
        for name in ["WXWork.exe", "wxwork.EXE"] {
            assert!(accepted_process(name, false));
        }
        assert!(!accepted_process("QuickPhraseDockHost.exe", false));
        assert_eq!(
            accepted_process("QuickPhraseDockHost.exe", true),
            cfg!(debug_assertions)
        );
        assert!(!accepted_process("ShanyuDockHost.exe", false));
        assert_eq!(
            accepted_process("ShanyuDockHost.exe", true),
            cfg!(debug_assertions)
        );
        for name in [
            "Other.exe",
            "WXWorkWeb.exe",
            "WXWork.exe.bak",
            "ShanyuIndependentHost.exe",
        ] {
            assert!(!accepted_process(name, true), "{name}");
        }
    }
}
