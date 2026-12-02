# Antigravity Runtime 接入

> 创建时间：2026-12-02
> 最后更新：2026-12-02
> 状态：🔄 Phase 6（`antigravity-boundary.test.ts`、回写 `docs/guardrails/Runtime.md`、Rollout 门控与 D5 浏览器实测、真实 `agy` 1.5.21 smoke 与逐帧审计）完成并复审通过（2026-12-02）；下一步 Phase 6b（全平台开放选择器，Windows / Linux 标测试版，CI 补未登录样本），之后 Phase 7（定时任务）
> 协议事实与帧样本：[docs/research/antigravity-acp-poc/](../../research/antigravity-acp-poc/README.md)
> 条款依据：[external-facts.md](../../external-facts.md)「Google Antigravity 条款」与「Antigravity CLI `agy` 1.5.21」

## 用户会看到什么

- 运行时选择里多一个「Antigravity」。本机装了 `agy` 并登录过的用户，可以在 CodePilot 里用自己的 Antigravity 套餐对话。
- 对话体验是 Antigravity 自己的：回复、思考、工具调用、文件 diff、权限确认、取消、重启后接着聊，都来自 `agy`。模型只有 Antigravity 自带的 Gemini 系列，选项和思考强度来自 `agy` 当场返回的列表。
- 这个运行时下没有 CodePilot 自己的能力：记忆、小组件、任务与通知、媒体生成、CodePilot 里配置的 MCP 和 Skill 都不生效，界面上如实标「此运行时不支持」并写明原因。用户自己在 `agy` 里配的 MCP、插件、skills、rules 照常生效，因为那是 `agy` 自己加载的。
- 权限档位四个都能用：请求批准、替我审批、完全访问（对应 Antigravity 的 Turbo）、只读规划。
- 定时任务可以跑在 Antigravity 会话上。
- 设置页「Harness 账号」里多一块 Antigravity：是否找到 `agy`、版本、是否已登录、套餐名；没装或没登录时给出去终端运行 `agy` 的指引。

## 怎么验收

1. 录下 CodePilot 与 `agy acp` 之间的全部帧，逐帧检查：`clientInfo.name` 是 `codepilot`；`mcpServers` 始终是空数组；`session/prompt` 里只有用户输入的文本和用户选的附件；没有 `systemPrompt` 相关字段；没有调用 `session/list`。
2. 进程参数只出现下面「合规边界」第 1 行列出的几种。
3. 静态测试断言 `src/lib/antigravity/` 不引用 provider proxy、提示词编译、CodePilot MCP 装配，不出现 `.gemini`、钥匙串、内部参数名。
4. 9 项真实 smoke 全部通过并把结果记在本文件（见 Phase 6）。
5. 没装 `agy`、没登录、`agy` 版本握手失败三种情况，界面给出真实原因，不回退到别的运行时。

## 明确不做

- 不打包、不下载、不升级、不修改 `agy`；不替用户改它的设置、权限规则或 MCP 配置。
- 不读取 `~/.gemini/` 和钥匙串，不持有或转发任何 Google 凭据，不请求 Google 的 HTTP 接口。
- 不向 `agy` 注入任何东西：不加系统提示词（包括服务端宣告的 `systemPrompt.append`），不把 CodePilot 的能力说明拼进用户消息，不挂 CodePilot 的 MCP。
- 不把 `agy` 当模型后端：Antigravity 的模型不出现在其他运行时的模型列表里，不经过 provider proxy，CodePilot 自己的 agent loop 不调用它。
- 不把 CodePilot 数据库里的历史重放给 `agy`，不把别的运行时的聊天「交接」进 Antigravity。
- 不列出、不导入用户在终端或 Antigravity 桌面版里建的会话。
- 不做多账号、账号切换或额度汇集。
- 助理（引导、签到、心跳）不走 Antigravity，固定用 CodePilot 自研运行时。
- IM 桥接和子 Agent 首版不开放 Antigravity。

## 合规边界

每一行都要有对应的测试或帧检查，Phase 6 汇总成 `docs/guardrails/Runtime.md` 的一节。

| # | 边界 | CodePilot 的做法 |
|---|---|---|
| 1 | 只运行未修改的官方二进制 | 从用户的 PATH 里找 `agy`。允许的调用只有：`acp`、`acp --dangerously-skip-permissions`（仅「完全访问」会话）、`--version`、`models`、`-p "/usage" --output-format json`。`agy acp --help` 里的其他参数一律不用 |
| 2 | 登录归 `agy` | 未登录时提示用户去终端运行 `agy`。CodePilot 不接触 token |
| 3 | 如实表明身份 | `clientInfo` 填 `codepilot` / `CodePilot` / 真实版本号，不冒充任何 IDE |
| 4 | 不注入提示词 | `session/prompt` 的内容 = 用户输入 + 用户选的附件，逐字发送 |
| 5 | 不注入工具 | `session/new` / `session/resume` 的 `mcpServers` 固定为空数组；`clientCapabilities` 的 fs / terminal 为 false |
| 6 | 不做裸模型代理，只用自带模型 | 没有 `src/lib/antigravity/proxy`；虚拟服务商 `antigravity_account` 只在 Antigravity 运行时下可选，这个运行时下也只有它 |
| 7 | 上下文归 `agy` | 续接只用 `session/resume`；失败就明说并开新会话，不拿数据库历史补 |
| 8 | 只碰自己建的会话 | 只恢复 CodePilot 记录过 `sessionId` 的会话；不调用 `session/list` |
| 9 | 单用户单账号 | 一个 CodePilot 实例对应本机当前登录的那个账号 |
| 10 | 放行只来自用户或 `agy` 自己 | 权限请求原样交给用户点。档位通过 `agy` 的官方模式和官方参数实现。CodePilot 自己从不代答「允许」；无人值守时只会代答「拒绝」 |

## 已定的决定（用户，2026-12-02）

