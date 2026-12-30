# Mini Task & Subagent

Unified task planning and subagent execution extension for Pi.

## Subagents

Use `subagent` to launch a single delegated agent (`task`) or a parallel team (`agents`), `subagent_status` to inspect progress, `subagent_close` to close early, and `subagent_agents` to list profiles.

- **Inside Rex**: runs interactive Pi sessions in a clickable floating pane (stacked vertically per team/group) with `intercom` collaboration and live `program_status` polling.
- **Outside Rex**: automatically falls back to headless `pi -p` child processes.
- **Profiles & overrides**: built-in `scout`, `worker`, `reviewer`, plus `~/.pi/agent/agents/*.md` and `<cwd>/.pi/agents/*.md` (YAML frontmatter: `name`, `description`, `model`, `thinking`, `tools` / `allowed_tools`, body = system prompt). Supports per-call `model`, `thinking`, `tools`, `worktree`, and `context: "fresh" | "fork"`.
- When an async batch finishes, Pi delivers any results you haven't read through `subagent_status` at the end of the next tool turn. Results that arrive during the final answer share one follow-up. An idle agent wakes immediately.
- **Auto-cleanup**: once all subagents finish, they are automatically closed (panes closed, worktrees removed, branches kept) when the next user turn starts.

## Mini Tasks

Mini Task tracks an ordered plan in Pi in the same unified widget above the editor. The header ends with a fold marker: `▾` means click the `Mini tasks` header to fold the list into that one line, `▸` means click it again to unfold. Clicking a Rex-backed `subagent` task row directly toggles its floating pane.

| Kind | Execution | Completion |
| --- | --- | --- |
| `todo` (default) | The current agent works in the current conversation. | Call `mini_task_done` with the task ID. |
| `travel` | The current agent works in the current conversation. | Call `mini_task_handoff` with a summary. Pi rewinds to the start and injects the summary. Omit `next_step` to leave Pi idle. |
| `subagent` | `mini_task_start` runs the task via the unified subagent engine (Rex floating pane inside Rex, headless `pi -p` outside Rex). Supports `agent`, `model`, `thinking`, `context`, `worktree`, and `async`. | Recorded automatically. Synchronous (`async: false`) returns output from the tool; `async: true` updates the task and delivers unread results automatically. |

Once every task in a plan is `completed` or `cancelled`, the finished plan is automatically cleared when the next user turn starts. Use `/mini-task` to view the full plan with IDs, `/mini-task off|on` to toggle tracking, `/subagent-toggle <name>` to toggle a pane, and `/subagent-close [name|all]` to close agents.
