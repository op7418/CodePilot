# MCP 与扩展管理 — 护栏

> **Status: Active** — 2026-12-01 由阶段 4（扩展管理与影响可见性）正式定稿。改 MCP 加载、连接池、Skill / CLI 开关、扩展注入矩阵或对话内「本轮挂载」前必读。

## 1. 词汇表

| 词汇 | 定义 | 来源 |
|---|---|---|
| 外部 MCP | 用户配置在 `~/.claude.json`、`~/.claude/settings.json` 或项目 `<cwd>/.mcp.json` 中的 MCP 服务器 | `src/lib/mcp-loader.ts`、`src/app/api/plugins/mcp/route.ts` |
| 内置 MCP | CodePilot 自带的 in-process / HTTP MCP 能力（`codepilot-notify`、`codepilot-memory`、`codepilot-widget`、`codepilot-cli-tools`、`codepilot-dashboard`、`codepilot-image-gen`、`codepilot-media`） | `src/lib/builtin-mcp-catalog.ts`、`src/lib/codex/builtin-mcp-servers.ts` |
| `mcpServerOverrides` | 持久化在 `~/.claude/settings.json` 中的项目级 `.mcp.json` 启停覆写（不修改项目文件） | `src/lib/mcp-loader.ts`、`src/app/api/plugins/mcp/route.ts` |
| `disabled_skills_json` / `disabled_cli_tools_json` / `removed_cli_tools_json` | 持久化在 SQLite `settings` 表中的扩展启停 / 移除状态（不动用户磁盘文件，不卸载系统程序） | `src/lib/extension-state.ts` |
| 注入矩阵（Runtime Injection Matrix） | 每项扩展在 `claude_code` / `codepilot_runtime` / `codex_runtime` 下的实时状态（`injected` / `not_injected` / `unknown`）及原因，必须由真实加载器推导 | `src/lib/extension-injection-matrix.ts` |
| 本轮挂载（Turn Mounts） | 对话上下文弹窗内展示的本轮实际挂载外部 MCP / Skill 列表与估算 token 占用 | `src/app/api/plugins/turn-mounts/route.ts`、`src/components/chat/RunCockpitPopoverContent.tsx` |

## 2. 配置来源与合并顺序

1. **外部 MCP 配置合并顺序**（低 → 高）：
   - 项目 `<cwd>/.mcp.json`（`_source = 'project'`，UI 中不可编辑/删除，启停覆写落入 `~/.claude/settings.json` 的 `mcpServerOverrides`）
   - `~/.claude.json`（`_source = 'claude.json'`）
   - `~/.claude/settings.json`（`_source = 'settings.json'`）
2. **Skill 扫描来源**：
   - CodePilot 运行时（`src/lib/skill-discovery.ts`）：`.claude/skills`、`.claude/commands`、`~/.claude/skills`、`~/.claude/commands`、`~/.agents/skills`，过滤 `disabled_skills_json`。
   - Claude Code 运行时：经 SDK `settingSources` 从本地文件系统读取 `~/.claude/*`、`.claude/*` 与插件目录；不扫描 `~/.agents/skills`。
   - Codex 运行时：经 `home-isolation.ts` 镜像 `~/.codex/skills`，不读取 `~/.claude/*`。
3. **CLI 工具目录**：
   - 三大运行时均通过 `codepilot_cli_tools_list`（`src/lib/cli-tools-mcp.ts` 与 `src/lib/builtin-tools/cli-tools.ts`）向 Agent 介绍工具，统一过滤 `disabled_cli_tools_json ∪ removed_cli_tools_json`。

## 3. 不变量 / 契约表

