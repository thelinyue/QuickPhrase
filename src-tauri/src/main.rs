#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
fn main() {
    #[cfg(windows)]
    {
        // 共用数据目录的 WebView2 必须使用相同参数。在创建任何窗口前统一设置，
        // 让运行时按站点复用渲染进程，并在空闲时准备备用进程。保留宿主已有参数。
        const KEY: &str = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
        const OPTIONS: &str = "--enable-features=SpareRendererForSitePerProcess --process-per-site";
        let existing = std::env::var_os(KEY).unwrap_or_default();
        if !existing.to_string_lossy().starts_with(OPTIONS) {
            let mut arguments = std::ffi::OsString::from(OPTIONS);
            if !existing.is_empty() {
                arguments.push(" ");
                arguments.push(existing);
            }
            std::env::set_var(KEY, arguments);
        }
    }
    quickphrase_lib::run();
}
