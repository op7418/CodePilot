## CodePilot v0.69.0

> 助理固定使用 CodePilot 自研运行时，服务商页拆分为 Harness 账号与 API 服务商两层，用量页改用纯 Token 与缓存统计，扩展页全面支持启停、删除/恢复与跨运行时生效状态可见，并适配新版 ChatGPT 客户端内置 Codex CLI。

### 新增功能

- **助理运行环境固定与心跳状态细化**：助理对话、初始化引导与后台心跳固定在 CodePilot 自研运行时运行，不再占用 Claude Code 或 Codex 账号；设置 > 助理页新增「助理运行环境」卡片，心跳状态细分正常排程、清单为空、缺少可用服务商、服务商仅限交互使用、上次检查出错五种情况，并直接给出「去配置」或「选择其他模型」入口。
- **服务商页两层分组**：设置 > 服务商页顶层拆分为「Harness 账号」（Claude Code、Codex，展示 CLI 版本、登录状态与管理入口）和「API 服务商」（保留原五类子分组），一眼分清官方客户端登录态与自填 API Key / 授权登录。
- **扩展管理与跨运行时生效可见性**：插件页（技能 / MCP / 命令行工具）卡片统一升级为四行结构，支持启用开关、卡片更多菜单删除或从 CodePilot 移除（命令行工具移除后可在页面底部一键恢复，不卸载本机程序）、实时显示三个运行时的注入圆点与原因、顶部按运行时筛选，以及连接耗时、估算上下文占用与近期调用次数。
- **对话内「本轮挂载」**：聊天输入框右下角上下文弹窗新增「本轮挂载」区块，展示最近一轮真实挂载的 MCP 服务、技能与估算 Token 占用（重启后保留记录），并可一键跳转到插件管理页。
- **Codex 额度来源与手动刷新**：Codex 额度卡标题下新增数据来源与读取时间说明及手动「刷新」按钮，仅在打开页面或手动刷新时按需读取，不做后台轮询。

### 修复问题

- **适配新版 ChatGPT 桌面端内置 Codex CLI**：支持自动发现新版 ChatGPT 应用内的 Codex CLI 新目录结构，同时兼容旧版路径，解决已安装客户端却提示 Codex CLI 未安装的问题。
- **修复每次启动弹出旧心跳通知的问题**：旧版过期心跳任务不再在每次启动应用时反复触发系统通知。
- **修复外部 MCP 停用与只读插件技能删除问题**：在插件页关闭外部 MCP 开关后，Claude Code 与 CodePilot 运行时均会即时停用并断开连接池旧连接；插件提供的只读技能在菜单中明确置灰并说明原因，不再出现点击删除无响应的情况。
- **修复英文界面限流横幅混杂中文的问题**：限流倒计时文案全部接入多语言，英文界面不再出现中文单位。
- **修复工具输出误报为遥测错误的问题**：正常工具输出不再被当作异常事件上报。

### 优化改进

- **用量统计改为纯 Token 与缓存口径**：移除不准确的估算金额与费用图表，聚焦总 Token（非缓存输入 + 输出 + 缓存）、缓存 Token（读取 / 写入）、缓存命中率与会话数四项核心指标；新增按运行时筛选，每日按模型分布收口为前 4 名 +「其他」以避免配色重复，上报轮次占比过低时缓存命中率诚实提示「样本不足」。
- **助理对话模型选择器更聚焦**：在助理对话中打开模型选择器时仅展示 CodePilot 运行时与可用服务商，不混入其他运行时条目；自动选用默认模型时设置页会提示可按需切换为更轻量的模型。

## 下载地址

> macOS 13 及以上的 v0.67.5 及更高正式版、Windows v0.67.10 及更高正式版可在应用内检查并升级。更早的 Windows 版本请手动安装 v0.69.0；Linux 继续手动下载安装。

### macOS

- [Apple Silicon (M1/M2/M3/M4)](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-arm64.dmg)
- [Intel](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-x64.dmg)

### Windows

- [Windows x64 安装包](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot.Setup.0.69.0.exe)
- Windows 安装包没有独立发布者签名（未配置 Authenticode 证书），可能显示 SmartScreen。仅从本 Release 下载并核对 SHA-256；应用内也会在安装更新前再次明确提示未签名状态。

### Linux

- [x64 AppImage](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-x86_64.AppImage)
- [arm64 AppImage](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-arm64.AppImage)
- [amd64 DEB](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-amd64.deb)
- [arm64 DEB](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-arm64.deb)
- [x86_64 RPM](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-x86_64.rpm)
- [aarch64 RPM](https://github.com/op7418/CodePilot/releases/download/v0.69.0/CodePilot-0.69.0-aarch64.rpm)

### 完整性验证

- [SHA-256 Checksums](https://github.com/op7418/CodePilot/releases/download/v0.69.0/SHA256SUMS.txt)
- GitHub Release 页面可验证每个安装包的 build-provenance attestation；`latest-mac.yml`、`latest.yml` 与 blockmap 是自动更新器资产，不需要手工下载。

## 安装说明

**macOS**：下载 DMG → 拖入 Applications → 正常启动。若 Gatekeeper 报告开发者无法验证或文件损坏，请停止安装并反馈，不要绕过安全检查。

已安装的 macOS 正式版会通过同一 GitHub Release 的 `latest-mac.yml` 检查更新，并使用签名、公证后的 universal ZIP 完成应用内下载与重启安装。

**macOS 12 及更早系统**：新版本无法在这些系统上运行，请继续使用最后一个支持的版本 v0.67.17。已安装的正式版在这些系统上不会再收到应用内更新。

**Windows**：v0.67.10 及更高版本会通过 `latest.yml` 优先差分下载未签名 NSIS，失败时回退完整安装包。更早版本需手动安装 v0.69.0。安装包没有独立发布者签名，出现 SmartScreen 时请核对下载来源与 SHA-256；安装前应用内仍会明确提示没有独立发布者签名。

**Linux**：继续手动下载新版安装包，不会静默运行包管理器或提权安装。

## 系统要求

- macOS 13.0+（v0.67.17 是最后一个支持 macOS 12 的版本）
- Windows 10/11 x64，或常见 x64/arm64 Linux 发行版
- 需要配置 API 服务商或受支持的套餐凭据
- 推荐安装 Claude Code CLI 或 Codex CLI 以获得完整功能
