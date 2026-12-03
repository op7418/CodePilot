## CodePilot v0.70.1

> 安全加固与高频缺陷修复版本：为桌面端本地服务与工具权限补齐默认隔离边界，同时修复 Windows 路径识别、Claude 订阅登录检测、停止生成丢队列、智谱 GLM 推理强度选择等用户高频反馈问题。

### 修复问题

- **本地服务与预览隔离加固**：桌面端本地接口现默认校验启动期随机令牌，拦截来自浏览器其他标签页或预览页的跨站与同源未授权调用；文件下载与图片预览接口统一补齐安全响应头，防止 SVG 等文件被当作可执行页面打开，同时阻止窗口通过同源链接绕过限制。
- **权限边界与子代理审批加固**：收紧 Native 运行时的命令自动放行规则，补齐工作区外文件读写/搜索与敏感配置文件写入的强制确认边界，硬性安全检查不再提供或受「本次会话允许」豁免；修复正常交互模式下普通命令不显示「本次会话允许」按钮的问题，并确保 Claude 与 Native 两种运行时的子代理工具调用始终经过审批通道且清晰展示子代理来源。
- **自定义 CLI 工具与工作区初始化安全**：自定义 CLI 工具在保存、查询与检查更新时不再自动执行不可信路径下的外部程序；工作区初始化与日常写入增加符号链接越界防护；第三方 stdio MCP 子进程不再继承宿主环境变量中的敏感凭据。
- **Windows 中文用户名路径下 CLI 工具扫描失败**：改为直接按系统环境变量扫描可执行文件并支持带点号的命令名，避免 Windows 中文路径在命令查询时出现乱码导致工具检测不到。
- **停止生成时排队消息被静默丢弃**：在生成过程中提前排队的消息，点击停止后不再直接清空消失，而是自动回填回输入框草稿中，方便继续修改或手动重发，且不会自动补发。
- **Claude 订阅账号在部分环境下被误判为未登录**：通过系统钥匙串或 OAuth 登录但本地没有传统凭据文件时，不再误报未配置环境变量而阻断发送。
- **智谱 GLM-5.x 推理强度选择器缺失**：为已确认支持推理强度的智谱官方与国际站端点补齐 GLM-5.x 推理强度选项，非智谱网关不会误显示不支持的档位。
- **异常回合误显示 `Error: success`**：修复上游在异常结束但未返回错误数组时，界面误拼出 `Error: success` 的问题，改为展示真实错误信息。
- **自定义服务商 Bedrock / Vertex 协议被拒**：补齐自定义服务商路线校验对 Bedrock 与 Vertex 协议的支持。
- **Claude CLI 重复安装横幅误报**：优化安装路径去重逻辑，同一份 npm 包或其硬链接/包装脚本不再被重复计为多个安装。

## 下载地址

> macOS 13 及以上的 v0.67.5 及更高正式版、Windows v0.67.10 及更高正式版可在应用内检查并升级。更早的 Windows 版本请手动安装 v0.70.1；Linux 继续手动下载安装。

### macOS

- [Apple Silicon (M1/M2/M3/M4)](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-arm64.dmg)
- [Intel](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-x64.dmg)

### Windows

- [Windows x64 安装包](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot.Setup.0.70.1.exe)
- Windows 安装包没有独立发布者签名（未配置 Authenticode 证书），可能显示 SmartScreen。仅从本 Release 下载并核对 SHA-256；应用内也会在安装更新前再次明确提示未签名状态。

### Linux

- [x64 AppImage](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-x86_64.AppImage)
- [arm64 AppImage](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-arm64.AppImage)
- [amd64 DEB](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-amd64.deb)
- [arm64 DEB](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-arm64.deb)
- [x86_64 RPM](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-x86_64.rpm)
- [aarch64 RPM](https://github.com/op7418/CodePilot/releases/download/v0.70.1/CodePilot-0.70.1-aarch64.rpm)

### 完整性验证

- [SHA-256 Checksums](https://github.com/op7418/CodePilot/releases/download/v0.70.1/SHA256SUMS.txt)
- GitHub Release 页面可验证每个安装包的 build-provenance attestation；`latest-mac.yml`、`latest.yml` 与 blockmap 是自动更新器资产，不需要手工下载。

## 安装说明

**macOS**：下载 DMG → 拖入 Applications → 正常启动。若 Gatekeeper 报告开发者无法验证或文件损坏，请停止安装并反馈，不要绕过安全检查。

已安装的 macOS 正式版会通过同一 GitHub Release 的 `latest-mac.yml` 检查更新，并使用签名、公证后的 universal ZIP 完成应用内下载与重启安装。

**macOS 12 及更早系统**：新版本无法在这些系统上运行，请继续使用最后一个支持的版本 v0.67.17。已安装的正式版在这些系统上不会再收到应用内更新。

**Windows**：v0.67.10 及更高版本会通过 `latest.yml` 优先差分下载未签名 NSIS，失败时回退完整安装包。更早版本需手动安装 v0.70.1。安装包没有独立发布者签名，出现 SmartScreen 时请核对下载来源与 SHA-256；安装前应用内仍会明确提示没有独立发布者签名。

**Linux**：继续手动下载新版安装包，不会静默运行包管理器或提权安装。

## 系统要求

- macOS 13.0+（v0.67.17 是最后一个支持 macOS 12 的版本）
- Windows 10/11 x64，或常见 x64/arm64 Linux 发行版
- 需要配置 API 服务商或受支持的套餐凭据
- 推荐安装 Claude Code CLI、Codex CLI 或 Antigravity CLI 以获得完整功能
