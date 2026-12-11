# 更新日志

记录每个版本的改动，新的在最上面。版本号写在 `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`、`.codex-plugin/plugin.json`、`plugin.json`、`package.json` 和 `server/bridge.mjs` 的 `VERSION`，发版时一起改（`test/run.sh manifests` 会核对）并打 `vX.Y.Z` 标签。

## [0.8.0] - 2026-12-11

### 修复（正确性与安全）

- **终态不可变**：新增 `transitionTask` compare-and-set。`createTask` 的
  `starting → running` 只在任务仍为 `starting` 时生效，runner 抢先写下的
  `succeeded/failed/canceled` 不会再被迟到的 `running` 覆盖；终态任务不会被
  `liveStatus` 误判为 `interrupted`。
- **取消前校验进程身份**：`cancel_task` 先 reconcile，再用 `ps lstart` 校验
  `runnerPid` 仍是任务创建时启动的那个进程；PID 复用或 runner 已死时只标记
  canceled，不向可能已被复用的进程组发信号。`liveStatus` 的 liveness 判断同样校验身份。
- **孤儿进程组回收**：runner 记录 `childPid/childPgid/childStartedAt`；runner 被
  强杀后，bridge 在 reconcile 时向可确认身份的 detached CLI 进程组发 SIGTERM，
  2 秒后 SIGKILL，避免「任务显示 interrupted、agent 还在改文件」。
- **ACP stopReason 语义**：只有 `end_turn`（或无 stopReason 的 exec 成功）判成功；
  `refusal/refused/max_tokens/max_turn_requests` 判失败，`cancelled` 判 canceled，
  未知值判失败并保留 stopReason——被截断/拒答的 turn 不再被报告为成功。
- **ACP resume 恢复配置**：`session/load` / `session/resume` 响应里的
  configOptions/modes 会被读取；续聊的 model 重新匹配并下发，kimi 的 `plan/yolo`
  模式也会重新设置。模型列表非空但匹配不到时任务失败，不再静默使用默认模型。
- **runner 异常状态可诊断**：任务落盘 `failure_kind`（auth / rate_limit / quota /
  network / model / capability / protocol / cli_missing / parse / canceled /
  timeout / interrupted / unknown），`task_result`、`task_status`、`usage_report`
  均可见。
- **usage 迟到更新不再覆盖计费数据**：ACP usage_update 改为合并；dsh/kimi 在
  turn 响应后补发的上下文占用不会抹掉先前的 input/output。
- **上下文占用不再冒充计费 token**：`normalizeUsage` 把 `used`/`context_used`
  放进独立的 `context` 字段；`usage_report` 单列 `context_usage`，`recent_usage`
  的 token 提示只基于计费字段。计数类字段同时接受数字与数字字符串。
- **大结果读取修正**：`tailFile` 原先会丢弃“起始于窗口内某一行”的前半行；
  当结果是一条超过窗口大小的单行时，唯一换行在末尾，整段会被切成空串。
  现在只有确认后面还有完整行时才丢弃半行，4 MB 上限能如实返回尾部并标记
  `truncated`。
- **doctor 代理凭据脱敏**：doctor 与 `list_agents` 共用 `redactProxyText`，
  打印 `AGENT_BRIDGE_PROXY` 时不再泄露 userinfo。

### 新增

- **`permission: "read-only"`**：codex → `--sandbox read-only`，claude →
  `--permission-mode plan`，ACP agent → `plan` 会话模式。服务端不提供 plan 时
  任务直接失败；只读任务也不会降级到无只读能力的 exec 路径。
- **`worktree: true`**：从 `cwd` 的 git 仓库创建 detached worktree，任务在其中
  运行；源仓库保持干净，worktree 留给用户检查/合并。
- **并发上限**：`AGENT_BRIDGE_MAX_CONCURRENCY`（默认 4，0 = 不限）按 agent 限制
  同时运行的任务；超限返回可操作错误，避免一次 fan-out 打爆单家额度。
- **图片附件**：`delegate_task`/`resume_task` 新增 `images`（绝对路径，png/jpg/webp/gif，
  单张 ≤20 MB）。codex 走 `--image`；kimi / antigravity / opencode 走 ACP image
  content block，并在 initialize 的 `promptCapabilities.image` 为 false 时失败。
  claude 的 `-p` 文本路径与 dsh 不支持附件，直接拒绝；ACP 握手失败时若带图也不会
  降级到无法附加图片的 exec 路径。
