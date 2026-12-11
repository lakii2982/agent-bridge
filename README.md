# agent-bridge

把本机已装的 agent CLI 变成**任意宿主**都能异步委托的**外部子代理**。

宿主自己的 shell 往往跑在隔离沙箱里，够不到你 Mac 上的二进制。这个插件自带一个跑在**宿主机**上的 MCP server，由它去 spawn 真正的 CLI，所以委托真的落在你的文件系统上，用的是别家模型。

支持六个目标 CLI：`codex`、`claude`（Claude Code CLI）、`kimi`（Kimi Code CLI）、`opencode`、`antigravity`（Google Antigravity CLI，`agy`）、`dsh`（DeepSeek Harness）。

其中四家原生说 **ACP**（Agent Client Protocol）：bridge 作为 ACP client 驱动完整会话（`session/new` → `session/prompt`，进度走 `session/update`，续聊走 `session/load`/`session/resume`），权限请求由 bridge 自动批准。codex 没有原生 ACP，维持官方 `codex exec --json` headless 协议；claude 走 `claude -p --output-format json`。新任务的 ACP 握手失败时会自动降级到该家的 exec 一次性模式（续聊任务永不降级）。多入口协作与额度调度的设计见 [docs/orchestration.md](docs/orchestration.md)。

插件同时适配**四个原生宿主**：**Claude Code / Claude Desktop**、**Codex CLI / Codex Desktop**、**Antigravity CLI / Antigravity Desktop**、**DeepSeek Harness (DSH) CLI / Desktop**。同一份代码、同一个 MCP server——装到哪边，哪边就能用全部九个工具委托其余五家 CLI（也可以委托宿主自己那一家的另一个进程）。任一宿主都能作为唯一入口完成拆解、路由、终审与集成。

## 一条命令装好

```bash
git clone https://github.com/lakii2982/agent-bridge.git
cd agent-bridge
./install.sh
```

一次安装给四个宿主各装一份（没装的宿主自动跳过，缺 `claude` CLI 也不再中断），重复执行是幂等的：

| 做什么 | 落在哪 | 说明 |
|---|---|---|
| 注册 Claude 本地市场 | `claude plugin marketplace add <本目录>` | 市场名 `agent-bridge-local`，已存在就跳过；没装 `claude` CLI 只提示跳过，不影响另外三个宿主 |
| 安装 Claude 插件 | `claude plugin install agent-bridge@agent-bridge-local`（用户级） | 插件会被 Claude **复制**进 `~/.claude/plugins/cache/…`（与 Codex 一样，不是就地读取）；已安装时每次重跑 `./install.sh` 都会执行 `claude plugin update` 刷新缓存副本（重启宿主后生效，更新失败会回退卸装重装并明确告警）；MCP server 和技能由插件自带（`.mcp.json`、`skills/`），不再需要手工注册或复制 |
| 注册 Codex 市场 | `codex plugin marketplace add <本目录>` | 读 `.agents/plugins/marketplace.json`；没装 codex CLI 就跳过 |
| 安装 Codex 插件 | `codex plugin add agent-bridge@agent-bridge-local` | codex 也会把插件**复制**进 `~/.codex/plugins/cache/…`（和 Claude 一样是缓存副本，不是就地读取），所以这一步每次重跑都会先卸再装，刷新缓存副本；清单在 `.codex-plugin/plugin.json`，MCP 声明在 `.mcp.codex.json`（codex 的 Agent Plugins 校验只接受 `./` 相对命令，且无人值守需要 `default_tools_approval_mode: "approve"`） |
| 安装 Antigravity 插件 | `$AGY_CONFIG_DIR/plugins/agent-bridge/`（默认 `~/.gemini/config`） | 软链 `plugin.json`、`skills/`、`assets/`、`README.md`；用 node 生成 `mcp_config.json`，MCP 命令是 `/bin/sh` + **绝对路径**的 `bin/launch.sh`；不碰用户的 `config.json`；找到 `agy` 时再尽力执行 `agy plugin enable agent-bridge` |
| 链接 DSH bundle | `$DSH_HOME/profiles/{desktop,web}/node_modules/agent-bridge` | 对已存在且有 `package.json` 的 profile，写入 `dependencies["agent-bridge"] = "link:<本目录>"`，并把 `agent-bridge` 追加进 `dsh.profile.bundles`（保留原有 bundle，2 空格缩进 + 末尾换行，临时文件 + rename 原子落盘） |
| 链接 DSH 技能 | `$DSH_HOME/skills/agent-bridge` -> `<本目录>/skills/agent-bridge` | DSH 的文件系统技能加载器据此发现 `agent-bridge` 技能；`$DSH_HOME/skills` 不存在会创建 |