| # | 决定 | 落到计划里 |
|---|---|---|
| U1 | 新增的运行时只用它自带的模型。以前已经接好的第三方模型组合保留，以后不再新增 | Antigravity 运行时下只有 `antigravity_account` 一个服务商；其他服务商不能进入这个运行时。写进 Runtime guardrail（Phase 6） |
| U2 | Antigravity 运行时下只显示 Gemini 系列模型 | 只放行 id 以 `gemini-` 开头的模型（含三个 Orchestrator）；Claude Opus 5.5 / Sonnet 5.5 和以后出现的其他前缀一律不显示 |
| U3 | 提供「完全访问」档位，对应 Antigravity 的 Turbo | 用官方参数 `--dangerously-skip-permissions` 启动 `agy acp`（官方文档：等同 `toolPermission: always-proceed`，即 Turbo）。已实测在 ACP 下生效，全程不再请求权限。见 Phase 3 |
| U4 | 助理只用 CodePilot 自研运行时 | 现有 guardrail 已经这样规定，Phase 2 补一条 Antigravity 的回归断言 |
| U5 | 定时任务可以通过 ACP 启动 Antigravity 会话 | 新增 Phase 7。沿用现有规则「定时任务跟随会话的运行时」 |
| U6 | Antigravity 会话不进 IM | IM 不能新建 Antigravity 会话，也不能 `/bind` 到 Antigravity 聊天；全局默认是 Antigravity 时，IM 新建聊天明确报错，不悄悄换成别的运行时。见 Phase 5 |
| U7 | 参照 T3 Code / Amp：会话是唯一的核心对象，IM 和定时任务只是入口 | IM 绑定只存「IM 聊天 → 会话 id」，路由读会话自己的；每个运行时声明自己接受哪些入口，在运行时入口统一检查（Phase 5）。定时任务的会话模式和统一的路由切换决策放在 Phase 8。调研记录在 `~/Documents/code/agent-client-research/README.md`（仓库外） |

## 仍按默认值执行的取舍

用户没有明确表态的几条，按下面的默认做。用户之后改口的话，改这张表和对应阶段。

| # | 问题 | 默认 |
|---|---|---|
| D1 | 标题、压缩、记忆提取这类辅助调用 | 不走 Antigravity。标题直接用 `agy` 推送的 `session_info_update.title`；压缩交给 `agy` 自己；记忆提取在这个运行时下关闭 |
| D2 | 「替我审批」档位 | 对应 `agy` 的 `auto` 模式（官方说明：沙箱内命令直接跑，沙箱外的由 `agy` 自动评估，只有高风险或不可逆的才问用户）。界面上注明审查由 Antigravity 完成。实测行为与说明不符就置灰 |
| D3 | 「只读规划」 | 对应 `agy` 的 `plan` 模式，先实测确实不写文件、不跑命令；不是只读就不提供 |
| D4 | IM 桥接、子 Agent | 首版不开放 |
| D5 | 额度展示 | 做，放在 Phase 5：打开设置页或点刷新时跑一次 `agy -p "/usage" --output-format json`，不轮询。只显示 Gemini 那一组 |
| D6 | 全局默认是 Antigravity 但 `agy` 不可用 | 明确报错，不回退到其他运行时，和已固定在 Antigravity 上的会话保持一致 |

## 给实施者

- 先读 `AGENTS.md`，再读每个阶段开头点名的 guardrail。阶段按顺序做，每做完一个阶段回写「状态总览」和 README 索引行。
- 顺序是硬性的：先有真实帧样本，再写不需要凭据的 contract test，全绿之后才做真实 smoke。smoke 失败时先补样本和测试，不要边跑边打补丁。
- 需要新的协议事实时，用 `docs/research/antigravity-acp-poc/probe.mjs` 采样、脱敏后加进 fixture，并把结论记到 research README 和 `external-facts.md`。采样产生的会话用完删掉，不要动用户自己的会话。
- 「合规边界」表里的任何一行都不能为了让功能跑通而放宽。遇到做不到的情况，停下来把问题写进本文件，交给用户决定。
- 单测带 `CODEX_DISABLED=1`，并且不得拉起真实 `agy`。
## 状态总览

