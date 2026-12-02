# Antigravity CLI（agy）ACP / headless 协议实测

> 实测日期：2026-12-02
> 环境：macOS arm64，`agy` 1.5.21（用户自行安装在 `~/.local/bin/agy`，已用个人 Google 账号登录）
> 用途：为 [Antigravity Runtime 接入计划](../../exec-plans/active/antigravity-runtime.md) 提供协议事实和 contract test 样本
> 条款依据见 [external-facts.md](../../external-facts.md) 的「Google Antigravity 条款」小节

## 怎么测的

- 只运行用户安装的、未修改的 `agy`，参数只有 `acp`、`acp --dangerously-skip-permissions`（只用于「跳过权限」一节，在临时目录里跑固定的无害任务）、`-p … --output-format …`、`models`、`agents`、`mcp list`、`conversations`、`--version`、`--help`。
- 没有读取 `~/.gemini/` 下的任何文件，没有碰钥匙串，没有请求任何 Google HTTP 接口。
- ACP 握手里 `clientInfo` 如实填 `codepilot` / `CodePilot`，`clientCapabilities` 的 fs / terminal 全部为 false，`session/new` 的 `mcpServers` 为空数组。
- 探测在临时目录里进行，产生的 14 个会话已用 `agy conversations clean --yes <id…>` 删除，用户自己的会话没有动。消耗了十几个最小 turn 的 Gemini 额度。

## 结论

1. `agy acp` 是标准的 ACP v1 stdio 服务（换行分隔的 JSON-RPC），不需要任何额外参数就能完成握手、对话、权限、取消、恢复。CodePilot 做薄客户端是可行的。
2. 权限请求只有「允许一次 / 拒绝一次」两个选项，没有「本会话都允许」。
3. `session/resume` 跨进程可用且不重放历史，适合 CodePilot 续接自己的会话；`session/load` 会把历史重放成事件流。
4. 一个 `agy acp` 进程里可以同时跑多个会话的 turn，事件按 `sessionId` 区分。
5. `agy -p "/usage" --output-format json` 返回结构化额度数据，不消耗额度。
6. 服务端宣告了 `_meta.antigravity.systemPrompt.append` 能力。它是否属于条款所说的「supported prompt extensions」没有核实，接入计划默认不使用。
7. `session/list` 返回该账号在本机的全部会话，包括用户在终端里自己建的。
8. `agy acp --dangerously-skip-permissions` 在 ACP 下生效，对应桌面版的 Turbo。它是进程级的，不体现在返回的模式里。

## 握手

`initialize` 返回：

- `protocolVersion: 1`，`agentInfo: { name: "Antigravity ACP Server", version: "1.5.21" }`
- `agentCapabilities.loadSession: true`
- `promptCapabilities`：`image: true`，`audio: false`，`embeddedContext: true`
- `sessionCapabilities`：`resume` / `close` / `load` / `list` / `additionalDirectories`
- `auth.logout`
- `_meta.antigravity`：`{ tier: true, systemPrompt: { append: true } }`
- `authMethods`：`oauth-personal`、`oauth-business`、`gemini-api-key`、`agent-platform`

`session/new { cwd, mcpServers: [] }` 返回：

- `sessionId`
- `models.availableModels`：20 个带档位后缀的模型 ID（如 `gemini-4-neon-high`、`claude-opus-5-5-medium`），与 `agy models` 一致；`currentModelId: gemini-4-neon-high`
- `modes`：`default`（编辑和命令前询问）、`accept-edits`（工作区内文件编辑不问）、`auto`（编辑和安全命令自动批准，不可逆操作询问）、`plan`
- `configOptions` 三项：
  - `model`：8 个不带档位的基础模型，包含 `claude-opus-5-5` 和 `claude-sonnet-5-5`
  - `thought_level`：`low` / `medium` / `high` / `xhigh`，可选项随模型变化（切到 `gemini-4-carbon` 后只剩 low / medium / high）
  - `mode`：同上四个模式
- `_meta.antigravity.tier`：套餐名、id、升级链接

握手后关闭 stdin，进程以 exit 0 退出，stderr 为空。

## 一个 turn 的事件

`session/prompt` 期间服务端通过 `session/update` 通知推送：

| `sessionUpdate` | 内容 |
|---|---|
| `available_commands_update` | harness 自己的 slash 命令列表（goal、compact、schedule、browser、plan 等） |
| `usage_update` | `{ used, size }`，size 实测为 1048576 |
| `session_info_update` | `{ title }`，harness 自动生成的会话标题 |
| `agent_thought_chunk` | 思考文本 |
| `agent_message_chunk` | `{ content: { type: "text", text } }` |
| `tool_call` / `tool_call_update` | 见下 |
| `user_message_chunk` | 只在 `session/load` 重放历史时出现 |
| `config_option_update` / `current_mode_update` | 配置或模式变化后推送 |