- **`cleanup_tasks` 工具**：按保留期删除任务目录、worktree 与 per-task scratch；
  默认 dry-run，running 任务与损坏的 task.json 永不删除。有未提交改动的 worktree
  默认保留（连同 task 目录），只有 `force_worktrees:true` 才强制删除；
  `AGENT_BRIDGE_RETENTION_DAYS` 自动清理会跳过所有 worktree 任务。
- **`recent_usage`**：`list_agents` 的诚实命名（`quota_hint` 保留为兼容别名），
  明确标注 `kind: "task-history"`；补充 `top_failure_kind` 与 `context_usage`。
- **`uninstall.sh`**：可逆移除四个宿主的插件注册与软链，不动 `~/.agent-bridge/tasks`。
- **分页**：`task_status` 支持 `limit`/`offset`（默认 20，最大 200）。
- **安装器 Node 版本检查**：拒绝 Node < 18，并在 < 22.3 时明确提示 DSH bundle
  需要更新 Node。

### 变更

- **长 prompt 走 stdin**：codex 用 `codex exec ... -`，claude 用无位置参数的
  `claude -p`；prompt 不再出现在 argv/`ps`，也不再受单参数长度限制。其余 exec
  agent 仍走 argv，但会按 `AGENT_BRIDGE_MAX_ARGV_BYTES`（默认 96 KB）预检并给出
  可操作错误。
- **resume 继承上下文**：`resume_task` 默认继承父任务的 `agent_name`、`extra_args`、
  `timeout`、`permission`，并允许显式覆盖；task.json 现在持久化这些字段。
- **MCP initialize 返回固定协议版本** `2024-11-05`，不再原样回显客户端可能不支持的版本。
- **`task_result` 的 4 MB 上限显式化**：`full:true` 超过 4 MB 时 `truncated` 为 true
  并给出说明，不再静默截断。
- **相对 `cwd` 直接拒绝**，必须传绝对路径，避免桌面宿主 CWD 不可预测。
- **doctor 复用 `AcpClient`** 做 ACP 握手，`--smoke` 对 ACP agent 走真实 ACP 主路径
  （不再只测 exec 降级），并报告协商到的 modes/configOptions 数量。

### 测试

- 全量 347 项断言通过（manifests 44、e2e 232、resilience 28、proxy 43）。
  新增覆盖：终态 CAS、旧 running 记录的 cancel 不误发信号、孤儿子进程组回收、
  失败分类、ACP `max_tokens/refusal/cancelled/unknown` stopReason、
  `session/resume` 分支、resume 继承 agent_name/extra_args/timeout、resume 重新
  应用 model、read-only 各厂商的 flag/模式与不可强制时的失败、model 拼错失败、
  worktree 隔离、并发上限、cleanup 的 dry-run/删除/启动保留期、prompt 走 stdin、
  codex `--image` 与 ACP image block、缺图能力时失败、`notifications/cancelled`
  结束等待、分页、大结果截断、相对 cwd 拒绝、doctor 的 exec/ACP smoke、
  `recent_usage` 别名与上下文占用分离。
- CI 改为 Node 18/22 矩阵，并对 `install.sh`、`uninstall.sh`、`bin/*.sh`、
  `test/run.sh` 做 `sh -n` 语法检查。

### 实测

- 本机 `doctor --offline` 30 项检查全绿；四家 ACP 真实握手通过，并确认
  kimi/agy 提供 plan、opencode 接受 plan、dsh 不实现 `session/set_mode`。
- 真实一词冒烟：codex（stdin `-`）、claude（stdin `-p`）、kimi（ACP）均返回
  `PONG`，验证了改道后的主路径。

### 文档

- 修正 0.7.1 条目中的两处不一致：锁 stale 回收是 **2 秒**（不是 5 秒）；
  PATH 解析仍用 `-ilc`（交互式 login shell，让 zsh 读 `.zshrc`），不是 `-lc`。
- README/SKILL/orchestration 把 `quota_hint` 改称 `recent_usage` 并明确它是本地
  任务历史；补充只读、worktree、并发上限、清理、失败分类、stdin prompt、
  图片附件与卸载说明。

## [0.7.1] - 2026-12-08

### 修复

