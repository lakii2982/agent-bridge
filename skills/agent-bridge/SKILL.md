---
name: agent-bridge
description: Delegate independent work to the user's locally installed agent CLIs (Codex, Claude Code, Kimi Code, OpenCode, Antigravity, DeepSeek Harness) as asynchronous external subagents. Use when a task is self-contained, long-running, or better handled by another vendor's model or toolchain — or when several independent jobs could run in parallel.
---

# Delegating work to local agent CLIs

`agent-bridge` exposes the user's own installed CLIs as asynchronous subagents:
`codex`, `claude` (Claude Code CLI), `kimi`, `opencode`, `antigravity` (`agy`),
`dsh` (DeepSeek Harness). Each job runs detached on the user's machine, in
full-autonomy mode, with its own task id.

This skill is **host-agnostic**: it behaves identically whether it was loaded by
Antigravity, Codex, Claude Code, or DSH. The host supplies the MCP connection
and the user's intent; the worker CLIs are separate processes. Any host can
orchestrate any of the six — including launching another process of its own
vendor when that is genuinely the best tool.

Four of the six speak **ACP** (Agent Client Protocol) natively — the bridge
drives a real session (`session/new` → `session/prompt`, progress via
`session/update`, resume via `session/load`/`session/resume`). `codex` stays on
its official `codex exec --json` headless protocol, and `claude` uses
`claude -p --output-format json`. Both receive the prompt over stdin, so long
briefs do not hit command-line limits or show up in `ps`. If an ACP handshake
fails, a **fresh** task falls back to that CLI's exec mode; resume tasks never
fall back (they would lose the session context). A task that asked for
`permission: "read-only"` also refuses an exec fallback unless that CLI can
enforce read-only.

Two things make this different from a host's built-in subagent feature:

- The subagent runs **outside** this session's sandbox, on the real filesystem,
  under a different vendor's model and **that vendor's subscription/quota**. It
  never sees this conversation.
- A delegated job **outlives** this turn and survives an app restart. You get a
  task id back immediately and poll for the answer.

## Start here

Call `list_agents` (optionally `{probe: true}`) before the first delegation in a
session. It reports which binaries were found, their wire protocol, versions,
captured auth hints, and each agent's permission model. Never assume an agent
exists.

## When to delegate

Delegate when the work is self-contained and would otherwise block this thread:
large mechanical refactors across many files, working in a repository this
session cannot touch, a second opinion from a different vendor's model, batch
analysis of a big tree, or several independent jobs at once.

Do it yourself when the task is small, needs this conversation's context, is a
quick lookup, or requires tools only this session has (connectors, artifacts,
host-only UI). Delegating a five-line edit costs more than doing it.

## Picking an agent

| Agent | Reach for it when |
|---|---|
| `codex` | Surgical code changes, repo-wide refactors, patch-shaped output. Most predictable for "edit these files and stop". Reports token usage. |
| `claude` | Deep reasoning, code review, multi-file engineering, architectural critique. Exec mode returns JSON with token usage and resumes with `--resume`; a strong second opinion on cross-vendor designs. |
| `kimi` | Very large context (up to 1M tokens), whole-repo understanding, long-horizon analysis. ACP configOptions also offer GLM-5.3 models and thinking levels. |
| `opencode` | You need a specific provider/model (`model: "provider/model"`). BYOK models here don't touch any subscription quota — the overflow lane. |
| `antigravity` | Google Antigravity: Gemini/Claude models, browser and computer tools, subagents. Pass `agent_name` for a named agent. |
| `dsh` | DeepSeek models, cheap and fast (flash) or strong (v4-pro), billed per token or account balance — no 5-hour subscription window. Good default for bulk work. |

When unsure: `codex` for code, `claude` for review/architecture, `kimi` for
reading/analysis, `dsh` for cheap bulk, `opencode` when a specific model is
required.

## Routing and quota (the orchestration playbook)

The full design lives in `docs/orchestration.md` of the plugin repo; the short
version:

- **You are the scheduler.** There is no automatic router — pick the agent per
  task from the table above, and spread independent tasks across vendors so the
  six CLIs act as up to six parallel quota lanes. A `claude` target may share
  the Anthropic subscription of a Claude host, so treat those two as the same
  lane in that case; from the other three hosts it is a separate lane.
