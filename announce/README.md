# announce

A pi extension that gives the LLM an `announce` tool to broadcast what it is
currently doing. The latest intention **replaces the built-in `"Working..."`
streaming message** (the spinner is kept), so you can follow along while the
agent works instead of watching it grind through tool calls in silence.

## What it does

- Registers an `announce` tool. The LLM calls it with a one-line summary of
  what it is about to do; the text replaces the `"Working..."` message next to
  the spinner while the agent streams, until it settles or the next user
  prompt arrives (both restore the default message).
- Tool transcript rows stay compact: the call shows `announce <intention>`,
  the result row is empty — the working message is the real output.
- The intention is also mirrored to the **terminal tab title** (the intention
  text itself)
  and restored when the agent settles (see below).

## Reminders

The tool's prompt instructions ask the model to announce once when it begins a
task, and again only when it moves to a meaningfully different task or phase —
not before every batch of tool calls.

As a fallback, every `nagAfterToolCalls` tool calls without an announce, the
extension adds one reminder to the next model request. The reminder quotes the
last announce and asks for a new one only if the model has since moved on to a
different task or phase; otherwise the model continues without announcing. Tool
calls continue normally, and the reminder stays out of the saved transcript.

## Configuration

Project config at `<cwd>/.pi/announce.json` overrides global config at
`~/.pi/agent/announce.json`.

```json
{
 "nagAfterToolCalls": 10,
 "tabTitle": true
}
```

- `nagAfterToolCalls` sets how many tool calls may run without an announce
  before a status-check reminder is added. The default is 10, values are
  clamped to 1–50, and `0` disables reminders.
- `tabTitle` defaults to `true`. Set it to `false` to disable terminal tab title
  mirroring.

## Tab title mirroring

On every announce, the tab title becomes the intention text itself, using
whatever the hosting terminal understands:

| Environment                          | Detection            | Mechanism                                    |
| ------------------------------------ | -------------------- | -------------------------------------------- |
| Direct terminal (Orca, iTerm2, Ghostty, WezTerm, Kitty, Windows Terminal, ...) | default | `ctx.ui.setTitle()` — OSC 0 |
| tmux                                 | `$TMUX`              | additionally `tmux rename-window`            |
| GNU screen                           | `$STY` / `TERM=screen*` | additionally `screen -X title`            |

When the agent settles (or on a new prompt / shutdown), the title is restored
to `π - <sessionName> - <folder>` — the same format auto-title uses, so the two
extensions compose. Under tmux, the window's previous `automatic-rename`
setting is captured at session start and restored afterwards.

> **Orca note:** Orca's auto tab title follows the live PTY title (OSC 0), so
> the `π - …` titles above show up in the tab as-is. A manual title (UI rename
> or `orca terminal rename --title`) takes precedence and pins the label —
> "manual renames still win" per the Orca docs — which stops live OSC updates
> from showing. It does not affect agent-session classification. If the tab
> title ever looks stale, reset it with `orca terminal rename --terminal
> <handle>` (omit `--title`).

## Notes

- The working row only appears while pi is streaming; `agent_settled` and the
  next user prompt both restore the default `"Working..."` message so a stale
  intention never leaks into a later turn.
- Related idea: instead of relying on the main LLM to cooperate, an
  auto-title-style background summarizer could infer the intention from the
  message stream. Not implemented — the direct tool is cheaper and precise.