- **任务状态写入串行化**：`updateTask` 现在持有按任务粒度的锁文件（`task.json.lock`，`open('wx')` 短退避、2 秒 stale 破除、finally 释放）并合并到磁盘最新的 task.json 上；`liveStatus` 与 `cancel_task` 的读-比较-写也在同一把锁内完成，finish 不再被过期的 cancel/interrupted 写入覆盖。新增跨进程韧性测试：两个 Node worker 各写 100 次不同字段，双方写入全部存活。
- **取消真正走完协议**：收到 SIGTERM/SIGINT 后 runner 先给 ACP 发 `session/cancel`，最多等 2 秒让 prompt 以 `stopReason cancelled` 收尾，再 SIGTERM 进程组、2 秒后 SIGKILL；exec 路径立即发信号、2 秒后 SIGKILL。被取消任务的错误落为 `canceled by user` 而非 `ACP server exited (signal SIGTERM)`；`cancel_task` 只记 `cancelRequestedAt`，锁内重读让 runner 写入的终态优先。
- **损坏 task.json 可诊断**：`readTask` 对每个损坏文件记一次日志并记住 id；task_status 列表在 note/corrupt_task_ids 里报告损坏 id，单个查询给出清晰错误，usage_report 附同样注记。
- **委派任务错误与续聊上下文保留**：Antigravity 的终态错误如实上报、流式 delta 正确拼装；log/result 轮询对缺失任务返回错误而非沉默；ACP resume 失败后不再回退 exec（全新任务保留回退）；codex resume 补上 `--config sandbox_mode="danger-full-access"`（对 codex 0.174.0 实测验证）。
- **代理处理**：SOCKS 走 `ALL_PROXY`；嗅探到的监听端口用有界 HTTP CONNECT 探测验证后才信任，显式 `AGENT_BRIDGE_PROXY` 按原样信任；childEnv 合并顺序修正，HTTP 代理变量不再漏进 SOCKS-only 启动；`list_agents` 输出对代理凭据脱敏。
- **安装器更安全**：重复安装改为 `claude plugin update`（失败回退卸载+安装，再不行给明确警告），文档不再宣称 Claude 插件原地读取（实际是 `~/.claude/plugins/cache/` 缓存副本）；`link_path` 遇到真实文件/目录改为备份成 `<path>.bak.<时间戳>` 而不是 `rm -rf`，legacy 清理同理，保持幂等；删除从未被消费的死文件根目录 `mcp_config.json`；`find_node` 去重为共享的 `bin/find-node.sh`（`bin/launch.sh` 与 `install.sh` 同源引用）。
- **清理无用状态**：删掉无人读取的持久化字段、done 标记和 doctor 空 notes 字段；恢复交互式 login shell 让 zsh 读 `.zshrc`；stale 锁 2 秒后回收并强制 3 秒等待上限；OpenCode 嵌套 part 无可用文本时保留顶层 text。

### 性能

- **list_agents 不再卡住 MCP 循环**：`--version` 探测改为异步并发（单个 5 秒上限），一个慢/挂死的 CLI 不再把 stdio 循环阻塞最长 48 秒；配额聚合按 task id 里的时间戳跳过窗口外的 task.json（留 1 天余量），不再全量扫描。
- **PATH 只解析一次**：bridge 解析一次 PATH 并经 `AGENT_BRIDGE_HOST_PATH` 传给 detached runner，login shell 仍用 `-ilc`（交互式，让 zsh 读 `.zshrc`；保留 6 秒超时与 basePath 兜底）。
- **doctor 并发探测**：agent/help/ACP/网络探测并行，全局 60 秒截止（分项 5/10/10/2.5 秒上限），`--json` 形状与退出码不变；新增 `--strict` 让 doctor 失败以非零退出（默认仍友好返回 0）。
- 只有 codex 跑 `git rev-parse`（唯一读 inGitRepo 的适配器）；ACP 收尾宽限从 3s+1.5s 降到 500ms+500ms，终态更快落盘且仍能捕获迟到的 usage_update；`task_status` 预览改为结果尾部而非前 800 字符。

### 测试

- 全量 278 项断言通过（manifests 43、e2e 172、resilience 20、proxy 43）；新增探测并发/超时、代理脱敏、时间戳窗口过滤、跨进程并发写、ACP 取消到达协议层等覆盖。`package.json` 补 `"engines": {"node": ">=18"}`（DSH 内嵌片段需 Node ≥ 22.3，已在文档说明分界）。

## [0.7.0] - 2026-12-07

### 新增