- **Any host can orchestrate the rest.** Whichever host loaded this skill
  (Antigravity, Codex, Claude Code, DSH), the same `list_agents` /
  `delegate_task` tools reach all six CLIs. Do not assume the host's own vendor
  is the only or default worker.
- **Check the lanes before spreading a batch.** `usage_report` aggregates the
  recent history per vendor (task counts, success/failure **by kind**, duration,
  token usage over the last N days, day or week buckets); each `list_agents`
  entry carries the same summary as `recent_usage` (`quota_hint` is a
  backwards-compatible alias). These are local task statistics, **not vendor
  remaining quota** — no CLI exposes the subscription window. Route around a
  lane with a rising failure rate or heavy token burn this week, and prefer a
  fresh lane for bulk work. A task's `failure_kind` (`auth`, `rate_limit`,
  `quota`, `network`, `model`, `protocol`, …) tells you which lane to try next.
- **Respect the concurrency cap.** Each agent accepts at most 4 concurrent tasks
  by default (`AGENT_BRIDGE_MAX_CONCURRENCY`); a delegation over the cap fails
  with a clear error. Fan out across vendors, not all at one lane.
- **Tier the work.** Mechanical/bulk tasks → `dsh` (flash) or `opencode` BYOK.
  Hard, quality-critical tasks → `codex`, `claude`, `dsh` v4-pro, or
  `antigravity` with high effort. Keep the host's own turns for decomposition,
  integration, and final review.
- **Fall over, don't retry.** If a task fails with rate-limit/auth/quota errors
  (check `error` and `stderr_tail`), re-delegate the same brief to a different
  vendor instead of retrying the same one. Typical swaps: `codex` ↔ `claude`
  (implementation/review), `kimi` ↔ `opencode` (reading), `antigravity` ↔
  `claude` (holistic/multimodal review), any → `opencode` BYOK (overflow).
- **Resume beats re-brief.** `resume_task` continues the vendor session with
  its context intact — much cheaper than a fresh delegation that re-reads the
  repo. It inherits the parent's `agent_name`, `extra_args`, `timeout` and
  `permission` unless you override them. All six can resume over their native
  session: the four ACP agents via `session/load`/`session/resume`, `codex` via
  `codex exec resume`, and `claude` via `--resume`. One caveat: an ACP handshake
  failure falls back to exec only for **fresh** tasks — resume tasks never
  fall back, and `dsh` in particular cannot resume without ACP (`dsh headless`
  has no continue flag). ACP resume re-reads configOptions/modes from the
  load/resume response, so the model is applied rather than silently dropped.
- **Review across vendors.** For risky changes, have one vendor implement and
  another review; different model families catch different mistakes.

## Writing the prompt

The CLI starts cold. It has the filesystem and nothing else — no chat history,
no context about what the user asked for. A delegation prompt must therefore be
self-contained:

- State the goal, the concrete constraints, and what "done" looks like.
- Name the exact files, directories, or symbols involved.
- Say whether it may modify files, and what it must not touch.
- Ask for the answer in the form you need (a summary, a diff, a table, a list).
- Do not reference "the file you just showed me" or "as discussed above".

## `cwd`, `permission` and `worktree`

Pass an absolute `cwd` (relative paths are rejected). By default the agent can
read and write freely there. Prefer a specific project directory over a home
directory, and never point it at something that must not change.

- `permission: "read-only"` asks for a read-only sandbox/mode: codex uses
  `--sandbox read-only`, claude uses `--permission-mode plan`, ACP agents
  negotiate the `plan` session mode. If the agent cannot enforce it, the task
  fails instead of silently running full-access. Use it for reviews and
  analysis. Known limits: kimi 2.10 advertises plan but rejects the set_mode
  call, and dsh has no set_mode at all — both fail safely. `list_agents`
  reports per-agent `read_only.supported` plus a note.
- `worktree: true` creates an isolated git worktree from `cwd` and runs the
  agent there. Requires `cwd` inside a git repository. The worktree is left in
  place after the run for inspection/integration; remove it with
  `cleanup_tasks` or `git worktree remove`.
- Parallel tasks that touch the same repository should use `worktree: true` (or
  separate checkouts) — two agents editing the same tree will race.
