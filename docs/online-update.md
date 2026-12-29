# 闪语在线更新

## Beta 本地构建与商店上架

「设置 → 关于 → 更新设置」可切换更新通道，保存在本机 githubUpdater.config.channel。旧配置随首次安装的 Beta 客户端选中 Beta，明确选择的通道优先。切换会清除旧通道的候选与下载登记。版本使用 X.Y.Z-beta.N，N 从 1 开始，核心版本高于源码正式版。订阅 Beta 后，检查、下载和重试都只访问指定商店。已安装 Beta 时先查询同一商店的 quickphrase 正式通道，有高于当前的正式版就优先转正，保留 Beta 订阅。正式版尚未上架（latest 返回 404）或版本未超过当前时，继续检查 quickphrase-beta。已安装正式版的订阅者直接检查更高 Beta。两个通道各自固定版本与附件，分别使用 src-tauri/update.pub 和 src-tauri/update-beta.pub 验签。商店不可用或验证失败时报告错误。

在本机准备对应的 docs/releases/vX.Y.Z-beta.N.md，使用独立的 QUICKPHRASE_BETA_PRIVATE_KEY 和 QUICKPHRASE_BETA_KEY_PASSWORD 签名。下面以 0.5.5-beta.1 为例。PowerShell 构建命令可按本机情况补充 -InnoCompiler。

~~~powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1 -Version 0.5.5-beta.1
cargo build --locked --manifest-path src-tauri/Cargo.toml --example update-sign --example update-probe
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/package-release.ps1 -Version 0.5.5-beta.1 -UseBuiltSigner
~~~

首次上架，在已绑定 quickphrase 的工具中展开「启用 Beta 通道」，导入 artifacts/tool-store-beta.json，核对独立公钥并启用。可在后台上传签名目录中的安装器与三份验证材料，也可使用 ug-download 仓库的通用脚本。Beta 直接由本机上传工具商店，全程跳过 GitHub。

脚本上架前设置 TOOL_STORE_URL（HTTPS 根地址）、TOOL_STORE_API_KEY（发布同步权限）和 UG_DOWNLOAD_DIR（本机商店仓库目录）。下面示例从闪语仓库根目录执行，使用客户端配置的局域网地址读回。上架后检查 latest 和固定版本，用客户端探针独立验签下载。重试时使用同一份已签名材料。

~~~powershell
$releaseDir = 'artifacts/release/0.5.5-beta.1'
$store = 'http://192.168.101.104:9863'
$probe = 'src-tauri/target/debug/examples/update-probe.exe'
& $probe local $releaseDir
if ($LASTEXITCODE -ne 0) { throw '本地验签失败' }
python "$env:UG_DOWNLOAD_DIR/scripts/upload-release.py" --app quickphrase --channel beta --dir $releaseDir --verify-url $store
if ($LASTEXITCODE -ne 0) { throw '请核对商店上架与下载状态' }
& $probe store-beta $store 0.5.4
~~~

## 正式版更新

「设置 → 关于 → 更新设置」分别保存 githubUpdater.config.storeUrl（局域网，默认 http://192.168.101.104:9863）和 externalStoreUrl（外网，默认 https://ugd.linyue.vip）。旧配置缺少外网字段时补充默认值，手动清空后保持关闭。支持仅填外网，Beta 至少保留一个入口。外网要求 HTTPS，两个地址均支持反向代理子路径，不携带账号、密码和查询参数。检测连接先保存设置，再按所选通道查询商店并验证签名。

自动和手动检查优先访问局域网，连接超时为 1.5 秒。连接失败、超时、传输中断或 HTTP 5xx 时依次尝试外网和正式版 GitHub 线路。Beta 包括优先转正时均只访问配置的商店。正常响应当前版本或更低版本即结束检查。权限拒绝、格式错误、签名或摘要不符、用户取消均停止。下载切换入口时重新获取同版本的原始签名材料并逐项比对，从头下载安装器并验证完整摘要。商店管理员须为正式版和 Beta 分别启用「允许外网更新」，外网下载页另行设置。

商店统一规范由 `ug-download/docs/software-update-integration.md` 维护，也可在商店 `/api/updates/v1/integration.md` 获取。更新不能以普通 JSON 授权安装，安装签名和用户数据保护继续使用下述既有措施。

