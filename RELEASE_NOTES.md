## CodePilot v0.70.0

> 新增 Antigravity 运行时：在 CodePilot 里直接使用你本机安装并登录的 Google Antigravity CLI（`agy`）与 Gemini 模型对话；同时修复了定时心跳卡在「运行中」导致无法重启更新的问题。

### 新增功能

- **Antigravity 运行时**：在模型选择器里选择 Antigravity，即可通过你自己安装并登录的 Antigravity CLI（`agy`）对话。CodePilot 只通过官方接口调用未修改的 `agy`，不读取或转发它的登录凭据，也不向它注入提示词、工具或历史记录；首次选用时会弹出说明。
- **对话体验**：支持流式回复、工具调用的允许 / 拒绝确认卡片、权限档位切换、中断、图片与文件附件，以及在输入框中切换 Gemini 模型和思考强度（档位以 `agy` 实际提供的为准）。以 `/` 开头的命令会原样交给 `agy` 处理。
- **会话续接**：重启应用后会尝试接上原来的 Antigravity 会话；如果会话在 `agy` 那边已经不存在，会明确提示并以分界线标出新会话的开始，不会悄悄丢上下文。
- **设置页 Antigravity 区块**：设置 > 服务商的「Harness 账号」里新增 Antigravity，展示 CLI 版本、登录状态和 Gemini 额度。额度只在打开页面或手动刷新时读取，不做后台轮询；读取失败时显示「未知」而不是猜测值。

### 修复问题

- **修复定时心跳卡在「运行中」的问题**：心跳任务因间隔未到被跳过时，不再留下一条假的「运行中」记录；这类残留以前会阻止应用内更新重启，并让后续心跳停摆约 30 分钟。应用启动时也会立即清理上次进程遗留的运行中记录。

### 使用范围与限制

- Antigravity 只提供 Gemini 系列模型，模型列表来自 `agy` 本身。
- CodePilot 的记忆、技能、MCP 等扩展不会注入 Antigravity，扩展页和输入框会标明「不支持」。
- Antigravity 目前只用于应用内对话：不能用于助理、IM 机器人绑定或定时任务。
- **Windows 与 Linux 为测试版**：这两个平台尚未完整实测，选择器中带「测试版」标记。遇到找不到 `agy`、无法登录等问题欢迎反馈。

## 下载地址

> macOS 13 及以上的 v0.67.5 及更高正式版、Windows v0.67.10 及更高正式版可在应用内检查并升级。更早的 Windows 版本请手动安装 v0.70.0；Linux 继续手动下载安装。

### macOS

- [Apple Silicon (M1/M2/M3/M4)](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-arm64.dmg)
- [Intel](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-x64.dmg)

### Windows

- [Windows x64 安装包](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot.Setup.0.70.0.exe)
- Windows 安装包没有独立发布者签名（未配置 Authenticode 证书），可能显示 SmartScreen。仅从本 Release 下载并核对 SHA-256；应用内也会在安装更新前再次明确提示未签名状态。

### Linux

- [x64 AppImage](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-x86_64.AppImage)
- [arm64 AppImage](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-arm64.AppImage)
- [amd64 DEB](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-amd64.deb)
- [arm64 DEB](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-arm64.deb)
- [x86_64 RPM](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-x86_64.rpm)
- [aarch64 RPM](https://github.com/op7418/CodePilot/releases/download/v0.70.0/CodePilot-0.70.0-aarch64.rpm)

### 完整性验证

- [SHA-256 Checksums](https://github.com/op7418/CodePilot/releases/download/v0.70.0/SHA256SUMS.txt)
- GitHub Release 页面可验证每个安装包的 build-provenance attestation；`latest-mac.yml`、`latest.yml` 与 blockmap 是自动更新器资产，不需要手工下载。

## 安装说明

**macOS**：下载 DMG → 拖入 Applications → 正常启动。若 Gatekeeper 报告开发者无法验证或文件损坏，请停止安装并反馈，不要绕过安全检查。

已安装的 macOS 正式版会通过同一 GitHub Release 的 `latest-mac.yml` 检查更新，并使用签名、公证后的 universal ZIP 完成应用内下载与重启安装。

**macOS 12 及更早系统**：新版本无法在这些系统上运行，请继续使用最后一个支持的版本 v0.67.17。已安装的正式版在这些系统上不会再收到应用内更新。

**Windows**：v0.67.10 及更高版本会通过 `latest.yml` 优先差分下载未签名 NSIS，失败时回退完整安装包。更早版本需手动安装 v0.70.0。安装包没有独立发布者签名，出现 SmartScreen 时请核对下载来源与 SHA-256；安装前应用内仍会明确提示没有独立发布者签名。

**Linux**：继续手动下载新版安装包，不会静默运行包管理器或提权安装。

**Antigravity**：需要先按 Google 官方说明安装 Antigravity CLI 并在终端里登录（`agy`），CodePilot 不代为安装或登录。

## 系统要求

- macOS 13.0+（v0.67.17 是最后一个支持 macOS 12 的版本）
- Windows 10/11 x64，或常见 x64/arm64 Linux 发行版
- 需要配置 API 服务商或受支持的套餐凭据
- 推荐安装 Claude Code CLI、Codex CLI 或 Antigravity CLI 以获得完整功能
