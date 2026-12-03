# 近期 Issue 调研与小版本修复计划（2026-12 / 目标 v0.70.1，v4）

> **目的**：梳理截至 2026-12-03 的高信号 Open Issues，对照 `v0.70.0`（commit `c8194dcd`）源码核验真实状态，并已完整吸收 **Claude 两轮独立安全审查意见**，并按 2026-12-03 的源码复核修订为 v4（门禁不得静默放行、`html-preview` 不豁免、更正 Codex MCP 认证描述、`Read`/`Glob`/`Grep` 边界落点、会话授权不得覆盖硬检查），形成定稿规格书后分阶段落地实施。
>
> **涉及 Guardrails**：[`PermissionBoundary.md`](../../guardrails/PermissionBoundary.md)、[`MCP.md`](../../guardrails/MCP.md)、[`Runtime.md`](../../guardrails/Runtime.md)、[`CliMaintenance.md`](../../guardrails/CliMaintenance.md)、[`StreamSession.md`](../../guardrails/StreamSession.md)、[`ElectronMain.md`](../../guardrails/ElectronMain.md)、[`i18n.md`](../../guardrails/i18n.md)。
>
> **实施红线**：严禁下载或执行 `#692` 附件中的 `server.py` 及 PoC 视频；严禁读取第三方 CLI 凭据存储（如直接调 `security find-generic-password` 读 Keychain）；严禁把本地 API Token 放入子进程环境变量或暴露给任何子进程。

---

## 1. 目标、用户可见变化与验收标准

### 用户可见变化
1. **本地安全边界系统性加固（P0）**：
   - **默认全拦截本地 API Token 架构**：Electron 打包运行态下，**所有 `/api/*` 请求（含 GET 与全部状态变更路由）默认强制校验每启动随机生成的 `X-CodePilot-App-Token`**，Token 缺失即 fail-closed 返回 `403`；仅对 3 条由外部子进程调用的专用路由设最小豁免白名单（`html-preview` 不豁免，由 Electron 按路径注头），彻底堵死同源脚本通过修改权限/Provider/发消息或读配置绕过 MCP 的所有侧路（`#693`、`#692`、`#669`）。
   - **全量静态文件路由 + 外链封口**：全部 5 条同源文件服务路由（`/api/uploads`、`/api/files/raw`、`/api/files/serve`、`/api/media/serve`、`/api/files/html-preview/*`）补齐 `assertRealPathInBase` 与 active content 隔离响应头；Electron `setWindowOpenHandler` 禁止把指向应用自身源的链接交给系统浏览器打开（`#692`）。
   - **Native Runtime 最小权限重设计**：撤掉 `NORMAL_RULES` / `EXPLORE_RULES` 中宽泛的 `git`/`npm`/`cat` 等放行规则，改单命令纯参数白名单；`Read`/`Write`/`Edit`/`Grep`/`Glob` 全部接入 `realpath` 工作区边界（缺 `workingDirectory` 时一律 `ask`）；敏感/可执行文件写入（含任意层级 `.git/**`、`.mcp.json`、`.claude/**`、`CLAUDE.md`、`AGENTS.md`、`.github/workflows/**`、`package.json` 等）一律 `ask`；这些检查不能被「本会话允许」覆盖（`#694`）。**体验变化**：普通模式下除 `pwd`/`ls` 外的 Bash 命令（含 `git status`、`npm test`）首次都会弹确认，用户可选「本会话允许」。
   - **双 Runtime 子代理审批 fail-closed**：核查并收紧 Claude managed 子代理（`claude-subagent-mcp.ts`）与 Native 子代理（`tools/agent.ts`）的审批缺口（`#687` 第 3 条）。
2. **高频卡点 Bug 清零**：
   - 中文用户名 Windows 机器不再误报找不到 Claude Code CLI（`#691`）；
   - 纯 Claude Pro / Max 订阅登录用户在 `env` + Claude Code 路线下可正常新建与切换会话（`#689` / `#641`）；
   - 飞书桥接使用 AWS Bedrock / Vertex 跑 Claude 模型不再误报协议不匹配（`#648`）；
   - Claude SDK 错误回合显示真实错误文本，不再出现误导性的 `Error: success`（`#670` / `#652`）；
   - 生成中按 ESC / Stop 打断时，用户已输入排队的文案回填输入框不再蒸发（`#665`）；
   - `env` 路线下 GLM-5.x 模型按真实能力声明显示 Effort 推理强度（`#640`）；
   - 非 Windows 下 npm 全局安装 Claude CLI 不再误报 `1 other Claude CLI installation(s) detected`（`#623`）。
3. **Issue 看板降噪**：核验并关闭已在 `v0.67.16`–`v0.70.0` 修复但仍处于 Open 状态的 6 条历史 issue。

