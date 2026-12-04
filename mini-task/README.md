# Mini Task

Mini Task tracks an ordered plan in Pi. The editor widget shows progress, and `/mini-task` opens the full plan with task IDs. Use `/mini-task off` or `/mini-task on` to toggle tracking.

| Kind | Execution | Completion |
| --- | --- | --- |
| `todo` (default) | The current agent works in the current conversation. | Call `mini_task_done` with the task ID. |
| `travel` | The current agent works in the current conversation. | Call `mini_task_handoff` with a summary. Pi rewinds to the start and injects the summary. Omit `next_step` to leave Pi idle. |
| `subagent` | `mini_task_start` launches a `pi-subagents` profile in a fresh context. Supply `agent` and a self-contained `description`. | Mini Task records the outcome automatically. Synchronous output is returned from the tool. Set `async: true` for native background completion and result delivery. |

Plan with `mini_task_plan`, start the next task with `mini_task_start`, and inspect the current plan with `mini_task_tree`. Start siblings in listed order. Use `parent_id` for a nested task and list its group directly after the parent. `depends_on` requires the named tasks to finish first. A launched background subagent allows independent work to continue. Replanning preserves active tasks and the status of retained tasks with the same ID and title.

```ts
mini_task_plan({ tasks: [
  { id: "inspect", title: "Inspect the implementation", kind: "travel" },
  { id: "fix", title: "Apply the fix", depends_on: ["inspect"] },
  {
    id: "check", title: "Verify the fix", kind: "subagent", agent: "worker",
    description: "Run the focused tests and report the results.",
    depends_on: ["fix"], async: true,
  },
] })
```

Load this repository with `pi -ne -e <repo-path>`. Delegation also requires loading the `pi-subagents` extension. Travel command dispatch and the final-turn reminder use Pi 1.8 APIs.