- **四宿主原生桌面/CLI 插件**：同一份代码现在可以作为原生插件装进 **Antigravity**（CLI / Desktop）、**Codex**（CLI / Desktop）、**Claude Code / Claude Desktop**、**DeepSeek Harness (DSH)**（CLI / Desktop）。四个宿主加载同一个 MCP server、同一套技能，任一宿主都能作为唯一入口调度其余 CLI。
- **第六家 target adapter：`claude`（Claude Code CLI）**：走 `claude -p "<prompt>" --output-format json --dangerously-skip-permissions [--model M]`，解析 JSON 结果中的 `result`、`is_error` 与 `usage`——`is_error` 为真直接判失败，不把错误文本当答案；token 用量随任务落盘；续聊通过 `--resume <session_id>` 沿用同一 Claude Code 会话。它和 `codex` 一样没有原生 ACP，因此走 exec 主路径，并保留了统一的超时/取消/状态机语义。
- **共享图标与各宿主原生清单**：新增 `assets/logo.svg` 作为四宿主共用的方形图标；Codex Desktop 在 `.codex-plugin/plugin.json` 里补充 `interface` 元数据（displayName、logo、defaultPrompt 等）；Antigravity 新增根目录 `plugin.json` 与 `mcp_config.json`；DSH 新增原生 bundle 清单 `package.json`、profile 补丁 `cordis.patch.yml` 和界面文案 `locale/{en,zh}.json`（挂载 `@deepseek-ai/dsh-mcp-client`）。
- **四宿主 `install.sh`**：POSIX `/bin/sh`，幂等；支持 `--no-claude`、`--no-codex`、`--no-agy`（别名 `--no-antigravity`）、`--no-dsh`、`--no-doctor`、`--keep-legacy`。Claude 缺 CLI 只打印友好跳过提示、不再中断；Antigravity 装到 `$AGY_CONFIG_DIR/plugins/agent-bridge`（软链 `plugin.json` / `skills` / `assets` / `README.md`，用 node 安全生成绝对路径的 `mcp_config.json`，不碰用户 `config.json`）；DSH 在每个存在的 desktop/web profile 里软链 `node_modules/agent-bridge` 并原子更新 `dependencies` 与 `dsh.profile.bundles`（不调用会拒绝 desktop profile 的 `dsh plugin add`），同时把技能链进 `$DSH_HOME/skills/agent-bridge`。
- **`SKILL.md` 与文档改为宿主无关**：`skills/agent-bridge/SKILL.md` 不再假设 Claude 是宿主，明确 Antigravity / Codex / Claude Code / DSH 加载时行为一致、任一宿主都能编排其余五家；README、`docs/orchestration.md` 同步改为四宿主入口、六家 worker CLI，并补上 claude 的能力定位、命令与续聊方式。
- **`usage_report` 工具**：按 agent × 天/周聚合任务历史——任务数、成功/失败（`by_status` 全量分布、`failure_rate` 按 failed+timeout+interrupted 除以已终态任务）、时长（合计与均值）、token 用量。各家 usage 字段宽松归一化成 `input`/`output`/`total`（snake_case/camelCase/OpenAI prompt-completion/仅 total 都认；缺 total 时按 input+output 补；实在只有 ACP 上下文窗口占用量 `used`/`size` 时以 `used` 兜底为 total——实测 kimi 只发这种，口径是上下文占用而非计费，仅作量级参考）。task.json 里仍存各家原始形状，归一化只发生在报表侧。默认最近 7 天，`days`（1–730）/`granularity`（day|week，ISO 周）/`agent` 可调；没有 usage 数据的任务单独计数并出注记，不静默当零。
- **`list_agents` 配额提示**：每个 agent 条目新增 7 天 `quota_hint`（任务数、失败率、用量合计，外加一句话——`34 tasks in 7d, 21% failed, 56k tokens`，失败率 ≥34% 或用量 ≥2M tokens 时附「换条通道/分摊负载」建议），批量派活前一眼可比。

### 修复

- **`durationMs` 一直为 null**：runner 在写入 `startedAt` 之前就读了 task 对象，收尾时算不出时长。现在 runner 启动即记录时钟起点，`durationMs` 如实落盘（此前 79 个历史任务全是 null）。
- **exec 路径不落 usage**：`codex exec` 的 `turn.completed` 事件里有 token 用量但从未进 task.json。codex、agy 与 claude 的 exec 解析现在把 usage 带回来，随任务收尾落盘（ACP 路径此前已落）。
- **ACP 迟到的 usage_update 会丢**：有的 vendor（实测 kimi）在 `session/prompt` 响应之后才发 usage 通知，`prompt()` 的早期快照拿不到。runner 收尾改为优先取 ACP client 的最新值（close 的宽限窗口足以让迟到通知进来）。

