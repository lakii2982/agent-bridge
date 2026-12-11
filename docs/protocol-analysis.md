# 接入协议分析：四个 agent 的现状与 ACP 迁移路径

> 实测日期 2026-11-26。本机版本：agy 1.5.17 · codex-cli 0.172.0 · kimi 2.8.0 · opencode 2.1.4。
> 探测工具：[tools/acp-probe.mjs](../tools/acp-probe.mjs)（只发 initialize / session/new，不发 prompt，不消耗 token）。
>
> **状态更新（2026-11-30，v0.6.0）**：本文的迁移建议已落地——agy/kimi/opencode 已迁 ACP，并新增第五家 dsh（DeepSeek Harness，原生 ACP）；codex 按本文结论维持 exec。协作架构设计见 [orchestration.md](orchestration.md)。
>
> **状态更新（2026-12-11，v0.8.0）**：codex/claude 的 exec prompt 改走 stdin；
> 只读、worktree、并发上限、清理、失败分类、图片附件已落地。真实 ACP 探测显示
> agy/opencode 的 plan mode 可用，kimi 2.10 的 set_mode plan 返回 internal error，
> dsh 不实现 set_mode——只读能力按此在 `list_agents` 中如实标注。

## 结论

| Agent | 当前接入（adapters.mjs） | 原生 ACP | 目标协议 |
|---|---|---|---|
| antigravity (`agy`) | 一次性 `-p --output-format json`，跑完解析单个结果对象 | **有**：`agy acp`（stdio JSON-RPC） | **ACP** |
| kimi | 一次性 `-p --output-format stream-json`，NDJSON 流 | **有**：`kimi acp`（stdio JSON-RPC） | **ACP** |
| opencode | 一次性 `run --auto --format json`，NDJSON parts | **有**：`opencode acp`（stdio JSON-RPC） | **ACP** |
| codex | 一次性 `exec --json --sandbox danger-full-access`，JSONL 事件流 | **无** | 维持官方 headless：`codex exec --json`（见下文专项） |

原则与用户口径一致：**能走 ACP 的走 ACP（三家都已原生支持，且握手实测通过）；走不了 ACP 的 codex 维持官方推荐的 headless 协议**，第三方适配器只作为可选项记录。

## ACP 是什么、为什么值得迁

ACP（Agent Client Protocol）是 Zed 发起、JetBrains 共同维护的开放协议（Apache-2.0，对标 LSP 的思路解耦 agent 与客户端），stdio 上跑 JSON-RPC 2.0（ndjson 分帧），协议版本 1。官方 SDK 有 TypeScript / Python / Rust / Kotlin / Java。

对 agent-bridge 的价值，对照现状：

| 能力 | 现状（4 套私有输出格式） | ACP |
|---|---|---|
| 执行 | spawn → 跑完 → 从 stdout 解析最终结果 | `session/prompt`，过程事件走 `session/update` 推送 |
| 进度 | 只能看原始 stdout 尾巴 | `agent_message_chunk` / `tool_call` 结构化更新 |
| 取消 | SIGTERM 整个进程组 | 协议内 cancel（可保留 SIGTERM 兜底） |
| 续聊 | 各家私有 flag（`resume` / `-S` / `--session` / `--conversation`） | `session/load`（resume 能力已在 initialize 里声明） |
| 权限 | 各家私有全自动 flag（且会漂移，codex `--full-auto` 已废） | 统一：`session/request_permission` 由 bridge 自动批准 |
| 模型/档位 | 各家私有 flag | configOptions / setSessionMode 类配置接口（见各家实测） |
| 接入代码 | adapters.mjs 四个 parse() + 四个 buildRun/buildResume | 一个 ACP client + 每家的启动参数和小差异 |

迁移后 `adapters.mjs` 收敛成「启动参数 + 能力差异表」，协议解析只写一份。

## 各家实测

### antigravity（agy）→ ACP ✅

- 启动：`agy acp`（默认 stdio JSON-RPC）。无人值守：`--dangerously-skip-permissions`；`--agent` 选 agent；`--process-per-session` 让每个 session 跑在独立 worker 里（并行委托时值得开）；`--add-dir` 扩展工作目录。
- `initialize` 实测返回：`agentInfo: "Antigravity ACP Server" 1.5.17`；`loadSession: true`；`sessionCapabilities: {resume, close, load, list, additionalDirectories}`；`promptCapabilities: {image, embeddedContext}`；`_meta.antigravity: {tier, systemPrompt.append}`。
- agy 基于 Gemini CLI 代码库，Gemini CLI 的 ACP 文档基本适用：`prompt` / `cancel` / `loadSession` / `setSessionMode`（审批档位）/ `unstable_setSessionModel`（切模型）/ `authenticate`。
- 备选（非 ACP）：`--output-format stream-json` + `--input-format stream-json`（stdin 每行一条 NDJSON 消息即一轮对话）——双向流式但语义仍是「逐行跑」，不如 ACP 干净。
- 开发时验证：`session/new` 的响应形态（本次探测窗口内未取到）；模型选择走 `unstable_setSessionModel` 还是启动参数。

### kimi → ACP ✅

- 启动：`kimi acp`。`--login`（设备码登录后退出，供 ACP terminal-auth 用）。
- `initialize` + `session/new` 实测通过。`session/new` 直接返回可用配置项（这正是模型/档位选型机制）：
  - **model**：select，当前 `kimi-code/kimi-for-coding`（K2.8 Preview），候选含 K2.7 Highspeed / K3 / K3.1 Pro / GLM-5.3 等；
  - **thinking**：low / high / max；
  - **mode**：default / plan / auto / **yolo**（全自动，对应现在的无人值守档）。
