---
name: rex-team
description: Run a team of coding agents in parallel in a Rex floating pane, each with its own git worktree by default, and follow their status in a clickable list. Use when a goal splits into independent tasks, when several agents should work at the same time, or when the user asks for a team, a swarm, or parallel agents.
---

# Rex team

`rex_team` starts one interactive Pi per agent. The agents of one call share a floating pane of the current Rex tab, stacked one above another. The tab's own layout is not touched. A list above the editor shows each agent with its status; click a row to show or hide the pane. Every agent is a separate Pi session, and you and the agents can reach each other with the `intercom` tool.

## When to use it

- The goal splits into tasks that can proceed at the same time without stepping on each other.
- A task benefits from an isolated checkout (a worktree), even when it runs alone.

Do not use it for one small sequential task: do that yourself.

## Plan the team

- Give each agent a short `kebab-case` name. It labels the list row and names the git branch.
- Keep teams small: start with 2 to 4 agents.
- Write each `task` as complete instructions for an agent that cannot see this conversation: the goal, the relevant files and context, the constraints, and what done looks like. Say which files the agent owns so that agents do not edit the same file.
- When two agents must coordinate, say in each task who to ask and about what. They can talk to each other with `intercom`.

## Worktrees

`worktree: true` is the default. Each agent then works in its own checkout of the repository at `HEAD`, on branch `rex-team/<name>`, at `~/.rex-team/worktrees/<repo>/<name>`.

- The worktree starts from `HEAD`: uncommitted changes in your working directory are not there.
- `worktree: true` needs the working directory to be inside a git repository. Outside one, use `worktree: false`.
- Set `worktree: false` only when agents only read (research, review), or when they must work in your directory and you accept that they can conflict.

## While the team runs

`rex_team` returns as soon as the agents are started. Tell the user that the team is running and go on with whatever else they can do; you are not blocked.

- The list shows one icon per agent: `○` starting, `●` running, `⌛` needs input, `✔` done, `❌` failed, `■` closed.
- `needs input` means that a dialog or a login waits for the user in that agent's pane. Tell the user; they click a row to open the pane and answer.
- The results arrive as a follow-up message once every agent of the team has finished. Read it and report.
- To read statuses and finished results sooner, call `rex_team_status`.
- Pass `wait: true` only when your very next step needs the results, for example when you will merge the agents' branches right away. It blocks you until the whole team has finished.

## Talking to the agents

Every agent has its own intercom session ID. The `rex_team` result and `rex_team_status` list them, and each agent is told your ID and its teammates' IDs when it starts.

- To give a running agent more instructions or context, use `intercom` `send` to its session ID. Nothing comes back.
- To put a question to an agent, use `intercom` `ask`. It blocks you until the agent answers, so prefer `send`, or read the agent's result with `rex_team_status`.
- Agents reach you and each other the same way.

## After the team finishes

- Read each agent's result. Work committed in a worktree is on its `rex-team/<name>` branch; merge or cherry-pick from there.
- Report to the user what each agent did and what is left to merge.
- Leave the pane open: the user can click a row to inspect an agent. Close it with `rex_team_close` only when the user asks for it. It removes the worktrees and keeps the branches.