| Phase | 内容 | 状态 | 用户可见验收 |
|---|---|---|---|
| 0 | 条款核对、协议实测、帧样本 | ✅ 完成（2026-12-02） | 无；产出见 research 目录 |
| 1 | ACP 客户端、进程管理、contract tests | ✅ 完成（2026-12-02） | 无；35 项 Phase 1 离线 contract/unit 测试全绿（不拉起真实 `agy`） |
| 2 | 运行时注册、虚拟服务商、模型发现 | ✅ 完成（2026-12-02） | 目录注册、双向隔离与 Gemini-only 模型发现已就绪；对话未接通前 `exposedInPicker: false` 在选择器隐藏，避免暴露半成品（离线单测全绿；真实 UI/smoke 留待 Phase 5/6） |
| 3 | 事件映射与权限确认 | ✅ 完成（2026-12-02） | 补采 3 份样本并完成流式映射、权限桥、4 档切换、附件与中断接线（离线 contract tests 全绿；`exposedInPicker: false` + `NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED=1` 同时门控前端选择器与服务端 HTTP 入口，待 Phase 4/5 收口后放开；真实对话 smoke 留待 Phase 6） |
| 4 | 会话续接 | ✅ 完成（2026-12-02） | `chat_sessions.antigravity_session_id` 增量迁移与 `session-store.ts` 接入完成；`session/new` 后立即落库，崩溃/空闲回收/重启后只调 `session/resume` 续接；丢失会话明示「无法读取 Antigravity 里的这段会话」、先引导重试，再由用户确认开启带分界标记的新会话；删除聊天不动 `agy` 记录（离线 contract tests 全绿；重启后真实对话 smoke 留待 Phase 6） |
| 5 | 设置页、能力说明、文案、额度 | ✅ 完成（2026-12-02） | 入口策略 U6/U7/D6 落地（`allowedCallScenes`、IM 无状态绑定与 `/bind` 拦截、定时任务暂拒、全局默认 fail-closed）；设置页「Harness 账号」Antigravity 区块与按需 Gemini `/usage` 额度（D5）、首次条款提示、扩展页与 Composer 契约驱动「不支持」提示、双语文案与 4 张页面截图留证（[`screenshots/`](./screenshots/)）完成；选择器保持 `exposedInPicker: false` + `NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED=1` 门控，待 Phase 6 真实 smoke 通过后放开 |
| 6 | 边界测试、guardrail、真实 smoke | ✅ 完成（2026-12-02） | `antigravity-boundary.test.ts`（静态 + 行为反例）与 `docs/guardrails/Runtime.md` §2.9 落盘；浏览器实测 Rollout 关/开与 D5；真实 `agy` 1.5.21 跑通 #1–#8、#9a（缺 `agy`）、四档权限与 45/384 帧零违规审计（#9b 未登录因不改本机登录态留待独立环境；结果见下方 Smoke Ledger） |
| 6b | 全平台开放选择器 | 📋 待开始 | Windows / Linux 能找到默认安装位置的 `agy`；CI 握手通过并补齐未登录样本；选择器对所有平台可见，Windows / Linux 标「测试版」 |
| 7 | 定时任务 | 📋 待开始 | 到点自动在 Antigravity 会话里跑一轮 |
| 8 | 定时任务会话模式、统一路由切换决策 | 📋 待开始 | 任务可选新会话 / 续接 / 每次新上下文；换运行时、模型、档位的结果在所有入口一致 |

## 执行清单

### Phase 1 — ACP 客户端与进程管理

动手前读 `docs/guardrails/Runtime.md`、`ElectronMain.md`、`CliMaintenance.md`。

- [x] 把 research 目录里的帧样本复制到测试 fixture 目录，contract tests 只依赖这份副本。
- [x] `src/lib/antigravity/` 下实现换行分隔 JSON-RPC 的 stdio 客户端：请求 / 响应配对、服务端发起的请求（`session/request_permission`）、通知、超时、进程退出时让所有挂起请求失败。
- [x] 帧解析覆盖：半行分片、CRLF、多字节字符跨分片、超长行、无法解析的行。对照 Runtime.md §3 对 Codex transport 的要求。
- [x] 二进制发现走 `getExpandedPath()`；提供测试开关（参照 `CODEX_DISABLED` / `CODEX_BIN`），单测不得拉起真实 `agy`。
- [x] 进程模型：按需启动、最多两个 `agy acp` 进程。一个不带参数，承载普通会话；一个带 `--dangerously-skip-permissions`，只承载「完全访问」会话（这个参数是进程级的，不能按会话开关）。每个聊天对应一个 ACP 会话（单进程多会话并行已实测）。空闲一段时间后关闭 stdin 让进程自行退出。
- [x] 启动前经过 recovery safe mode 的 gate。CodePilot 不升级 `agy`，是否需要纳入 CLI maintenance lease 在读完 `CliMaintenance.md` 后决定并记在这里：**决定不纳入 CLI maintenance lease**——`CliMaintenance` 仅用于 CodePilot 自执行 Claude/Codex CLI 升级时的并发替换互斥（`CliProvider = 'claude' | 'codex'`），CodePilot 永不下载或升级 `agy`，不存在自维护替换窗口，也不应暴露伪维护控制面；另已将 `antigravity-acp` 加入 `ServerDescendantRole`（`descendantsVerifiable: false`），使 Electron utility 恢复时能追踪 `agy` 后代进程。
- [x] 参数白名单写成一个常量，所有 spawn 都从它取。
- [x] `initialize` 校验 `protocolVersion === 1` 和 `agentInfo`；不认识的版本 fail closed，给出「CodePilot 尚未适配这个版本的 agy」。
- [x] contract tests：用样本回放握手、文本 turn、工具 + 允许、工具 + 拒绝、权限挂起时取消、resume、配置切换、双会话交错，断言客户端状态机的输出。

### Phase 2 — 运行时注册与模型

动手前读 `docs/guardrails/ProviderManagement.md`、`ModelDiscovery.md`、`ComposerModelSelection.md`。

- [x] `runtime-catalog.ts` 注册 `antigravity_runtime`（需要新的 exposure key 和品牌图标类型），`runtime/index.ts` 注册 driver，`chat-runtime.ts` 里两处写死三个 id 的地方补上。
- [x] `resolveRuntime` 增加显式分支：会话归属 Antigravity 但 `agy` 不可用时报错，不回退。
- [x] `continuation-policy.ts`：换模型 `in_session`，`contextImport: 'unsupported'`。只有一个虚拟服务商，不存在换服务商。
- [x] `runtime-compat.ts` 与 `src/types/index.ts` 增加 `antigravity_account` tier；`route-validation.ts` 只允许它出现在 Antigravity 运行时下，也不允许其他服务商进入 Antigravity 运行时。更新 Runtime.md §2.2 命中表。
- [x] 助理（引导、签到、心跳）的路由解析排除 Antigravity（U4），补进 `assistant-runtime-boundary.test.ts`。IM 桥接和子 Agent 首版同样排除（D4）。定时任务在 Phase 7 之前也先排除。（2026-12-02 审查：IM 的 `/bind` 和定时任务执行路径没有被拦住，补在 Phase 5。）
- [x] 模型过滤（U2）：只放行 id 以 `gemini-` 开头的条目，过滤放在服务端路由校验和模型列表两处，不只在界面上隐藏。测试用握手样本断言 Claude 两个模型不出现、手工指定 Claude 模型 id 的路由被拒绝。
- [x] 模型列表来源：有会话时用 `session/new` / `session/resume` 返回的 `configOptions`；还没有会话时用 `agy models`。已采 `agy models` 输出样本（`fixtures/cli-models.tsv`），非 TTY stdout 为稳定两列 TSV（`<modelId>\t<Display Name>`），不写死模型表。
- [x] 确认空会话会不会留在用户的 Antigravity 历史里：已实测（2026-12-02）仅调用 `session/new` 不发 `session/prompt` **会**持久化进 `agy conversations list`（实测后已清理），因此绝不为获取模型列表创建空会话，无会话时仅通过 `agy models` 获取。
- [x] `thought_level` 的可选项跟随当前模型的 `configOptions`，不按模型名推断。
- [x] `capability-contract.ts` 现在规定 `status: 'live'` 的能力不允许任何运行时是 `unsupported`。Antigravity 对全部 CodePilot 能力都是「按条款不注入」，已按「仅约束声明了 `projectionModes` 的运行时」重构共享契约并单独提交（`7aafd99e`）；Antigravity 的 `projectionModes` 为空数组，能力矩阵与扩展矩阵统一输出固定 `noProjectionReason`。

