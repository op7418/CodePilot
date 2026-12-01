# Harness 边界收口：助理运行时、额度、服务商边界、扩展管理

> 创建时间：2026-12-01
> 状态：✅ 全部 5 阶段已完成（2026-12-01）
> 执行者：Gemini；每个阶段完成后回写本文件的状态表和"验证记录"
> 后续：本计划全部完成后再立项接入 Antigravity Runtime，本计划不接任何新 Runtime

## 背景

Google 在 Antigravity 附加条款第 6 条里把"第三方 UI 包装官方 harness"和"把订阅凭据拿到官方运行时之外用"划成了允许和禁止两类（原文摘要见 [external-facts.md](../../external-facts.md) 的 Antigravity 小节）。CodePilot 现有几处做法落在灰区或禁区附近，接新 Runtime 前先收口。

用户已定的事（2026-12-01）：

1. 助理（对话、onboarding、check-in、心跳）只在 CodePilot 自研运行时（`codepilot_runtime`）里跑，不调用 Claude Code 或 Codex。
2. 助理在自研运行时下没有可用服务商时，心跳显示"已暂停，需要配置"，不回退到别的运行时。
3. 自研运行时里用什么凭据不额外设限：套餐 Token、ChatGPT 登录、Grok 登录都可以用于助理和心跳。已有的 `interactive_only` 预设限制（百炼等）保持现状。
4. 定时任务和 IM 桥接不改，继续跟随各自会话的运行时。定时任务在其他客户端上本来就是自动化用法。
5. Claude Code 下已有的第三方模型接入保留不动，但不再新增。

## 用户会看到什么

- 助理对话和心跳固定走 CodePilot 运行时；设置页写明助理实际用的是哪个服务商和模型。
- 心跳因为没有可用服务商或被服务商自身限制停掉时，设置页显示具体原因和"去配置"入口，不再笼统显示"受阻"。
- 服务商页分成"Harness 账号"和"API 服务商"两块，一眼能看出哪些是登录态、哪些是自己填的 Key。
- 用量页能按运行时拆开看，订阅账号的折算费用不再混进"总费用"。
- 扩展页（Skill / MCP / CLI）每一项都能看到它在三个运行时里是否生效，能关、能删，关不了删不了的写明原因。

## 明确不做

- 不接 Antigravity 或任何新 Runtime。
- 不删除 Claude Code 下现有的第三方服务商预设，不改它们的行为。
- 不做 Program C 的 Capability Package / Broker（见 [harness-home-context-capability-routing.md](harness-home-context-capability-routing.md)，该计划未获实施授权）；阶段 4 只做管理和可见性。
- 不新增任何额度监控。
- 不改定时任务（`scheduled_task`）和 IM 桥接（`bridge`）的运行时与凭据规则。
- 不按凭据类别（套餐、登录账号）新增任何限制，不给 ChatGPT 登录、Grok 登录加风险标签。
- 不迁移、不改写用户已有的助理会话，不动用户的助理目录文件。

## 状态

| 阶段 | 内容 | 状态 |
|------|------|------|
| 0 | 基线核实 | ✅ 已完成 |
| 1 | 助理固定自研运行时 + 心跳状态说清原因 | ✅ 已完成 |
| 2 | 额度监控规则 | ✅ 已完成 |
| 3 | 服务商边界与用量统计 | ✅ 已完成 |
| 4 | 扩展管理与影响可见性 | ✅ 已完成 |

## 执行约定

- 开工前读 `AGENTS.md`。每个阶段动手前读下面列出的 guardrail，改完把新增的不变量写回对应 guardrail。
- 一个阶段一个或多个 commit，conventional commits，不 push、不打 tag、不合并。
- 单测一律带 `CODEX_DISABLED=1`；迭代时先跑目标文件，阶段结束跑一次 `npm run test`。
- 文案同时改 `src/i18n/en.ts` 和 `zh.ts`。
- UI 改动要实际打开看，截图放 `docs/exec-plans/active/screenshots/`，在"验证记录"里引用。
- 本文件里标"已核实"的是写计划时读过代码的事实，标"待核实"的必须在阶段 0 自己确认，不要当成结论直接用。
- 遇到下列情况停下来问用户，不要自己决定：需要改 DB schema 里已有列的含义；需要移动或删除用户文件；发现某个开关在某个运行时无法真正生效；实现时发现必须改动"明确不做"里的任何一项。

---

## 阶段 0：基线核实

只读代码和跑现有应用，不改产品代码。产出写进本文件末尾的"验证记录"。

- [x] 复现用户反馈"扩展页不能开关也不能删除"。已核实的代码事实与反馈不完全一致：MCP 卡片上有持久开关，删除在详情弹窗里；Skill 只有详情弹窗里的删除，且仅 `editable` 的行有；CLI 只有自定义工具能删。逐个 tab 截图，记录实际哪里点不到、哪里点了没效果。
- [x] 列出 `resolveAutomaticSessionRoute` 全部调用方实际得到的运行时。已核实的调用方：心跳（`agent-task-runner.ts`）、桥接（`bridge/channel-router.ts`）、助理 check-in（`api/workspace/session`）、助理 onboarding（`api/workspace/wizard`）、Claude 会话导入。
- [x] 确认自研运行时能不能解析到 `env` 服务商（Claude Code 的登录态或环境变量）。如果能，助理固定到自研运行时后就可能在官方客户端之外使用 Claude Code 的登录凭据，这正是要避免的情况，阶段 1 第 1 项必须把它排除。
- [x] 确认 Claude Code 订阅会话的 `token_usage` 里是否带 `cost_usd`，以及它是否被 `getTokenUsageStats` 计入总费用。（已核实）
- [x] 确认用户 MCP 在 Codex 运行时下当前是否注入。tech-debt #31 记的是"暂缓"，`src/lib/codex/mcp-config.ts` 里有映射和 `UnsupportedMcpServer`，以代码为准。

---

## 阶段 1：助理固定自研运行时 + 心跳状态说清原因

先读：`docs/guardrails/AssistantWorkspace.md`、`Runtime.md`、`ComposerModelSelection.md`、`Memory.md`、`DatabaseSchema.md`。

### 现状（已核实）

- `src/lib/runtime/automatic-session-route.ts` 用 `getActiveChatRuntime()` 决定运行时，所以助理 onboarding、check-in、心跳都跟随全局运行时，全局选了 Claude Code 或 Codex 时助理就在那上面跑。
- `resolveBuddySessionId`（`agent-task-runner.ts`）会复用助理目录下最近一条 `source='user'` 且已绑定的会话，不看它绑的是哪个运行时。
- `src/lib/provider-call-policy.ts` 已有场景门禁：3 个预设标了 `usagePolicy: 'interactive_only'`，心跳场景用它们会抛 `INTERACTIVE_ONLY_SCENE_BLOCKED`。这套门禁保持现状，不扩大也不缩小。
- 心跳设置页的状态来自 `WorkspaceStatusCards.tsx`，除成功、静默、空清单以外的结果统一显示成 `assistant.heartbeatBlocked`，不区分原因。

### 要做的

