/**
 * Pure helpers of the Rex team extension: status mapping, result parsing, row layout, launch arguments.
 */
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"

export type AgentStatus =
	| "starting"
	| "running"
	| "needs input"
	| "done"
	| "failed"
	| "closed"

export type LiveAgent = {
	name: string
	shown: boolean
	status: AgentStatus
	detail?: string
}

/** A status after which the agent is left alone, unless its pane is shown. */
export function isFinal(status: AgentStatus): boolean {
	return status === "done" || status === "failed" || status === "closed"
}

/** The state and message Rex holds for a pane, as `rex block call ... program_status` prints them. */
export function reportedState(output: string): {
	state?: string
	msg?: string
} {
	try {
		const records = (
			JSON.parse(output) as {
				records?: Array<{ state?: string; msg?: string }>
			}
		).records
		return { state: records?.[0]?.state, msg: records?.[0]?.msg }
	} catch {
		return {}
	}
}

/**
 * The next status from what Pi reports for the pane. Pi reports `idle` at start and after a cancelled run,
 * so `idle` only means finished for a run that already started.
 */
export function nextStatus(
	previous: AgentStatus,
	state: string | undefined,
	msg?: string,
): { status?: AgentStatus; detail?: string } {
	switch (state) {
		case "working":
			return { status: "running" }
		case "blocked":
			return { status: "needs input", detail: msg }
		case "done":
			return { status: "done" }
		case "error":
			return { status: "failed", detail: msg }
		case "idle":
			return previous === "starting" || isFinal(previous)
				? {}
				: { status: "done", detail: "cancelled" }
		case "closed":
			return { status: "closed" }
		default:
			return {}
	}
}

/** The last non-empty assistant text of a Pi session file (JSONL). */
export function lastAssistantText(jsonl: string): string | undefined {
	let text: string | undefined
	for (const line of jsonl.split("\n")) {
		if (!line) continue
		let entry: unknown
		try {
			entry = JSON.parse(line)
		} catch {
			continue
		}
		const message = (
			entry as {
				type?: unknown
				message?: { role?: string; content?: unknown }
			}
		).message
		if (
			(entry as { type?: unknown }).type !== "message" ||
			message?.role !== "assistant"
		)
			continue
		const blocks = Array.isArray(message.content) ? message.content : []
		const joined = blocks
			.filter((block) => (block as { type?: string })?.type === "text")
			.map((block) => (block as { text: string }).text)
			.join("\n")
			.trim()
		if (joined) text = joined
	}
	return text
}

export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/

export function validateName(name: string): void {
	if (!NAME_PATTERN.test(name)) {
		throw new Error(
			`invalid agent name "${name}": use lowercase letters, digits and dashes`,
		)
	}
}

export function branchName(name: string): string {
	return `rex-team/${name}`
}

export function worktreeDir(repoRoot: string, name: string): string {
	return join(homedir(), ".rex-team", "worktrees", basename(repoRoot), name)
}

/** How to start a Pi like this one: the same script under the same node, else `pi` from PATH. */
export function piCommand(): string[] {
	const script = process.argv[1]
	return script && isAbsolute(script) && existsSync(script)
		? [process.execPath, script]
		: ["pi"]
}

export type PiArgs = {
	name: string
	task: string
	sessionDir: string
	sessionId: string
	/** Trust project files in a checkout made for this agent. */
	approve: boolean
}

/** Arguments that start Pi on a task, with a named session kept out of the user's session list. */
export function piArgs(agent: PiArgs): string[] {
	return [
		...(agent.approve ? ["--approve"] : []),
		"--session-dir",
		agent.sessionDir,
		"--session-id",
		agent.sessionId,
		"--name",
		agent.name,
		"--",
		agent.task,
	]
}

/** An agent's name and its intercom address, which is its Pi session ID. */
export type Address = { name: string; id: string }