Antigravity 的 MCP 声明由 node 做 JSON 编码，路径里有空格、引号或中文都不会坏；绝对路径保证 Antigravity Language Server 无论从哪个 CWD 启动都能拉起 bridge。DSH 则**不**调用 `dsh plugin --profile desktop add`——desktop profile 由 Electron 应用独占管理，CLI 变更会被拒绝（`profile "desktop" is managed exclusively by the Electron application`）。这里采用本地 bundle（如 `dsh-sidebar-quota-widget`）的标准做法：软链进 `node_modules` + 更新 `package.json`。

旧版安装器留下的三样东西（用户级 MCP 注册、`~/.claude/plugins/agent-bridge/` 文件副本、`~/.claude/skills/agent-bridge/` 技能副本），更早手工接 codex 的两样（`~/.codex/config.toml` 里的 `[mcp_servers.agent-bridge]`、`~/.codex/agent-bridge/` 文件副本——同名会盖掉插件自带的 server），以及 Antigravity 里作为散装技能存在的 `$AGY_CONFIG_DIR/skills/agent-bridge`（插件已自带），都会被自动清理：软链直接删，真实文件/目录一律**备份**成 `<路径>.bak.<时间戳>`（绝不 `rm -rf`），并提示手动确认。想保留就加 `--keep-legacy`。

装完**自动跑一次全面自检**（`--strict` 可让自检失败时以非零退出码结束）。不碰任务历史（`~/.agent-bridge`）。**已经在运行的会话继续用它启动时的那个 bridge 进程，
新开一个会话才用上新版本；桌面版要重启才能在插件/MCP 界面里看到它。Claude / Codex 侧改了插件代码后要重跑 `./install.sh` 刷新各自的缓存副本（Claude 还需重启宿主）；Antigravity / DSH 直接读本目录，不用重装。**

```bash
./install.sh --no-claude     # 跳过 Claude 插件
./install.sh --no-codex      # 跳过 Codex 插件
./install.sh --no-agy        # 跳过 Antigravity 插件（别名 --no-antigravity）
./install.sh --no-dsh        # 跳过 DSH bundle 和技能链接
./install.sh --no-doctor     # 跳过自检
./install.sh --keep-legacy   # 保留旧安装器留下的文件副本和注册
./install.sh --strict        # 自检失败时以非零退出码结束（默认只告警）
```

卸载用 `./uninstall.sh`（同样支持 `--no-claude` / `--no-codex` / `--no-agy` / `--no-dsh`；
`--keep-marketplaces` 保留本地市场条目）。它只移除插件注册和软链，**不动
`~/.agent-bridge/tasks`**；要丢历史请自己删除或先运行 `cleanup_tasks`。

接别的 MCP 客户端：command 填 `/bin/sh`，args 填 `["<插件目录>/bin/launch.sh"]`。

## 架构

```
Claude / Codex / Antigravity / DSH（任一宿主）
  │ MCP(stdio)
  ▼
bridge.mjs ──spawn(detached)──► runner.mjs ──ACP(stdio JSON-RPC)──► kimi / opencode / agy / dsh
                                      │         └────exec 一次性────► codex / claude（及 ACP 降级）
                                      └─► ~/.agent-bridge/tasks/<id>/
                                            task.json  stdout.log  stderr.log  result.md
```