1. **助理会话固定运行时。** `user_onboarding`、`user_checkin`、`assistant_heartbeat` 三个场景创建会话时运行时固定为 `codepilot_runtime`，不读全局运行时。服务商和模型要在该运行时下可执行，解析不出来就抛带类型的错误，不要退到别的运行时。Claude Code 的登录态（`env`）和 Codex 账号不算自研运行时的可用服务商；套餐 Token、ChatGPT 登录、Grok 登录、API Key 都算。
2. **不复用非自研运行时的旧会话。** 心跳找 buddy 会话、check-in 复用最近会话时，只认 `runtime_pin === 'codepilot_runtime'` 的。旧会话保持原样、仍可打开阅读，新建一条自研运行时会话接续。记忆是运行时中立的，不需要迁移。
3. **心跳停下来时说清原因。** 两种情况要和普通失败区分开：
   - 自研运行时下没有可用的服务商或模型（典型情况：用户只登录了 Claude Code 或 Codex）。
   - 服务商预设是 `interactive_only`，被现有门禁拦下。
   - 两种情况都在创建会话和发请求之前收口，与 AssistantWorkspace 不变量 11 同级：0 次服务商调用、0 条系统通知。
4. **运行记录要能区分原因。** 上面两种情况用独立状态收口（建议 `skipped_no_provider` 和 `skipped_provider_policy`），不记成 `failed`，不累加 `consecutive_errors`。加状态前检查 `task_run_logs` 是否有 CHECK 约束，需要迁移就按 `DatabaseSchema.md` 只增不改。
5. **不重复打扰。** 升级后心跳因为换运行时而停下，只在设置页显示，不发系统通知。tech-debt #103（每次启动弹一条心跳通知）还没修，本阶段不能让它变多；顺手能修就修，修不了在验证记录里写明。
6. **定时任务和桥接不动。** `scheduled_task`、`bridge` 两个场景继续走 `getActiveChatRuntime()` 或会话自己的绑定。改 `resolveAutomaticSessionRoute` 时加测试钉住这两个场景的行为没变。

### 交互

设置 > 助理页：

```text
助理运行环境
  运行时      CodePilot                      （固定，不可改，旁边一句说明原因）
  服务商/模型  DeepSeek · deepseek-v4-flash    [更换]

心跳
  [开关]  间隔 [6 小时 ▾]
  状态：已暂停，需要配置服务商
        助理只使用 CodePilot 运行时，目前没有它能用的服务商。
        Claude Code 和 Codex 的登录账号不会用于助理。
        [去配置服务商]
```

- "运行时"一行是只读事实，不做成下拉。说明文案一句话：助理会在后台自动运行，为避免占用和影响你的 Claude Code、Codex 账号，固定用 CodePilot 自己的运行时。
- "服务商/模型"显示会话行里真实绑定的值；还没有会话时显示将要使用的解析结果，解析失败显示"未配置"。
- "更换"只列自研运行时可执行的模型，不按凭据类别过滤。选中 `interactive_only` 预设的模型时，心跳区域显示"这个服务商只允许在你操作时使用，不能用于定时检查"和"选择其他模型"。
- 心跳状态文案至少区分五种：正常排程、清单为空、没有可用服务商、服务商不允许后台使用、其他错误。现在的 `heartbeatBlocked` 一句话拆开。
- 用户开关仍然表示"我想开"（desired），不因门禁自动关掉；状态行表示实际情况。这是 AssistantWorkspace 不变量 9、14 的既有约定。
- "立即检查"按钮在暂停状态下禁用，悬停说明原因。

助理对话入口：全局运行时是 Claude Code 或 Codex 时，进入助理对话后输入框的运行时标识显示 CodePilot，模型选择器不出现其他运行时的条目。

### 验收

- 全局运行时分别设为三种，新建助理会话和心跳会话的 `runtime_pin` 都是 `codepilot_runtime`。
- 助理目录下已有一条 Claude Code 绑定的会话时，心跳不写入它，新建自研运行时会话；旧会话内容和绑定不变。
- 只有 Claude Code 登录或 Codex 账号、没有任何自研运行时可用服务商时：心跳运行记录是 `skipped_no_provider`，服务商调用观察点 0 命中，无系统通知，助理对话入口提示去配置。
- 服务商是 `interactive_only` 预设时：心跳运行记录是 `skipped_provider_policy`；同一服务商的助理对话仍可发消息。
- 服务商是套餐 Token、ChatGPT 登录、Grok 登录、按量 API Key 时心跳都正常跑。上面几种路径在同一套测试里断言，结果必须不同。
- 全局运行时设为 Claude Code 时，新建的定时任务会话和桥接会话仍绑定 Claude Code。
- 设置页五种心跳状态各有截图。

---

## 阶段 2：额度监控规则

先读：`docs/guardrails/Runtime.md`、`i18n.md`。

### 现状（已核实）

- 主动读取额度的只有 Codex：`readCodexRateLimits` 调 app-server 的 `account/rateLimits/read`，由 `ProviderManager.tsx` 在服务商页加载时取一次，渲染在 `CodexQuotaWidget`。
- Claude Code 没有主动读取，`RateLimitBanner` 只消费 SDK 在对话流里推送的限流事件。
- `RateLimitBanner.tsx` 的倒计时里有写死的中文（"天"、"小时"、"分钟"），英文界面会显示中文。

### 要做的

1. 在 `Runtime.md` 加一节"额度与限流展示"，写三条规则：
   - 只展示 harness 通过官方接口给出的数据：对话流里的事件，或 harness 自己的账号接口。
   - 不读取 CLI 的凭据文件，不用 CLI 的 token 请求任何 HTTP 接口，不解析 CLI 的本地状态文件来推算额度。
   - 主动读取只发生在用户打开对应页面或点刷新时，不做后台定时轮询。
2. 核对 Codex 额度读取确实没有定时器；有就去掉。加一条测试钉住"无轮询"。
3. 修 `RateLimitBanner` 的写死中文，走 i18n。
4. 在 `docs/insights/new-runtime-playbook.md` 的接入步骤里加一条：新 Runtime 的额度展示默认不做，除非满足上面第一条。

### 交互

- Codex 额度卡保持现状，标题下加一行小字说明数据来源和读取时间，例如"来自 Codex，刚刚读取"，旁边一个刷新按钮。
- Claude Code 账号卡不加额度区块。
- 没有数据时不渲染占位条或 0%，现状已是这样，保持。

### 验收

- 搜索全仓库确认没有读取 `~/.claude`、`~/.codex` 凭据文件用于额度的代码路径，结论写进验证记录。
- 英文界面下限流横幅无中文。

---

## 阶段 3：服务商边界与用量统计

先读：`docs/guardrails/ProviderManagement.md`、`ModelDiscovery.md`、`Runtime.md`、`docs/design.md`、`docs/insights/models-provider-experience.md`。

### 现状（已核实）

- `ProviderManagement.md` §2.2 规定已连接服务按五类分组：授权登录、官方 API、Code Plan、第三方接入、图片服务商。Claude Code 的 env 账号和 Codex 账号混在其中。
- 用量页（`UsageStatsSection.tsx` + `getTokenUsageStats`）的"每日 Token 用量"图例标的是模型，实际分组键是会话的 `provider_name`，为空才用 `model`；没有运行时维度。
- `normalizeTurnUsage` 对三个运行时都把上报的费用记为 `costSource: 'provider_reported'`，不区分是真实扣费还是订阅折算。

