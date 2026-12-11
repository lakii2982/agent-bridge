# 多宿主协作：Antigravity / Claude Code / Codex / DSH 任选入口，六家 agent 协同

> 2026-12-07，随 v0.7.0（四宿主原生插件 + 第六家 claude）落地。本文回答两个问题：
> 怎样设计协作模式才能**最大程度发挥各家天生能力**，以及**最大限度利用各家订阅额度**。

## 0. 一句话结论

可行，且已经实现：Antigravity、Claude Code/Desktop、Codex、DSH 四个宿主通过各自的
原生插件加载同一个 agent-bridge MCP server，再由它调度本机六家 agent CLI
（`codex`、`claude`、`kimi`、`opencode`、`antigravity`、`dsh`）。四家走统一的 ACP
协议栈（kimi / opencode / antigravity / dsh），codex 走官方 `codex exec --json`，
claude 走 `claude -p --output-format json`。调度器不是某个新写的路由进程，而是
**持有用户意图的宿主模型自己**——MCP 提供能力画像（`list_agents`）与任务生命周期
（delegate/status/result/resume/cancel），路由决策由持有完整上下文的编排者做出。
**任一宿主都可以当唯一入口**；硬编码的路由器会过时，而编排者的判断力不会。

## 1. 分层

```
用户
  │ 自然语言
  ▼
任一宿主（Antigravity / Claude / Codex / DSH）── 拆解、brief、路由、终审、集成；唯一持有用户意图
  │ MCP (stdio)：list_agents / delegate_task / task_result / resume_task / ...
  ▼
agent-bridge（bridge.mjs → runner.mjs）── 任务生命周期、落盘、超时、取消、降级
  │ 统一 ACP client（lib/acp.mjs）          │ codex exec --json · claude -p --output-format json
  ▼                                          ▼
kimi · opencode · antigravity · dsh        codex · claude
  │ 各自订阅 / 余额，各自 5h 窗口或按量计费
  ▼
真实文件系统（cwd 隔离）
```

宿主只负责「加载 MCP server + 提供编排智能」；目标 CLI 的发现、启动、协议、落盘都在
agent-bridge 内。换宿主不改变可用的 worker 集合。再新增一家（gemini-cli、qwen……）=
`adapters.mjs` 里加一份差异表（启动参数、登录探测、怪癖），协议代码零新增。

## 2. 角色映射：各家天生能力