- **多宿主单入口**：四个宿主加载的是同一份 MCP server；任一宿主都能拆解、派活、取结果。宿主身份不影响目标 CLI 的选择。
- **异步**：`delegate_task` 立刻返回 task_id，任务在独立进程组里跑，可多个并行；每家默认最多 4 个并发任务（`AGENT_BRIDGE_MAX_CONCURRENCY` 可调，0 = 不限），避免一次 fan-out 打爆单家额度。
- **跨重启**：状态落盘，app 重开后照样取结果；runner 被强杀时状态自愈成 `interrupted`，并在能确认身份时清理它遗留的 detached CLI 进程组。终态不可变：迟到的 `running` 写入不会把已完成任务改回去。
- **可取消**：`cancel_task` 先核对 runner 进程身份再发信号（避免 PID 复用误杀），走协议内 `session/cancel`，给 ACP server 约 2 秒收尾，再向进程组发 SIGTERM，约 2 秒后仍不退出则 SIGKILL；被取消的任务以 `error: "canceled by user"` 结束。
- **可续聊**：ACP 任务走 `session/load`（或 `session/resume`）；`codex` 走 `codex exec resume`，`claude` 走 `--resume`。续聊会继承父任务的 `agent_name`、`extra_args`、`timeout` 和 `permission`；ACP resume 会重新读取 load/resume 响应里的 configOptions/modes，模型和只读模式不会悄悄丢。ACP 握手失败时只有**新任务**会自动降级到 exec 一次性模式——**续聊任务永不降级**（dsh 没有 exec 续聊）。
- **权限与隔离**：`permission: "read-only"` 映射到 codex 的 `--sandbox read-only`、claude 的 `--permission-mode plan`，ACP agent 走 `plan` 会话模式（服务端不提供时任务直接失败，不会静默全权运行）；`worktree: true` 会从 `cwd` 的 git 仓库开独立 worktree，并行任务零互踩。
- **图片附件**：`images` 传绝对路径（png/jpg/webp/gif，≤20 MB）。codex 用 `--image`，kimi/antigravity/opencode 走 ACP image content block（运行时核对 `promptCapabilities.image`）；claude 的 `-p` 文本路径与 dsh 不支持附件，直接拒绝，不会静默丢图。
- **可观测**：ACP 的 `session/update`（工具调用、计划、权限决定、usage）以结构化 JSON 行写进 stdout.log，`task_log` 实时可看；`stop_reason`/`usage`/`failure_kind`/`duration_ms` 落 task.json，`usage_report` 按 agent × 天/周聚合历史，上下文窗口占用和计费 token 分开统计。
- **可治理**：`cleanup_tasks` 按保留期清理任务目录（默认 dry-run，running 任务永不删除），`AGENT_BRIDGE_RETENTION_DAYS` 可选自动清理。
- **长 prompt 不再走 argv**：claude 与 codex 通过 stdin 接收 prompt；其余 exec agent 在下发前检查 argv 体积，超限给出可操作错误，避免 `E2BIG` 和 `ps` 泄漏。
- 零依赖：只用 Node 标准库，不需要 `npm install`。

## 前置要求

Node.js 18+（bridge 本体与安装脚本）。注意 DSH bundle 的 `cordis.patch.yml` 内嵌脚本用到 `process.getBuiltinModule`，需要 **Node ≥ 22.3** 的 DSH 运行时；纯用其它三个宿主不受此限。六个 CLI 按需装，缺哪个自检会直接说。

| Agent | 二进制 | 登录 |
|---|---|---|
| codex | `codex` | `codex login`，或 `CODEX_API_KEY` |
| claude | `claude` | 先手动跑一次 `claude` 完成登录（或设 `ANTHROPIC_API_KEY`） |
| kimi | `kimi` | `kimi login`（设备码） |
| opencode | `opencode` | `opencode auth login` |
| antigravity | `agy` | 先手动跑一次 `agy` 交互式登录（凭据进系统钥匙串，本插件不读） |
| dsh | `dsh` | 首次启动 `dsh` 时配置 DeepSeek API key 或账号（`~/.dsh`） |

## 接好线先自检

```bash
node <插件目录>/server/doctor.mjs
```

它会做六件事，任何一项不通都会指名道姓告诉你怎么修：