### 要做的

1. **冻结 Claude Code 下的第三方接入。** 写一条测试，快照"当前在 `claude_code` 运行时下可执行的预设 key 列表"。之后新增预设如果进了这个列表，测试失败，失败信息指向本决定。现有预设一个不动。在 `ProviderManagement.md` 决策日志记录：新增第三方模型只进 CodePilot 运行时。
2. **服务商页两层分组。** 顶层分成两块，原五类保留为第二块内的子分组：
   - Harness 账号：Claude Code、Codex。只展示登录状态、CLI 版本、（仅 Codex）额度。没有 API Key 输入框。
   - API 服务商：其余全部。
   - 改 `ProviderManagement.md` §2.2、§2.3 使其与新结构一致。分组判定继续走共享 identity resolver，不新写匹配逻辑。
3. **添加服务对话框**里，新增的预设不再出现"可用于 Claude Code"之类的表述；已有预设的运行时可用性标注保持真实。
4. **用量统计。**
   - 每条用量按运行时和凭据类别归类。订阅或登录类凭据上报的费用不计入"总费用"，单独显示为"按 API 价折算"，或在阶段 0 证实它不可靠时不显示。
   - 每日图表的分组键和图例一致：要么改成真的按模型，要么图例改叫"服务商"。加一个按运行时筛选。
   - 历史数据没有凭据类别的，归入"未知"，不猜。
   - 用户说过用量统计"有些问题"但没给具体现象，实施前先向用户要一两个例子，不要只修上面推断出的这几条。

### 交互

服务商页：

```text
Harness 账号                       使用各家官方客户端和你的登录状态
  Claude Code   已登录 · v2.x                    [管理]
  Codex         已登录 · Plus · v0.153           [管理]
                额度  5 小时 12% · 7 天 40%  （来自 Codex，刚刚读取）[刷新]

API 服务商                         用于 CodePilot 运行时的 Key 和登录          [+ 添加]
  授权登录
  官方 API
  Code Plan
  第三方接入
  图片服务商
```

- 两块各有一句副标题，说明区别，不超过一行。
- ChatGPT 登录、Grok 登录属于官方允许在第三方客户端使用的登录方式，放在 API 服务商块内的"授权登录"子分组，不加额外标签。第二块的副标题相应写成"用于 CodePilot 运行时的 Key 和登录"。
- Harness 账号卡上的"管理"进入现有的登录、登出、CLI 更新界面，不新做。

用量页：

```text
[7D] [30D] [90D] [365D]      运行时 [全部 ▾]

总 Token        实际费用          折算费用            缓存命中
1.2M            $3.40             $18.20              62%
                按量计费的服务商    订阅账号，按 API 价折算
```

- "折算费用"卡片只在有数据时出现。
- 费用覆盖不全时沿用现有的"部分轮次没有上报这项数据"。

### 验收

- 冻结测试：临时加一个 Claude Code 可执行的假预设，测试失败；去掉后通过。
- 同一段时间内，纯按量会话和纯订阅会话得到不同的"实际费用"和"折算费用"，测试断言差异。
- 服务商页两块在已登录和未登录状态下各有截图；重命名一个服务商后分组不变。

---

## 阶段 4：扩展管理与影响可见性

先读：`docs/guardrails/MCP.md`（当前是 stub，本阶段要把它填实）、`HarnessHome.md`、`PermissionBoundary.md`、`docs/design.md`、`docs/insights/harness-capability-contract.md`。

### 现状（已核实）

- 页面是 `src/app/plugins/page.tsx`，三个 tab：Skills、MCP、CLI。
- MCP 配置读的是 Claude 的文件：`~/.claude.json`、`~/.claude/settings.json`、项目 `.mcp.json`（`src/lib/mcp-loader.ts`）。开关写进 `mcpServerOverrides`。运行状态要有活动会话才查得到。
- Skill 来自 `~/.claude/skills`、`~/.agents/skills`、项目 `.claude/skills` 和插件目录（`src/app/api/skills/route.ts`）。没有任何启用/停用机制。Claude Agent SDK 只从文件系统加载 Skill，没有程序化注册接口（见 external-facts）。
- CLI 工具只有自定义项有删除接口；目录里装的工具没有卸载入口。
- `src/lib/claude-latency.ts` 已经在记录 Claude 运行时每轮的首 token 时间和耗时；`src/lib/harness/auto-invoke-accounting.ts`、`context-accounting.ts` 已有按 Skill/MCP/工具分类的调用统计和上下文占用结构。
- 原生运行时的 MCP 连接由 `mcp-connection-manager.ts` 管理，目前不记录连接耗时。

### 要做的

1. **注入矩阵。** 给每个 Skill、MCP、CLI 工具算出它在三个运行时下的状态：`注入` / `不注入` / `无法确定`，并带一句原因。必须从各运行时实际使用的加载函数推导，不允许另写一张手工对照表（`capability-matrix.ts` 是同类先例）。加测试：改一个 MCP 的开关，矩阵对应格子变化。
2. **统一的行操作。** 三个 tab 的每一项都有同一组操作位：启用开关、删除或卸载、查看详情。做不到的操作显示为禁用并写明原因，不隐藏。
   - MCP：开关和删除已有，把删除从详情弹窗提到卡片的更多菜单里，详情里保留。
   - Skill：删除已有，同样提到卡片上。启用开关要先做 POC，证明停用后三个运行时各自是否真的不再加载。某个运行时做不到，就在该运行时的矩阵格子里写"此运行时不受开关控制"；三个都做不到就不提供开关，并停下来告诉用户。不允许用移动或改名用户文件的方式实现停用。
   - CLI：自定义项可删；目录安装的工具提供"从 CodePilot 移除"（只是不再向 Agent 介绍它），不替用户执行卸载命令，文案说清楚程序本身还在。
3. **影响数据，只显示测得到的。**
   - 原生运行时：给 MCP 连接加耗时测量，记录最近一次连接耗时和工具数。
   - 每个 MCP 的工具定义、每个 Skill 的描述占多少上下文：用现有的估算器，界面上标"估算"。
   - Claude Code 和 Codex 内部加载 MCP 的耗时：先查 SDK 和 app-server 是否上报；不上报就显示"此运行时不提供"，不显示 0，不拿整轮首 token 时间冒充。
   - 最近 N 轮里被实际调用的次数：复用 `auto-invoke-accounting`。
4. **会话内可见。** 对话界面现有的上下文占用入口里加一段"本轮挂载"，列出这一轮实际注入的 MCP 和 Skill 及各自的估算占用。数据取自该轮真实的装配结果。
5. 把 MCP guardrail 从 stub 写成正式契约，覆盖：配置来源、开关语义、矩阵推导规则、哪些数字是实测哪些是估算。

### 交互

扩展页卡片（三个 tab 同一结构）：

```text
[开关]  github                         stdio          [⋯]
        npx -y @modelcontextprotocol/server-github
        Claude Code ●   CodePilot ●   Codex ○
        26 个工具 · 约 4.1k tokens（估算）· 连接 820 ms
```

