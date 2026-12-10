import {
	type ExtensionAPI,
	SessionManager,
} from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences } from "@earendil-works/pi-tui"
import { discoverForeign, importSession } from "./sessions.ts"

function pickerTitle(value: string) {
	return (
		stripTerminalSequences(value)
			.replaceAll(/\s+/g, " ")
			.trim()
			.slice(0, 100) || "Untitled session"
	)
}

export default function resumeAgents(pi: ExtensionAPI) {
	pi.registerCommand("resume-agents", {
		description:
			"Import a Codex CLI or Antigravity CLI session from this folder",
		async handler(_args, ctx) {
			if (!ctx.hasUI) return
			try {
				const directory = ctx.sessionManager.getSessionDir()
				const native = await SessionManager.list(ctx.cwd, directory)
				const { sessions, antigravityError } = await discoverForeign(
					ctx.cwd,
					native,
				)
				if (antigravityError)
					ctx.ui.notify(
						"Could not read Antigravity CLI sessions. Check that sqlite3 is available.",
						"warning",
					)
				if (sessions.length === 0) {
					ctx.ui.notify(
						"No external sessions to import for this folder",
						"info",
					)
					return
				}
				sessions.sort((a, b) => b.modified - a.modified)
				const labels = sessions.map(
					({ agent, title, modified }, index) =>
						`${index + 1}. [${agent}] ${pickerTitle(title)} (${new Date(modified).toLocaleString()})`,
				)
				const selected = await ctx.ui.select(
					"Resume a session from another agent",
					labels,
				)
				const choice =
					selected === undefined
						? undefined
						: sessions[labels.indexOf(selected)]
				if (choice)
					await ctx.switchSession(
						await importSession(choice, ctx.cwd, directory),
					)
			} catch (error) {
				ctx.ui.notify(`Could not resume session: ${String(error)}`, "error")
			}
		},
	})
}
