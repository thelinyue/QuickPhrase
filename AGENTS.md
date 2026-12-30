# QuickPhrase 项目约定

## 构建与验证

- 在 Windows x64 上使用 Rust MSVC 工具链、C++ Build Tools／Windows SDK 和 WebView2；Node 版本看 `package.json` 的 `engines`，CI 固定版本见 `.github/workflows/ci.yml`。从根目录运行 `npm.cmd ci`、`npm.cmd run tauri -- dev`；`dev` 单独只启动 Vite（固定端口 1420），没有 Tauri IPC。
- `npm.cmd test -- src/ui.test.tsx -t '共用按钮'` 可按文件和名称筛选；Vitest 只收集 `src/**/*.test.tsx`（jsdom）。发布脚本测试另跑 `npm.cmd run test:release`；仅查类型用 `npm.cmd run check`，`npm.cmd run build` 已含类型检查。
- 根目录没有 Cargo workspace。客户端单测用 `cargo test --locked --manifest-path src-tauri/Cargo.toml <测试名子串>`（全量去掉子串）；协议 crate 自带的单测另跑 `cargo test --manifest-path crates/team-model/Cargo.toml`，客户端测试不会执行它们。
- CI 在 PR、手动运行和发布调用时执行，不响应普通 push。Rust 检查用 `cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check`、`cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`；完整命令见 `.github/workflows/ci.yml`。
- 原生验收先跑 `npm.cmd run build` 生成 `dist/`，再跑 `cargo build --locked --manifest-path src-tauri/Cargo.toml --features custom-protocol`。脚本读取 `src-tauri/target/debug/QuickPhrase.exe`，通过 Playwright 连接其 WebView2。
- `npm.cmd run test:native -- --dock-only`（或将参数换成 `--notices-only`）可缩小范围；快捷键可用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests/shortcut-desktop.ps1 -Filter Alt`。涉及账号或云端的专项按 README 设置 `SHANYU_TEAM_SERVER_EXE`，指向另行构建的闪云程序。
- 原生专项使用 `SHANYU_TEST_DATA_DIR` 与同一 Debug 单实例标识，必须串行；交互验收时暂停键鼠操作，部分套件会使用系统剪贴板。报告和截图在 `.build/`；模拟和隔离宿主不代表真实企业微信、安装升级或系统 DPI 验收，未覆盖项按 `docs/acceptance.md` 的口径记录。

## 入口与边界

- 各窗口是独立 WebView，共用 `src/main.tsx`；多数 hash 路由在 `src/App.tsx` 分派，`minimized-float` 和 `common-menu` 直接从入口挂载。IPC 和窗口复用走 `src/api.ts`，Rust 启动和命令注册在 `src-tauri/src/lib.rs`。旧 WPF、独立 Web 原型和历史截图不是现行实现；模块定位可查 `docs/architecture.md`。
- `crates/team-model` 是桌面端的本地路径依赖，也是独立私有仓库 QuickPhrase-Hub（闪云）固定 Git 提交引用的协议。协议改动需核对两端兼容；服务端实现不在本仓库。`groupId` 是二级分类，`teamId` 是共享库权限域；个人库和只读成员话术不能当成共享库写入。
- SQLite 建表及旧库兼容在 `src-tauri/src/store.rs` 的 `Store::open`，没有独立迁移目录。修改使用事务；导入失败整批回滚，只清理本批新生成的素材。文件库只管理关联，不删除外部源文件；保留回收、还原、永久删除的既有边界，以及安装／升级／卸载的数据保留和稳定 AppId。
- 改动复制、插入或直接发送前，先读 [发送链路与核心业务规则](docs/delivery.md)。行为改变时同步更新该文档、使用说明和相关测试。首次写入前确定全部内容和顺序，复制写入即结束，插入多一次粘贴，直发按原顺序执行。
- 所有投递入口复用 Rust `delivery.rs` 和 `native/clipboard.rs`；界面提交内容引用、目标和 Insert／Send 模式。只接受用户明确触发；目标、会话或剪贴板变化时停止，不重发已执行段，不恢复旧剪贴板覆盖用户新复制。`submitted` 只表示系统操作已提交，不表示目标应用已发送。
- 关键实现用中文注释说明约束和原因；用户可见错误及日志用易懂中文，禁止记录话术正文、聊天内容、密码或剪贴板载荷。

## 界面

- 改界面先查 `docs/theme.md`、`src/ui.tsx`；复用 `Button`／`IconButton`（提交显式 `type="submit"`，危险操作用 `danger`）。样式用 `src/styles/tokens.css` 和 `src/styles/controls.css`，业务 CSS 不复制控件外观。验证七套主题、用户色、主要状态及相关最小窗口；键盘焦点使用底色／边框反馈，不另套外框。
- 页内弹窗的 ×／取消／Esc 复用 `useModalClose`；独立窗口由 `WindowCloseScope` 统一监听原生关闭，子表单登记草稿和提交状态，不各自注册 `onCloseRequested`。
- 沿用现有 WebView2 验收，不加冻结截图或样式 hash 门禁。其他 hash、冻结契约、基线或门禁只在能说明具体失败场景及现有版本、约束和测试为何不足时引入。

## 安装器与发布

- 用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1` 调 Inno Setup 6（可用 `-InnoCompiler` 指定 `ISCC.exe`，`-SkipInstall` 复用 npm 依赖）；Tauri 自身不打包。`-Version X.Y.Z-rc.N` 使用临时配置，不改源码版本。先构建再用 `scripts/package-release.ps1 -Version X.Y.Z` 生成更新资产，签名配置见 `docs/online-update.md`。
- 稳定版本需同步 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 和锁文件，并提供 `docs/releases/vX.Y.Z.md`。仅负责人手动发布：候选从 `master` 构建且仅上传 Actions artifact，正式流程检出已存在的 `vX.Y.Z` 标签并复用 CI；不加人工确认门禁，不移动已发布标签或替换发布资产。
- 只发布安装器及既有 manifest、SHA256 清单和 Minisign 签名，不生成免安装 ZIP；更新清单签名不等于 Windows 程序代码签名。