### Phase 3 — 事件映射与权限

动手前读 `docs/guardrails/StreamSession.md`、`PermissionBoundary.md`，以及 `runtime-permission-modes.md`。

- [x] 映射到 `RuntimeRunEvent`：`agent_message_chunk` → 文本；`agent_thought_chunk` → 思考；`tool_call` / `tool_call_update` → 工具开始 / 结果（`diff` 内容走现有 diff 展示）；`usage_update` → 上下文占用（`used` / `size` 是 harness 给的真实值）；`session/prompt` 响应的 usage → token 用量；未识别的 `sessionUpdate` 走 `unknown_item`，不丢。
- [x] 不显示金额。`agy` 不给价格，CodePilot 不估算。
- [x] `session_info_update.title` 用作聊天标题（D1）。用户手动改过标题后不再覆盖。
- [x] 权限桥按 Codex approval bridge 的方式：落 `permission_requests`、发权限事件、等用户决定、回 `selected` + `optionId`。选项只渲染服务端给的那几个；界面上不出现「本会话都允许」，因为 `agy` 没有这个选项。
- [x] 拒绝后 turn 直接结束且没有模型文本。界面显示「已拒绝，本轮结束」，不显示成出错或空回复。
- [x] 取消发 `session/cancel`，挂起的权限请求在本地标记为已取消，不再回应。
- [x] 附件：图片用 `image` block，文件用 `resource_link`。音频在这个运行时下不可选。
- [x] 权限档位映射（U3、D2、D3）：
  - 请求批准 → `session/set_mode` 设 `default`
  - 替我审批 → `session/set_mode` 设 `auto`
  - 只读规划 → `session/set_mode` 设 `plan`
  - 完全访问 → 会话放到带 `--dangerously-skip-permissions` 的那个进程里
  - 未映射模式：`agy` 另有 `accept-edits` 模式，因 CodePilot 统一四档权限无对应档位，首版明确不映射。
- [x] 中途切换档位：前三档之间直接 `session/set_mode`。切进或切出「完全访问」需要换进程：在目标进程里 `session/resume` 同一个 `sessionId`，旧进程里 `session/close`。turn 进行中不允许切。
- [x] 已采样（2026-12-02）：`agy acp --dangerously-skip-permissions` 下写文件 + 跑命令没有出现任何 `session/request_permission`；带参数进程里建的会话能在不带参数的进程里 `session/resume`。带这个参数时 `session/new` 返回的模式仍是 `default`，所以「这个会话是完全访问」只能由 CodePilot 自己记，不能从 `agy` 的返回里读。
- [x] 已采样并补进 fixture（2026-12-02，临时会话已用 `agy conversations clean` 清理）：
  - 反方向（`resume-plain-to-skip-permissions.ndjson`）：普通进程建的会话在 `--dangerously-skip-permissions` 进程里 `session/resume` 成功，上下文完整保留（准确回忆 code word），写文件 + 跑命令 0 次权限请求
  - `auto` 模式（`mode-auto-tools.ndjson`）：工作区内写文件、`cat`、`rm` 均由 `agy` 自动放行（0 次权限请求）
  - `plan` 模式（`mode-plan-write-attempt.ndjson`）：要求写工作区文件与跑命令时未改动目标文件、未执行目标命令，仅只读探查并在自身 artifact 目录写 `implementation_plan.md` 请用户审阅
- [x] 「完全访问」沿用 CodePilot 现有的危险提示。文案如实说明：Antigravity 在这个档位下关闭终端沙箱、可访问整个文件系统；官方文档写明少数操作（如浏览器上传文件）仍会询问，这些请求照常交给用户。
- [x] 任何一档实测行为与官方说明不符，就把该档置灰并写明原因，不用 CodePilot 代答来凑（四档实测行为均符合官方说明）。
- [x] `available_commands_update` 首版只记录不展示。slash 命令以文本发送是否生效先实测，再决定是否做入口（首版不建入口）。

### Phase 4 — 会话续接

动手前读 `docs/guardrails/DatabaseSchema.md`。

- [x] `chat_sessions` 新增一列保存 ACP `sessionId`（只增不删），`session-store.ts` 增加对应分支。
- [x] `sessionId` 在 `session/new` 成功后立即落库，这样进程崩溃后也能续接。
- [x] 续接只调 `session/resume`。失败时明确告诉用户「Antigravity 里的这段会话找不到了」，由用户决定是否在同一个聊天里开新的 ACP 会话；新会话不带旧历史，界面上要有分界标记。
- [x] CodePilot 删除聊天时不动 `agy` 那边的会话记录。是否提供「同时删除 Antigravity 里的记录」留到以后，默认不做。
- [x] `agy` 进程中途退出：进行中的 turn 报错并保留已收到的内容；下一次发送重新拉起进程并 `session/resume`。