| 角色 | 工具 | 为什么是它 |
|---|---|---|
| 编排 / 拆解 / 集成 / 终审 | **宿主模型本会话**（Antigravity / Claude / Codex / DSH 任一） | 唯一持有用户意图与全局上下文的一方。拆解质量决定一切；终审必须由不放水的一方做 |
| 深度推理 / 代码评审 / 架构批评 | **claude** | Claude Code CLI：多文件工程与 review 强，`-p` 返回 JSON 并带 token 用量，`--resume` 可续聊；适合给跨厂商方案做第二意见 |
| 外科手术式改码 | **codex** | 精准 diff、仓库级重构、干净的最终答复；`turn.completed` 自带 token 用量上报 |
| 大上下文阅读 / 长程分析 | **kimi** | K 系最大 1M 上下文，长程 agent 行为强；ACP configOptions 还能切 GLM-5.3 与 thinking 档位 |
| 多模态 / UI / 浏览器操作 | **antigravity** | Gemini/Claude 模型 + 内置浏览器、电脑操作、子代理；`--process-per-session` 天然适合并行 |
| 多模型兜底池 | **opencode** | provider 无关，ACP 模型列表最长（github-copilot/* 等）；BYOK 模型完全不占订阅额度 |
| 高性价比执行 / 攻坚 | **dsh** | DeepSeek 官方 API 与账号余额双通道；flash 便宜快、v4-pro 攻坚；reasoning_effort 四档可调 |

## 3. 额度最大化六策略

1. **分级路由。** 机械/批量活走不占订阅的通道（opencode BYOK、dsh flash、kimi 订阅），
   旗舰档（codex 默认、claude 深度推理、dsh v4-pro、agy 高 effort）只给硬任务。宿主
   自己的轮次也是额度——外包越彻底，编排者额度越省。
2. **并发铺开。** 六家 CLI 最多是六条独立额度管道，各有自己的重置窗口。独立任务
   fan-out 同时派发，等效吞吐 ≈6×；同一家的并发任务注意 cwd 隔离。若宿主本身就是
   Claude，`claude` target 与宿主共享同一份 Anthropic 订阅，不要把这两条当成独立额度；
   从其余三个宿主出发时，它可以算另一条。
3. **续聊复用。** `resume_task` 沿用厂商会话上下文，追问不必重读仓库——省对方额度，
   也省 brief 的写作成本。ACP 化后 sessionId 在 `session/new` 时即落盘，中途被杀也能续；
   codex 走 `codex exec resume`，claude 走 `--resume`。
4. **降级链。** 429 / 未登录 / 配额耗尽时，按 `failure_kind`、`error` 与 `stderr_tail`
   判断原因，换一家重派同一 brief（不要原地重试）。推荐顺序：codex ↔ claude 互换（实现/评审）、
   codex ↔ dsh-v4-pro 互换（代码）、kimi ↔ opencode 互换（阅读）、antigravity ↔ claude
   互换（整体方案/多模态评审）、任意家 → opencode BYOK（兜底）。
5. **订阅型与余额型混用。** codex/claude/kimi/agy 是订阅窗口（5h/周），dsh/opencode 是
   按量或自带 key——把深夜批量、高峰溢出、不紧急任务导向余额型通道，订阅额度留给交互时段。
6. **用量可视。** ACP 任务已把各家上报的 token usage 存进 task.json（`usage` 字段），
   codex 的 `turn.completed` 与 claude 的 JSON 结果也有。`usage_report` 按 agent × 天/周
   聚合，`list_agents` 每家带 7 天 `recent_usage`——批量派活前先看哪条通道最近失败率高、
   失败原因是什么、token 烧得猛。**注意：没有 CLI 暴露剩余订阅额度或窗口重置时间，
   `recent_usage`/`quota_hint` 只是本地历史统计，不是配额读数。**
7. **并发与隔离。** 每家默认最多 4 个并发任务（`AGENT_BRIDGE_MAX_CONCURRENCY`）；
   同一仓库的并行写任务用 `worktree:true`，不要共用 cwd。只读评审用
   `permission:"read-only"`：codex/claude 用厂商 flag，agy/opencode 的 plan 模式
   实测可用，kimi 2.10 的 plan set_mode 会报 internal error、dsh 没有 set_mode——
   这两家会安全失败，不会退回全权。

## 4. 编排模式库

| 模式 | 做法 | 适用 |
|---|---|---|
| **Fan-out** | N 个独立子任务派给 N 家并行，各自 cwd 隔离 | 批量迁移、多模块并行改造 |
| **评审互换** | A 家实现、B 家 review（不同模型家族，避免自我盲区） | 高风险改动、安全相关 |
| **流水线** | kimi 读全库出分析 → 宿主拆解 → codex 实现 → claude 评审 → dsh 补测试/文档 | 大型特性 |
| **多宿主接力** | 在 A 宿主编排，B 宿主/CLI 执行，C 家评审；靠自包含 brief + 绝对 `cwd` 传递上下文 | 跨 app 协作、换窗口/换机器继续 |
| **蓝图-施工分离** | 宿主把 brief 一次写全（文件、约束、验收标准），施工者一次做对 | 一切委托——减少 resume 轮次就是省额度 |
| **交叉验证** | 同一问题派两家，比对答案 | 方案选型、疑难 bug 定位 |

## 5. 工程保障（v0.8.0 已落地）

- **四宿主原生接入**：Claude（本地市场 + 插件）、Codex（市场 + 缓存插件）、
  Antigravity（`$AGY_CONFIG_DIR/plugins/agent-bridge` 软链 + 生成的 `mcp_config.json`）、
  DSH（profile `node_modules` 软链 + `package.json` 的 `dsh.profile.bundles` + 技能软链）。
  一个 `install.sh` 全部幂等装好，缺哪个 CLI 就跳过哪个；`uninstall.sh` 可逆地移除注册与软链。
- **协议统一**：四家 ACP（initialize → session/new|load|resume → prompt →
  session/update），一套 client 代码；codex 维持官方 exec，claude 走 `-p` JSON exec。
  四家 ACP 与 claude/codex 的 prompt 都走 stdin 或协议帧，不依赖 argv。
- **无人值守**：bridge 自动批准所有 `session/request_permission`；kimi 额外
  `session/set_mode yolo`；agy 启动带 `--dangerously-skip-permissions`；claude 带
  `--dangerously-skip-permissions`。`permission:"read-only"` 是显式的受限档位。
- **自动降级（仅新任务）**：新任务的 ACP 握手失败会自动回退该家 exec 模式
  （task.json 记 `fallbackFrom`）；续聊任务永不降级，dsh 没有 exec 续聊，
  强设 `AGENT_BRIDGE_PROTOCOL=exec` 会让它的 `resume_task` 直接失败。只读任务在没有
  只读 exec 能力时拒绝降级。
- **状态可信**：task.json 写入走按任务锁 + 原子 rename + 终态 CAS；runner 失联时
  reconcile 为 `interrupted` 并清理可确认身份的孤儿进程组；取消前校验 runner 身份。
- **可观测**：结构化进度（tool_call / plan / permission / usage）写进 stdout.log，
  `task_log` 实时可看；`stop_reason`、`usage`、`failure_kind`、`model_applied` 入
  task.json；上下文占用与计费 token 分开统计。
- **多模态**：`images` 支持 codex `--image` 与 kimi/antigravity/opencode 的 ACP
  image block；claude 的 `-p` 文本路径和 dsh 会明确拒绝附件。
- **可治理**：`cleanup_tasks` 清理旧任务/worktree/scratch（默认 dry-run）；
  `AGENT_BRIDGE_RETENTION_DAYS` 可选自动保留期。
- **可验证**：doctor 对四家 ACP 做真实握手（不耗 token），smoke 走各自主路径，
  对每家核对 CLI flag 漂移；mock 测试覆盖协议、降级、取消、恢复、只读、worktree、
  并发上限、清理、失败分类与多宿主清单。

## 6. 演进路线（未实现，按价值排序）

- **Phase 5 — route_task 声明式派活**：`{intent, difficulty, needs}` → 按能力画像 +
  近期失败率/失败分类 + 用量自动选家。`usage_report` 的 `failure_kinds` 与
  `recent_usage` 数据已经够用，下一步是把它接进路由。
- **Phase 6 — 厂商额度读数**：目前没有任何 CLI 暴露剩余订阅额度/重置时间；
  如果将来有官方 API，再把 `recent_usage` 升级成真正的 quota 感知。
- **codex ACP 适配器**（`@agentclientprotocol/codex-acp`）：仅当统一权限/续聊语义带来
  明确收益时再评估；第三方适配器的版本耦合成本见 protocol-analysis.md。
- **MCP 事件推送**：把 task 状态变化从轮询改成 MCP notifications，宿主不必反复
  `task_result`；当前保持轮询是为了兼容所有宿主的 2024-11-05 stdio 实现。

## 7. 反模式（别这么做）

- **给宿主模型自己干粗活**：编排者逐文件读代码 = 烧最贵的额度做最便宜的事。
- **同家串行排队**：六家并行是免费的吞吐，别把任务都堆给一家等 5h 窗口。
- **一句话 brief**：「帮我改下 bug」式委托必然多轮 resume，比一次写全贵得多。
- **无人值守派修改任务却不隔离目录**：并行任务共用 cwd 会互踩；要么串行要么隔离。