| # | 不变量 | 由谁守 |
|---|---|---|
| 1 | `GET /api/plugins/mcp/status?sessionId=xxx` 自动从 `getSession(sessionId).provider_id` 解析 `providerId`；`provider_id` 为空回退 `'env'` | `src/app/api/plugins/mcp/status/route.ts` |
| 2 | Native Runtime 连接池按配置稳定序列化比较；配置变了先断再连，未变不重连；失败后 60 秒冷却（`MCP_FAILED_RETRY_COOLDOWN_MS`），用户主动 `connectServer`/`reconnectServer` 不受冷却 | `src/lib/mcp-connection-manager.ts` |
| 3 | `connectServer` 失败时必须关闭已创建的 transport 防子进程泄漏；重连同名 server 先关闭旧 client | `src/lib/mcp-connection-manager.ts` |
| 4 | 停用外部 MCP 必须在 `codepilot_runtime`（`loadAllMcpServers` 跳过 `enabled===false`，且 `PUT`/`DELETE` 立即调用 `disconnectServer` 断开连接池旧连接）与 `claude_code`（`claude-client.ts` 将 `loadDisabledMcpServerNames` 传入 `queryOptions.settings.deniedMcpServers` + `disabledMcpjsonServers`）同时生效；项目 `.mcp.json` 仅由 Claude Code 加载、不进入 `codepilot_runtime`；`codex_runtime` 不加载用户 MCP | `src/lib/mcp-loader.ts`、`src/app/api/plugins/mcp/route.ts`、`src/lib/claude-client.ts` |
| 5 | 注入矩阵必须从各运行时真实加载函数与注册表推导（`loadAllMcpServers` / `loadDisabledMcpServerNames` / `CODEX_BUILTIN_MCP_SERVERS` / `discoverSkills` / `getExcludedCliToolsForAgent`），严禁维护手工静态对照表 | `src/lib/extension-injection-matrix.ts` |
| 6 | 停用 Skill 与移除 CLI 工具**绝不**移动、改名、删除用户磁盘文件，也不替用户执行系统卸载命令；无法在某个运行时受控时必须在矩阵格显式声明「此运行时不受开关控制」 | `src/lib/extension-state.ts`、`src/lib/extension-injection-matrix.ts` |
| 7 | 只读扩展（插件 Skill、SDK 内置 Skill、项目 `.mcp.json`、内置 MCP）的删除操作必须保留在菜单中并置灰附带原因，不得静默隐藏或点击后返回 404 | `src/lib/skills-editability.ts`、`ExtensionCardMenu` |
| 8 | 影响指标严格区分实测与估算：CodePilot MCP 连接耗时为真实测量值（`lastConnectMs`）；Claude Code / Codex 不上报时显式标注「此运行时不提供」，不写 0、不拿 TTFT 冒充；MCP 工具定义与 Skill 描述 token 数必须标「估算」 | `src/lib/mcp-connection-manager.ts`、`McpServerList.tsx`、`McpServerDetailDialog.tsx` |
| 9 | 所有 MCP 运行状态药丸走 i18n（禁止写死英文 `Connected`/`Failed` 等）；无活动会话时显示「打开一个对话后可查看」；已停用服务器强制标「已停用」且不显示陈旧连接状态/耗时 | `src/components/plugins/McpServerList.tsx`、`McpServerDetailDialog.tsx`、`McpManager.tsx` |
| 10 | 「本轮挂载」必须来自三运行时真实执行期记录（`agent-loop.ts`、`claude-client.ts` `system/init`、`codex/runtime.ts`），未执行过回合返回 `null`；禁止按当前配置现算或用固定每工具字符数造估算；CLI「从 CodePilot 移除」必须在 UI 提供一键恢复 | `src/lib/extension-injection-matrix.ts`、`src/app/api/plugins/turn-mounts/route.ts`、`CliToolsManager.tsx` |

## 4. 改动检查表

- [ ] 改 MCP status 路由时确认仍自动从 `session.provider_id` 解析 `providerId`
- [ ] 新增或改动任意扩展加载器时，同步验证 `extension-injection-matrix.ts` 与真实加载行为一致
- [ ] 改 Skill / CLI 启停逻辑时确认不移动/改名用户磁盘文件、不执行系统卸载命令
- [ ] 改影响指标时区分实测值与估算值，未上报字段隐藏或标「此运行时不提供」
- [ ] 改扩展卡片状态文案时同步 `src/i18n/en.ts` 与 `src/i18n/zh.ts`

## 5. 常见坑

- **Claude Code SDK `skillOverrides` 未启用**：2026-12-01 实机 POC 证实 `@anthropic-ai/claude-agent-sdk` 内置 `cli.js` 的 `u56(q)` 写死返回 `"on"`，`settings.skillOverrides` 与 `disallowedTools: ["Skill(name)"]` 均不能从 SDK 会话中移除单个 Skill。不要假装 Skill 开关对 Claude Code 生效。
- **Claude Code SDK 不读 `mcpServerOverrides`**：必须经 `loadDisabledMcpServerNames()` 转为 SDK 原生 `settings.deniedMcpServers` + `disabledMcpjsonServers`（2026-12-01 实机 POC 验证 `deepwiki` 立即从 `mcpServerStatus()` 消失）。
- **`plugin` 来源 Skill 漏标只读**：`DELETE /api/skills/[name]` 只删 `global/project/installed`，若未在 `deriveSkillEditability` 中将 `plugin` 标为 `editable: false, readOnlyReason: "plugin"`，删除按钮会静默 404。
- **tech-debt #2**：`mcp-connection-manager` 内存连接池与 `permission-registry` 重启后会清空，页面仅展示本次进程内已测到的连接耗时。

## 6. 测试覆盖

| 契约 | 测试文件 |
|---|---|
| 2、3、8（连接池、冷却、耗时测量、工具估算） | `src/__tests__/unit/mcp-connection-manager.test.ts`、`src/__tests__/unit/extension-management-boundary.test.ts` |
| 4、5、6、7、8、9（矩阵推导、MCP/Skill/CLI 开关反例、只读原因、本轮挂载差异、i18n） | `src/__tests__/unit/extension-management-boundary.test.ts` |

## 7. 设计决策日志

- **2026-12-01（阶段 4）**：将本文件从 stub 升级为正式契约。经实机 POC 确认：① `deniedMcpServers` 可在 Claude Code SDK 中真正停用外部 MCP；② `skillOverrides` 在当前 Claude Code SDK 中写死返回 `"on"`，Skill 开关仅在 `codepilot_runtime` 真正停用，Claude Code 矩阵格明确提示「此运行时不受开关控制」；③ Codex 不加载用户 Claude MCP，矩阵如实标示「不注入」；④ 扩展卡片统一为四行结构并接入运行时筛选与对话内「本轮挂载」。
- **历史已实现**：`/api/plugins/mcp/status` 自动 `providerId` 解析。