### 测试

- e2e 新增 usage_report 节：mock ACP server 补发 camelCase `usage_update`，加 4 条合成历史任务（3 天前 OpenAI 形状、10 天前仅 total 形状、running 无终态、ACP 上下文占用量 used/size），覆盖归一化、按天分桶、窗口过滤、周粒度、agent 过滤、缺数据注记与 list_agents 配额提示。全量 129 → 149 项断言。

## [0.6.0] - 2026-11-30

### 新增

- **全员 ACP 化**：kimi / opencode / antigravity 从各家私有 exec 格式迁到原生 ACP（Agent Client Protocol，stdio JSON-RPC）。新增 `server/lib/acp.mjs`——零依赖 ACP client：`initialize` → `session/new`（或续聊 `session/load` / `session/resume`）→ `session/prompt`，答案从 `session/update` 的 `agent_message_chunk` 累积；`session/request_permission` 全部自动批准（保持无人值守语义）；kimi 额外 `session/set_mode yolo`；模型经 `session/set_config_option` 下发（先按 configOptions 的 value/name 模糊匹配，如 dsh 传 `deepseek-v4-pro` 命中 `["deepseek-official","deepseek-v4-pro"]`）。依据与调研见 `docs/protocol-analysis.md`。
- **第五家 agent：dsh（DeepSeek Harness）**：`dsh --profile acp` 原生 ACP（实测握手通过，DeepSeek 官方 API / 账号余额双通道，flash/v4-pro 模型与 off/low/high/max 推理档位走 configOptions）；exec 降级为 `dsh headless`。
- **结构化进度**：ACP 的 tool_call / plan / permission / usage 事件以 JSON 行写进 stdout.log，`task_log` 实时可看；`stop_reason` 与 `usage` 落 task.json（为后续 usage_report 备数据）。ACP 会话 id 在 `session/new` 响应时即落盘——中途被杀也能 `resume_task`。
- **自动降级**：ACP 握手失败（超时、AUTH_REQUIRED、协议错误）自动回退该家 exec 模式并在 stdout.log 留痕（task.json 记 `fallbackFrom: "acp"`）；`AGENT_BRIDGE_PROTOCOL=exec` 可全局强制 exec。四家的 exec 适配器全部保留为降级路径。
- doctor 新增**真实 ACP 握手检查**（initialize + session/new，不发 prompt 不耗 token），网络检查加 `api.deepseek.com`。
- `docs/orchestration.md`：协作架构设计——Claude 单入口编排、五家角色映射、额度最大化六策略、编排模式库、演进路线。

### 变更

- `delegate_task` 的 `model` 对 ACP 四家改走协议协商而非命令行参数；`agent_name` 在 ACP 下仅 antigravity 支持（`agy acp --agent`）。
- agy 的 ACP 启动固定带 `--dangerously-skip-permissions --process-per-session`（每个委托会话独立 worker，并行更安全）。
- task.json 不再截断 prompt 到 8000 字符（ACP 经 stdio 传 prompt，无命令行长度限制）。
- e2e 重写为 ACP 主路径（mock CLI 新增 ACP server 人格：握手、configOptions、权限请求往返、历史回放、降级触发），全量 109 → 129 项断言。

### 实测

- 五家真机 doctor 全绿（含四家 ACP 握手）；dsh 真实冒烟：ACP 委派回答正确，`session/resume` 续聊记得上下文。

## [0.5.0] - 2026-11-27

### 新增

- **Codex 宿主接入**：插件现在同时装得进 Codex CLI——新增 `.agents/plugins/marketplace.json`（codex 市场清单）、`.codex-plugin/plugin.json`（codex 插件清单，指向 `skills/` 与 MCP 声明）和 `.mcp.codex.json`（codex 侧 MCP server：命令用 `./bin/launch.sh` 相对路径 + `cwd: "."`，因为 codex 的 Agent Plugins 校验拒绝绝对命令路径；`default_tools_approval_mode: "approve"` 让 `codex exec` 无人值守可调）。装好后 codex 会话里七个工具全部可用，SKILL.md 作为技能自动注入。已实测：`codex exec` 通过插件 MCP server 调通 `list_agents`。注意 codex 与 Claude 不同，安装时把插件**复制**进 `~/.codex/plugins/cache/…`，改完代码要重跑 `./install.sh` 刷新。
- `install.sh` 新增 codex 段：自动 `codex plugin marketplace add` + `codex plugin add`（每次重跑先卸再装以刷新缓存，市场源路径变更也随之修正）；未装 codex CLI 时跳过，`--no-codex` 可显式关闭。旧手工接入的两样遗留（`config.toml` 的 `[mcp_servers.agent-bridge]`、`~/.codex/agent-bridge/` 副本）自动清理——同名注册会盖掉插件自带的 server。
- `test/manifests.mjs`：双宿主清单一致性测试（名字、四处版本号、市场条目、MCP 声明、启动器可执行位），并入 `test/run.sh`（全量 91 → 109 项断言）。