`session/prompt` 的响应是 `{ stopReason, usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } }`。一个只回一句话的最小 turn 约 15.6K input tokens。

### 工具调用与权限

1. `tool_call`：`{ toolCallId, name, args, status: "in_progress", kind, title, locations, rawInput }`。观测到的 `name` / `kind`：`write_file` / `edit`、`run_command` / `execute`、`read_file` / `read`。
2. `tool_call_update`，`status: "pending"`。
3. 服务端向客户端发**请求** `session/request_permission`：`{ sessionId, toolCall, options }`。写文件时 `toolCall.content` 带 `{ type: "diff", path, newText }`。`options` 固定两项：`{ optionId: "allow", kind: "allow_once" }` 和 `{ optionId: "deny", kind: "reject_once" }`。
4. 客户端回 `{ outcome: { outcome: "selected", optionId } }`。
5. `tool_call_update` 依次为 `in_progress`、`completed`（带 `rawOutput` 和 `content`）。

工作区内的 `read_file` 没有触发权限请求。

拒绝后：`tool_call_update` 的 `status` 为 `failed`，`rawOutput` 写明用户拒绝；这个 turn 直接以 `stopReason: "end_turn"` 结束，后面没有模型文本。

### 取消

客户端发 `session/cancel` 通知。权限请求挂起时取消：工具调用变 `failed`，`session/prompt` 返回 `stopReason: "cancelled"` 并带 usage，挂起的权限请求不需要再回应。还没有工具调用时取消：响应只有 `{ stopReason: "cancelled" }`。

## 会话恢复与配置

- `session/resume { sessionId, cwd, mcpServers: [] }`：不重放历史，返回值与 `session/new` 同形（含 `sessionId`，实测与传入值一致），上下文保留。新进程里可用。
- `session/resume` 边界实测（2026-12-02，临时会话均已用 `agy conversations clean` 删除）：
  - 不存在的 ID（伪造 UUID 或任意字符串，`resume-nonexistent-session.ndjson`）以及已通过 `agy conversations clean` 删除的会话（`resume-deleted-session.ndjson`）均返回同一错误：`{ code: -32603, message: "Failed to read session <sessionId>; retry, or load it with session/load" }`。
  - 传入与创建时**不同的现存 `cwd`**（`resume-different-cwd.ndjson`）：`session/resume` 成功，返回相同的 `sessionId`，追问完整保留上下文（准确回忆 code word）。
- `session/load`：先用 `user_message_chunk` / `agent_message_chunk` 重放全部历史，再返回同形结果，上下文同样保留。
- `session/list {}`：返回本机该账号的全部会话（`sessionId`、`cwd`、`title`、`updatedAt`），不区分是哪个客户端建的。
- `session/set_config_option { sessionId, configId, value }`：返回完整 `configOptions`，并推送 `config_option_update`。
- `session/set_mode { sessionId, modeId }`：返回 `{}`，推送 `current_mode_update` 和 `config_option_update`。
- `session/set_model { sessionId, modelId }`：接受带档位的 ID（`gemini-4-carbon-low` 会把 model 设为 `gemini-4-carbon`、thought_level 设为 low）；非法 ID 返回 `-32602 "Unknown model ID: …"`。
- `session/close`：返回 `{}`。

## 输入内容

- 图片：`{ type: "image", mimeType, data }`（base64）被接受，模型能看到。harness 会把图片存进它自己的会话目录。
- 文件：`{ type: "resource_link", uri: "file://…" }` 和内嵌 `{ type: "resource", resource: { uri, mimeType, text } }` 都生效。
- 音频：能力声明为不支持，没有测。

## Headless

- `agy -p "<prompt>" --output-format stream-json` 输出三类事件：`init`（cwd、约 60 个工具名、`permission_mode: request-review`）、`step_update`（用户输入和模型回复，带 `text_delta` 和 usage）、`result`（`status: "SUCCESS"`、`response`、usage）。
- `agy -p "/usage" --output-format json`：
  - `response` 是 TSV 文本。
  - `command.data.groups[]`：实测两组，「Gemini Models」和「Claude and GPT models」。每组的 `buckets[]` 有 `id`（`gemini-weekly` / `gemini-5h` / `3p-weekly` / `3p-5h`）、`window`（`weekly` / `5h`）、`remaining_fraction`、`reset_time`。
  - 没用过的 bucket `reset_time` 是 `1970-01-01T00:00:00Z`，`remaining_fraction` 是 1。
  - `conversation_id` 为空，usage 全 0。

## 跳过权限（对应桌面版的 Turbo）