### 总体验收标准
- `npm run test`（typecheck + harness 边界 + 全量单测）全绿，所有安全与 Bug 修复项均配**正例 + 反例**单元测试。
- 安全反例必须覆盖：
  - `required=true` 下缺 Token / 错 Token / Token 未加载对 `/api/settings/app`、`/api/chat`、`/api/chat/sessions/[id]`、`/api/providers`、`/api/files/write`、`/api/plugins/mcp*`、`/api/cli-tools/custom`、`/api/settings/workspace`、`/api/files/html-preview/*` 全部返回 `403`（含 GET）；
  - **真实接线的集成测试**：用 `next build` 的 standalone 产物带 `CODEPILOT_REQUIRE_API_TOKEN=1` 启动，无 Token 请求返回 `403`、带正确 Token 返回 `200`；再模拟「`required` 为真但进程内读不到 Token 状态」时仍返回 `403`。单测直接调 handler 不能证明 `proxy.ts` 已接上，不能替代这一条；
  - 3 条外部子进程豁免路由携带浏览器 `Origin` 或 `Sec-Fetch-Site` 头时返回 `403`；
  - `webRequest.onBeforeSendHeaders` 规则 A 仅向主窗口主 frame 且同源发往 `/api/*` 的请求注头；规则 B 仅向主窗口内发往 `/api/files/html-preview/*` 的 `GET`/`HEAD` 注头；子 iframe 发往其他 `/api/*`、`<webview>` guest、跨源请求均不注头；
  - HTML 预览 iframe 及其相对子资源、HTML 缩略图截图、「在访达中显示 / 打开文件」（`/api/files/inspect`）在门禁开启后仍然正常；
  - Next Server 启动后临时 token 文件已删、`process.env` 无 `CODEPILOT_API_TOKEN_FILE`、子进程拿不到 Token（`CODEPILOT_REQUIRE_API_TOKEN` 按设计保留）；
  - 5 条文件路由的 SVG/HTML 响应头与 symlink 逃逸、`setWindowOpenHandler` 阻断本机同源 URL；
  - 两步 RCE（`.git/config` + `git status`、嵌套 `sub/.git/config`、大小写变体 `.GIT/config`、`.mcp.json`、`.claude/settings.json`、`CLAUDE.md`、`AGENTS.md`、`package.json` + `npm test`）、`explore`/`normal` 命令拼接、`Read`/`Grep`/`Glob` 越权（三者不再因 `PERMISSION_SAFE_TOOLS` 跳过边界检查）、缺 `workingDirectory` 时强制 `ask`；
  - 用户对 `Write` / `Bash` 选过「本会话允许」之后，敏感路径写入、越界访问与危险命令仍然 `ask`；`explore` 下会话规则不能把 `deny` 变成 `allow`；
  - Claude 与 Native 子代理缺审批上下文时 fail-closed。
- 涉及 UI/Electron 改动项实际运行验证；文案同步 `src/i18n/en.ts` 与 `src/i18n/zh.ts`。

### 明确不做什么（Non-Goals）与已知接受风险
- **不做**大型新功能：Web 多用户版（`#682`）、开放模块挂载（`#631`）、CC-Switch 导入框架（`#679` / `#645`）、分屏重排（`#637`）、拖拽文件语义改版（`#656`）、全局搜索（`#482`）、订阅计费 UI 改版（`#624`）。
- **不做**未经官方出处核实的新服务商/节点 preset：火山引擎 Agent Plan（`#680` / `#639`）、小米 MiMo 新加坡节点（`#606`）。
- **不强塞**高风险深水区：`#687` 上游后台子代理控制通道僵尸化与 `interrupt` 扇出重设计；`#664` `harness-home` 历史版本异常；`#633` Windows NSIS 崩溃；`#630`/`#621` 文件树右键增强。
- **明确记录的开发环境接受风险**：纯浏览器 `npm run dev` 与 `electron:dev`（`package.json:38` 通过 `concurrently` 独立拉起 `next dev`，不经 `utilityProcess.fork`）下**没有 Electron 托管的 App Token 注入通道**，此时同源脚本无法靠 Token 拦截（仍保留 `next dev -H 127.0.0.1`、loopback `Host`、同源 `Origin`/`Sec-Fetch-Site`、5 条文件路由 `attachment` + CSP 及 `setWindowOpenHandler` 拦截作为防线）。该边界在文档与护栏中如实声明，不宣称开发模式具备与打包版等价的 Token 隔离。
- **明确记录的豁免路由接受风险**：`/api/codex/proxy/v1/responses`、`/api/codex/mcp/[server]`、`/api/tokendance/gateway/[...path]` 三条路由对**本机非浏览器进程**没有调用方认证（浏览器请求由 `Origin`/`Sec-Fetch-Site` 规则拦截，DNS Rebinding 由 loopback `Host` 拦截）。同一用户身份下的本机进程本来就能读取应用数据目录，不在本次威胁模型内。给这三条路由发放独立于 App Token 的每次启动随机密钥（Codex 的 `http_headers` 可以承载）本版本**不做**，登记到 `tech-debt-tracker.md`。

---

## 2. 前置核查：已在 `v0.67.16`–`v0.70.0` 修复、可复核后关闭的 Open Issues