1. **运行时与 PATH** — node 版本、登录 shell 解析出的 PATH 条目数（桌面 app 的 PATH 往往很短）。
2. **代理** — 代理从哪来（系统/环境变量/显式/端口嗅探）、端口是否真的能连、loopback 是否已排除、各厂商 API 直连通不通。
3. **MCP 自举** — 真的把 bridge 拉起来发一次 `initialize`，确认 server 能响应。
4. **每个 CLI** — 二进制路径、`--version`、本地登录态，以及**拿它自己的 `--help` 逐条核对我适配器里用到的 flag**（厂商改接口时立刻暴露）。
5. **ACP 握手** — 对四家 ACP agent 真发 `initialize` + `session/new`（不发 prompt，不耗 token），验证协议入口与登录态（未登录会返回 AUTH_REQUIRED）。
6. **可选冒烟** — `--smoke codex` 真跑一个一词任务，端到端验证鉴权与网络（会花一两个 token）。

退出码 0 表示能查的都正常。`--json` 给机器读，`--offline` 跳过外网探测。

## 代理是怎么解决的

这是这套东西最容易翻车的地方，所以单独说。这些 CLI 大多是 Node/Rust/Go 程序，**不读 macOS 系统代理设置**，而 QuickQ 这类「系统代理 + 无 TUN」的模式对它们完全隐形。`server/lib/proxy.mjs` 分五层解决：

1. **显式覆盖**：`AGENT_BRIDGE_PROXY=http://127.0.0.1:1087`；设成 `none` 可彻底关闭。
2. **launchd**：读 `launchctl getenv`。QuickQ 每次启动都会换端口并写进 launchd，长驻的 app 却只在启动时拷一份 env，这一层拿的是**当前**的值。
3. **继承**：已有的 `HTTPS_PROXY` / `ALL_PROXY`（大小写都认）直接沿用。
4. **系统代理**：解析 `scutil --proxy`，支持 HTTP / HTTPS / SOCKS 三种形态，连 `ExceptionsList` 里的例外域名一起带过来。
5. **端口嗅探**：以上都没有时，先探常见端口（1087、7890/7891、1080、10808/10809、6152、8118、8888），再用 `lsof` 找 QuickQ / Clash / Surge 之类进程实际监听的端口——随机端口也找得到。

第 2～5 层拿到的候选值都会**先做一次 TCP 存活校验**，连不上就跳过并记进 `detail`。第 1 层 `AGENT_BRIDGE_PROXY` 是你显式给的，直接信任、不做校验。没有这一步，代理客户端退出后残留在 launchd/env 里的死端口会压过后面所有正确来源，表现成「所有 CLI 都 ECONNREFUSED」。`AGENT_BRIDGE_VERIFY_PROXY=0` 可关掉校验（只在测试里用）。

同时做三件容易被忽略的事：

- **大小写都导出**（`HTTPS_PROXY` + `https_proxy`），因为有的 CLI 只读其中一种；
- **强制排除回环**：`NO_PROXY=localhost,127.0.0.1,::1,...`，否则 opencode 的本地服务（127.0.0.1:4096）和 `kimi web`（127.0.0.1:58627）会被自己代理掉，报一堆莫名其妙的错；
- **设置 `NODE_USE_ENV_PROXY=1`**：Node 24+ 的内置 fetch 只有开了这个才认环境变量代理，其它运行时无副作用。

如果系统只对外暴露 SOCKS，会如实报「HTTP-only 的 CLI 不会走它」，而不是假装成功。

上面这套解决的是**每次 spawn 时现解析**的进程（agent-bridge 的 runner 就是），但有一类进程它管不到：**长驻进程的 env 在启动那一刻就固定了**。Antigravity 桌面端连同它的 `language_server`、以及 `agy` 的后台守护进程，都是只在第一次启动时拷一份代理值；系统代理一换端口，它们手里的端口就没人监听，表现成「模型请求全部超时，而浏览器一切正常」。重启应用能修，但每次代理客户端重启都要跟着重启一次应用。