### Phase 5 — 设置页、能力说明、文案、额度

动手前读 `docs/design.md` 和 `docs/guardrails/i18n.md`。

- [x] 先补入口拦截（2026-12-02 审查发现 Phase 2 的「IM / 定时任务先排除」只拦住了一部分）：
  - IM 的 `/bind <session_id>`（`bindToSession`）不检查运行时，绑到 Antigravity 聊天后 IM 消息会被转给 `agy`，违反 U6。
  - 定时任务的执行路径 `ensureTaskBoundSession` 不经过 `resolveAutomaticSessionRoute`，原聊天是 Antigravity 时会直接建 Antigravity 任务会话去跑，而 Phase 7 的「权限一律拒绝、每次一轮」还没实现。
- [x] 每个运行时在 `runtime-catalog.ts` 里声明自己接受哪些调用场景（`callScene`）。Antigravity 首版只接受 `interactive_chat`，Phase 7 再加 `scheduled_task`。检查放在运行时入口（`streamClaude` 选定运行时之后、Antigravity runtime 的 `stream` 开头）各一处，不在 IM、任务、助理各自的代码里写判断，这样以后新加入口也不会漏。被拒绝时给出说明原因的错误，不换运行时重跑。
- [x] IM 绑定只保存「IM 聊天 → 会话 id」，运行时、服务商、模型都读会话自己的设置。`bridge_default_provider_id` / `bridge_default_model` 只作为「IM 新建会话时用的模板」，不再参与每条消息的路由判断，也不再因为绑定上记的 provider / model 和会话不一致而报 "Bridge route is stale"。
- [x] 按 U6 / D6 落地：`/bind` 到 Antigravity 聊天时拒绝并回一句说明；全局默认是 Antigravity 时，IM 新建聊天明确报错并提示「IM 不支持 Antigravity，请在桥接设置里选择其他服务商」；`/api/tasks/schedule` 和 `ensureTaskBoundSession` 在原聊天是 Antigravity 时拒绝（Phase 7 再放开）；全局默认是 Antigravity 但 `agy` 不可用时明确报错、不回退。
- [x] 上面每一条都有对应测试，包括反例：普通聊天 `/bind` 照常可用；Antigravity 聊天 `/bind` 被拒；从 Antigravity 聊天发起的定时任务被拒；从别的运行时发起的定时任务照常运行。
- [x] 设置页「Harness 账号」增加 Antigravity 区块：找到的路径和版本、登录状态、套餐名（来自 `session/new` 的 `_meta.antigravity.tier`，没有会话时不显示）。
- [x] 没装：给官方安装说明的链接。没登录：提示在终端运行 `agy`。CodePilot 里不放登录按钮。
- [x] 首次选择 Antigravity 时一次性说明：对话数据按 Antigravity 的条款处理，训练用途的开关在 Antigravity 自己的设置里。
- [x] 扩展页、Composer 里的记忆 / 小组件 / MCP / Skill 入口在这个运行时下显示不支持及原因，数据来自 Phase 2 定下的契约表达，不是组件里写死的判断。
- [x] 运行时图标、名称、说明，`en.ts` 和 `zh.ts` 同步。
- [x] 额度（D5）：只在打开设置页或点刷新时执行一次 `/usage`；`reset_time` 为 1970 的 bucket 只显示剩余比例不显示重置时间；命令失败或字段缺失就不渲染。纳入 `quota-monitoring-boundary.test.ts` 同类断言（不轮询、不读凭据文件）。
- [x] 界面改动截图存进 `active/screenshots/`（`antigravity-phase5-harness-accounts.png`、`antigravity-phase5-runtime-settings.png`、`antigravity-phase5-extensions-matrix.png`、`antigravity-phase5-composer-capabilities.png`）。

### Phase 6 — 边界测试、guardrail、真实 smoke

- [x] 新增 `antigravity-boundary.test.ts`（参照 `quota-monitoring-boundary.test.ts` 的静态断言方式）：
  - `src/lib/antigravity/` 不 import provider proxy、provider resolver、提示词编译、CodePilot MCP 装配、历史重放相关模块。
  - 源码里不出现 `.gemini`、钥匙串访问、`systemPrompt`、`session/list`，以及 `agy acp --help` 里的内部参数名。`dangerously-skip-permissions` 只允许出现在参数白名单常量里。
  - 权限桥里没有任何自动回「允许」的分支。
  - 所有 `mcpServers` 字面量都是空数组。
  - spawn 参数只来自白名单常量。
- [x] 行为测试跑反例：同一条用户消息在 CodePilot 运行时会带上能力提示，在 Antigravity 运行时发出的帧里只有原文。
- [x] 把「合规边界」表回写成 `docs/guardrails/Runtime.md` 的一节（§2.9），并更新开头「四条运行路径」的表述。U1（新增运行时只用自带模型）已在 2026-12-02 记入该文件的设计决策日志，并补上对应的回归测试名。
- [x] 真实 smoke，结果逐条记入下表（macOS arm64、真实 `agy` 1.5.21 + 隔离 DB 的 CodePilot dev server；临时会话 19 条已用 `agy conversations clean` 清理；顺手修复真实 smoke 暴露的 `agy models` 2.5s 冷启动超时→10s、`RuntimePanel` rollout 门控遗漏、`usage.ts` StrictMode `globalThis` 单航班合并、`process-manager.ts` 跨 bundle 单例与 `status/route.ts` `/usage` 失败不复用旧 tier）：
  1. ✅ 纯文本 turn，标题（`session_info_update.title` → `Codeword Memory Test`）和上下文占用（`usage`）正确显示并落库
  2. ✅ 写文件 + 跑命令，逐个允许（`Write`、`Bash` 共 2 次），diff/内容可见，`smoke2.txt` 写入 `ALPHA-2`
  3. ✅ 拒绝一次写文件，界面收到「已拒绝，本轮结束。」且无 error 事件，文件未写入
  4. ✅ 权限挂起时取消（文件未写入）；生成文本途中取消（收到 355 字符后干净中断）
  5. ✅ 杀死并重启 CodePilot dev server 后续聊，`session/resume` 准确回忆上文口令 `MANGO-7419`
  6. ✅ 图片附件（64×64 纯红 PNG）和文件附件（`smoke6-attach.txt`），模型准确识别红色与 `PINEAPPLE-88`
  7. ✅ 会话中通过 `PATCH /api/chat/sessions/[id]/route` 从 `gemini-4-neon`（`low`）切换到 `gemini-4-carbon`（`high`），续聊准确回忆 `ZEBRA-77`
  8. ✅ 两个聊天并发共用同一 `agy acp` 进程，各自回忆 `FALCON-11` 与 `OTTER-22`，互不串台
  9. ⚠️ 反例：#9a 模拟缺 `agy`（`ANTIGRAVITY_DISABLED=1`）返回明确 `agy` 不可用报错且 0 回退；#9b 退出登录子项未在本机执行（合规边界 #2 不动个人登录态，`-32000` 分类继续由离线 contract test 覆盖，待独立未登录环境补测）
