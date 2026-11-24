# longrun

Antigravity-style background command visibility, `/schedule` checks, and proactive agent wake-ups for Pi.

## Features

1. **See all agent-started long-running commands**
   - Tracks detached background commands (`bg_cmd` / `/ps run`) **and** in-flight foreground `bash` / `command_run` executions.
   - Live pinned widget above the editor while work or schedules are active (auto-hidden when idle).
   - Interactive overlay dashboard via `/ps`, `/schedule`, or `ctrl+alt+j` with live log streaming, scrollback, stop, and manual wake.

2. **`/schedule` checks for long-running commands**
   - `/schedule watch <job-id|all> <interval> [prompt]` — periodically inspects job state and **incremental new log lines** since the last check, waking the agent and auto-stopping once the target job finishes.
   - `/schedule every <interval> <prompt>` (or `/schedule <interval> <prompt>`), `/schedule once <delay> <prompt>`, `/schedule cron "<5-field>" <prompt>`.
   - `/schedule shell <interval> "<command>" [--wake-on failure|always|success|output]` — silent background health check (spends 0 model tokens until `wake-on` triggers).
   - Agent-callable `schedule_task` tool (`create`, `list`, `pause`, `resume`, `run_now`, `cancel`).

3. **Proactive command-to-agent wake-ups**
   - **On exit / timeout (`wakeOnExit: true` by default)**: delivers exit code, duration, `wakeNote`, and log tail via `pi.sendMessage(..., { triggerTurn: true })`.
   - **On output pattern (`wakeOnMatch`)**: substring or `/regex/flags` match on stdout/stderr lines (coalesced so bursts trigger a single turn).
   - **Explicit command self-wake (`pi_wake`)**: every background command receives a `pi_wake` shell helper and `$PI_LONGRUN_WAKE_FILE`, so any long-running script can run `pi_wake "Server ready on :3000"` to wake the agent immediately without exiting.

## Commands & Shortcuts

| Command / Key | Description |
| :--- | :--- |
| `ctrl+alt+j` | Open the interactive Longrun Monitor overlay |
| `/ps` | Open the Commands tab in Longrun Monitor |
| `/ps list` | Show compact command status summary |
| `/ps run <cmd>` | Launch a detached background command |
| `/ps logs <id>` | Open Longrun Monitor focused on `<id>` logs |
| `/ps stop <id\|all>` | Terminate a job's entire process group (`SIGTERM` → `SIGKILL`) |
| `/ps clear` | Remove finished jobs from the list |
| `/schedule` | Open the Schedules tab in Longrun Monitor |
| `/schedule watch <id\|all> <every> [prompt]` | Schedule periodic status + delta-log checks on long-running jobs |
| `/schedule <every> <prompt>` | Schedule recurring agent wake-up |
| `/schedule once <delay> <prompt>` | Schedule one-shot delayed wake-up |
| `/schedule shell <every> "<cmd>"` | Run shell check silently; wake agent on failure/output/etc. |
| `/schedule list \| pause \| resume \| run \| cancel` | Manage existing schedules |