- `images: ["/abs/shot.png"]` attaches png/jpg/webp/gif files (≤20 MB). Supported
  by codex (`--image`) and by kimi/antigravity/opencode over ACP image blocks;
  claude's headless text path and dsh reject images up front. Keep image paths
  absolute and on the host filesystem.

Without `cwd`, the job runs in a scratch directory under the work root
(`~/agent-bridge-work/<task_id>/`) and cannot see the user's project.

## Polling

`delegate_task` returns immediately with a `task_id`. Then:

1. `task_result {task_id, wait_ms: 60000}` — blocks up to a minute. This is the
   normal path; it returns as soon as the job finishes.
2. `task_log {task_id}` — ACP tasks log structured progress here
   (`{"acp":"tool_call",...}` lines, permission decisions); `stream: "stderr"`
   shows the CLI's own noise.
3. `task_status {task_id}` — cheap state check, or omit `task_id` to list recent
   jobs. ACP tasks also report `stop_reason` and token `usage` when the vendor
   sends them; `codex` and `claude` report usage in their JSON results.

Do not re-delegate the same work because a job is slow. One `task_result` with a
generous `wait_ms` plus an occasional `task_log` is cheaper than spawning a
duplicate.

To abandon a job, use `cancel_task`: the bridge first reconciles the task and
verifies it is still the runner it started (so a recycled PID is never
signalled), sends the protocol's `session/cancel`, gives the ACP server ~2s to
settle, then SIGTERMs the process group and SIGKILLs it ~2s later if needed. A
canceled task ends with `status: "canceled"` and `error: "canceled by user"`.

## Follow-ups

`resume_task {task_id, prompt}` continues the same CLI session — it keeps the
agent's own context, so the follow-up can be short ("now add tests for the
change"). It creates a **new** task id pointing at the same session. All six
agents support it (ACP agents via `session/load` or `session/resume`; `codex`
via `codex exec resume`; `claude` via `--resume`). If the ACP handshake fails,
a resume task fails outright instead of silently restarting cold in exec —
exec fallback is fresh-tasks-only, and `dsh` cannot resume without ACP at all.

Resume only works within the same working directory and while the vendor's
session files still exist. For a different direction, delegate fresh instead.

## Failure handling

A task's `status` is `succeeded`, `failed`, `timeout`, `canceled`, or
`interrupted`. For anything but success, read `failure_kind`, `error` and
`stderr_tail` — `failure_kind` classifies the cause as `auth`, `rate_limit`,
`quota`, `network`, `model`, `capability`, `protocol`, `cli_missing`, `parse`,
`canceled`, `timeout`, `interrupted` or `unknown`, which is what makes "fail
over, don't retry" actionable. Common causes:
the CLI is not logged in (run `codex login`; run `claude` once to sign in or set
`ANTHROPIC_API_KEY`; `kimi login`; `opencode auth login`; or boot `dsh` once),
or `codex` was pointed at a directory outside a git repo (it is handled
automatically, but worth knowing).

Report the failure to the user with the actual message rather than silently
retrying a different agent — but do offer the fallback vendor as the fix.

## Network problems

The CLIs run as Node/Rust processes that do not read macOS system proxy
settings, so on a proxied machine they can fail while the rest of the system is
online. `list_agents` reports the resolved proxy under `host.proxy` (`source`,
`url`, `no_proxy`) — check it before blaming credentials. If tasks fail with
timeouts or connection refused while `host.proxy.source` is `direct`, tell the
user to set `AGENT_BRIDGE_PROXY` or run:

```
node <plugin>/server/doctor.mjs
```

The doctor performs a live ACP handshake per ACP agent (initialize +
session/new, no tokens spent) and verifies that the flags in each adapter still
exist in that CLI's `--help`, which is the fastest way to diagnose a
post-upgrade breakage.

## Boundaries

- These agents act on the user's real machine. Only delegate file-modifying work
  when the user asked for changes, and say which directory you scoped it to.
- Do not paste secrets, tokens, or private keys into a delegation prompt.
- `full: true` on `task_result` returns the entire answer up to 4 MB; the
  default returns the tail. `result_file` is a path on the **host** filesystem,
  which a sandboxed host may not be able to read — use `task_result`/`task_log`
  through MCP for portable access. Use `cleanup_tasks` (dry-run by default) to
  retire old task directories and worktrees.