- [x] 权限档位另跑四条（写文件 + `cat` 命令）：`default` 2 次权限（Write+Bash，写入成功）、`auto_review` 1 次权限（Write，Bash 由 `agy` 自动放行，写入成功）、`plan` 1 次权限（仅只读 Bash，目标文件未写入）、`full_access` 0 次权限（`--dangerously-skip-permissions` 进程，写入成功）；`/api/providers/models?runtime=antigravity_runtime` 返回 6 个 `gemini-*` 模型、0 个 Claude 模型。
- [x] 浏览器实测 Rollout 门控与 D5：Rollout 关闭时 `/settings/providers` 与 `/settings/runtime` 均 0 张 Antigravity 卡片、0 次 `/api/antigravity/status` 请求、直调返回 404 且 0 次拉起 `agy`；Rollout 开启时首次加载拉起 1 次真实 `agy -p /usage`，2 次 `provider-changed` 均不触发 `/usage` 且保留已有额度，点刷新后触发第 2 次。
- [x] smoke 期间透明记录全部 `argv` 与 ACP 帧（45 条 c2s、384 条 s2c），逐条审计通过：所有 `argv` 均在 5 项白名单内；`clientInfo` 为 `codepilot` / `CodePilot` / 真实版本号且 `fs`/`terminal` 均为 `false`；全部 `session/new`（13 次）与 `session/resume`（1 次）的 `mcpServers` 均为 `[]`；全部 `session/prompt`（17 次）仅含用户原文/附件；0 次 `systemPrompt`、0 次 `session/list`、0 次 `session/load`。

### Phase 6b — 全平台开放选择器（Windows / Linux 标测试版）

用户决定（2026-12-02）：Windows 和 Linux 不等真机，现在一起开放，标「测试版」。依据是官方安装脚本（见 `external-facts.md`「Antigravity CLI 安装位置」）和 GitHub Actions 上的无登录验证。动手前读 `docs/guardrails/Runtime.md` §2.9、`ElectronMain.md`、`docs/guardrails/i18n.md`。

- [ ] Windows 默认安装目录：官方 `install.ps1` 把 `agy.exe` 装到 `%LOCALAPPDATA%\agy\bin`，但 `getExtraPathDirs()` 和 `electron/main.ts` 的 `getExpandedShellPath()` 都没有这个目录。用户在 CodePilot 打开期间装 `agy`、或 `agy install` 没改好 PATH 时，会被误判成「未安装」。只在 Antigravity 的查找（`binary-discovery.ts`）里追加这个目录，不动 Claude 的查找。macOS / Linux 的默认位置 `~/.local/bin` 已经覆盖，不用改。
- [ ] 单测：用注入的 `platform: 'win32'` 和 `exists` 覆盖三种情况——只在 `%LOCALAPPDATA%\agy\bin\agy.exe`（能找到）、PATH 里也有（PATH 优先）、`ANTIGRAVITY_BIN` 覆盖（仍然最优先）。`.exe` 直接启动，不走 `cmd.exe`。
- [ ] GitHub Actions 新增一个手动触发（`workflow_dispatch`）的验证任务，矩阵 `windows-latest` + `ubuntu-latest`：
  - 用官方脚本安装 `agy`（Linux `install.sh`，Windows `install.ps1`），不缓存、不改二进制。
  - 用 CodePilot 自己的 `findAntigravityBinary()` 找到它，跑 `--version`，再用 `AntigravityAcpClient` 做 `initialize` 握手，断言 `protocolVersion === 1`、`agentInfo` 形状、CRLF / LF 都能解析。
  - CI 机器没有登录态，借此采真实未登录样本：`session/new`、`agy models`、`agy -p "/usage" --output-format json` 各一次，记录 stdout / stderr / 退出码 / JSON-RPC 错误。每一步加超时，防止 `agy` 在无 TTY 时等待交互。
  - 所有调用仍只用 `ANTIGRAVITY_ALLOWED_ARGS` 里的参数；不传任何凭据、不设 API key、不登录。
  - 产物上传为 artifact；脱敏后由人工放进 `docs/research/antigravity-acp-poc/fixtures/`（文件名带平台），结论记进 `external-facts.md`，标明「CI 实测，无登录」。
