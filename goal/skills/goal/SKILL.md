---
name: goal
description: 'Run and manage persistent autonomous goals with /goal, create_goal, get_goal, and update_goal. Use when drafting verifiable objectives, executing multi-turn autonomous goals with mini-task/subagent/bg_cmd, handling blocked or waiting states, or verifying completion evidence.'
---

# Goal Workflow

The `goal` extension keeps Pi working across turns toward a single session-scoped objective until it is verified complete, paused, blocked, waiting on background work, or hits a budget limit.

## 1. Drafting a strong goal

When the user asks to draft a goal (`/goal draft <idea>`) or asks you to set one:

1. Quickly inspect relevant workspace files if scope is unclear, or ask at most 2–3 focused questions.
2. Turn the request into a concrete objective with **evidence-based completion criteria** (specific tests, build checks, files, or observable behavior).
3. Provide a concise one-line `description` (under 60 chars, same language as the user) when calling `create_goal`, so the Goal header displays a clean AI-generated summary rather than a raw prompt.

## 2. Executing an active goal

- **Decompose multi-step work**: use `mini_task_plan` / `mini_task_start` / `mini_task_done` so progress appears directly under the `Goal` header (`completed/total tasks`).
- **Delegate isolated work**: use `subagent` (e.g. `scout` for exploration, `worker` for parallel edits, `reviewer` for review) when independent work benefits from isolation.
- **Avoid stall loops**: if an approach fails repeatedly, stop and change strategy instead of repeating the same command.

## 3. Lifecycle transitions (`update_goal`)

- **`status: "waiting"`**: call this when you started a long-running `bg_cmd` or async `subagent` and need to wait for its wake-up. Automatic continuation pauses until the wake-up or user message arrives, then resumes automatically.
- **`status: "blocked"`**: call this only when genuinely blocked on user decisions, credentials, or external access. State the exact blocker in `reason`.
- **`status: "complete"`**: call this only after verifying every requirement with real workspace evidence (`summary` + concrete `evidence` such as commands run and test results).
  - If independent review (`--verify`) is enabled, a fresh-context read-only reviewer checks your evidence against the workspace. If it rejects completion, fix every concrete gap in its feedback before calling `update_goal` again.