- 第三行是三个运行时的小圆点：实心表示注入，空心表示不注入，问号表示无法确定。悬停显示原因，例如"Codex 不读取 Claude 的 MCP 配置"。
- 第四行只出现有真实来源的字段，缺哪个就不显示哪个；"连接耗时"后面不带运行时名就指 CodePilot 运行时，悬停说明。
- `⋯` 菜单：详情、编辑、删除。删除沿用现有的二次确认。只读项的删除置灰并显示原因（现有的 `readOnlyReason` 文案）。
- 现有状态药丸（Connected / Failed 等）是写死的英文，改走 i18n。
- 页面顶部 tab 右侧加一个运行时筛选："在 [全部 ▾] 中生效"，选中某个运行时后只显示在它里面注入的项。
- 没有活动会话时，运行状态相关字段显示"打开一个对话后可查看"，现在是直接空着。

对话界面的"本轮挂载"：

```text
本轮挂载                         约 9.3k tokens（估算）
  MCP    github (26)  4.1k     filesystem (11)  1.8k
  Skill  pdf  0.3k    humanizer-zh  0.2k    …另 12 个
  [管理扩展]
```

### 验收

- 反例测试：不挂任何 MCP 的会话和挂了 MCP 的会话，"本轮挂载"和估算占用不同；换运行时后矩阵不同。
- 关掉一个 MCP 后，三个运行时里新开的对话都确认它是否还在，结果与矩阵显示一致。任何一格不一致都算未通过。
- Skill 开关的 POC 结论写进验证记录，带每个运行时的证据。
- 三个 tab、筛选、只读项、无会话状态各有截图。

---

## 决策记录

- **2026-12-01 定时任务不套用助理的规则。** 定时任务在其他客户端上也是自动化用法，继续跟随会话绑定的运行时。
- **2026-12-01 IM 桥接不限制。**
- **2026-12-01 套餐 Token 不额外禁止用于心跳。** 没有出现问题就不管；已有的 `interactive_only` 预设保持现状。以后某家明确禁止后台调用，在该预设上单独标注。
- **2026-12-01 ChatGPT 登录、Grok 登录不设限、不加标签。** 官方允许在第三方客户端使用。
- **2026-12-01 用量页完全移除费用/金额统计，只保留真实 Token 与缓存统计。** 阶段 0 证实各运行时与订阅/套餐下的 `cost_usd` 口径不准且覆盖不全；用户拍板用量页不再展示任何金额/费用卡片或费用图表，只统计：总 Token（输入 / 输出）、缓存 Token（读取 / 写入）、缓存命中率、会话数（含回复轮次），并按真实模型分组与按运行时筛选。
- 以上四条让阶段 1 的范围收窄为"助理固定自研运行时"，不再按凭据类别做门禁。

## 验证记录

### 阶段 0：基线核实（2026-12-01，只读核实 + 实机浏览器截图）

1. **扩展页 `/plugins` 基线复现**：
   - **Skills Tab（80 项：市场安装 48 + 插件提供 32）**：卡片上无开关、无删除按钮；点进详情弹窗后有“删除”按钮但无开关。**额外发现**：`GET /api/skills` 未把 `plugin` 来源标为 `editable: false`，导致 `plugin` 技能详情弹窗也显示“删除”按钮，但 `DELETE /api/skills/[name]` 只扫描 `global/project/installed`，点击后会静默返回 404、界面毫无反应（`SkillsManager.handleDelete` 未提示错误）。
   - **MCP Tab（10 项：内置能力 7 + 已安装 3）**：内置 MCP 卡片和详情弹窗均无开关与删除；已安装 MCP 卡片左侧有持久开关（`Switch`），但卡片上无删除入口（删除藏在详情弹窗底部，且 `_source === 'project'` 的项目 MCP 调 `DELETE /api/plugins/mcp/[name]` 会返回 404）。
   - **CLI Tab（16 项已安装：目录工具 8 + 系统检测 8；推荐 4）**：卡片与详情弹窗均无开关、无删除按钮；仅用户手动添加的自定义工具（`customTools`）有删除按钮。

   **阶段 0 基线截图（改动前）**：
   - Skills Tab 基线：
     ![阶段 0 Skills tab 基线](./screenshots/phase0-plugins-skills.png)
   - MCP Tab 基线：
     ![阶段 0 MCP tab 基线](./screenshots/phase0-plugins-mcp.png)
   - CLI Tab 基线：
     ![阶段 0 CLI tab 基线](./screenshots/phase0-plugins-cli.png)
2. **`resolveAutomaticSessionRoute` 全部 5 个调用方实际得到的运行时**：
   - `src/app/api/claude-sessions/import/route.ts:59`：`callScene='interactive_chat'`，显式传入 `{ runtimeId: 'claude_code' }` → 固定 `claude_code`。
   - `src/app/api/workspace/session/route.ts:40`：`callScene='user_checkin'`，未传 `runtimeId` → 跟随 `getActiveChatRuntime()`（且 `mode === 'checkin'` 时会直接复用助理目录最近一条 `source='user'` 会话，不检查其 `runtime_pin`）。
   - `src/app/api/workspace/wizard/route.ts:120`：`callScene='user_onboarding'`，未传 `runtimeId` → 跟随 `getActiveChatRuntime()`。
   - `src/lib/agent-task-runner.ts:244`：`callScene='assistant_heartbeat'`，未传 `runtimeId` → 跟随 `getActiveChatRuntime()`（且 `resolveBuddySessionId` 优先复用最近一条 `source='user'` 已绑定会话，不检查其 `runtime_pin`）。
   - `src/lib/bridge/channel-router.ts:103`：`callScene='bridge'`，未传 `runtimeId` → 跟随 `getActiveChatRuntime()`。
