# goal

Persistent autonomous goals for Pi (`/goal`).

Keeps Pi working across turns toward a session-scoped objective until it is verified complete, paused, blocked, waiting on background work, or reaches an optional budget limit. Reuses `mini-task` for multi-step task progress and `piCommand()` for fresh-context read-only completion review.

## Commands

| Command | Description |
| --- | --- |
| `/goal [options] <objective>` | Start a persistent goal immediately |
| `/goal draft [options] <idea>` | Collaboratively clarify & refine an objective before starting |
| `/goal` or `/goal status` | Show current goal, budget, usage, and mini-task progress |
| `/goal pause [reason]` | Stop automatic continuation |
| `/goal resume [--add-turns N] [--add-tokens K] [--add-cost USD] [note]` | Resume a paused, blocked, waiting, or budget-limited goal |
| `/goal revise <new objective>` | Update the objective while keeping usage & limits |
| `/goal verify on\|off` | Toggle fresh-context read-only completion review |
| `/goal widget on\|off` | Toggle above-editor widget (default: on, above Mini tasks) vs footer status |
| `/goal clear` | Remove the current goal |

### Options for `/goal` and `/goal draft`

- `--tokens <n|50k|1m>` — token budget (input + output)
- `--turns <n>` — maximum model turns
- `--cost <usd>` — maximum provider-reported cost in USD
- `--verify` — run an independent fresh-context read-only Pi reviewer before allowing `status: "complete"`

## Tools

- `create_goal` — lets the agent start a goal when explicitly requested (e.g. after `/goal draft`)
- `get_goal` — inspect current objective, budget, usage, and mini-task progress (exposed only while active/waiting)
- `update_goal` — report `complete` (with `summary` + `evidence`), `blocked` (needs user input), or `waiting` (waiting on `longrun` background command or async `subagent`)

## Integration with `mini-task` and `longrun`

- **Task progress**: Reads `mini-task` session state directly — both the compact goal widget and continuation prompts show `completed/total tasks` without duplicating task trees.
- **Background work**: When the agent calls `update_goal({ status: "waiting", reason })`, automatic continuation pauses until a `longrun` wake-up, async subagent result, or user message starts the next turn.
- **Interrupt & reload safety**: Pressing `Esc` (aborted turn) or reloading Pi automatically pauses an active goal instead of looping silently.
