/**
 * Unified clickable editor widget for Mini Tasks and Subagents.
 *
 * - Renders the ordered mini-task plan tree when tasks exist.
 * - Inline-attaches live subagent state (toggle marker + detail) to linked subagent tasks,
 *   so clicking the task row toggles its Rex floating pane.
 * - Clicking the section header folds the list into that one line; clicking it again unfolds it.
 * - Renders standalone subagents (started directly via the `subagent` tool) in a compact
 *   section underneath (or alone when no plan is active).
 */

import type { Theme } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"
import type { Task } from "./state.ts"
import { type LiveAgent, STATUS_COLOR, STATUS_ICON } from "./team.ts"

const taskStatus = {
	pending: ["○", "dim"],
	wip: ["●", "accent"],
	completed: ["✓", "success"],
	failed: ["!", "error"],
	cancelled: ["×", "muted"],
} as const

export function taskKind(task: Task): [label: string, icon: string] {
	if (task.kind === "travel") return ["Travel", "[<]"]
	if (task.kind === "subagent") {
		return task.async ? ["Async agent", "[>]"] : ["Subagent", "[+]"]
	}
	return ["Todo", "[=]"]
}

/**
 * A clickable row of the unified widget: line index and visible end column, plus either the
 * Rex agent whose pane a click toggles, or the section header that folds the list.
 */
export type Hit = { row: number; end: number } & (
	| { kind: "agent"; name: string }
	| { kind: "collapse" }
)

export function rowAt(
	hits: readonly Hit[],
	x: number,
	y: number,
): Hit | undefined {
	return hits.find((hit) => hit.row === y && x < hit.end)
}

export function taskLines(
	tasks: Task[],
	theme?: Theme,
	width = Infinity,
	showIds = false,
): string[] {
	if (tasks.length === 0) {
		const heading = theme
			? `${theme.bold("Mini tasks")}  ${theme.fg("muted", "0/0 done")}`
			: "Mini tasks  0/0 done"
		return [width === Infinity ? heading : truncateToWidth(heading, width)]
	}
	return layoutUnified(tasks, [], theme, width, showIds).lines
}

export function layoutUnified(
	tasks: Task[],
	agents: ReadonlyArray<LiveAgent>,
	theme?: Theme,
	width = Infinity,
	showIds = false,
	/** `undefined` renders a plain list; otherwise the header is a click target that folds the list to one line. */
	collapsed?: boolean,
): { lines: string[]; hits: Hit[] } {
	const lines: string[] = []
	const hits: Hit[] = []
	const fit = (line: string) =>
		width === Infinity ? line : truncateToWidth(line, width)
	// The header ends with a fold marker (▾ open, ▸ folded) and the whole row toggles it,
	// so a glyph the terminal draws wider than pi counts it cannot miss.
	const section = (text: string) => {
		const mark = collapsed === undefined ? "" : collapsed ? "▸" : "▾"
		const tail = mark ? `  ${theme ? theme.fg("muted", mark) : mark}` : ""
		// Trim the text before the marker so a narrow terminal keeps the marker.
		const body =
			tail && Number.isFinite(width)
				? truncateToWidth(text, width - visibleWidth(tail))
				: fit(text)
		const rendered = `${body}${tail}`
		lines.push(rendered)
		if (collapsed !== undefined)
			hits.push({
				kind: "collapse",
				row: lines.length - 1,
				end: Number.isFinite(width) ? width : visibleWidth(rendered),
			})
	}

	const agentByTaskId = new Map<string, LiveAgent>()
	const taskIds = new Set(tasks.map((task) => task.id))
	for (const agent of agents) {
		if (agent.taskId && taskIds.has(agent.taskId)) {
			agentByTaskId.set(agent.taskId, agent)
		}
	}

	if (tasks.length > 0) {
		const done = tasks.filter((task) => task.status === "completed").length
		section(
			theme
				? `${theme.bold("Mini tasks")}  ${theme.fg("muted", `${done}/${tasks.length} done`)}`
				: `Mini tasks  ${done}/${tasks.length} done`,
		)
		if (collapsed) return { lines, hits }

		const rows = (parent?: string, depth = 0) => {
			for (const task of tasks) {
				if (task.parent_id !== parent) continue
				const linked = agentByTaskId.get(task.id)
				const [glyph, color] = taskStatus[task.status]
				const title = `${showIds ? `${task.id}: ` : ""}${task.title.replace(/\s+/g, " ")}`
				const [kind, icon] = taskKind(task)
				const detail = linked?.detail
					? `  ${theme ? theme.fg(STATUS_COLOR[linked.status], `${linked.status}: ${linked.detail}`) : `${linked.status}: ${linked.detail}`}`
					: ""
				const label = theme
					? theme.fg(task.status === "completed" ? "dim" : "text", title)
					: title
				const raw = theme
					? `${"  ".repeat(depth + 1)}${theme.fg(color, glyph)} ${theme.fg("muted", icon)}  ${label}${detail}`
					: `${"  ".repeat(depth + 1)}${glyph} ${title} [${kind}]${detail}`
				const rendered = fit(raw)
				const rowIndex = lines.length
				lines.push(rendered)
				if (linked && linked.backend === "rex") {
					hits.push({
						kind: "agent",
						row: rowIndex,
						name: linked.name,
						end: visibleWidth(rendered),
					})
				}
				rows(task.id, depth + 1)
			}
		}
		rows()
	}

	const standalone = agents.filter(
		(agent) => !agent.taskId || !taskIds.has(agent.taskId),
	)
	if (standalone.length > 0) {
		section(theme ? theme.fg("dim", "subagents") : "subagents")
		if (collapsed) return { lines, hits }
		for (const agent of standalone) {
			const color = STATUS_COLOR[agent.status]
			const icon = theme
				? theme.fg(color, STATUS_ICON[agent.status])
				: STATUS_ICON[agent.status]
			let raw = `  ${icon}  ${agent.name}`
			if (agent.detail) {
				const note = `${agent.status}: ${agent.detail}`
				raw += `  ${theme ? theme.fg(color, note) : note}`
			}
			const rendered = fit(raw)
			const rowIndex = lines.length
			lines.push(rendered)
			if (agent.backend === "rex") {
				hits.push({
					kind: "agent",
					row: rowIndex,
					name: agent.name,
					end: visibleWidth(rendered),
				})
			}
		}
	}

	return { lines, hits }
}
