# 闪语 QuickPhrase

闪语是 Windows 上的本地话术工具，用于整理、搜索和发送常用回复，支持文字、图片和附件。

**[下载 Windows x64 安装器](https://github.com/thelinyue/QuickPhrase/releases/latest)** · [更新日志](https://github.com/thelinyue/QuickPhrase/releases) · [在线更新说明](docs/online-update.md)

适用 Windows 11 和 Windows 10（1607+）x64。Windows 10 尚待实机验收。安装器未附带 Windows 代码签名。

## 快速上手

1. 安装并打开闪语，新建一级分类，添加第一条话术。
2. 点击聊天输入框，再回到闪语选择话术。
3. 在主列表单击话术插入，快速双击或点击发送图标直接发送。发送图文会连同输入框里的草稿一起提交。右键选择「复制话术」可自行粘贴。

## 核心功能

- **图文话术**：支持文字、图片、附件与分段，右键可复制整条内容。
- **分类整理**：在主窗口拖动分类和话术排序，多选话术可以拖到其他分类。
- **搜索与快捷键**：主窗口可按关键词、拼音和首字母搜索话术、文件及已同步的知识和命令。常用话术可用自定义快捷键。
- **动态话术**：插入文本、剪贴板、单选、多选和日期时间变量，同一变量可在多段中复用。
- **聊天窗口吸附**：可分别勾选企业微信和钉钉，从话术行直接插入或发送。

![闪语主窗口，显示话术分类、分组、常用短语和搜索框](docs/ui/main-window.png)

## 闪云与帮助

个人话术库可离线使用，无需账号。需要多设备同步、团队共享、知识库或公共云文件时，可以自托管闪云。闪云 0.3.0 起可通过浏览器管理话术、账号、注册和团队权限。[部署教程](docs/team-sharing.md#compose-图形界面部署) · [公开容器镜像](https://github.com/users/thelinyue/packages/container/package/quickphrase-hub)

- [使用说明](docs/usage.md) · [账号与同步](docs/private-sync.md) · [文件与云文件](docs/cloud-files-proposal.md)
- [备份与导入](docs/data-transfer.md) · [MCP 连接](docs/mcp.md)

## 开发

客户端使用 Tauri 2、Rust 和 React。开发环境需要 Windows x64、Rust MSVC、C++ Build Tools／Windows SDK、Node.js 和 WebView2。Node.js 版本要求见 [package.json](package.json)。

```powershell
npm.cmd ci
npm.cmd run tauri -- dev
```

[构建与验证](docs/development.md) · [架构](docs/architecture.md) · [发送链路与核心业务规则](docs/delivery.md) · [界面规范](docs/theme.md) · [验收记录](docs/acceptance.md)

[MIT 许可](LICENSE) · [隐私政策](PRIVACY.md) · [安全报告](SECURITY.md) · [签名和发布政策](CODE_SIGNING.md)