更省事的办法是别让长驻进程依赖易变的端口：在代理客户端里开 **TUN/增强模式**（对系统全局生效，不依赖环境变量），或者让启动脚本把固定端口的本地中转写进 launchd 环境。无论哪种，**已经在跑的应用**都不会自己改 env，需要重启一次才生效。

## 工具

| 工具 | 作用 |
|---|---|
| `list_agents` | 发现可用 CLI、版本、登录态、代理状态、只读支持；每家带 7 天 `recent_usage`（任务数/失败率/token；`quota_hint` 保留为兼容别名——它是本地历史，不是厂商剩余额度） |
| `delegate_task` | 派活，立即返回 task_id（`agent`/`prompt` 必填，可选 `cwd`/`model`/`timeout_ms`/`permission`/`worktree`/`images`/`agent_name`/`extra_args`） |
| `task_status` | 单个任务状态，或分页列出最近任务（`limit`/`offset`） |
| `task_result` | 取结果，`wait_ms` 最多阻塞 120s；默认返回尾部 12000 字符，`full:true` 最多 4 MB |
| `task_log` | 看 stdout/stderr 的实时尾巴 |
| `resume_task` | 同一 session 里追问，返回新的 task_id；继承父任务的 agent_name/extra_args/timeout/permission |
| `cancel_task` | 取消运行中的任务（先校验 runner 身份，再发进程组信号） |
| `usage_report` | 按 agent × 天/周聚合历史任务：任务数、成功/失败、`failure_kind`、时长、token 用量；上下文占用单列 `context_usage`，默认最近 7 天 |
| `cleanup_tasks` | 按保留期清理已完成任务目录/worktree/scratch（默认 dry-run；running 任务不删；有未提交改动的 worktree 默认保留，需 `force_worktrees:true`） |

典型节奏：`delegate_task` → `task_result {wait_ms: 60000}` → 没完就再来一次或看 `task_log`。
批量派活前可先 `usage_report`（或看 `list_agents` 的 `recent_usage`）：哪家最近失败率高、失败原因是什么、token 烧得猛，一眼可见。任务返回里带 `failure_kind`，便于按 auth / rate_limit / quota / network / model / capability / protocol 等类别决定换哪条通道。

## 实际执行的命令

全自动档位，无人值守。可以拿来审：

| Agent | 主路径（ACP） | 降级路径（exec，仅新任务握手失败时自动启用） |
|---|---|---|
| codex | —（无原生 ACP） | `codex exec [--skip-git-repo-check] --json --sandbox <full\|read-only> -o result.md [-m M] [--image FILE]... -`，prompt 走 stdin；续聊 `codex exec resume <thread_id> --config sandbox_mode="<full\|read-only>" ... -` |
| claude | —（无原生 ACP） | `claude -p --output-format json <--dangerously-skip-permissions\|--permission-mode plan> [--model M]`，prompt 走 stdin；续聊加 `--resume <session_id>` |
| kimi | `kimi acp` → session/new →（set_mode yolo/plan、set_config_option model）→ session/prompt | `kimi -p "<prompt>" --output-format stream-json [-m M]`；续聊加 `-S <session_id>` |
| opencode | `opencode acp` → 同上（私有 server 进程，非共享后台服务） | `opencode run "<prompt>" --auto --format json [-m provider/model] [--agent NAME]`；续聊 `--session <ses_id>` |
| antigravity | `agy acp [--dangerously-skip-permissions] --process-per-session [--agent NAME]` → 同上 | `agy -p "<prompt>" --output-format json --dangerously-skip-permissions [--model M]`；续聊 `--conversation <id>` |
| dsh | `dsh --profile acp` → 同上（模型/推理档位走 configOptions） | `dsh headless "<prompt>"`（无续聊） |

ACP 路径上模型与档位不走进程参数，而是会话协商：`session/set_config_option`（model）与
`session/set_mode`（kimi 的 yolo，只读任务用 plan）。`model` 参数先在各家的 configOptions 列表里按
value/name 模糊匹配（比如 dsh 传 `deepseek-v4-pro` 会命中
`["deepseek-official","deepseek-v4-pro"]`）；**列表非空但匹配不到时任务直接失败**，不再静默回落到默认模型。`resume` 会重新读取 load/resume 响应里的 configOptions/modes。

