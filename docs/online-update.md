# 工具商店与 GitHub 在线更新

工具商店根地址通过 `githubUpdater.storeUrl` 保存，默认 `http://192.168.101.104:9863`，可在关于设置中修改或清空。客户端自行附加 `api/updates/v1/quickphrase/`，支持反向代理子路径。清空后沿用原 GitHub 更新。下文 GitHub 线路说明适用于未配置商店或允许回退时。

配置商店时优先查询商店，并用内置公钥验证固定版本的原始 Minisign 材料。商店正常响应即结束检查，即使版本较旧也不再查官方。仅连接失败、超时和 HTTP 5xx 可自动回退一次原 GitHub 线路；403、404、格式错误、验签失败、文件摘要不符或用户取消均不回退。下载时仍固定到已选版本，网络失败回退官方前重新验证该版本的签名清单，拒绝不同的安装器摘要。

商店统一规范由 `ug-download/docs/software-update-integration.md` 维护，也可在商店 `/api/updates/v1/integration.md` 获取。更新不能以普通 JSON 授权安装，安装签名和用户数据保护继续使用下述既有措施。

启用自动检查时，每次启动闪语后立即在后台检查一次。发现已验证的新版后，主窗口有焦点且空闲时显示更新弹窗。选择「下载并安装」后可查看进度或取消下载。校验通过后自动启动安装向导，成功启动向导后闪语退出。若有编辑或传输等工作阻止安装，弹窗会保留安装包，处理完后可从弹窗继续安装。选择「稍后」可通过底栏角标进入「设置 → 关于」检查、下载和安装。自动检查失败时可在关于页查看原因。关闭设置窗口不影响下载，退出整个应用后需重新检查和下载。

工具商店管理员可按工具启用更新安装包的 `ugreen_` 前缀。客户端从商店成功下载并验证安装器后，使用商店提供的前缀文件名保存。旧商店、未开启前缀或从 GitHub 下载时使用发布时的文件名。签名清单和固定版本 URL 使用原始资产名。

下载线路包括默认 `https://gh-proxy.com/`、备用 `https://ghfast.top/`、自定义和不使用 GitHub 代理。自定义代理采用 `https://代理地址/https://github.com/...` 格式，可包含路径前缀，不支持账号密码、查询参数或片段。选择线路和自动检查开关后立即保存，地址停输300ms保存，失焦或Enter立即提交；自定义线路及地址完整有效后才提交。修改配置不会主动检查、下载或安装；“检查更新”会先等待当前配置保存成功。检查和下载期间不能修改线路，可取消下载后更换。公共代理不保证持续可用，不自动轮换线路、不做断点续传；失败后手动重试。线路只影响更新请求，不修改系统代理或闪云连接。直连仍遵循网络库支持的环境代理设置。

## 来源与验证

客户端只读取 `thelinyue/QuickPhrase` 的 Release 文件，不调用 GitHub API。`releases/latest/download/release-manifest.json` 仅用于发现版本；显示新版说明之前，重新读取固定 `v版本` 下的清单、签名和 manifest，并核对版本、平台、正式通道与资产名。所有实际下载固定到已选版本，不能因 latest 变化混用资产；当前或较旧版本不触发下载。

后续发布仅提供安装器及更新所需的配套文件，不再提供免安装 ZIP；`release-manifest.json` 的 artifacts 只列安装器。既有 `SHA256SUMS.txt` 覆盖安装器和 `release-manifest.json`，由 Minisign 生成 `SHA256SUMS.txt.minisig`。产品公钥保存在 `src-tauri/update.pub` 并嵌入程序。客户端先验证清单签名，再核对文件SHA256，安装前再次读取安装包校验，并在Windows保持禁止写入／删除的读取句柄直到进程创建成功。缺少签名、签名错误、文件变化均禁止安装。

签名用于防止第三方代理同时替换安装包和校验清单，不等于Windows Authenticode代码签名。代理可能缓存旧版或不可用；签名不能保证代理总能提供最新版本。历史无签名资产保持原样，不允许应用内安装；首个带更新能力的版本仍需从现有下载入口安装，之后的新签名版本才能通过应用内升级。

## 安装与数据

从启动弹窗选择「下载并安装」后自动交接。从关于页下载，或自动交接遇到业务占用后，选择「退出并安装」继续。存在编辑、排序、管理窗口或正在发送、导入导出、云文件传输时暂停交接。安装器启动失败时闪语恢复可操作状态，成功启动向导后闪语退出。

安装版使用现有Inno Setup安装记录沿用目录；免安装版转为安装版，原文件夹保留。安装器仍提供正常向导和完成后启动选项，升级保留数据及自定义数据目录。取消下载清理未完成文件；交接成功的临时安装器保留供安装器运行，由系统临时文件清理机制后续回收。

## 发布维护

负责人手动发布时沿用已有源码版本／标签一致校验，新增以下 GitHub Actions Secrets：

- `QUICKPHRASE_UPDATE_PRIVATE_KEY`：加密的Minisign私钥全文。
- `QUICKPHRASE_UPDATE_KEY_PASSWORD`：解密该私钥的密码。

私钥与密码不得进入仓库、日志或客户端。首次配置使用 `cargo run --manifest-path src-tauri/Cargo.toml --example update-sign -- generate <受限密钥目录>`，密码从 `QUICKPHRASE_UPDATE_KEY_PASSWORD` 环境变量读取；生成后仅将 `update.pub` 复制到 `src-tauri/update.pub`。保管加密私钥及密码的独立备份，不覆盖已使用的密钥。丢失或更换密钥会影响已安装客户端识别后续更新，必须先安排可信迁移版本。

本地打包前在当前进程注入上述两个环境变量，再执行既有 `scripts/package-release.ps1`。脚本从 `docs/releases/v版本.md` 读取更新说明写入manifest，候选版本沿用对应稳定版本说明；生成安装器、manifest、SHA256 清单及签名，并以产品公钥验证签名。密钥缺失或不匹配时打包失败，不产生可发布更新包。正式版及候选工作流上传这四项文件，仍不覆盖旧标签或资产。

## 验证命令

常规检查沿用README。额外的真实Rust下载检查：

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

只有完整下载、签名与文件校验通过且安装器进程启动失败时，客户端自动打开资源管理器并选中安装包，每次尝试一次。应用保持运行，保留安装包，并提供“打开下载目录”按钮；每次手动打开前重新校验文件。目录打开失败独立报告，不掩盖原安装失败原因。

下载／验证失败、尚有编辑窗口或传输进行中不会自动打开目录。已交给用户的安装包不随退出或重新检查删除，由系统临时目录机制后续清理。进程启动成功仅表示安装器已启动，不表示安装完成。