启用自动检查后，正式版在启动时检查一次，之后成功检查间隔为 6 小时，另错开最多 2 分钟。系统唤醒或从托盘恢复时复核到期时间，错过多轮只补查一次。检查失败后依次等待 15 分钟、1 小时、3 小时，之后每 6 小时重试。等待期间后台任务休眠，手动检查与自动检查共用任务状态。检查只读取版本及必要的签名材料，选择「立即更新」后才下载安装包。

发现已验证的新版后，标题栏显示「新」，临时检查失败保留上次已验证的候选。主窗口可见且有焦点、引导和弹窗已关闭、编辑与投递空闲时，在主窗口所在显示器的工作区居中打开更新窗口。每个版本自实际打开窗口起 24 小时内免自动提醒，手动查看也计入，重启后沿用本机记录。更高版本可独立提醒。关闭自动检查后仍可手动检查。

手动检查发现新版和点击标题栏「新」角标共用这个窗口。窗口内展示版本、更新说明、下载进度、校验状态、取消和重试操作。关闭窗口后下载继续，再打开可查看当前进度。「设置 → 关于」保留手动检查和线路配置，最近检查的来源和失败原因也可在关于页查看。

`-rc.N` 等预发布版本仅接受手动检查，入口位于「设置 → 关于 → 检查正式版」。体验版省去启动更新弹窗和标题栏角标，已保存的下载包仍可在关于页管理。自动检查偏好继续保存在本机，正式版启动时按该偏好运行。

下载、验签和摘要校验全部完成后，安装包和原始签名材料一并保存在设备数据目录。下次启动会重新校验并恢复待安装状态，检查线路暂时不可用时仍可使用有效缓存。取消下载的未完成文件会清理，退出期间中断的下载需要重新开始。

工具商店管理员可按工具启用更新安装包的 `ugreen_` 前缀。客户端从商店成功下载并验证安装器后，使用商店提供的前缀文件名保存。旧商店、未开启前缀或从 GitHub 下载时使用发布时的文件名。签名清单和固定版本 URL 使用原始资产名。

下载线路包括默认 `https://gh-proxy.com/`、备用 `https://ghfast.top/`、自定义和不使用 GitHub 代理。自定义代理采用 `https://代理地址/https://github.com/...` 格式，可包含路径前缀，不支持账号密码、查询参数或片段。选择线路、切换自动检查开关或输入完整有效的地址后立即保存。自定义线路需填写 HTTPS 地址。修改配置不会主动检查、下载或安装；“检查更新”会先等待当前配置保存成功。检查和下载期间不能修改线路，可取消下载后更换。公共代理不保证持续可用，不自动轮换线路、不做断点续传；失败后手动重试。线路只影响更新请求，不修改系统代理或闪云连接。直连仍遵循网络库支持的环境代理设置。

## 来源与验证

客户端只读取 `thelinyue/QuickPhrase` 的 Release 文件，不调用 GitHub API。`releases/latest/download/release-manifest.json` 仅用于发现版本；显示新版说明之前，重新读取固定 `v版本` 下的清单、签名和 manifest，并核对版本、平台、正式通道与资产名。所有实际下载固定到已选版本，不能因 latest 变化混用资产；当前或较旧版本不触发下载。

后续发布仅提供安装器及更新所需的配套文件，不再提供免安装 ZIP；`release-manifest.json` 的 artifacts 只列安装器。既有 `SHA256SUMS.txt` 覆盖安装器和 `release-manifest.json`，由 Minisign 生成 `SHA256SUMS.txt.minisig`。产品公钥保存在 `src-tauri/update.pub` 并嵌入程序。客户端先验证清单签名，再核对文件SHA256，安装前再次读取安装包校验，并在Windows保持禁止写入／删除的读取句柄直到进程创建成功。缺少签名、签名错误、文件变化均禁止安装。

签名用于防止第三方代理同时替换安装包和校验清单，不等于Windows Authenticode代码签名。代理可能缓存旧版或不可用；签名不能保证代理总能提供最新版本。历史无签名资产保持原样，不允许应用内安装；首个带更新能力的版本仍需从现有下载入口安装，之后的新签名版本才能通过应用内升级。

## 安装与数据