claude 没有 ACP 入口，exec 结果是一个 JSON 对象：adapter 解析 `result`、`is_error` 与
`usage`——`is_error: true` 直接判失败，不会把错误文本当答案；续聊用
`--resume <session_id>` 沿用同一个 Claude Code 会话，token 用量也随结果落盘。

`permission:"read-only"` 时：codex 用 `--sandbox read-only`，claude 用
`--permission-mode plan`，ACP agent 用 `plan` 会话模式；如果服务端没有 plan mode，
任务会明确失败而不是退回全权执行。

几处刻意的细节：codex 的 `--full-auto` 上游已废弃，改用 `--sandbox`；codex 在非 git 目录
会拒绝运行，自动补 `--skip-git-repo-check`；`codex exec resume` 不接受 `--sandbox`，续聊改用
`--config sandbox_mode="danger-full-access"` 保住全权沙箱（见「已知边界」）；claude 在 `-p` 模式下必须带 `--dangerously-skip-permissions` 才无人值守；
agy 的 `--mode auto` 选的是 agent 执行模式而非审批开关，无人值守要靠
`--dangerously-skip-permissions` + bridge 自动批准 `session/request_permission`。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `AGENT_BRIDGE_HOME` | `~/.agent-bridge` | 任务状态目录 |
| `AGENT_BRIDGE_WORK` | `~/agent-bridge-work` | 没给 `cwd` 时的工作区 |
| `AGENT_BRIDGE_PROXY` | 自动 | 显式代理 URL；`none` 关闭代理 |
| `AGENT_BRIDGE_SNIFF` | 开 | 设 `0` 关闭端口嗅探 |
| `AGENT_BRIDGE_VERIFY_PROXY` | 开 | 设 `0` 关闭代理存活校验（仅测试用） |
| `AGENT_BRIDGE_PROTOCOL` | 自动 | 设 `exec` 强制全部走 exec 一次性模式（ACP 回归时的逃生门） |
| `AGENT_BRIDGE_MAX_CONCURRENCY` | `4` | 单家 agent 最大并发任务数；`0` 表示不限 |
| `AGENT_BRIDGE_MAX_ARGV_BYTES` | `98304` | 非 stdin exec 路径的 argv 体积上限；超限返回可操作错误 |
| `AGENT_BRIDGE_RETENTION_DAYS` | 不清理 | 设置后启动时自动删除更早的已完成任务；带 worktree 的任务跳过不删 |

## 测试

不需要真跑模型、不烧 token，用 mock CLI 覆盖协议、状态机与代理：

```bash
./test/run.sh              # 四套全跑
./test/run.sh manifests    # 多宿主清单一致性：名字 / 版本 / MCP 声明
./test/run.sh e2e          # 协议 / ACP / 续聊 / 只读 / worktree / 并发上限 / 清理 / usage_report
./test/run.sh resilience   # 失败分类 / 超时 / 孤儿任务 / 跨重启 / 终态 CAS / 损坏状态
./test/run.sh proxy        # 代理解析 / 选择顺序 / 存活校验 / 真实走代理的请求
```

代理那套会在本机起一个**真实 HTTP 代理 + 目标服务器**，然后走完整链路（bridge → runner →
CLI 子进程）发一次请求，确认子进程拿到的 `HTTPS_PROXY` 真的可用、`NO_PROXY` 真的带上了。

整套测试是隔离的：mock 目录排在 PATH 最前，脚本还把 `SHELL` 指向空路径，所以本机装了真实的
`codex` / `claude` / `kimi` / `opencode` / `agy` / `dsh` 也不会被调用。

## 项目维护