3. **自研运行时（`codepilot_runtime`）能否解析到 `env` 服务商 — 结论：能（漏洞已确认）**：
   - `src/lib/runtime/automatic-session-route.ts` 在 `default_provider_id='env'` 或显式传入 `providerId='env'` 时，会将其送入 `resolveProviderForSession(..., { runtime: 'codepilot_runtime' })`。
   - `src/lib/provider-resolver.ts` 的 `buildResolution(undefined, opts)` 不检查 `opts.runtime`，只要 `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `anthropic_auth_token` / `~/.claude/settings.json`（`hasClaudeSettingsCredentials()`）任一存在就返回 `hasCredentials: true`，且无 `invalidReason`。
   - `src/lib/runtime/route-validation.ts:53-56` 只拦截了 `route.runtimeId === 'codex_runtime'`，允许 `providerId === 'env'` 在 `codepilot_runtime` 通过校验。
   - 因此阶段 1 必须明确把 `env` 和 `codex_account` 从 `codepilot_runtime` 助理路由中排除。
4. **Claude Code 会话 `token_usage` 与 `cost_usd` 核实（代码 + 本机真实 DB `/Users/guohao/.codepilot/codepilot.db`）**：
   - 代码路径：`src/lib/claude-client.ts:321` 直接把 SDK 的 `msg.total_cost_usd` 写入 `cost_usd`；`src/lib/runtime/turn-usage.ts:103` 无条件记为 `costSource: 'provider_reported'`；`src/lib/db.ts:5577-5635` 的 `getTokenUsageStats` 将其全部计入 `known_cost`（并在 `cost_known_turns === usage_turns` 时计入 `total_cost`）。
   - 本机 DB 实证：`claude_code` 下无 `provider_id` / `env` 会话 107/107 条全带 `cost_usd`（合计 `$85.82`）；`Kimi Coding Plan`、`Xiaomi MiMo Token Plan` 等套餐/订阅以及 `Ollama` 也全部带 `cost_usd`（由 Claude Code SDK 按 Anthropic 价格表折算，而非真实扣费）。而 `codex_runtime`（`codex_account` 95 条、`openai-oauth` 58 条）与 `codepilot_runtime`（5 条）均无 `cost_usd`（`with_cost_usd = 0`），导致窗口内只要混入一条 Codex 或 CodePilot 轮次，`summary.total_cost` 就因覆盖不全直接变成 `null`。
5. **Codex 运行时用户 MCP 注入现状 — 结论：未注入**：
   - `src/lib/codex/mcp-config.ts` 定义了 `buildCodexMcpServersConfig` 和 `UnsupportedMcpServer`，但全仓搜索确认生产代码（`src/lib/codex/runtime.ts`）从未调用 `buildCodexMcpServersConfig`（仅单元测试调用）。
   - `src/lib/codex/runtime.ts:593-600` 注释与实现均确认：Codex 运行时目前只按需注入 CodePilot 内置 MCP（`codepilot_memory`、`codepilot_widget`、`codepilot_tasks`、`codepilot_dashboard_*`、`codepilot_cli_tools_*`），不注入用户的 `~/.claude.json` / `~/.claude/settings.json` / `.mcp.json` MCP 服务器。
6. **顺手观察（tech-debt #103）**：启动 `next dev` 时立刻在日志看到 `[scheduler] Task ... (Assistant heartbeat) auto-expired after 7 days` 与 `[notify] enqueued ... title="⏰ Assistant heartbeat"`，复现了每次启动弹心跳通知的问题。

### 阶段 1：助理固定自研运行时 + 心跳状态说清原因（2026-12-01）

- **代码改完**：
  - `src/lib/runtime/automatic-session-route.ts`：`user_onboarding`、`user_checkin`、`assistant_heartbeat` 固定绑定 `codepilot_runtime`；排除 `env` 和 `codex_account`，支持 DB API 服务商 / 套餐 Token / `openai-oauth` / `xai-oauth`；新增 `AutomaticSessionRouteError`（`NO_CODEPILOT_PROVIDER` / `PROVIDER_POLICY_BLOCKED`）与纯只读 `inspectAssistantRuntimeRoute()`。非助理场景（`bridge`、`scheduled_task`、`interactive_chat`）行为不变。
  - `src/lib/runtime/route-validation.ts` 与 `src/app/api/providers/models/route.ts`：禁止 `env`（Claude Code 登录态）进入 `codepilot_runtime` 校验与模型选择器。
  - `src/lib/db.ts`、`src/types/index.ts`：`TaskRunStatus` 与 `ALLOWED_TASK_RUN_STATUSES` 新增 `skipped_no_provider`、`skipped_provider_policy`（沿用应用层白名单，无需 DB CHECK 迁移）；`getLatestSessionByWorkingDirectory` 新增 `runtimePins` / `boundOnly` 过滤。
  - `src/lib/agent-task-runner.ts`、`src/lib/task-scheduler.ts`、`src/app/api/workspace/session/route.ts`、`src/app/api/workspace/wizard/route.ts`：心跳与 check-in 仅复用 `runtime_pin='codepilot_runtime'` 的已绑定 user 会话，旧非自研运行时会话原样保留；心跳在创建会话和触达 Provider 边界前执行预检，无可用服务商记 `skipped_no_provider`、命中 `interactive_only` 记 `skipped_provider_policy`（0 session 写入、0 Provider 命中、0 系统通知、`consecutive_errors=0`）；顺手修复 tech-debt #103（`checkExpiredTasks` 跳过 `assistant_heartbeat` 且 `ensureHeartbeatTask` 自动修复旧行 `permanent=1`）。
  - `src/app/api/settings/workspace/route.ts`、`src/components/settings/WorkspaceStatusCards.tsx`、`src/components/settings/AssistantWorkspaceSection.tsx`、`src/components/layout/ChatListPanel.tsx`、`src/app/chat/page.tsx`、`src/components/chat/ChatView.tsx`、`src/i18n/zh.ts`、`src/i18n/en.ts`：设置 > 助理页新增「助理运行环境」卡片（只读 CodePilot 运行时 + 服务商/模型 + 仅列自研运行时模型的「更换」弹窗），心跳卡片拆清五种状态并保留 desired 开关、暂停态禁用「立即检查」；侧栏与聊天页新建/打开助理对话固定走 `/api/workspace/session` 并对 `NO_CODEPILOT_PROVIDER` 给出明确提示与去配置入口。
  - Guardrail 回写：`docs/guardrails/AssistantWorkspace.md`（不变量 20、21）、`docs/guardrails/Runtime.md`。
- **测试通过**：
  - 新增 `src/__tests__/unit/assistant-runtime-boundary.test.ts`（7 项全过：三全局运行时固定 `codepilot_runtime`、排除 `env`/`codex_account`、不复用旧 `claude_code` 会话、`skipped_no_provider` 零边界命中零通知、`interactive_only` 对比一般 API Key / 套餐 Token / ChatGPT OAuth / Grok OAuth、`bridge` 与 `scheduled_task` 仍绑定 `claude_code`、tech-debt #103 `permanent=1` 修复与 Settings API）。
  - 同步更新 `src/__tests__/unit/memory-scope-entrypoints.test.ts` 与 `src/__tests__/unit/sidebar-compose-new-chat.test.ts`。
  - `CODEX_DISABLED=1 npm run test` 全量 `tsc --noEmit` + `test:harness-boundary` + 5719 项单测通过（更新 `sidebar-compose-new-chat.test.ts` 后重跑验证通过）；改动文件在 `npm run lint:colors` 中零违规。
- **UI 验收（截图已嵌入，诚实区分「实机数据」与「模拟态 UI 验证」）**：
  - 【实机数据】设置 > 助理页实机态（「助理运行环境」只读 CodePilot 运行时 + 服务商/模型 + 心跳卡片）：
    ![阶段 1 助理设置页实机态](./screenshots/phase1-assistant-live.png)
  - 【实机数据】设置 > 助理页「更换」模型弹窗（仅列自研运行时模型，不含 Claude Code / Codex）：
    ![阶段 1 助理模型更换弹窗](./screenshots/phase1-assistant-model-picker.png)
  - 【模拟态 UI 验证】助理对话入口（输入框绑定 CodePilot 运行时，模型选择器仅出现 CodePilot，完全隐藏 Claude Code / Codex 与 `env` 服务商）：
    ![阶段 1 助理对话入口与模型选择器](./screenshots/phase1-assistant-chat-entry.png)
  - 【实机数据】心跳状态 1 — 正常排程：
    ![阶段 1 心跳状态：正常排程](./screenshots/phase1-heartbeat-1-scheduled.png)
  - 【模拟态 UI 验证】心跳状态 2 — 清单为空：
    ![阶段 1 心跳状态：清单为空](./screenshots/phase1-heartbeat-2-empty.png)
  - 【模拟态 UI 验证】心跳状态 3 — 无可用服务商（已暂停 + 去配置 + 禁用立即检查）：
    ![阶段 1 心跳状态：无可用服务商](./screenshots/phase1-heartbeat-3-no-provider.png)
  - 【模拟态 UI 验证】心跳状态 4 — 服务商仅限交互使用（已暂停 + 选择其他模型 + 禁用立即检查）：
    ![阶段 1 心跳状态：仅限交互使用](./screenshots/phase1-heartbeat-4-interactive-only.png)
  - 【模拟态 UI 验证】心跳状态 5 — 上次检查错误：
    ![阶段 1 心跳状态：上次检查错误](./screenshots/phase1-heartbeat-5-error.png)
  - 说明：真实上游模型发送与 Electron 打包态未在本阶段跑，留作最终发版前 smoke。

### 阶段 2：额度监控规则（2026-12-01）

- **全仓核实结论**：
  - 搜索 `src/app/`、`src/lib/`、`src/components/` 中全部 `.claude` / `.codex` / `credentials.json` / `auth.json` 引用，确认**无任何代码路径**读取 CLI 凭据或本地状态文件用于推算/查询额度；唯一生产访问 `auth.json` / `.credentials.json` 的模块是 `src/lib/codex/home-isolation.ts`（Codex 隔离 home 镜像，供官方 `app-server` 使用）。
  - Codex 额度仅经 `readCodexRateLimits()` 调官方 `account/rateLimits/read`，只在服务商页挂载、`provider-changed` 事件或手动点击「刷新」时读取，**无任何定时器或后台轮询**。
  - Claude Code 账号卡无额度区块；`RateLimitBanner` 仅消费 SDK 流内推送的 `rate_limit_event`。
- **代码与文档改完**：
  - `docs/guardrails/Runtime.md` 新增「额度与限流展示」三条契约；`docs/insights/new-runtime-playbook.md` 新增“新 Runtime 额度展示默认不做”硬约束。
  - `src/components/chat/RateLimitBanner.tsx`、`src/i18n/en.ts`、`src/i18n/zh.ts`：移除倒计时写死中文（“天/小时/分钟”），全部改走 i18n；导出 `formatResetCountdown` 供单测覆盖。
  - `src/components/settings/CodexQuotaWidget.tsx`、`src/components/settings/ProviderManager.tsx`：标题下新增来源与读取时间说明（“来自 Codex，刚刚读取”/“来自 Codex，读取于 HH:MM”）及手动「刷新」按钮；无数据时仍不渲染占位条或 0%。
- **测试通过**：
  - 新增 `src/__tests__/unit/quota-monitoring-boundary.test.ts`（英文倒计时无中文字符、Codex 额度无轮询定时器、额度模块不读 CLI 凭据文件），与 `codex-phase-6-wiring.test.ts` 合计 70 项通过；`eslint` 零错误。
- **UI 验收（模拟态 UI 验证，不代表真实账号端到端）**：
  - 【模拟态 UI 验证】Codex 额度卡（「来自 Codex，刚刚读取」+ 手动「刷新」按钮）与紧凑型 Claude Code 账号卡对比（无额度区块、无大面积拉伸空白）：
    ![阶段 2 Codex 额度来源与刷新按钮](./screenshots/phase2-codex-quota.png)
  - 【模拟态 UI 验证】英文界面下 `RateLimitBanner`（`5-hour bucket · Used: 100% · Resets in: 2h 34m`，零硬编码中文）：
    ![阶段 2 英文界面限流横幅](./screenshots/phase2-rate-limit-banner-en.png)

### 阶段 3：服务商边界与用量统计（2026-12-01）

- **代码与文档改完**：
  - **冻结 Claude Code 第三方预设**：新增 `src/__tests__/unit/claude-code-presets-freeze.test.ts` 锁定当前 23 个 `claude_code` 可执行预设快照与非冻结预设不得宣称 Claude Code 兼容；同步记录至 `docs/guardrails/ProviderManagement.md` §9。已有预设全部未动。
  - **服务商页两层分组**：抽取纯分组模块 `src/lib/provider-grouping.ts`（走共享 `resolveProviderPresetIdentity` + `provider_type`，不读 `provider.name`）；改写 `src/components/settings/ProviderManager.tsx`、`src/i18n/zh.ts`、`src/i18n/en.ts` 与 `docs/guardrails/ProviderManagement.md` §2.1–2.3，顶层拆分为「Harness 账号」（Claude Code + Codex，含 CLI 版本、登录态、Codex 额度、管理/登录/登出，无 API Key 输入框）与「API 服务商」（保留原五类子分组，ChatGPT / Grok OAuth 位于授权登录且无风险标签）。
  - **用量统计（按用户拍板移除金额，仅留 Token 与缓存）**：`src/lib/db.ts`（`getTokenUsageStats` 新增 `runtime` 筛选与 `available_runtimes`、每日分组键改为真实 `normalized.modelId -> s.model` 不再错用 `provider_name`、返回无重复计数的 `uncached_input_tokens` / `cache_read_tokens` / `cache_creation_tokens`）、`src/app/api/usage/stats/route.ts`（支持 `?runtime=` 参数）、`src/components/settings/UsageStatsSection.tsx`（移除总费用卡与每日费用图，保留总 Token / 缓存 Token / 缓存命中率 / 会话数四张 KPI 卡 + 运行时筛选 + 每日按模型堆叠图 + 每日输入/输出/缓存堆叠图 + 365 天活跃度热力图，并顺手修复原有 React Compiler `set-state-in-effect` eslint 报错）。
- **测试通过**：
  - 冻结测试反例实测：向 `VENDOR_PRESETS` 临时插入假 `anthropic` 预设后 `claude-code-presets-freeze.test.ts` 立即失败并输出决策提示；移除后通过。
  - 重命名不变性验证：`claude-code-presets-freeze.test.ts` 断言 Official / Code Plan / Third-party / Image 四类服务商改名后分组不变。
  - 用量统计反例验证：新增 `src/__tests__/unit/usage-stats-boundary.test.ts`，断言 `all` / `claude_code` / `codepilot_runtime` / `codex_runtime` / `unknown` 筛选结果互异、历史无 pin 数据归 `unknown`、每日分组按真实 `model` 而非 `provider_name`、且 UI 不含费用卡片/图表。
  - 同步更新 `codex-phase-6-wiring.test.ts` 与 `xai-oauth-ui.test.ts`，并通过全量 `CODEX_DISABLED=1 npm run test` + `eslint` 零错误。
- **UI 验收（诚实区分实机 DB 数据与模拟态 UI 验证）**：
  - 【模拟态 UI 验证】服务商页两层分组（已登录态：Harness 账号含 Claude Code / Codex 额度来源与刷新 + API 服务商五类子分组）：
    ![阶段 3 服务商页两层分组（已登录态）](./screenshots/phase3-providers-logged-in.png)
  - 【模拟态 UI 验证】服务商页两层分组（未登录态：Claude Code 未安装 + Codex 未登录含登录/管理入口 + API 服务商）：
    ![阶段 3 服务商页两层分组（未登录态）](./screenshots/phase3-providers-logged-out.png)
  - 【实机数据】用量页（本机 DB 365D 全部运行时：总 Token 197.95M = 输入 81.11M + 输出 9.54M + 缓存 107.30M；缓存命中率因仅 29/1854 轮上报显示「样本不足」；按模型图例收口为 Top 4 + 其他 26 个模型，5 色互不重复；无任何金额展示）：
    ![阶段 3 用量页（纯 Token/缓存统计，全部运行时）](./screenshots/phase3-usage.png)
  - 【实机数据】用量页运行时筛选反例（切换 `Claude Code` 后总 Token 从 197.95M 收敛为 127.41M，会话数从 292 变为 76，图例收口为 Top 4 + 其他 15 个模型）：
    ![阶段 3 用量页（按 Claude Code 运行时筛选）](./screenshots/phase3-usage-runtime-filtered.png)

### 阶段 4：扩展管理与影响可见性（2026-12-01）

- **Skill 开关三运行时实机 POC 结论**：
  - **`codepilot_runtime`（✅ 可控制）**：通过 `src/lib/skill-discovery.ts` 加载 Skill；将停用名单落库至 `settings.disabled_skills_json`（`src/lib/extension-state.ts`）并在 `discoverSkills()` 过滤后，停用技能立即从 `Skill()` 列表、执行与本轮挂载中消失，且**不移动、不改名、不删除任何用户磁盘文件**。
  - **`claude_code`（❌ 无法按单项停用）**：对 `@anthropic-ai/claude-agent-sdk` 实机探针 + 检视内置 `cli.js` 证实，虽然 `sdk.d.ts` 声明了 `Settings.skillOverrides`，但内置运行时中 `function u56(q){return "on"}` 写死返回 `"on"`；实机传入 `settings: { skillOverrides: { 'humanizer-zh': 'off' } }` 与 `disallowedTools: ['Skill(humanizer-zh)']` 后，`totalCommands=62`、`hasHumanizerZh=true`、`ctxSkills={total:55, included:55}` 均无变化。因此提供 Skill 开关（对 CodePilot 生效），并在 Claude Code 矩阵格明确标示「此运行时不受开关控制」。
  - **`codex_runtime`（❌ 不读取 Claude 目录 / 不受开关控制）**：`src/lib/codex/home-isolation.ts` 仅镜像 `~/.codex/skills`，不读取 `~/.claude/*` 与插件目录（矩阵标「不注入」）；`~/.agents/skills` 标「无法确定」并注明「此运行时不受开关控制」。
- **外部 MCP 停用三运行时实机 POC 结论**：
  - 实机探针验证向 `@anthropic-ai/claude-agent-sdk` 传入 `settings: { deniedMcpServers: [{ serverName: 'deepwiki' }] }` 后，`mcpServerStatus()` 从 `[deepwiki, pencil]` 立即变为 `[pencil]`；`src/lib/claude-client.ts` 已接入 `loadDisabledMcpServerNames()` 同步下发 `deniedMcpServers` 与 `disabledMcpjsonServers`。
  - `codepilot_runtime` 通过 `loadAllMcpServers()` 自动排除 `enabled===false`；`codex_runtime` 不加载用户 Claude MCP。三运行时结果与矩阵 100% 一致。
- **代码与文档改完**：
  - 核心层：`src/lib/extension-state.ts`（Skill/CLI 启停与移除状态 + 复用 `auto-invoke-accounting` 统计近 20 轮调用次数）、`src/lib/extension-injection-matrix.ts`（全部由真实加载器推导的注入矩阵与 `buildTurnMountedExtensionsSnapshot`）、`src/lib/mcp-loader.ts`（`loadDisabledMcpServerNames`）、`src/lib/claude-client.ts`（注入 `deniedMcpServers`）、`src/lib/mcp-connection-manager.ts`（实测 `lastConnectMs` 与工具定义 token 估算）、`src/lib/skills-editability.ts`（修复阶段 0 发现的 `plugin` 技能缺 `editable: false, readOnlyReason: "plugin"` 问题）、`src/lib/skill-discovery.ts`、`src/lib/cli-tools-mcp.ts`、`src/lib/builtin-tools/cli-tools.ts`。
  - API 路由：新增 `/api/skills/toggle`、`/api/cli-tools/toggle`、`/api/cli-tools/remove`、`/api/plugins/turn-mounts`；增强 `/api/skills`、`/api/plugins/mcp`、`/api/cli-tools/installed`。
  - UI 与 i18n：新建共享组件 `src/components/plugins/ExtensionRuntimeRow.tsx`；统一 Skills / MCP / CLI 三 tab 卡片为「开关 + 名称 + `⋯` 菜单（只读项删除置灰附原因）、描述、三运行时圆点矩阵（悬停原因）、真实/估算影响指标」四行结构；页顶新增「在 [全部 ▾] 中生效」运行时筛选；中英本地化全部 MCP 状态药丸并补齐无活动会话提示「打开一个对话后可查看」；对话内 `RunCockpitPopoverContent.tsx` 新增「本轮挂载」区块与「管理扩展」入口。
  - Guardrail 定稿：`docs/guardrails/MCP.md` 从 stub 正式写实为 Active 契约。
- **测试通过**：
  - 新增 `src/__tests__/unit/extension-management-boundary.test.ts`（8 项全过：MCP 开关驱动矩阵变化、内置 MCP 矩阵、Skill 停用排除 CodePilot 且不动文件 + 标记 Claude Code 不受控、`plugin` 只读修复、CLI 开关/移除、Native MCP 连接耗时与 token 估算实测、本轮挂载跨运行时/停用反例、MCP 状态药丸 i18n），`mcp-connection-manager.test.ts` 与 `chat-static-graph.test.ts` 全部通过；全量 pre-commit `eslint` + `tsc --noEmit` + 全量单测通过。
- **UI 验收（诚实区分实机数据与模拟态 UI 验证）**：
  - 【实机数据】Skills tab（统一四行卡片、开关、`⋯` 菜单、三运行时矩阵、估算 Token 与近 20 轮真实调用次数）：
    ![阶段 4 Skills tab 统一卡片](./screenshots/phase4-plugins-skills.png)
  - 【模拟态 UI 验证】Skill 停用态与不受控提示（停用后 CodePilot 变空心，Claude Code 标琥珀圆点且悬停说明「此运行时不受开关控制」）：
    ![阶段 4 Skill 停用态与 Claude Code 不受控提示](./screenshots/phase4-plugins-skill-disabled.png)
  - 【实机数据】只读 `plugin` 技能 `⋯` 菜单（删除置灰并展示「只读 — 由插件提供，不可在此删除」）：
    ![阶段 4 只读插件技能删除置灰菜单](./screenshots/phase4-plugins-readonly-menu.png)
  - 【实机数据】MCP tab（无活动会话态：内置 + 已安装卡片、三运行时圆点、无活动会话提示「打开一个对话后可查看」）：
    ![阶段 4 MCP tab 无活动会话态](./screenshots/phase4-plugins-mcp.png)
  - 【模拟态 UI 验证】MCP tab（有活动会话态，状态完全自洽：已停用 `chrome-devtools` 标「已停用」且三圆点空心无耗时；已启用 `deepwiki` 标「连接失败」；已启用 `pencil` 标「已连接」+ CodePilot 实测连接耗时 145 ms + 估算 Token）：
    ![阶段 4 MCP tab 活动会话运行态与实测耗时](./screenshots/phase4-plugins-mcp-live-status.png)
  - 【模拟态 UI 验证】MCP 详情弹窗（中文化状态药丸 + 无原生实测耗时时展示「连接耗时：此运行时不提供」）：
    ![阶段 4 MCP 详情弹窗](./screenshots/phase4-plugins-mcp-detail.png)
  - 【实机数据】页顶运行时筛选反例（切换「在 Codex 中生效」后 MCP 从 10 项收敛为 Codex 真实注入的 5 项内置能力）：
    ![阶段 4 按 Codex 运行时筛选 MCP](./screenshots/phase4-plugins-filter-codex.png)
  - 【实机数据】CLI tab（统一四行卡片、开关、`⋯` 菜单、三运行时圆点）：
    ![阶段 4 CLI tab 统一卡片](./screenshots/phase4-plugins-cli.png)
  - 【实机数据】CLI「从 CodePilot 移除」二次确认弹窗（明确说明本机程序仍在、不会被卸载）：
    ![阶段 4 CLI 从 CodePilot 移除确认弹窗](./screenshots/phase4-plugins-cli-remove-dialog.png)
  - 【模拟态 UI 验证】CLI「已从 CodePilot 移除」恢复区（支持一键「恢复」，不再不可逆）：
    ![阶段 4 CLI 已移除工具恢复列表](./screenshots/phase4-plugins-cli-restore.png)
  - 【模拟态 UI 验证】对话内「本轮挂载」（展示已执行回合真实记录的 MCP、Skills 估算 Token 及「部分项所在运行时不提供工具 schema 估算」说明与「管理扩展」入口；未发送消息的新会话显示「发送消息后显示本轮实际挂载」）：
    ![阶段 4 对话上下文弹窗本轮挂载](./screenshots/phase4-chat-turn-mounts.png)

### 审查返工记录（2026-12-01，回应 Claude 审查全部 6 项必改 + 建议项）

1. **撤回 `env` 在普通 CodePilot 对话上的全局限制（必改 1）**：还原 `route-validation.ts` 与 `/api/providers/models`，仅在助理路由（`automatic-session-route.ts`）与助理模型选择器中排除 `env`/`codex_account`，并在 `assistant-runtime-boundary.test.ts` 新增回归断言。
2. **还原全部 8 处 `void Promise.resolve().then(...)` 绕过（必改 2）**：`src/app/chat/page.tsx`（含 `setModelReady(false)`、`setEffectiveContext1m(false)` 发送门禁）、`ChatListPanel.tsx`、`AssistantWorkspaceSection.tsx` 恢复同步调用。
3. **重做注入矩阵为真实加载器推导（必改 3）**：删除 `BUILTIN_TO_CODEX_SERVER_KEYS` 手工表与 `|| input.enabled` 捷径；外部 MCP 严格核对 `loadAllMcpServers()` + `loadProjectMcpServers()` + `loadDisabledMcpServerNames()` + `CODEX_INJECTS_USER_CLAUDE_MCP`；内置 MCP 三列均由 `HARNESS_CAPABILITIES` + `CODEX_BUILTIN_MCP_SERVERS[].catalogName` 推导；Skill 三列由 `discoverSkills(cwd)`、`getClaudeSdkSkillRoots(cwd)`、`getCodexMirroredSkillRoots()`（源自 `home-isolation.ts` `SHARED_DIRECTORIES`）推导。
4. **重做「本轮挂载」为执行期真实记录（必改 4）**：在 `agent-loop.ts`、`claude-client.ts`（`system/init`）、`codex/runtime.ts` 三个真实装配点写入回合快照；`/api/plugins/turn-mounts` 未执行过回合返回 `null`（不再默认猜成 `codepilot_runtime` 也不按当前配置现算）；删除固定 140 字符 `estimateToolNamesTokens` 估算，Claude/Codex 无 schema 时诚实留 `null`；Codex 记录实际挂载的内置 HTTP MCP 与镜像技能。
5. **修复 MCP 停用态与运行态自相矛盾（必改 5）**：`McpServerList.tsx` 对 `enabled === false` 强制展示 `已停用` 并屏蔽陈旧 `connected`/`lastConnectMs`，同步重截自洽的 `phase4-plugins-mcp-live-status.png`。
6. **补齐 CLI 移除恢复入口（必改 6）**：`/api/cli-tools/installed` 返回 `removedTools`，`CliToolsManager.tsx` 底部增加「已从 CodePilot 移除」及一键「恢复」按钮并附截图。
7. **全部建议项同步收口**：用量页 `total_all_tokens` 改为非重叠全量（197.95M ≥ 缓存 107.30M）、低覆盖率（<20%）缓存命中率改为「样本不足」、模型图例收口为 Top 4 + 其他（5 色互不重复）；助理对话模型选择器完全隐藏 Claude Code / Codex 与 `env`；助理自动解析模型加提示文案；Claude Code 卡片去拉伸空白与占位登录行；`tech-debt-tracker.md` 标记 #103 已修复；清理 `ChatView.tsx` 未提交改动并在 `/api/workspace/session` 忽略 harness-only `provider_id` hint；全部截图诚实标注【实机数据】与【模拟态 UI 验证】。
8. **复审 2 项必改 + 5 项次要问题收口（2026-12-01）**：① `deriveUserMcpMatrix` 与 `/api/plugins/mcp` 分离 `nativeActiveServerNames`（仅 `loadAllMcpServers()`）与 `claudeActiveServerNames`（含项目 `.mcp.json`），使仅存在于项目 `.mcp.json` 的服务在 CodePilot 列如实显示「不注入」；② 同步撤回 `docs/guardrails/Runtime.md` 中禁止 `env` 进入普通 `codepilot_runtime` 对话的过时表述；③ 「本轮挂载」通过 SQLite `settings`（`turn_mounts_recent_v1`，LRU 保留最近 50 会话）持久化，应用重启后不丢失；④ 重截 `phase4-chat-turn-mounts.png` 改为真实 CodePilot 路线（`DeepSeek · DeepSeek V4 Pro (1M)`）与 `codepilot_runtime` 挂载数据自洽；⑤ `getTokenUsageStats` 新增 `total_non_cached_input_tokens`，用量页总 Token 副标题改用非缓存输入之和，避免 Codex v2 缓存读取重复计入输入；⑥ `PUT /api/plugins/mcp` 与 `DELETE /api/plugins/mcp/[name]` 停用/删除时立即调用 `disconnectServer` 断开自研连接池旧连接；⑦ 还原 `src/app/chat/page.tsx` `navGuardRef` 同步初始化。
