# longrun

Antigravity-style background command visibility, `/schedule` checks, and proactive agent wake-ups for Pi.

## Features

1. **See all agent-started long-running commands**
   - Tracks detached background commands (`bg_cmd` / `/ps run`) **and** in-flight foreground `bash` / `command_run` executions.
   - Single-line footer status while work or schedules are active (auto-hidden when idle).
   - Interactive overlay dashboard via `/ps`, `/schedule`, or `ctrl+alt+j` with live log streaming, scrollback, stop, and manual wake.

2. **`/schedule` checks for long-running commands**
   - `/schedule watch <job-id|all> <interval> [prompt]` — periodically inspects job state and **incremental new log lines** since the last check, waking the agent and auto-stopping once the target job finishes.
   - `/schedule every <interval> <prompt>` (or `/schedule <interval> <prompt>`), `/schedule once <delay> <prompt>`, `/schedule cron "<5-field>" <prompt>`.
   - `/schedule shell <interval> "<command>" [--wake-on failure|always|success|output]` — silent background health check (spends 0 model tokens until `wake-on` triggers).
   - Agent-callable `schedule_task` tool (`create`, `list`, `pause`, `resume`, `run_now`, `cancel`).

3. **Proactive command-to-agent wake-ups**
   - **On exit / timeout (`wakeOnExit: true` by default)**: delivers exit code, duration, `wakeNote`, and log tail. With the default `followUp` setting, exits while busy are batched at the end of the next tool turn so the agent can use them before answering. Reading `bg_cmd` logs for a finished job consumes its queued exit or timeout and includes any wake note and pending matched lines. This also applies to filtered and incremental reads. A status list or a log read while the job is running leaves the completion wake intact. Any remaining exits when the agent settles trigger one combined follow-up. Idle agents wake immediately. Explicit `steer` queues each event as it arrives.
   - **On output pattern (`wakeOnMatch`)**: opt in for actionable signals such as server readiness. While the agent is busy, default `followUp` delivery keeps only the latest match per job and drops it if an exit wake supersedes it. Matches are sent to the model without adding a visible wake card. `steer` can still deliver matches mid-turn.
   - **Explicit command self-wake (`pi_wake`)**: every background command receives a `pi_wake` shell helper and `$PI_LONGRUN_WAKE_FILE`, so any long-running script can run `pi_wake "Server ready on :3000"` to wake the agent immediately without exiting.

For routine progress, check `/ps logs <id>`. Keep the default `wakeOnExit: true` if the agent needs to act on completion. For unattended work, use `wakeOnExit: false`, omit `wakeOnMatch`, and avoid calling `pi_wake`.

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