仓库托管于 GitHub：[lakii2982/agent-bridge](https://github.com/lakii2982/agent-bridge)。Antigravity、DSH 注册后直接从本地克隆目录读取，改完代码新开会话即生效；Claude、Codex 会把插件复制进各自的缓存，改完要重跑 `./install.sh` 刷新（Claude 还需重启宿主）。`./install.sh` 负责登记/修复注册、刷新缓存副本、生成 Antigravity/DSH 的宿主清单与软链（以及清理旧安装器的遗留），不再是复制文件。

```
.
├── .claude-plugin/plugin.json    Claude 插件清单（版本号在这里）
├── .claude-plugin/marketplace.json  Claude 本地市场清单（install.sh 注册的就是它）
├── .codex-plugin/plugin.json     Codex 插件清单（skills / mcpServers 指针 + Desktop interface 元数据）
├── .agents/plugins/marketplace.json  Codex 市场清单（codex plugin marketplace add 读它）
├── plugin.json                   Antigravity 原生插件清单（版本号在这里）
├── package.json                  DSH 原生 bundle 清单（dependencies + dsh.profile.bundles）
├── cordis.patch.yml              DSH profile 补丁（挂载 @deepseek-ai/dsh-mcp-client）
├── locale/{en,zh}.json           DSH 中英文界面文案
├── assets/logo.svg               四宿主共用的方形图标
├── .mcp.json                     Claude 插件模式下 MCP server 的定义（${CLAUDE_PLUGIN_ROOT}）
├── .mcp.codex.json               Codex 侧 MCP 声明（./bin/launch.sh + cwd "."，工具预批准）
├── .claude/settings.json         只禁用一件事（见下文「在本目录开发时」）
├── bin/launch.sh                 MCP 入口：找到 node 后转给 bridge
├── bin/find-node.sh              launch.sh 与 install.sh 共用的 node 探测
├── server/
│   ├── bridge.mjs                MCP server（stdio）；VERSION 常量在这里
│   ├── runner.mjs                每个任务一个进程：ACP 会话或 exec 一次性、落盘结果、握手失败降级
│   ├── adapters.mjs              各 CLI 的协议（acp/exec）、启动参数、exec 解析、登录探测
│   ├── doctor.mjs                自检（含每家 ACP 握手）
│   └── lib/                      acp（ACP client）· paths（PATH 解析）· proxy（代理解析）· store（任务落盘/锁/CAS）· usage（历史聚合/用量归一化）· failure（失败分类）
├── skills/agent-bridge/SKILL.md  给宿主模型看的使用说明（四个宿主共用）
├── docs/                         orchestration.md（协作架构与额度策略）· protocol-analysis.md（ACP 调研）
├── test/                         mock CLI（含 mock ACP server）测试 + 清单一致性测试
├── install.sh                    安装（Claude / Codex / Antigravity / DSH 四个宿主）
└── uninstall.sh                  卸载插件注册与软链（不动任务历史）
```

一轮改动的固定顺序：

1. 改代码。
2. `./test/run.sh` 全绿。
3. `git commit`。
4. 新开会话验证（Antigravity、DSH 插件直接从本目录读取，不用重装；Claude、Codex 侧要重跑 `./install.sh` 刷新缓存副本，Claude 还需重启宿主；`./install.sh` 对就地读取的两家只在注册损坏或清理遗留时才需要重跑）。

发版时版本号六处一起改（`.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`、`.codex-plugin/plugin.json`、`plugin.json`、`package.json`、`server/bridge.mjs` 的 `VERSION`），`test/run.sh manifests` 会核对它们一致。在
`CHANGELOG.md` 记一笔，打 `vX.Y.Z` 标签。`./install.sh` 的输出会写明装的是哪个版本、哪个提交、
带不带未提交的改动。

### 在本目录开发时

`.mcp.json` 里的 `${CLAUDE_PLUGIN_ROOT}` 只在插件被加载时才有效。把本目录作为 Claude Code 的工作目录打开时，
它会被当成项目级 MCP 配置：没批准时只是提示，批准了就会拿着 `${CLAUDE_PLUGIN_ROOT}` 的字面值去启动一个根本
起不来的 server，还会盖掉用户级的注册（项目级优先级更高）。`.claude/settings.json` 把 `agent-bridge` 加进了
`disabledMcpjsonServers`，让 Claude 在本目录工作时拒绝加载它，用户级注册照常生效。

## 排障

先跑 `doctor`，它能覆盖下面八成情况。

**`"codex" was not found on PATH`** — 桌面 app 起的进程 PATH 很短。看 doctor 的 `[path]` 行；
实在找不到就把 CLI 目录软链到 `/usr/local/bin`。

**任务 `failed` 且 stderr 提示鉴权** — 那个 CLI 没登录，在终端里手动跑一次登录命令。

**网络超时 / 连接被拒** — 看 doctor 的 `[proxy]` 与 `[network]`：如果厂商 API 直连不可达又没探到
代理，显式设 `AGENT_BRIDGE_PROXY`。若报「SOCKS only」，说明该 CLI 只支持 HTTP 代理，需要在代理客户端里
开一个 HTTP 端口。

**本地服务报错**（opencode / kimi web）— 确认 `NO_PROXY` 里有 `127.0.0.1`（默认就有）。

**`interrupted`** — runner 被强杀或机器重启，结果可能没写完。看该任务目录下的 `stdout.log`。

## 已知边界

- ACP 进度是「结构化事件流写日志 + 跑完取结果」，不做逐 token 的实时推送；`task_log`
  能看到 tool_call / plan / permission / usage 事件。
- exec 降级路径的输出解析基于各家当前 headless 文档；厂商改格式时 `doctor` 会先报 flag
  漂移，解析类改动在 `adapters.mjs` 的 `parse()`。ACP 路径不依赖各家的输出格式，天然免疫
  这类漂移。
- dsh 的 exec 降级（`dsh headless`）没有续聊能力；续聊必须走 ACP（`session/resume`）。
  强设 `AGENT_BRIDGE_PROTOCOL=exec` 会让 dsh 的 `resume_task` 直接失败
  （"requires ACP to resume a session"）。
- codex 续聊用 `codex exec resume` 并带 `--config sandbox_mode="<full|read-only>"`
  保住沙箱语义（在 codex-cli 0.174.0 上验证通过）；更老的 codex 版本可能拒绝该
  `--config` 覆盖，报参数错误时升级 codex 即可。`--config` 在新版 codex 里标记为
  deprecated，仍可用；若未来移除，adapter 需要跟着改。
- 只有 claude 和 codex 的 exec 路径走 stdin。kimi / opencode / agy / dsh 的 exec
  降级仍把 prompt 放 argv，受 `AGENT_BRIDGE_MAX_ARGV_BYTES` 保护；超限会直接报错，
  不会静默截断。长 brief 优先用 ACP 主路径。
- `permission:"read-only"` 的实测能力：codex/claude 用厂商参数（稳定）；agy 与
  opencode 的 `plan` 模式实测可用；kimi 2.10.0 虽然 advertise 了 plan，但
  `session/set_mode plan` 会返回 internal error——任务会安全失败；dsh 0.2.3 没有
  `session/set_mode`，因此直接拒绝只读请求。任何无法强制只读的情况都不会退回全权。
- `worktree:true` 创建的 worktree 不会自动删除，留给用户检查/合并；清理用
  `cleanup_tasks` 或自己 `git worktree remove`。`cleanup_tasks` 默认不会删有
  未提交改动的 worktree（也不会删对应的 task 目录），只有显式
  `force_worktrees:true` 才会强制删除；自动保留期会跳过所有 worktree 任务。
  并行任务共用同一 cwd 仍会互相踩。
- `recent_usage` / `quota_hint` 是**本地任务历史**，不是厂商剩余额度；厂商 CLI 不暴露
  订阅窗口余额。失败率是小样本统计，只作选路参考。
- 图片附件的覆盖范围：codex（`--image`）、kimi / antigravity / opencode（ACP
  image block）支持；claude 的 headless `-p` 文本路径与 dsh 不支持，会直接拒绝。
  ACP 服务端若没有 `promptCapabilities.image`，任务失败而不是丢掉附件。
- 宿主侧工具审批因宿主而异：Codex 的 `.mcp.codex.json` 预批准了工具；Claude /
  Antigravity / DSH 可能仍需在宿主里首次批准 MCP 工具。

## License

[MIT](LICENSE)