| Issue | 原报告现象 | 核验状态与代码证据 |
|---|---|---|
| **#684 / #685** | 连续对话第二轮必报 `MESSAGE_ROUTE_MISMATCH`（报于 `v0.67.13` / `v0.67.15`） | **已修于 `v0.67.16`**（commit `17c716c6`）：`src/lib/chat-message-route.ts` + 单元测试。 |
| **#666** | Codex `CODEX_HOME` 镜像漏掉 `config.toml` 引用的 `cc-switch-model-catalog.json` | **已修**：`src/lib/codex/home-isolation.ts:47` + `codex-home-isolation.test.ts:133`。 |
| **#651** | `classifyError` 把 HTTP 404 `"Not Found"` 误判为 `CLI_NOT_FOUND` | **已修**：`src/lib/error-classifier.ts:283-288` + `error-classifier-not-found.test.ts`。 |
| **#634** | Native Runtime 缺失 `codepilot-notify` 内置工具 | **已修**：已在 Harness parity 补齐，`harness-capability-matrix.test.ts:227`。 |
| **#615** | 对话框发送截图直接被吞 | **主链路已修**：`src/components/chat/MessageInput.tsx:98`。 |
| **#690** | 应用内更新时，无活动任务仍提示有后台任务运行 | **疑似已缓解（待确认）**：`3f0ea7d6` 修复 heartbeat 滞留 `running`；发布前复核 `/api/app/activity` 后决定关闭或补修。 |

---

## 3. Phase 1：P0 安全边界修复（必须全部纳入本小版本）

### 3.1 默认全拦截本地 API Token 架构 + 最小豁免白名单 + 消除服务端自调用（封堵 `#693`、`#692`、`#669` API 侧）

- **阶段 A 第 0 步（先实测再写实现，结果不符则回到本节改方案）**：
  - Next 16 自带文档（`node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/proxy.md`）明确要求 Proxy 不依赖共享模块或全局变量。因此在写任何门禁代码前，先用 `next build` 的 standalone 产物（与 `utilityProcess.fork` 相同的启动方式）做最小实测：`instrumentation.ts` 写入的 `globalThis` 状态，`src/proxy.ts` 与 route handler 是否都能读到。
  - 实测结论与日期写进 `docs/external-facts.md`。若不共享，改为 proxy 自己从 `CODEPILOT_API_TOKEN_FILE` 加载 Token（文件删除时机相应后移到两侧都加载完成之后），不得退回无门禁。
