# Resume sessions from other agents

In interactive Pi, `/resume-agents` lists unimported Codex CLI and Antigravity CLI sessions for the current folder. Selecting a session imports a snapshot of the conversation and opens it in Pi. Use `/resume` to find Pi sessions, including imported copies.

Try the extension from this repository:

```sh
pi -ne -e "$PWD"
```

- **Codex CLI** reads rollout JSONL files under `$CODEX_HOME` (default `~/.codex`), including archived sessions.
- **Antigravity CLI** uses `sqlite3` to read workspace metadata. When a session has a JSONL transcript, Pi imports it directly. For a session stored only as `conversations/<id>.db`, put `agy-reader` on `PATH` so Pi can decode the file locally when selected. [agy-reader installation](https://github.com/mjacobs/agy-reader#install)

Imports include text messages and supported tool activity as text. Images and internal reasoning are omitted. The source files are read-only.
