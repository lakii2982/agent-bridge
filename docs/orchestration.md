# 协作架构：Claude 单入口，五家 agent 协同

> 2026-11-30，随 v0.6.0（全员 ACP 化 + 接入 dsh）落地。本文回答两个问题：
> 怎样设计协作模式才能**最大程度发挥各家天生能力**，以及**最大限度利用各家订阅额度**。

## 0. 一句话结论

可行，且已经实现：Claude（桌面版 / Code / Codex 宿主）通过 agent-bridge 这一个 MCP
入口调度本机五家 agent CLI。四家走统一的 ACP 协议栈，codex 走官方 exec。调度器不是
某个新写的路由进程，而是 **Claude 自己**——MCP 提供能力画像（`list_agents`）与任务
生命周期（delegate/status/result/resume/cancel），路由决策由持有完整上下文的编排者
做出。这是刻意的架构选择：硬编码的路由器会过时，而 Claude 的判断力不会。

## 1. 分层

```
用户
  │ 自然语言
  ▼
Claude（编排者）── 拆解、brief、路由、终审、集成；唯一持有用户意图
  │ MCP (stdio)：list_agents / delegate_task / task_result / resume_task / ...
  ▼
agent-bridge（bridge.mjs → runner.mjs）── 任务生命周期、落盘、超时、取消、降级
  │ 统一 ACP client（lib/acp.mjs）          │ codex exec --json（官方 headless）
  ▼                                          ▼
kimi · opencode · antigravity · dsh        codex
  │ 各自订阅 / 余额，各自 5h 窗口或按量计费
  ▼
真实文件系统（cwd 隔离）
```

新增第六家（gemini-cli、qwen……）= adapters.mjs 里加一份差异表（启动参数、登录探测、
怪癖），协议代码零新增。

## 2. 角色映射：各家天生能力