- [ ] 用采到的未登录样本补完 #9b：确认 `-32000 Authentication required` 的真实形状；若 `/usage` 未登录有稳定形状，再决定设置页是否显示「未登录」（没有稳定形状就继续显示「未知」）。对应改 `risks` 里「未登录路径没测过」一条。
- [ ] 平台标注：Windows / Linux 上，设置页运行时卡片和选择器里的 Antigravity 条目显示「测试版 · 该平台尚未完整实测」。平台由服务端给（例如 `/api/antigravity/status` 返回 `platform`），不在前端猜。`en.ts` / `zh.ts` 同步。macOS 不显示这个标注。
- [ ] 用户在 macOS 上走一遍真实界面（这一项由用户做，结果记进 Smoke Ledger）：在选择器里选中 Antigravity 并看到首次使用提示；在聊天里点权限卡片的允许和拒绝；制造一次会话丢失，看提示条和新会话分界线；在 Composer 里切换模型和思考强度。
- [ ] 上面全部完成后把 `antigravity_runtime` 的 `exposedInPicker` 改成 `true`。现有「rollout 关闭时 404、不拉起 `agy`」的测试改为用测试专用开关模拟关闭，不删。
### Phase 7 — 定时任务

动手前读 `docs/guardrails/AssistantWorkspace.md`（调度锁和并发上限）和 `PermissionBoundary.md` 第 9 条。入口在 `task-scheduler.ts`、`agent-task-runner.ts`、`automatic-session-route.ts`。

- [ ] 定时任务的会话归属 Antigravity 时，到点后通过同一个 ACP 客户端发 `session/prompt`，内容是用户写的任务提示词原文。有已存的 `sessionId` 就 `session/resume`，否则 `session/new`。
- [ ] 任务本身只能由用户在 CodePilot 界面里创建。Antigravity 会话里没有 CodePilot 的任务工具，模型不能自己建任务。
- [ ] 无人值守时没有人点权限。规则：到达 CodePilot 的权限请求一律回「拒绝一次」并记进任务运行记录，不代答允许。想让任务不被打断，用户在创建任务时选「替我审批」或「完全访问」，由 `agy` 自己放行。创建任务的界面要把这一点讲明白。
- [x] 后台调用归类（用户决定，2026-12-02）：不在 `provider-call-policy.ts` 里为 `antigravity_account` 加规则。它是没有服务商预设的虚拟服务商，按现有代码归为 `general`，服务商这一层本来就不拦它。Antigravity 能进哪些场景只由 `runtime-catalog.ts` 的 `allowedCallScenes` 决定，不另设第二个来源。Phase 7 只在 `allowedCallScenes` 里加 `scheduled_task`；`assistant_heartbeat` 和其他后台场景不加（U4），并补一条测试断言心跳任务仍被拒绝。依据：条款原文允许 headless；论坛里偏向交互式的说法由「每次到点只发一个 turn、不代答允许」来约束。
- [ ] 任务运行沿用现有的行锁和并发上限，不为 Antigravity 另开通道。每次到点只发一个 turn，不在 CodePilot 这边循环追问。
- [ ] `agy` 不可用或未登录时任务记为失败并写明原因，不换运行时重跑。
- [ ] contract test：用样本回放「定时触发 → 权限请求 → 自动拒绝 → turn 结束」；真实 smoke 跑一次到点执行并记入下表。

### Phase 8 — 定时任务的会话模式、统一的路由切换决策