/**
 * Appended to every agent's task: who is on the team and how to reach them. Agents are separate Pi
 * sessions, so the `intercom` tool, addressed by session ID, is how they talk to each other.
 */
export function teamNote(
	me: Address,
	lead: string | undefined,
	peers: ReadonlyArray<Address>,
): string {
	const lines = [
		"---",
		`You are "${me.name}", one agent of a Rex team. The other agents are separate Pi sessions: reach them with the \`intercom\` tool, addressed by session ID.`,
		`Your own intercom session ID is ${me.id}.`,
	]
	if (lead) lines.push(`- The lead that started the team: ${lead}`)
	for (const peer of peers) lines.push(`- ${peer.name}: ${peer.id}`)
	lines.push(
		"Use intercom only when you need something from a teammate or the lead, and answer messages you get. Your final answer is collected for the lead automatically, so do not send it by intercom.",
	)
	return lines.join("\n")
}

type StatusColor = "accent" | "dim" | "warning" | "success" | "error"
type Fg = (color: StatusColor, text: string) => string

/**
 * One symbol per status. The font in use draws each of them two cells wide, so two spaces after the
 * icon line the names up; keep new icons in the same family (Geometric Shapes and Dingbats).
 */
export const STATUS_ICON = {
	starting: "○",
	running: "●",
	"needs input": "⌛",
	done: "✔",
	failed: "❌",
	closed: "■",
} satisfies Record<AgentStatus, string>

const STATUS_COLOR = {
	starting: "dim",
	running: "accent",
	"needs input": "warning",
	done: "success",
	failed: "error",
	closed: "dim",
} satisfies Record<AgentStatus, StatusColor>

/** A row of the list: which line it is on, which agent, and where the row ends (column). */
export type Hit = { row: number; name: string; end: number }

/**
 * One line per agent under a header: a shown marker, the status icon and the name, followed by the
 * status text when there is something to say (a question, an error).
 */
export function layoutRows(
	agents: ReadonlyArray<LiveAgent>,
	fg: Fg,
	width: number,
): { lines: string[]; hits: Hit[] } {
	if (agents.length === 0) return { lines: [], hits: [] }
	const lines = [truncateToWidth(fg("dim", "rex team"), width)]
	const hits: Hit[] = []
	agents.forEach((agent, index) => {
		const color = STATUS_COLOR[agent.status]
		let line = ` ${agent.shown ? "[x]" : "[ ]"} ${fg(color, STATUS_ICON[agent.status])}  ${agent.name}`
		if (agent.detail)
			line += `  ${fg(color, `${agent.status}: ${agent.detail}`)}`
		line = truncateToWidth(line, width)
		lines.push(line)
		hits.push({ row: index + 1, name: agent.name, end: visibleWidth(line) })
	})
	return { lines, hits }
}

/** The agent whose row covers a cell of the list. */
export function rowAt(
	hits: readonly Hit[],
	x: number,
	y: number,
): Hit | undefined {
	return hits.find((hit) => hit.row === y && x < hit.end)
}

const RESULT_CAP = 6000

export type ReportAgent = LiveAgent & {
	result?: string
	worktree?: { dir: string; branch: string }
	intercom?: string
}

/** What the tools return: every agent with its status, where it worked, how to reach it, and its final answer. */
export function summarize(agents: ReadonlyArray<ReportAgent>): string {
	return agents
		.map((agent) => {
			const where = agent.worktree
				? ` (branch ${agent.worktree.branch}, ${agent.worktree.dir})`
				: ""
			const detail = agent.detail ? ` (${agent.detail})` : ""
			const reach = agent.intercom ? ` (intercom ${agent.intercom})` : ""
			const head = `## ${agent.name}: ${agent.status}${detail}${where}${reach}`
			if (!agent.result) return head
			const body =
				agent.result.length > RESULT_CAP
					? `${agent.result.slice(0, RESULT_CAP)}\n… (truncated)`
					: agent.result
			return `${head}\n${body}`
		})
		.join("\n\n")
}