选择「立即更新」即授权本次下载、安装和退出。下载期间可取消；更新窗口显示文件校验及安装交接状态，不估算安装百分比。校验通过后以静默模式启动安装器，应用按正常流程退出，安装成功后自动打开新版闪语。当前尚未结束的工作会随退出中断。下次启动以实际运行版本确认升级；仍运行旧版时，可用有效缓存继续更新。由资源管理器手动打开的安装包继续显示常规向导。

安装版使用现有 Inno Setup 安装记录沿用目录；免安装版转为安装版，原文件夹保留。安装器提供向导和完成后启动选项，升级保留数据及自定义数据目录。安装器运行时保留缓存；确认已升级或另一个完整更新包已保存后，回收原登记的更新文件。

## 发布维护

更新说明继续只维护 `docs/releases/vX.Y.Z.md`，打包时写入现有签名 manifest 的 `notes`。更新窗口按固定顺序展示下列可选分组，未填写的分组省略。此前没有分组标题的说明仍可展示。

```markdown
## 新增
- 用户可使用的新功能

## 优化
- 可感知的交互或性能变化

## 修复
- 已修复的问题及其影响

## 升级须知
- 需要用户操作、兼容性变化或影响现有数据时填写
```

正式发布后分别确认 GitHub 的公开资产和工具商店的客户端更新入口。商店归档成功后，仍需用客户端探针核对发现版本及固定版本的实际来源。

负责人手动发布时沿用已有源码版本／标签一致校验，新增以下 GitHub Actions Secrets：

- `QUICKPHRASE_UPDATE_PRIVATE_KEY`：加密的Minisign私钥全文。
- `QUICKPHRASE_UPDATE_KEY_PASSWORD`：解密该私钥的密码。

私钥与密码不得进入仓库、日志或客户端。首次配置使用 `cargo run --manifest-path src-tauri/Cargo.toml --example update-sign -- generate <受限密钥目录>`，密码从 `QUICKPHRASE_UPDATE_KEY_PASSWORD` 环境变量读取；生成后仅将 `update.pub` 复制到 `src-tauri/update.pub`。保管加密私钥及密码的独立备份，不覆盖已使用的密钥。丢失或更换密钥会影响已安装客户端识别后续更新，必须先安排可信迁移版本。

本地打包前在当前进程注入上述两个环境变量，再执行既有 `scripts/package-release.ps1`。脚本从 `docs/releases/v版本.md` 读取更新说明写入manifest，候选版本沿用对应稳定版本说明；生成安装器、manifest、SHA256 清单及签名，并以产品公钥验证签名。密钥缺失或不匹配时打包失败，不产生可发布更新包。正式版及候选工作流上传这四项文件，仍不覆盖旧标签或资产。

## 验证命令

先运行[常规检查](development.md#常规检查)。额外的 Rust 下载检查：

```powershell
cargo build --locked --manifest-path src-tauri/Cargo.toml --example update-probe --example update-sign
src-tauri/target/debug/examples/update-probe.exe direct
src-tauri/target/debug/examples/update-probe.exe default
src-tauri/target/debug/examples/update-probe.exe backup
src-tauri/target/debug/examples/update-probe.exe custom https://gh-proxy.com/
src-tauri/target/debug/examples/update-probe.exe local artifacts/release/0.2.3
```

网络探测只比对直连官方清单并删除临时下载，不执行安装器，也不把无签名历史包标记为可安装。`local` 模式使用产品公钥验证本地签名清单、manifest及安装器，发布时将示例目录换为实际新版本目录。

`node scripts/verify-updater.mjs` 使用隐藏Debug客户端、独立数据库和实际签名夹具，需要当前进程提供签名环境变量。密钥只传给签名工具，不传给测试客户端。Debug夹具入口仅在 `SHANYU_TEST_DATA_DIR` 匹配实际数据目录时存在且仍验证产品公钥；Release完全不编译该入口。成功交接使用只写标记的测试程序，不能替代实际Inno向导升级、企业微信或DPI验收。

## 安装器启动失败后的手动入口

完整下载、签名与文件校验通过后，如果安装器进程启动失败，客户端保留安装包，在更新窗口显示错误并提供「重试安装」和「打开下载目录」。每次手动打开目录前重新校验文件。目录打开失败独立报告，原安装失败原因保留。

下载或验证失败时不打开目录。有效安装包可跨重启和检查使用，安装完成后通过实际运行版本确认结果。