官方权限文档（antigravity.google/docs/permissions，2026-12-02 读）写明：桌面版的权限预设有 Request Review、Default、Auto、Turbo；Turbo 关闭终端沙箱、命令不受限、可访问整个文件系统。CLI 里 `--dangerously-skip-permissions` 等同 `toolPermission: always-proceed`。ACP 返回的四个模式里没有 Turbo。

实测 `agy acp --dangerously-skip-permissions`：

- 写文件 + 跑命令全程没有出现 `session/request_permission`，工具调用直接从 `in_progress` 到 `completed`。
- `session/new` 返回的 `currentModeId` 仍是 `default`，模式列表不变。也就是说这个参数不体现在模式里，客户端只能靠自己记住进程是怎么启动的。
- 这是进程级参数，对该进程里的所有会话生效。
- 在带参数的进程里建的会话，可以在不带参数的新进程里 `session/resume`，之后能正常对话。
- 反方向（2026-12-02 实测，`resume-plain-to-skip-permissions.ndjson`）：普通进程里建的会话，在 `--dangerously-skip-permissions` 进程里 `session/resume` 同样成功，上下文完整保留（模型准确回忆了上一轮的 code word），写文件 + 跑命令全程 0 次 `session/request_permission`。

## `auto` 与 `plan` 模式实测（2026-12-02）

- **`auto` 模式**（`mode-auto-tools.ndjson`）：`session/set_mode { modeId: "auto" }` 生效并推送 `current_mode_update` + `config_option_update`。工作区内写文件（`write_file`）、读命令（`cat`）和删除新建文件（`rm`）均由 `agy` 自动放行，0 次 `session/request_permission`。
- **`plan` 模式**（`mode-plan-write-attempt.ndjson`）：`session/set_mode { modeId: "plan" }` 生效。要求写工作区文件并跑命令时，模型未创建目标文件也未运行目标命令；先发只读探查 `ls -la`（仍触发 `session/request_permission`），仅在 `agy` 自己的 artifact 目录写 `implementation_plan.md` 后停下请用户审阅。
## 其他观察

- `agy acp --help` 里除了常规参数，还列出了看起来面向内部的参数（`--cloud_code_endpoint`、`--override_user_agent_name`、`--worker`、`--use_stubby_auth`、`--app-data-dir`、`--gemini-dir`、`--include-default-customizations` 等）。实测全程没有使用。
- 顶层有 `--settings`（会话级设置覆盖）、`--mode`（accept-edits / auto / plan）、`--sandbox`。实测没有使用。
- `agy conversations` 有 `list`、`clean`（支持 `--dry-run`、`--yes`、按 id 删除）、`compact`。
- Google 员工在开发者论坛（discuss.ai.google.dev 主题 192027，10 月 26 日）的说法是：非第一方 IDE 的 ACP 客户端只能选套餐内的 Gemini 模型。实测 `session/new` 对 `codepilot` 客户端也返回了两个 Claude 模型。没有测选中它们之后 turn 是否会被拒绝。

## 没有验证的

- 未登录时的错误形状（预期是 `-32000 Authentication required`）和 ACP `authenticate` 流程。
- 选 Claude 模型后实际发 turn。
- `accept-edits` 模式下权限请求实际减少了哪些（`auto`、`plan` 与双向跨进程 resume 已于 2026-12-02 补测）。
- 没有发过 prompt 的空会话会不会留在 `agy conversations list` 里：**已实测（2026-12-02）会留下记录**（只调 `initialize` + `session/new` 即写入 `agy conversations list`，测试会话已用 `agy conversations clean` 删除）。因此禁止为了拉模型列表而建空会话；无会话时改用 `agy models`（管道输出为干净的 `<modelId>\t<Display Name>` TSV，加载提示走 stderr，不创建会话）。
- 把 `/compact` 这类 slash 命令作为 prompt 文本发过去是否生效。
- turn 进行中再发一条 prompt 的行为。
- ACP elicitation（harness 主动向用户提问）。
- `--process-per-session`。
- Windows 和 Linux。
- `agy` 升级后协议是否变化。样本只代表 1.5.21。

## 样本

`fixtures/` 下是脱敏后的真实帧，每行一个 `{ t, dir, frame }`（`t` 是毫秒偏移，`dir` 是 `client->agent` 或 `agent->client`）。脱敏规则：home 目录替换为 `/Users/USER`，系统临时目录替换为 `/tmp/`，套餐名和 id 替换为 `REDACTED_*`，`session/list` 里用户自己的会话替换为占位条目，`available_commands_update` 只保留 `agy` 自带的内置 slash 命令（`goal`、`compact`、`schedule`、`browser`、`plan`、`grill-me`、`teamwork`、`learn`、`boost`），去除本机安装的第三方或私有 skills。