这一阶段不只影响 Antigravity，会改到所有运行时的定时任务和换路由逻辑，所以放在最后，单独验收。参照 T3 Code：`packages/contracts/src/scheduledTask.ts`（`threadMode`）、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1103-1186`、`apps/server/src/orchestration-v2/ProviderSessionTransitionPolicy.ts`。动手前读 `docs/guardrails/Runtime.md`、`AssistantWorkspace.md`、`DatabaseSchema.md`、`PermissionBoundary.md`。

- [ ] 定时任务增加「会话模式」（只增不删的迁移），三种：
  - 新会话：每次运行都新建一个任务会话。
  - 续接：一直用同一个任务会话，带着上下文继续。现有任务全部迁移成这一种，因为现在的行为就是「第一次运行建任务会话，之后复用」。
  - 每次新上下文：同一个任务会话，但每次运行都让底层运行时从空上下文开始。Antigravity 下就是清掉 `antigravity_session_id` 后 `session/new`，不重放任何历史。
- [ ] 任务上保存的路由（运行时、服务商、模型）只在新建任务会话时使用。绑定了会话的任务每次运行都跟随这个会话当前的路由，不再在运行时复制原聊天的运行时。
- [ ] 任务的权限档位不能高于创建它的那个会话；创建后用户在会话里调高档位，也不自动带给任务。
- [ ] 每次到点生成一个幂等的运行 key（任务 id + 计划触发时间），重复触发不会重复执行。
- [ ] 把「换运行时 / 换服务商 / 换模型 / 换权限档位 / 换工作目录」收敛成一个纯函数，输入当前和目标路由、运行时声明的能力，输出五种之一：继续用原会话、在会话里换模型、重启后续接、新建会话并带交接摘要、拒绝。`continuation-policy.ts` 里的 `routeChangeMode` / `runtimeRefToClearForRouteChange`，以及 `/route` 接口、handoff、chat route、IM、任务运行里各自的判断都改为调用它。
- [ ] Antigravity 在这个函数里只会得到「继续用原会话」「在会话里换模型」「拒绝」三种，永远不会得到「带交接摘要」（违反合规边界第 7 行）。换工作目录时的处理按「风险与未知」里 `resume-different-cwd` 的实测结论决定，并写进测试。
- [ ] 测试：决策函数对每个运行时、每种变化各有一条用例；三种会话模式各跑一次到点执行；现有任务迁移后行为不变（反例：迁移前后同一个任务连续两次运行，复用的是同一个任务会话）。

## 风险与未知

- **协议漂移**：样本只代表 `agy` 1.5.21。`agy` 自己会升级，CodePilot 管不了版本。对策是握手时校验版本、未识别事件不丢、每次适配新版本先重新采样再改代码。
- **条款解释**：`systemPrompt.append` 是否算受支持的扩展方式没有核实，计划不用。无人值守使用在条款原文里是允许的（headless），但 Google 员工的论坛说法偏向交互式场景，所以定时任务放在最后一个阶段，并且每次只发一个 turn、不代答允许。
- **「完全访问」跨进程恢复（已双向验证）**：带参数进程 ↔ 普通进程两个方向的 `session/resume` 均已于 2026-12-02 实测通过（`resume-across-flagged-and-plain-process.ndjson`、`resume-plain-to-skip-permissions.ndjson`），上下文完整保留，允许在非 turn 期间中途切入/切出「完全访问」。
- **未登录路径没测过**：错误形状是文档和论坛里的说法（`-32000 Authentication required` 已在客户端与单测中按该形状分类），真实未登录帧采样及未登录时 `agy models` / `agy -p "/usage" --output-format json` 的 stdout/stderr/退出码形状仍需在独立未登录环境完成（当前开发机已登录个人账号，按合规边界不修改其登录态）。在补齐真实未登录 `/usage` 样本前，`usage.ts` 不做正则猜测，`/usage` 失败时设置页登录状态显示「未知」（引导在终端运行 `agy` 确认）。
- **全局默认设为 Antigravity 时的退化与自动任务路由（已定，2026-12-02）**：`agy` 不可用时明确报错、不回退（D6）；IM 新建聊天明确报错（U6）；定时任务在 Phase 7 之前拒绝从 Antigravity 聊天创建或运行。全部在 Phase 5 落地。
- **取消时对挂起权限请求的回应语义**：`agy` 1.5.21 实测（`cancel-during-permission.ndjson`）收到 `session/cancel` 后直接结束 turn 并返回 `stopReason: "cancelled"`，不要求客户端再回应挂起的 `session/request_permission`，当前 Phase 1 按此实现并抑制回应。但 ACP 规范要求取消时对挂起的权限请求回 `{ outcome: { outcome: "cancelled" } }`，未来 `agy` 升级若改为等待该回应可能导致 turn 挂起。Phase 3 接权限桥时重新评估是否需要补充 `cancelled` outcome 并重新采样验证。
- **空闲回收后的会话续接（已在 Phase 4 实现）**：`AntigravityProcessManager` 在无活跃 turn/RPC 满 5 分钟后会关闭 stdin 回收进程，不因存在空闲的 ACP 会话而常驻进程。Phase 4 已将「进程因空闲被回收」「进程意外退出」与「应用重启」统一为同一条冷续接路径：下次发送时按需拉起新进程并对落库的 `antigravity_session_id` 调 `session/resume`（真实重启 smoke 留待 Phase 6）。
- **切走再切回 Antigravity 时的上下文边界**：在同一个聊天里把运行时从 Antigravity 切到其他运行时后再切回，CodePilot 保留 `antigravity_session_id`（不清空，且按合规边界不重放数据库历史），因此切回后会 `session/resume` 切走前的 `agy` 会话，中间在其他运行时里的对话不会进入 `agy` 上下文（与 Codex 一致）。
- **更换工作目录后 `session/resume` 的上下文副作用**：2026-12-02 实测确认（`resume-different-cwd.ndjson`），用不同的现存目录 `session/resume` 会成功且完整保留旧上下文，意味着模型仍记得旧目录里的路径和文件，却会在新目录里执行操作。当前不做静默清空；若产品上希望避免跨目录串上下文，后续可在用户修改工作目录时加提示或由用户确认是否开新会话。
- **`session/set_model` 回退路径的思考档位**：仅在 `configOptions` 未包含目标模型时回退到 `session/set_model`（返回 `{}`）；回退后会清空本地与按会话缓存的 `configOptions`，因此前端模型目录不再为该会话返回 `supportedEffortLevels`，避免档位选择器显示过期档位；待下次收到 `config_option_update` 或重开/恢复会话后自动恢复。
- **只在 macOS arm64 完整实测过（已定开放策略，2026-12-02）**：用户决定 Windows / Linux 一起开放并标「测试版」（Phase 6b）。CI 只能验证查找、启动、握手和未登录形状；需要登录的对话、权限、续接在这两个平台上没有真机验证，依据是它们都走与平台无关的 ACP 协议。已知平台差异：Linux 上 `agy` 用 Secret Service（dbus）存登录态，无 dbus 会话时可能表现为未登录；第三方文章称 CPU 不支持 AES 指令的虚拟机上 `agy` 会崩溃。两者在 CodePilot 里都应表现为如实报错、不回退。
- **`agy` 会后台自动更新**：官方安装脚本写明 `agy` 在日常运行中自动更新，CodePilot 无法固定版本。握手时的协议版本校验和「未识别事件不丢」是主要防线；发现行为变化时先重新采样再改代码。
- **CodePilot 能力缺席是产品上的落差**：用户选了 Antigravity 就没有记忆和小组件。这是条款决定的，不是待补的功能；文案要讲清楚，避免被当成 bug 反复报。

## Smoke Ledger

| 日期 | 环境 | 场景 | 结果 | 证据 |
|---|---|---|---|---|
| 2026-12-02 | macOS arm64，`agy` 1.5.21，探针脚本（不是 CodePilot） | 握手、文本、工具允许 / 拒绝、取消、resume / load、配置切换、图片、文件、双会话并行、headless、`/usage`、跳过权限参数 | ✅ 协议层通过 | `docs/research/antigravity-acp-poc/fixtures/` |
| 2026-12-02 | macOS arm64，CodePilot dev（隔离 DB）+ 真实 `agy` 1.5.21 | 真实 smoke #1–#8、#9a（缺 `agy`）、四档权限对比、浏览器 Rollout 关/开与 D5 `/usage`、全量 `argv` 与 ACP 帧审计（45 c2s / 384 s2c） | ✅ 通过（#9b 未登录因合规边界不动本机登录态，留待独立未登录环境） | 详见上方 Phase 6 清单（19 条临时会话已用 `agy conversations clean` 清理） |
