# 更新日志

记录每个版本的改动，新的在最上面。版本号写在 `.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json`、`.codex-plugin/plugin.json` 和 `server/bridge.mjs` 的 `VERSION`，发版时一起改（`test/run.sh manifests` 会核对）并打 `vX.Y.Z` 标签。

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