- 会话管理：`sessionCapabilities {list, resume, close, delete, fork}`；图片 prompt、MCP server 转发（http/sse）。
- 未登录时返回 `AUTH_REQUIRED`（-32000），bridge 应把它翻译成「先 `kimi login`」（同现有 authHint 的语义）。
- 文档：[kimi acp 子命令](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp.html)、[IDE 接入指南](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/ides.html)。

### opencode → ACP ✅

- 启动：`opencode acp`（`--login` 同理）。注意 ACP 模式起的是**私有 server 进程**，不是共享后台服务。
- `initialize` + `session/new` 实测通过。`session/new` 返回 model select（很长的 provider/model 列表，当前值 `opencode-go/deepseek-v4.1-flash`，与 `~/.config/opencode/opencode.jsonc` 的默认值一致）、`_meta: {"opencode/child-session-updates": true}`（子 session 更新会汇入父 session——委托型任务要处理这种嵌套更新）。
- 官方文档列出的 ACP 特性：session 的 create/load/resume/fork/list/close/delete；model/effort/agent 配置且变更会推送；slash command（含 `/compact`）；按 session 挂 MCP server；权限请求带 diff（allow-once / always / reject）；usage 上报。
- 文档：[opencode ACP](https://opencode.ai/docs/cli/acp/)、[Zed External Agents](https://zed.dev/docs/ai/external-agents)。

### codex → 维持 `codex exec --json`（无原生 ACP）

- 本机 codex-cli 0.172.0 没有任何 ACP 入口（`codex --help` / `codex exec --help` 均无）。
- OpenAI 官方的 programmatic 接入就是现在的用法：`codex exec` + `--json`（JSONL 事件流：thread.started / item.* / turn.completed），文档见 [non-interactive (exec)](https://developers.openai.com/codex/noninteractive)。
-  ecosystem 共识也是「适配器补 ACP」：Zed 维护的 `zed-industries/codex-acp` 已标记 legacy，现由 [`agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp)（npm `@agentclientprotocol/codex-acp`）接续，构建在 Codex App Server 之上，Zed 出厂内置、ACP Registry 可装。
- 建议：**维持 `codex exec --json` 不动**（官方、零依赖、当前已稳定）；把「接 codex-acp 适配器」列为可选项，等它有明确收益（比如统一权限/续聊语义）再评估。第三方适配器会引入版本耦合（参考 zed#63999 这类 registry/适配器版本错配问题），不值得为统一而统一。

## 对 agent-bridge 的改造建议

1. **runner 增加 ACP client 模式**：spawn `<cli> acp …` → `initialize` → `session/new {cwd}` → `session/prompt` → 收 `session/update` 直到 turn 结束；结果取最后的 agent_message。进程生命周期、任务目录、超时、取消（协议 cancel + SIGTERM 兜底）都不变。
2. **adapters.mjs 收敛**：每家只剩「acp 启动参数 + 无人值守怎么开 + 模型/档位怎么设 + 已知怪癖」；parse()/buildRun()/buildResume() 的 4 套实现退役。exec 路径保留为 per-agent fallback（仅新任务的 ACP 握手失败自动降级；续聊任务不降级，doctor 里加一项 ACP 探测）。
3. **权限统一**：bridge 在 `session/request_permission` 里自动批准（现在的语义就是 full-autonomy）；agy 用 `--dangerously-skip-permissions`，kimi 把 mode 设成 yolo/auto，opencode 自动响应权限请求。
4. **续聊统一**：用 ACP 的 load/resume 能力替换四个私有 flag；task.json 里存 ACP sessionId（现在的 sessionId 字段语义不变，值换成 ACP 的）。
5. **进度直播**：`session/update` 的工具调用/消息分块写进 stdout.log，`task_log` 从此拿到结构化进度（现有「已知边界：不做流式」可以改掉）。
6. **doctor 升级**：对三家做完整 ACP 握手（像 acp-probe 那样，不发 prompt）；flag 漂移检查保留给 codex。
7. **客户端能力声明**：`clientCapabilities.fs` 两项都报 false，让 agent 直接读写磁盘（保持现在的 full-autonomy 语义）；terminal 能力按各家支持再开。

## 待开发时验证的开放问题

- agy 的 `session/new` 响应形态与 configOptions（本次 3s 探测窗口未取到）。
- agy 切模型的确切方法（`unstable_setSessionModel`？启动参数 `--model` 对 `acp` 子命令是否生效）。
- kimi / opencode 的 configOptions 写回用哪个协议方法（session/set_config_option 一类，以 ACP spec v1 为准）。
- 三家对 `NO_PROXY`/代理 env 的继承是否与其 exec 模式一致（理论上同进程同 env，但要在代理机实测一次）。

## 参考

- ACP 协议与生态：[zed-industries/agent-client-protocol](https://github.com/zed-industries/agent-client-protocol)、[Zed ACP](https://zed.dev/acp)、[Zed External Agents](https://zed.dev/docs/ai/external-agents)、[ACP Registry 上线公告](https://zed.dev/blog/the-acp-registry-is-live)
- Gemini CLI ACP 模式（agy 同源）：[acp-mode.md](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md)、[geminicli.com 文档](https://geminicli.com/docs/cli/acp-mode/)
- Kimi：[kimi acp 子命令](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp.html)、[IDE 接入](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/ides.html)、[MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code)
- OpenCode：[opencode ACP 文档](https://opencode.ai/docs/cli/acp/)
- Codex：[codex exec 官方文档](https://developers.openai.com/codex/noninteractive)、[codex-acp 适配器](https://github.com/zed-industries/codex-acp)
