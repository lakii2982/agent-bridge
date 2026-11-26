---
name: agent-bridge
description: Delegate independent work to the user's locally installed agent CLIs (Codex, Kimi Code, OpenCode, Antigravity) as asynchronous external subagents. Use when a task is self-contained, long-running, or better handled by another vendor's model or toolchain — or when several independent jobs could run in parallel.
---

# Delegating work to local agent CLIs

`agent-bridge` exposes the user's own installed CLIs as asynchronous subagents:
`codex`, `kimi`, `opencode`, `antigravity` (`agy`). Each job runs detached on the
user's machine, in full-autonomy mode, with its own task id.

Two things make this different from the built-in `Agent` tool:

- The subagent runs **outside** this session's sandbox, on the real filesystem,
  under a different vendor's model. It never sees this conversation.
- A delegated job **outlives** this turn and survives an app restart. You get a
  task id back immediately and poll for the answer.

## Start here

Call `list_agents` (optionally `{probe: true}`) before the first delegation in a
session. It reports which binaries were found, their versions, captured auth
hints, and each agent's permission flags. Never assume an agent exists.

## When to delegate

Delegate when the work is self-contained and would otherwise block this thread:
large mechanical refactors across many files, working in a repository this
session cannot touch, a second opinion from a different vendor's model, batch
analysis of a big tree, or several independent jobs at once.

Do it yourself when the task is small, needs this conversation's context, is a
quick lookup, or requires tools only this session has (connectors, artifacts).
Delegating a five-line edit costs more than doing it.

## Picking an agent

| Agent | Reach for it when |
|---|---|
| `codex` | Surgical code changes, repo-wide refactors, patch-shaped output. Most predictable for "edit these files and stop". |
| `kimi` | Very large context (up to 1M tokens), whole-repo understanding, long-horizon analysis. |
| `opencode` | You need a specific model from a specific provider (`model: "provider/model"` or `"provider/model#variant"`) or a named agent (`agent_name`). |
| `antigravity` | Google Antigravity: Gemini/Claude models, browser and computer tools, subagents. Pass `agent_name` for a named agent, or `extra_args: ["--effort","high"]` / `["--mode","plan"]` for per-run tuning. |

When unsure, `codex` for code and `kimi` for reading/analysis.

## Writing the prompt

The CLI starts cold. It has the filesystem and nothing else — no chat history,
no context about what the user asked for. A delegation prompt must therefore be
self-contained:

- State the goal, the concrete constraints, and what "done" looks like.
- Name the exact files, directories, or symbols involved.
- Say whether it may modify files, and what it must not touch.
- Ask for the answer in the form you need (a summary, a diff, a table, a list).
- Do not reference "the file you just showed me" or "as discussed above".

## `cwd` decides scope

Pass an absolute `cwd`. The agent can read and write freely there, and these CLIs
run in full-autonomy mode — nobody is watching for an approval prompt. Prefer a
specific project directory over a home directory, and never point it at
something that must not change.

Without `cwd`, the job runs in a scratch directory under the work root
(`~/agent-bridge-work/<task_id>/`) and cannot see the user's project.

## Polling

`delegate_task` returns immediately with a `task_id`. Then:

1. `task_result {task_id, wait_ms: 60000}` — blocks up to a minute. This is the
   normal path; it returns as soon as the job finishes.
2. `task_log {task_id, stream: "stderr", tail_lines: 40}` — when a job is taking
   long or looks stuck, to see what it is actually doing.
3. `task_status {task_id}` — cheap state check, or omit `task_id` to list recent
   jobs.

Do not re-delegate the same work because a job is slow. One `task_result` with a
generous `wait_ms` plus an occasional `task_log` is cheaper than spawning a
duplicate.

## Follow-ups

`resume_task {task_id, prompt}` continues the same CLI session — it keeps the
agent's own context, so the follow-up can be short ("now add tests for the
change"). It creates a **new** task id pointing at the same session. Supported by
`codex`, `kimi`, `opencode`, and `antigravity`; all four support it.

Resume only works within the same working directory and while the vendor's
session files still exist. For a different direction, delegate fresh instead.

## Failure handling

A task's `status` is `succeeded`, `failed`, `timeout`, `canceled`, or
`interrupted`. For anything but success, read `error` and `stderr_tail` — they
usually name the cause (missing auth, bad flag, missing repo). Common causes:
the CLI is not logged in (`codex login`, `kimi login`, `opencode auth login`),
or `codex` was pointed at a directory outside a git repo
(it is handled automatically, but worth knowing).

Report the failure to the user with the actual message rather than silently
retrying a different agent.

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

The doctor also verifies that the flags in each adapter still exist in that CLI's
`--help`, which is the fastest way to diagnose a post-upgrade breakage.

## Boundaries

- These agents act on the user's real machine. Only delegate file-modifying work
  when the user asked for changes, and say which directory you scoped it to.
- Do not paste secrets, tokens, or private keys into a delegation prompt.
- `full: true` on `task_result` returns the entire answer; the default returns
  the tail. Read `result_file` directly for anything large.
