# 开发、构建与验证

## 开发环境

使用 Windows x64、Rust MSVC 工具链、Visual Studio C++ Build Tools／Windows SDK 和 WebView2。Node.js 支持范围见 [package.json](../package.json)，CI 固定版本见 [Windows CI](../.github/workflows/ci.yml)。

```powershell
npm.cmd ci
npm.cmd run tauri -- dev
```

单独运行 `npm.cmd run dev` 只启动 Vite，原生窗口及 IPC 需要通过 Tauri 启动。界面开发使用[共用控件与主题规范](theme.md)。

Windows 客户端通过 `rlib` 链接到 `QuickPhrase.exe`。拼音搜索仅启用 `plain`，Excel 导入使用 Calamine 的 `Xlsx` 读取器。本机 MCP 服务使用 Axum 的 `http1` 和 `tokio` 功能，协议解析由 rmcp 处理。

## 常规检查

```powershell
npm.cmd test
npm.cmd run test:release
npm.cmd run build
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

只检查类型时运行 `npm.cmd run check`。协议 crate 的测试单独运行 `cargo test --manifest-path crates/team-model/Cargo.toml`。普通推送不触发 Windows CI，PR、手动运行和发布会触发。

## Windows 原生验收

先运行 `npm.cmd run build`，再运行 `cargo build --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol`。脚本从 `src-tauri/target/debug/QuickPhrase.exe` 启动隔离客户端并连接 WebView2。同一个 Debug 单实例标识的用例须串行。

| 场景 | 命令 |
| --- | --- |
| 原生综合验收、吸附或投递提示 | `npm.cmd run test:native`，可追加 `-- --dock-only` 或 `-- --notices-only` 缩小范围 |
| 分类和文件库 | 依次运行 `node scripts/verify-categories.mjs` 和 `node scripts/verify-library.mjs` |
| 吸附、双屏和贴边 | `node scripts/verify-hover-docking.mjs`，可追加 `--dpi`，贴边另用 `node scripts/verify-edge-hide.mjs` |
| 后台跟随与鼠标延迟 | `node scripts/verify-background-following.mjs`、`node scripts/verify-mouse-latency.mjs` |
| 底栏和最小化 | `node scripts/verify-common-ui.mjs`、`node scripts/verify-minimized-float.mjs` |
| 数据目录、升级与安装 | `node scripts/verify-data-directory.mjs`、`node scripts/verify-window-size-upgrade.mjs`、`scripts/verify-installer.ps1` |
| 闪云联调 | 设置 `SHANYU_TEAM_SERVER_EXE` 为闪云程序路径，再按需运行 `node scripts/verify-transfer.mjs`、`node scripts/verify-company.mjs`、`node scripts/verify-cloud-commands.mjs`、`node scripts/verify-recycle.mjs` |
| 快捷键、缓存及输入法 | `tests/shortcut-desktop.ps1`，可按需指定 `-Filter`、`-Suite cache`、`-Suite member` 或 `-Suite ime` |

交互验收会使用隔离数据和本机测试宿主。执行需要系统鼠标、键盘或剪贴板的用例时暂停操作。鼠标延迟专项先退出普通客户端，避免原有钩子干扰。快捷键脚本运行在独立的 Windows 输入桌面，并在结束后切回原桌面。需要当前交互桌面的微软拼音对照时使用 `node scripts/verify-ime.mjs`。输入法、硬件和屏幕覆盖范围见[验收记录](acceptance.md)。

## 安装包

使用 Inno Setup 6 构建。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

可用 `-InnoCompiler` 或 `INNOSETUP_ISCC` 指定 ISCC 路径，`-SkipInstall` 复用前端依赖。用 `-Version X.Y.Z-rc.N` 生成同基线候选版，稳定版本和签名发布流程见[在线更新](online-update.md#发布维护)。