### 变更

- 安装方式改为本地插件市场：新增 `.claude-plugin/marketplace.json`（市场名 `agent-bridge-local`），`install.sh` 重写为 `claude plugin marketplace add` + `claude plugin install agent-bridge@agent-bridge-local`（用户级）。插件直接从本目录读取，改完代码新会话即生效，MCP server 和技能由插件自带，不再需要复制文件或手工注册。安装后插件和 MCP server 在桌面版的插件/MCP 界面可见（重启桌面版后）。
- `install.sh` 默认清理旧安装器的三样遗留：用户级 `agent-bridge` MCP 注册、`~/.claude/plugins/agent-bridge/` 文件副本、`~/.claude/skills/agent-bridge/` 技能副本（插件已全包，留着会显示成重复项）。`--keep-legacy` 可保留。`--target`、`--no-skill`、`--no-mcp`、`--re-register` 随之移除。
- 项目改为在本目录独立维护：本地 git，不推远端。此前的三个版本以快照形式导入为最初三个提交（`v0.2.0`、`v0.3.0`、`v0.4.0`），之后的改动从这里接着记。
- `install.sh`：对 `claude` CLI 的调用改在 `/` 下执行，避免工作目录里的 `.mcp.json`（如本仓库自带的那份）干扰对用户级注册的读取。
- `test/run.sh` 默认把 `SHELL` 指向空路径：本机装了真实 CLI 时 mock 不再被登录 shell 的 PATH 盖掉。此前要手工写成 `SHELL=/nonexistent ./test/run.sh`。

### 新增

- `.claude/settings.json`：把 `agent-bridge` 加进 `disabledMcpjsonServers`。在本目录作为 Claude Code 工作目录开发时，`.mcp.json` 里的 server 定义（含只在插件模式下有效的 `${CLAUDE_PLUGIN_ROOT}`）会被当成项目级 MCP 配置，批准后会盖掉用户级注册；此文件让 Claude 在本目录拒绝加载它。
- `docs/protocol-analysis.md` + `tools/acp-probe.mjs`：四个接入 agent 的协议现状盘点。agy / kimi / opencode 三家均有原生 ACP（stdio JSON-RPC，握手实测通过），codex 无原生 ACP、维持官方 `codex exec --json`。含 runner 改 ACP client 的迁移建议与开放问题清单。

## [0.4.0] - 2026-11-26

### 新增

- `antigravity` 适配器（`agy`）：`-p` 无人值守运行、`--conversation <id>` 续聊（没有 id 时退化为 `--continue`）、`--model` / `--agent` / `extra_args` 透传。

### 修复

- `doctor` 改用 `spawnSync` 并合并 stdout 与 stderr。`agy --help` 把用法打到 stderr 且 exit 0，原先在成功路径上只取 stdout，误报「printed nothing」。

## [0.3.0] - 2026-11-25

### 变更

- 移除 `dsh`（DeepSeek Harness）适配器。

### 新增

- 代理解析加入 launchd 层：每次启动读 `launchctl getenv`，拿到的是当前端口，不受本进程启动时继承的旧值影响。
- 候选代理先做 TCP 存活校验，连不上就跳过并记进 `detail`。
- 端口嗅探用 `lsof` 找 QuickQ / Clash 等代理进程实际监听的端口，随机端口也能找到。

### 修复

- 解析结果为直连时，从子进程环境里删除 `HTTPS_PROXY` 等六个变量。原先只是覆盖，死代理会继续泄漏进去。
- `codex exec resume` 不再传 `--sandbox`（0.166 起报 exit 2）。

## [0.2.0] - 2026-11-25

- 首个版本：MCP server（`bridge` / `runner`）、`codex` / `kimi` / `opencode` / `dsh` 四个适配器、代理解析（显式 → 环境变量 → 系统 → 端口嗅探）、`doctor` 自检、mock CLI 测试和 `install.sh`。