| 文件 | 场景 |
|---|---|
| `handshake.ndjson` | `initialize` + `session/new` |
| `text-turn.ndjson` | 纯文本 turn |
| `tool-permission-allow.ndjson` | 写文件 + 跑命令，权限全部允许 |
| `tool-permission-deny.ndjson` | 写文件被拒绝 |
| `cancel-during-permission.ndjson` | 权限挂起时取消 |
| `session-resume-no-replay.ndjson` | 新进程 `session/resume` 后追问 |
| `session-load-replays-history.ndjson` | 新进程 `session/load` 后追问 |
| `prompt-then-session-list.ndjson` | 一个 turn 之后调 `session/list` |
| `config-options-and-mode.ndjson` | `set_config_option`、`set_mode`、`set_model`、非法模型、`session/close` |
| `image-prompt.ndjson` | 图片输入 |
| `resource-link-and-embedded-resource.ndjson` | 文件链接和内嵌文件 |
| `two-sessions-one-process.ndjson` | 同一进程两个会话并行 |
| `tool-skip-permissions-flag.ndjson` | 带 `--dangerously-skip-permissions` 启动，写文件 + 跑命令，没有权限请求 |
| `resume-across-flagged-and-plain-process.ndjson` | 上一个会话在不带参数的新进程里 `session/resume` |
| `resume-plain-to-skip-permissions.ndjson` | 普通进程里建会话记词，在 `--dangerously-skip-permissions` 进程里 `session/resume` 后回忆并写文件 + 跑命令（0 次权限请求） |
| `mode-auto-tools.ndjson` | `session/set_mode("auto")` 下写文件 + `cat` + `rm`（0 次权限请求） |
| `mode-plan-write-attempt.ndjson` | `session/set_mode("plan")` 下要求写文件 + 跑命令，仅探查并输出 `implementation_plan.md` |
| `resume-nonexistent-session.ndjson` | `session/resume` 传伪造 UUID 与非 UUID 字符串，实测返回 `-32603 "Failed to read session <id>; retry, or load it with session/load"` |
| `resume-deleted-session.ndjson` | 新建会话并用 `agy conversations clean` 删除后再 `session/resume`，实测返回同一 `-32603 "Failed to read session <id>; retry, or load it with session/load"` |
| `resume-different-cwd.ndjson` | 用与建会话时不同的现存 `cwd` 调 `session/resume`，实测成功、返回相同 `sessionId` 且保留上下文 |
| `headless-stream-json.ndjson` | `agy -p … --output-format stream-json` |
| `headless-usage.json` | `agy -p "/usage" --output-format json` |
| `cli-models.tsv` | `agy models` 非 TTY 管道输出（TSV，与 `session/new` `availableModels` 一致） |

## 重新采样

```bash
node docs/research/antigravity-acp-poc/probe.mjs <scenario> <out.ndjson>
```

`scenario` 与对应的环境变量：

| 场景 | 做什么 | 相关变量 |
|---|---|---|
| `handshake` | `initialize` + `session/new` | |
| `text` | 一个纯文本 turn | |
| `tool` | 写文件再跑命令 | `PROBE_PROMPT`、`PROBE_PERMISSION=allow\|reject` |
| `cancel` | 等权限请求挂起后发 `session/cancel` | `PROBE_PERMISSION=hold`、`PROBE_PROMPT` |
| `resume` | 发一个带暗号的 turn，再调 `session/list`，输出 `sessionId` 供下一步用 | |
| `load` | 新进程里恢复会话并追问暗号 | `PROBE_SESSION_ID`、`PROBE_LOAD_METHOD`（默认 `session/load`，可改 `session/resume`）、`PROBE_CWD` |
| `resume_only` | 握手后对一个或多个 ID 调 `session/resume`（可选追问） | `PROBE_SESSION_IDS`（逗号分隔）或 `PROBE_SESSION_ID`、`PROBE_CWD`、`PROBE_PROMPT` |
| `raw` | 发任意 content block | `PROBE_PROMPT_JSON`（content block 数组） |
| `concurrent` | 同一进程两个会话并行 | |
| `config` | 握手后依次发送任意会话级请求 | `PROBE_CALLS`（`[[method, params], …]`，自动补 `sessionId`） |

通用变量：`PROBE_CWD`（工作目录，默认新建临时目录）、`PROBE_AGY_ARGS`（追加到 `agy acp` 后的参数）、`PROBE_CLIENT_VERSION`（`clientInfo.version`）。

`probe.mjs` 落盘时会自动按上述规则脱敏（替换 home/tmp 路径、套餐名/id、过滤 `available_commands_update` 到 9 条内置命令、脱敏 `session/list` 中非探针会话），`antigravity-fixture-hygiene.test.ts` 会在 pre-commit 校验两份 fixture 目录。每次采样会在用户的 Antigravity 会话历史里留下记录，用完用 `agy conversations clean` 按 id 清掉。