- **架构原则（反向默认拒绝，不维护漏网的高危路由黑名单）**：
  1. **Electron packaged 模式（`utilityProcess.fork`，`electron/main.ts:1578`）下，所有 `/api/*` 请求（包括 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`）默认必须携带有效 `X-CodePilot-App-Token`**。
     - 彻底堵死同源脚本通过 `/api/settings/app`、`sessions/[id]`、`/api/chat`、`/api/providers`、`/api/files/write`、`/api/files/delete`、`/api/cli-tools/*` 等任何侧路提权、改配置或读取用户数据的可能。
  2. **严格 Fail-Closed + `globalThis` 跨实例共享**：
     - Electron Main 启动打包版 Next Server 时，生成 `crypto.randomBytes(32).toString('hex')` 的 `appToken`，写入 `0600` 权限临时文件 `<userData>/run/api-token-<pid>-<gen>`，传给 `utilityProcess.fork` 两个启动 env：`CODEPILOT_REQUIRE_API_TOKEN=1` 与 `CODEPILOT_API_TOKEN_FILE=<path>`。
     - 新建 `src/lib/local-api-token.ts`，状态保存在 **`globalThis.__codepilotLocalApiToken__`**（与 `permission-registry.ts` 一致）：
       - 在 `src/instrumentation.ts` 启动第一时间（并可在 `getLocalApiTokenState()` 首次懒初始化兜底）同步读取 `CODEPILOT_API_TOKEN_FILE`，将 `token` 写入 `globalThis`，**立即 `fs.unlinkSync` 删除临时文件，并 `delete process.env.CODEPILOT_API_TOKEN_FILE`**。
       - **`CODEPILOT_REQUIRE_API_TOKEN` 不删除、不缓存为唯一来源**：它不是秘密，`required` 每次都从 `process.env` 读取。这样任何读不到 `globalThis` 状态的执行上下文仍然知道 `required === true`，结果是 `403` 而不是放行。子进程继承到这个标志没有安全影响。
       - **Fail-Closed 不变量**：只要 `required === true`，若 `token` 加载失败或为空，或请求缺失/错配 `X-CodePilot-App-Token`（`crypto.timingSafeEqual`），**一律返回 `403`**，绝不悄悄退回无 Token 放行！
     - **纵深防子进程泄漏**：`src/lib/tools/bash.ts`、`src/lib/mcp-connection-manager.ts`、`src/lib/sdk-subprocess-env.ts` 的子进程 env 过滤显式剔除 `CODEPILOT_API_TOKEN*`。
  3. **Electron Main 精准注头（两条规则，其余请求一律不注头）**：
     - 在 `electron/main.ts` 主窗口通过 `mainWindow.webContents.session.webRequest.onBeforeSendHeaders` 注入 `X-CodePilot-App-Token`（该 session 目前没有其他 `onBeforeSendHeaders` 监听；`<webview>`、导出窗口、缩略图窗口都用独立 partition，不经过这个监听）。
     - **规则 A（应用自身请求）**，必须同时满足全部 4 条条件：
       1. `details.webContentsId === mainWindow.webContents.id`；
       2. `details.frame != null && details.frame.routingId === mainWindow.webContents.mainFrame.routingId`（**仅限主 frame**）；
       3. 请求发起源（`details.frame.origin`）严格等于应用自身 origin `http://127.0.0.1:${serverPort}`；
       4. 目标 URL 的 origin 等于 `http://127.0.0.1:${serverPort}` 且 pathname 以 `/api/` 开头。
     - **规则 B（HTML 预览 iframe 及其相对子资源）**，必须同时满足：
       1. `details.webContentsId === mainWindow.webContents.id`（任意 frame，因为预览 iframe 是无 `allow-same-origin` 的 sandbox，发起源是 opaque origin）；
       2. 方法为 `GET` 或 `HEAD`；
       3. 目标 URL 的 origin 等于 `http://127.0.0.1:${serverPort}` 且 pathname 以 `/api/files/html-preview/` 开头。
       - 规则 B 不扩大现状：iframe 内脚本读不到请求头，响应不带 CORS 头，路由自身的 CSP（`connect-src 'none'` / `form-action 'none'`）不变。子 frame 发往其他任何 `/api/*` 的请求仍然不注头。
     - **HTML 缩略图截图窗口（`electron/main.ts:3121-3241`）**：它用独立 partition 顶层 `loadURL` 预览路由。在同一处 `captureSession.webRequest` 上增加 `onBeforeSendHeaders`，仅对 `isHtmlThumbnailRequestAllowed(details.url, requestScope)` 为真的请求注头，并与现有 `onBeforeRequest(null)` 一起在清理时卸载。
     - Electron Main 进程自身全部 10 处内部请求通过统一 helper 直接从 Main 内存附加 `X-CodePilot-App-Token`：`/api/health`（`main.ts:1216`）、`/api/app/activity`（`:427`）、`/api/bridge`（`:509`、`:3643`）、`/api/files/inspect`（`:566`，经 `buildScopedPathInspectionUrl`）、`/api/tasks/notify/*`（`:768`）、`/api/codex/dispose`（`:3803`）、`/api/codex/status`（`cli-maintenance.ts:293`）、`/api/cli-maintenance/lease`（`:544`）、`/api/claude-status/invalidate` 与 `/api/codex/status`（`:565`）。helper 只接受目标为 `127.0.0.1:${serverPort}` 的请求。
  4. **最小豁免白名单（仅限由外部子进程调用、无法经过 Electron 注头的 3 条端点，绝不向子进程发 Token）**：
     | 豁免路径 | 调用方 | 独立防线（在 `src/proxy.ts` 强制执行） |
     |---|---|---|
     | `/api/codex/proxy/v1/responses` | 外部 Codex app-server 子进程 | 强制 loopback `Host` + **严禁携带任何浏览器 `Origin` 或 `Sec-Fetch-Site` 头**（浏览器无论跨站还是同源 SVG 发 `fetch`/XHR/表单都会自动带 `Sec-Fetch-Site`，直接 `403`） |
     | `/api/codex/mcp/[server]` | 外部 Codex app-server 子进程 | 同上。**该路由没有 bearer 校验**：现有 `authorize` 只比对工作区路径与 session id 两个请求头，二者都不是秘密，不计入防线 |
     | `/api/tokendance/gateway/[...path]` | 外部 Claude CLI 子进程 | 同上（loopback `Host` + 拒绝任何带 `Origin`/`Sec-Fetch-Site` 的请求）；调用方自带上游凭据，路由只做转发 |
     - 这 3 条路由对本机非浏览器进程没有调用方认证，见「已知接受风险」。
     - **`/api/files/html-preview/*` 不豁免**：它的 scope 只是 baseDir 的 base64 或 `home`，免 Token 等于向任何不带 Token 的请求开放主目录与任意非根目录的文件读取。改由上面的规则 B 与缩略图窗口注头覆盖全部合法调用方。路由内再加一道 `Sec-Fetch-Dest` 检查：带该头且值为 `empty`（`fetch`/XHR）时返回 `403`，合法调用只会是 `iframe`、`document`（缩略图窗口）与子资源类型。
  5. **消除 Next Server 进程内 HTTP 自调用（无需为它们豁免或传 Token）**：
     - 全仓库盘点出的 3 处进程内自调用：
       - `src/lib/notification-mcp.ts:189,231,287,316`（`/api/tasks/schedule`、`/api/tasks/list`、`/api/tasks/:id`、`/api/workspace/hatch-buddy`）
       - `src/lib/builtin-tools/notification.ts:157,214,273,340`（同上）
       - `src/lib/codex/proxy/builtin-bridge.ts:1197,1247,1333`（同上）
     - 上述 3 处全部运行在 Next Server 同一进程内。重构为直接调用进程内 service 函数（抽离 `scheduleTask` / `listScheduledTasks` / `deleteScheduledTask` / `hatchBuddy` 供 API route 与上述 3 处共用），彻底消除无意义的 loopback HTTP 自调用。
  6. **全局 `src/proxy.ts` + 共享 `src/lib/local-request-guard.ts` + 开发绑定收紧**：
     - `src/proxy.ts`（Next.js 16 规范，`matcher: ['/api/:path*']`）：
       1. 所有 `/api/*` 强制 loopback `Host`（阻断 DNS Rebinding）；
       2. 命中最小豁免白名单 → 执行对应独立防线；
       3. 非豁免路径：若 `required === true`，必须校验 `X-CodePilot-App-Token`（缺失/错配/未加载一律 `403`）；同时对所有状态变更方法强制跨站校验（有 `Origin` 必同源，有 `Sec-Fetch-Site` 必 `same-origin`/`none`）。
     - `local-request-guard.ts` **收编现有 4 处同类校验**，不新增第 5 份实现：`src/lib/skills-marketplace-command.ts` 的 `validateMarketplaceMutationRequest`、`src/lib/notification-claim-policy.ts`、`src/app/api/workspace/quick-actions/route.ts`、`src/app/api/workspace/memory/route.ts`。原有导出保留为薄封装，既有单测不改语义。
     - 高危变更路由（`/api/plugins/mcp*`、`/api/cli-tools/custom`、`/api/settings/workspace`、`/api/skills/marketplace/*`）在 handler 入口同时调用 `validatePrivilegedLocalMutation(request)` 做纵深防御（含 `Content-Type: application/json` 校验，确保单测直接调用 handler 也有完整防护）。
     - `package.json` 的 `"dev"` 收紧为 `"next dev -H 127.0.0.1"`。

### 3.2 全部 5 条同源文件服务路由加固 + Electron 外链拦截（封堵 `#692` 文件与跳转侧）

- **涉及全部 5 条路由 + Electron `setWindowOpenHandler`（全部必改）**：
  1. 抽取 `src/lib/safe-file-response.ts`：
     - 统一返回 `X-Content-Type-Options: nosniff`；
     - 对主动内容扩展名（`.svg`, `.html`, `.htm`, `.xhtml`, `.xml`, `.js`, `.mjs`, `.jsx`）强制加 `Content-Security-Policy: default-src 'none'; sandbox` 与 `Content-Disposition: attachment; filename="<sanitized>"`。
  2. 逐条补齐 `assertRealPathInBase`（封死 symlink 逃逸）与上述响应头：
     - `src/app/api/uploads/route.ts`（已有 `assertRealPathInBase`，补响应头）
     - `src/app/api/files/raw/route.ts`（补 `assertRealPathInBase` + 响应头）
     - `src/app/api/files/serve/route.ts`（补 `assertRealPathInBase` + 响应头）
     - `src/app/api/media/serve/route.ts`（补 `assertRealPathInBase` + 响应头）
     - `src/app/api/files/html-preview/[...segments]/route.ts`（已有强 CSP 与 `assertRealPathInBase`；不豁免 Token，新增拒绝 `Sec-Fetch-Dest: empty`。不拒绝 `document`：Token 门禁已挡住系统浏览器顶层直开，而 HTML 缩略图截图窗口正是带 Token 的顶层加载）
  3. **必改 `electron/main.ts:1943-1949` `setWindowOpenHandler`**：
     - 凡是指向应用自身源（`127.0.0.1:<serverPort>` / `localhost:<serverPort>` / `[::1]:<serverPort>`）的 URL，一律 `{ action: 'deny' }`，**严禁**调用 `openExternalInSystemBrowser`。同步复核 `will-navigate`（`classifyNavigation`）无绕过口。

### 3.3 `/api/cli-tools/custom` 与 `/api/settings/workspace` 路径与执行收口（`#669`）

- 两条路由在全局 `proxy.ts` Token 门禁基础上，handler 内额外做：
  1. `POST /api/cli-tools/custom`（`src/app/api/cli-tools/custom/route.ts`）：校验 `fs.realpath` 指向普通文件（`stat.isFile()`）；仅当 `realpath` 位于受信任二进制安装目录前缀（绝对 `PATH` 目录、`/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin`、`~/.cargo/bin`、`~/.volta/bin`、`%APPDATA%\npm` 等）时才执行 `execFileAsync(realBinPath, ['--version'], { shell: false })`，其余路径仅保存不自动执行。
  2. `PUT /api/settings/workspace`（`src/app/api/settings/workspace/route.ts`）：拒绝文件系统根目录（`isRootPath`）与敏感系统/凭据目录（`/etc`、`/usr`、`/bin`、`/sbin`、`/System`、`/Library`、`C:\Windows`、`C:\Program Files`、`~/.ssh`、`~/.gnupg`、`~/.aws`、`~/.claude` 等）；写入每个模板文件前执行 `assertRealPathInBase(filePath, resolvedWorkspace)`。

### 3.4 Native Runtime 权限检查器重设计与全量工具工作区边界（彻底封堵 `#694`）

- **Bash 严格单命令白名单（覆盖 `normal` 与 `explore`）**：
  - 彻底删除 `NORMAL_RULES` 与 `EXPLORE_RULES` 中所有宽泛 glob 放行（`npm *`、`npx *`、`node *`、`git *`、`git status*`、`git diff*`、`git log*`、`git show*`、`cat *`、`head *`、`tail *`、`wc *`、`echo *`、`which *` 等全部移除）。
  - 改为严格白名单词法解析器 `isStrictlySafeReadOnlyCommand(command, workingDirectory)`：
    - 字符白名单仅允许 `[A-Za-z0-9._/\- ]`（天然排除一切引号、分号、管道、`&`、`|`、`$()`、反引号、重定向、换行、PowerShell `` ` ``、cmd `^`、通配符、`~`、`%...%`）；
    - 命令白名单仅允许不读取仓库可执行配置的极窄只读命令（无参 `pwd`、无参或仅含工作区内相对安全路径的 `ls`，禁止 `..` 与绝对路径）；
    - 未命中者：`normal` 模式一律 `ask`，`explore` 模式一律 `deny`。`isDangerousCommand` 保留作为 `trust` 模式护栏。
- **全量 5 个文件/搜索工具统一接入 `realpath` 工作区边界（缺 `workingDirectory` 一律 `ask`）**：
  - **检查必须放在 `wrapWithPermissions` 里、`PERMISSION_SAFE_TOOLS` 短路之前**。现状是 `Read`/`Glob`/`Grep` 属于 `PERMISSION_SAFE_TOOLS`，`src/lib/agent-tools.ts:232` 直接放行，根本不进 `checkPermission`；只改 `checkPermission` 对这三个工具无效。新增硬检查 `checkWorkspaceBoundary(toolName, input, { workingDirectory, mode })`，对 `Read`、`Write`、`Edit`、`Grep`（`input.path`）、`Glob`（`input.path`）先于短路与规则引擎执行。
  - `permissionContext` 增加 `workingDirectory` 字段，由调用方显式传入。**不得使用 `assembleTools` 里的 `options.workingDirectory || process.cwd()` 兜底值**（`agent-tools.ts:117`）作为边界：调用方没传就算缺失。
  - **Fail-closed**：`workingDirectory` 缺失或非合法目录时，上述 5 个工具在 `normal`/`explore` 下**不得自动 `allow`**，一律 `ask`（`explore` 下写工具仍 `deny`）。
  - 任何经 `realpath` 解析后逃出 `workingDirectory`（含绝对路径、`../`、symlink 逃逸）的访问一律 `ask`（`explore` 下写工具仍 `deny`）。
  - **没有审批通道的路径**：`plan` 模式（`agent-tools.ts:142-155`）与子代理只读兜底返回的是未包装工具。这两条路径也要给 `Read`/`Glob`/`Grep` 套上同一硬检查；有 `permissionContext` 时越界走 `ask`，没有时越界直接拒绝并返回错误文本。`trust` / `bypassPermissions` 行为不变。
- **工作区内敏感/可执行/提示词注入配置文件写入一律 `ask`**：
  - 对 `Write` / `Edit` 命中以下标准化相对路径强制 `ask`。**匹配大小写不敏感**（macOS 与 Windows 默认文件系统上 `.GIT/config` 与 `.git/config` 是同一个文件），并先做 `realpath` 再匹配：
    - **任意层级** `**/.git/**`、作为文件存在的 `**/.git`（worktree / submodule 指针）、`.gitmodules`
    - `.mcp.json`、`.claude/**`（防注入恶意 MCP 命令或 hooks）
    - `CLAUDE.md`、`AGENTS.md`（任意层级，防持久化提示词注入）
    - `.github/workflows/**`、`.envrc`
    - `package.json`、`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`
    - `.vscode/**`、`.husky/**`、`.npmrc`、`.yarnrc*`、`Makefile`、`*.env`、`*.env.*`、`.env*`
- **「本会话允许」不得覆盖硬检查**：
  - 现状：`src/lib/agent-tools.ts:334` 把会话授权存成 `{ toolName, pattern: '*' }`，规则引擎是最后匹配者胜。用户批准过一次 `Write` 或 `Bash` 后，该工具的所有调用都自动放行，会让上面三组检查全部失效。
  - 改为：工作区边界、敏感写入清单、`isDangerousCommand` 三类硬检查的结果优先于会话规则与用户规则，命中即 `ask`（或 `explore` 下 `deny`），且这类请求的审批界面不提供「本会话允许」。会话授权只对未命中硬检查的调用生效。
  - `explore` 模式下会话规则不得把 `deny` 改写成 `allow`。

### 3.5 双 Runtime 子代理审批 fail-closed 核查与加固（`#687` 第 3 条）

1. **Claude managed 子代理（`src/lib/claude-subagent-mcp.ts`）**：
   - 动手前先做最小 SDK 实测：确认当前 `@anthropic-ai/claude-agent-sdk` 在 `query({ prompt: string, options: { canUseTool } })` vs `AsyncIterable` prompt 下 `canUseTool` 是否真正触发；若 `string` prompt 跳过 `canUseTool`，改为单消息 `AsyncIterable` prompt。
   - 在 `buildClaudeSubagentToolOptions` / `runClaudeSubagent` 增加 fail-closed 硬门禁：除非 `permissionMode === 'plan'` 或 `allowDangerouslySkipPermissions === true`，否则缺少 `canUseTool` 或 `permissionAttribution` 时直接拒绝启动子进程。
2. **Native Runtime 子代理（`src/lib/tools/agent.ts:347-386`）**：
   - 核查并收紧 `permissionContext` 为空分支：当前当 `!ctx.bypassPermissions` 且 `permissionContext` 为空（如 `parentSessionId`/`emitSSE`/`permissionMode` 任意一项漏传）时，第 380-385 行会静默退回 `PERMISSION_SAFE_TOOLS` 并继续跑子代理。改为：在非 `bypassPermissions` 且非显式只读调用场景下，缺少 `permissionContext` 直接 fail-closed 返回错误拒绝启动。显式只读调用拿到的 `Read`/`Glob`/`Grep` 是未包装工具，必须按 `3.4`「没有审批通道的路径」套上工作区边界硬检查，越界直接拒绝。

---

## 4. Phase 2：根因明确的高价值 Bug 修复

### 4.1 `#691` 中文 Windows 用户名下误报找不到 Claude Code CLI
- **位置**：`src/lib/platform.ts:219,338,514`、`electron/main.ts:1045,2549,2603`、`electron/terminal-manager.ts:157`、`src/lib/cli-tools-detect.ts:23,84`。
- **方案**：用纯 Node Windows PATH 扫描（`findExecutablesInPathWindows`）替代 `where.exe` UTF-8 解码；**安全红线**：① 严格跳过空项与相对路径（只接受 `path.isAbsolute(dir)`），防 CWD 劫持；② 执行 `.cmd`/`.bat` 探版本时参数数组固定为常量 `['--version']`，绝不拼外部输入（防 BatBadBut）。同时加入 `%LOCALAPPDATA%\Volta\bin` / `%USERPROFILE%\.volta\bin` 固定候选。

### 4.2 `#689`（及 `#641`）Claude Pro / Max 订阅登录走 `env` 服务商无法新建会话
- **位置**：`src/lib/runtime/route-validation.ts:103-110,147-152`、`src/lib/provider-resolver.ts:1147-1151`。
- **方案**：保持 `env` + `codepilot_runtime` 严格 `hasCredentials` 校验不变；对 `env` + `claude_code` 且 `findClaudeBinary()` 存在时直接放行路线保存（方案 A，绝不读 Keychain、不弹系统授权框；未登录则由官方 CLI 在发消息时返回 `Not logged in` 走现有引导）。

### 4.3 `#648` 飞书桥接 + AWS Bedrock / Vertex 误报协议不匹配
- **位置**：`src/lib/bridge/conversation-engine.ts:229-238`。
- **方案**：将协议白名单补全为 `['anthropic', 'openai-compatible', 'openrouter', 'bedrock', 'vertex']`。

### 4.4 `#670`（及 `#652`）SDK 异常回合误显示 `Error: success`
- **位置**：`src/lib/claude-client.ts:2814-2858`、`src/lib/chat-collect-stream-response.ts:416-426`。
- **方案**：新增 `extractSdkResultErrors(resultMsg)`，在 `is_error === true` 且 `errors[]` 为空时读取 `resultMsg.result`；展示错误文案时永不回退字面量 `'success'`。

### 4.5 `#665` 打断生成时排队消息被静默丢弃
- **位置**：`src/components/chat/ChatView.tsx:1205-1206`。
- **方案**：`stopStreaming` 遇到非空 `messageQueue` 时，不再直接 `setMessageQueue([])` 蒸发内容，改为将排队文案（及附件引用）回填回输入框草稿。

### 4.6 `#640` `env` 路线 GLM-5.x 模型不显示 Effort 选择器
- **位置**：`src/components/chat/MessageInput.tsx`、`src/lib/provider-catalog.ts`、`src/app/api/providers/models/route.ts`。
- **方案**：严禁给所有 `env` 模型盲目默认 `supportsEffort: true`；仅核对已验证支持 effort 的 GLM-5.x 能力声明与 `claude_code` runtime 推导路径并补齐。

### 4.7 `#623` `1 other Claude CLI installation(s) detected` 误报
- **位置**：`src/lib/platform.ts:177-210`。
- **方案**：除 `seenReal` 和 Windows `winDirKey` 外，增加同一 npm 包根（`.../node_modules/@anthropic-ai/claude-code`）与 inode（`dev:ino`）去重。

---

## 5. 实施顺序与验证闭环

1. **阶段 A（P0 安全基座）**：
   - `3.1` 第 0 步：在 standalone 产物上实测 `globalThis` 在 `instrumentation.ts` / `proxy.ts` / route handler 之间是否共享，结论写入 `docs/external-facts.md`；不共享则先改 3.1 方案。
   - `3.1`（`local-api-token.ts` `globalThis` + 一次性 `0600` 文件 + 保留 `CODEPILOT_REQUIRE_API_TOKEN` + `electron/main.ts` 规则 A/B 注头与缩略图窗口注头 + Main 10 处内部请求附 Token + 重构 3 处进程内自调用为直接函数调用 + `local-request-guard.ts` 收编现有校验 + `src/proxy.ts` 全局默认拦截与 3 条最小白名单 + `dev -H 127.0.0.1`）
   - `3.2`（`safe-file-response.ts` 覆盖 5 条文件路由 + `assertRealPathInBase` + `html-preview` 拒绝 `Sec-Fetch-Dest: empty` + `electron/main.ts` `setWindowOpenHandler` 阻断本机同源外链）
   - `3.3`（`/api/cli-tools/custom` 与 `/api/settings/workspace`）
   - `3.4`（`permission-checker.ts` 严格白名单 + `wrapWithPermissions` 内先于 `PERMISSION_SAFE_TOOLS` 短路的 5 工具 `realpath` 工作区边界 + 缺 `workingDirectory` 强制 `ask` + 完整敏感写入清单 + 硬检查优先于「本会话允许」）
   - `3.5`（Claude 与 Native 双 Runtime 子代理审批 fail-closed 核查与加固）
2. **阶段 B（确定性 Bug 清零）**：
   - `4.1`（`#691`）→ `4.2`（`#689`）→ `4.3`（`#648`）→ `4.4`（`#670`）→ `4.5`（`#665`）→ `4.6`（`#640`）→ `4.7`（`#623`）。
3. **阶段 C（全量验证、护栏回写与发版准备）**：
   - 全量 `npm run test` + 针对性 `test:smoke` + packaged/dev 实机验证（standalone 产物无 Token 请求返回 `403`、Electron `webRequest` 规则 A/B 注头与子 iframe 发往其他 `/api/*` 不注头、HTML 预览与 HTML 缩略图截图、「在访达中显示 / 打开文件」、SVG `<img>` 渲染、打断队列回填、子代理审批触发）。
   - 将新增安全不变量回写进 `docs/guardrails/PermissionBoundary.md` 与 `docs/guardrails/ElectronMain.md`。
   - 核验并关闭第 2 节 6 条历史已修 issue；仅在用户明确指示后按 `docs/rules/release.md` 发版 `v0.70.1`。

---

## 6. 实机打包冒烟运行日志（2026-12-03 / macOS arm64）

- **复用脚本**：`scripts/smoke-packaged-security.mjs`（与 `scripts/verify-packaged-server.mjs`、`scripts/verify-electron-main-health.mjs` 配套，隔离 `userData` + `CLAUDE_GUI_DATA_DIR` 运行）。
- **构建产物**：`node scripts/clean-electron-build.mjs && CODEX_DISABLED=1 npx next build && node scripts/build-electron.mjs && CODEPILOT_ALLOW_ADHOC_SIGNING=1 CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --dir --arm64 --config electron-builder.yml`（`--deep --strict` 签名校验通过，冒烟后已清理 `release/` 并执行 `npm rebuild zlib-sync better-sqlite3` 恢复本地 Node ABI）。
- **官方健康与卫生门禁输出**：

```text
Packaged source-map hygiene OK (Resources + app.asar: 0 maps)
Packaged Main→utilityProcess→SQLite health OK platform=darwin arch=arm64 ABI=150
```

- **打包安全与 UI 冒烟原始日志（S1–S5，加固断言复跑）**：

```text
[smoke] Mock Anthropic SSE server listening on http://127.0.0.1:61988
[smoke] Packaged Electron window ready at http://127.0.0.1:47823
[PASS S1] External unauthenticated /api/* & browser-origin exempt route all blocked (403)
[PASS S2] All 14 packaged main-window pages passed with 0 HTTP 403s (244 authenticated API calls)
[PASS S3] Strict preview HTTP 200 + DOM "HTML PREVIEW OK" + script blocked; interactive HTTP 200 + API blocked ({"/api/settings/app":"blocked:TypeError","/api/health":"blocked:TypeError"}); thumbnail 1280x720 PNG (12595 bytes, pixel@40,40=rgb(18,185,129))
[PASS S4] SVG /api/files/raw headers hardened + <img> 64x64 (script not executed) + shell.openExternal spy confirmed external routed & self-origin blocked (0 calls)
[smoke] Dismissed SetupCenter overlay
[smoke] Chat session 40de59f0ca2263b94e217690b0b5fb6e composer enabled
[smoke] Sent first message, waiting for streaming text...
[smoke] Streaming text visible; queueing second message...
[smoke] Queued message pill visible; clicking Stop...
[PASS S5-A] Stop cleared queue, restored queued message into composer textarea, and did NOT auto-send
[smoke] Sent control prompt; waiting for PermissionPrompt with Allow-for-Session...
[PASS S5-B1] Control Bash approval prompt rendered real "本次会话允许" button (count=1) & settled on Deny
[smoke] Sent subagent prompt (without "package.json"); waiting for parent Agent approval...
[smoke] Approved parent Agent launch once; waiting for child subagent Write approval...
[PASS S5-B2] Parent Agent approved once -> child subagent request confirmed (count=1), PermissionPrompt attributed ("权限请求来自 Sub Agent：General", tool=Write, target=package.json, Allow-for-Session=0), Deny blocked write & settled cleanly

=== ALL PACKAGED ELECTRON SMOKE CHECKS PASSED ===
```