| 角色 | 工具 | 为什么是它 |
|---|---|---|
| 编排 / 拆解 / 集成 / 终审 | **Claude 本会话** | 唯一持有用户意图与全局上下文的一方。拆解质量决定一切；终审必须由不放水的一方做 |
| 外科手术式改码 | **codex** | 精准 diff、仓库级重构、干净的最终答复；`turn.completed` 自带 token 用量上报 |
| 大上下文阅读 / 长程分析 | **kimi** | K 系最大 1M 上下文，长程 agent 行为强；ACP configOptions 还能切 GLM-5.3 与 thinking 档位 |
| 多模态 / UI / 浏览器操作 | **antigravity** | Gemini/Claude 模型 + 内置浏览器、电脑操作、子代理；`--process-per-session` 天然适合并行 |
| 多模型兜底池 | **opencode** | provider 无关，ACP 模型列表最长（github-copilot/* 等）；BYOK 模型完全不占订阅额度 |
| 高性价比执行 / 攻坚 | **dsh** | DeepSeek 官方 API 与账号余额双通道；flash 便宜快、v4-pro 攻坚；reasoning_effort 四档可调 |

## 3. 额度最大化六策略

1. **分级路由。** 机械/批量活走不占订阅的通道（opencode BYOK、dsh flash、kimi 订阅），
   旗舰档（codex 默认、dsh v4-pro、agy 高 effort）只给硬任务。Claude 自己的轮次也是
   额度——外包越彻底，编排者额度越省。
2. **并发铺开。** 五家订阅 = 五条独立额度管道，各有自己的重置窗口。独立任务 fan-out
   同时派发，等效吞吐 ≈5×；同一家的并发任务注意 cwd 隔离。
3. **续聊复用。** `resume_task` 沿用厂商会话上下文，追问不必重读仓库——省对方额度，
   也省 brief 的写作成本。ACP 化后 sessionId 在 `session/new` 时即落盘，中途被杀也能续。
4. **降级链。** 429 / 未登录 / 配额耗尽时，按 `error` 与 `stderr_tail` 判断原因，换一家
   重派同一 brief（不要原地重试）。推荐顺序：codex ↔ dsh-v4-pro 互换（代码）、
   kimi ↔ opencode 互换（阅读）、任意家 → opencode BYOK（兜底）。
5. **订阅型与余额型混用。** codex/kimi/agy 是订阅窗口（5h/周），dsh/opencode 是按量或
   自带 key——把深夜批量、高峰溢出、不紧急任务导向余额型通道，订阅额度留给交互时段。
6. **用量可视。** ACP 任务已把各家上报的 token usage 存进 task.json（`usage` 字段），
   codex exec 的 `turn.completed` 也有。累计消耗可查 `~/.agent-bridge/tasks/*/task.json`，
   为 Phase 2 的 usage_report 工具备好了数据。

## 4. 编排模式库

| 模式 | 做法 | 适用 |
|---|---|---|
| **Fan-out** | N 个独立子任务派给 N 家并行，各自 cwd 隔离 | 批量迁移、多模块并行改造 |
| **评审互换** | A 家实现、B 家 review（不同模型家族，避免自我盲区） | 高风险改动、安全相关 |
| **流水线** | kimi 读全库出分析 → Claude 拆解 → codex 实现 → dsh 补测试/文档 | 大型特性 |
| **蓝图-施工分离** | Claude 把 brief 一次写全（文件、约束、验收标准），施工者一次做对 | 一切委托——减少 resume 轮次就是省额度 |
| **交叉验证** | 同一问题派两家，比对答案 | 方案选型、疑难 bug 定位 |

## 5. 工程保障（v0.6.0 已落地）

- **协议统一**：四家 ACP（initialize → session/new|load|resume → prompt →
  session/update），一套 client 代码；codex 维持官方 exec。
- **无人值守**：bridge 自动批准所有 `session/request_permission`；kimi 额外
  `session/set_mode yolo`；agy 启动带 `--dangerously-skip-permissions`。
- **自动降级**：ACP 握手失败自动回退该家 exec 模式（task.json 记 `fallbackFrom`），
  `AGENT_BRIDGE_PROTOCOL=exec` 可全局强制。
- **可观测**：结构化进度（tool_call / plan / permission / usage）写进 stdout.log，
  `task_log` 实时可看；`stop_reason` 与 `usage` 入 task.json。
- **可验证**：doctor 对四家做真实 ACP 握手（不耗 token），并对每家核对 CLI flag
  漂移；129 项 mock 测试覆盖协议、降级、取消、恢复。

## 6. 演进路线（未实现，按价值排序）

- **Phase 2 — usage_report 工具**：聚合 task.json 的 usage/duration，回答「这周各家
  各跑了多少、谁家额度快见底」。数据已在落盘，只差一个聚合视图。
- **Phase 3 — route_task 声明式派活**：`{intent, difficulty, needs}` → 按能力画像 +
  近期失败率 + 用量自动选家。等 Phase 2 的数据积累够了再做，避免拍脑袋路由表。
- **Phase 4 — worktree 隔离与并发上限**：委派时自动开 git worktree，并行任务零互踩；
  每家并发上限防止单家窗口被打爆。
- **codex ACP 适配器**（`@agentclientprotocol/codex-acp`）：仅当统一权限/续聊语义带来
  明确收益时再评估；第三方适配器的版本耦合成本见 protocol-analysis.md。

## 7. 反模式（别这么做）

- **给 Claude 自己干粗活**：编排者逐文件读代码 = 烧最贵的额度做最便宜的事。
- **同家串行排队**：五家并行是免费的吞吐，别把任务都堆给一家等 5h 窗口。
- **一句话 brief**：「帮我改下 bug」式委托必然多轮 resume，比一次写全贵得多。
- **无人值守派修改任务却不隔离目录**：并行任务共用 cwd 会互踩；要么串行要么隔离。
