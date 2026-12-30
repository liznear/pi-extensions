---
name: subagent
description: 'Run one subagent or a parallel team of coding agents, with clickable Rex floating panes inside Rex and headless `pi -p` fallback outside Rex. Supports profiles (`scout`, `worker`, `reviewer`, `.pi/agents/*.md`), `model` override, `context: "fork"`, git worktrees, and intercom collaboration.'
---

# Subagent

`subagent` starts one delegated Pi agent (`task`) or a parallel team (`agents`).

- **Inside Rex**: each agent runs as an interactive Pi in a floating pane of the current Rex tab (team agents stack vertically in one pane). A clickable list above the editor shows live status; click a row to show or hide the pane. Agents can talk to the lead and each other via `intercom`.
- **Outside Rex**: each agent automatically runs headlessly via `pi -p`, returning its final answer from the session transcript.

## Single agent vs. parallel team

- **Single agent**: pass `task` (and optional `name`, `agent`, `model`, `thinking`, `tools`, `context`, `worktree`, `wait`). `worktree` defaults to `false`.
- **Parallel team**: pass `agents: [{ name, task, ... }]`. `worktree` defaults to `true` (each agent gets its own checkout on branch `subagent/<name>` at `~/.pi-subagent/worktrees/<repo>/<name>`).

## Profiles, models, and context

- Call `subagent_agents` to list available profiles (built-in `scout`, `worker`, `reviewer`, plus `~/.pi/agent/agents/*.md` and `<cwd>/.pi/agents/*.md`).
- Pass `agent: "scout"` for read-only exploration, `agent: "reviewer"` for code review, or `agent: "worker"` for coding.
- Pass `model` / `thinking` / `tools` to override a profile per call.
- Pass `context: "fork"` when the subagent needs the current conversation history; default `"fresh"` starts clean.

## While agents run

- With the default `wait: false`, `subagent` returns immediately. Once all agents finish, only results you haven't already received through `subagent_status` arrive automatically.
- Pass `wait: true` only when the next step immediately needs the results.
- Use `subagent_status` to check status and completed answers sooner.
- In Rex, `needs input` (`⌛`) means a dialog or login waits for the user in that pane; tell the user to click its row.

## Cleanup

- Finished agents remain visible until the next user turn starts, then are automatically closed (panes closed, worktrees removed, git branches kept).
- Use `subagent_close` (or `/subagent-close`) to close agents earlier.
