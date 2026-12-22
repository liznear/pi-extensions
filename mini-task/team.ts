/**
 * Pure helpers for subagent execution: status mapping, session result parsing,
 * session forking, launch arguments, and summary formatting.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, isAbsolute, join } from "node:path"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"

export type AgentStatus =
	| "starting"
	| "running"
	| "needs input"
	| "done"
	| "failed"
	| "closed"

export type AgentBackend = "rex" | "headless"

export type LiveAgent = {
	name: string
	backend: AgentBackend
	shown: boolean
	status: AgentStatus
	detail?: string
	taskId?: string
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

/** Normalize an arbitrary task ID into a valid unique kebab-case agent name. */
export function toAgentName(
	id: string,
	taken: ReadonlySet<string> = new Set(),
): string {
	const cleaned = id
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
	const base = (cleaned || "agent").slice(0, 32).replace(/-+$/g, "") || "agent"
	if (!taken.has(base)) return base
	for (let n = 2; ; n++) {
		const suffix = `-${n}`
		const stem = base.slice(0, 32 - suffix.length).replace(/-+$/g, "") || "a"
		const candidate = `${stem}${suffix}`
		if (!taken.has(candidate)) return candidate
	}
}

export function branchName(name: string): string {
	return `subagent/${name}`
}

export function worktreeDir(repoRoot: string, name: string): string {
	return join(homedir(), ".pi-subagent", "worktrees", basename(repoRoot), name)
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
	/** Pre-created forked session file to open instead of creating a fresh session. */
	sessionFile?: string
	/** Run non-interactively and exit when done (headless backend). */
	print?: boolean
	/** Trust project files in a checkout made for this agent. */
	approve: boolean
	model?: string
	thinking?: string
	tools?: string[]
	appendSystemPrompt?: string
}

/** Arguments that start Pi on a task, with a named session kept out of the user's session list. */
export function piArgs(agent: PiArgs): string[] {
	const args: string[] = []
	if (agent.print) args.push("-p")
	if (agent.approve) args.push("--approve")
	if (agent.model) args.push("--model", agent.model)
	if (agent.thinking) args.push("--thinking", agent.thinking)
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","))
	if (agent.appendSystemPrompt)
		args.push("--append-system-prompt", agent.appendSystemPrompt)
	if (agent.sessionFile) {
		args.push("--session", agent.sessionFile)
	} else {
		args.push(
			"--session-dir",
			agent.sessionDir,
			"--session-id",
			agent.sessionId,
		)
	}
	args.push("--name", agent.name, "--", agent.task)
	return args
}

/**
 * Fork the current session branch into a new JSONL session file with a known session ID,
 * so both Rex and headless backends inherit the conversation history and keep deterministic IDs.
 */
export function writeForkedSession(
	sessionManager: ExtensionContext["sessionManager"],
	sessionDir: string,
	sessionId: string,
	cwd: string,
): string {
	const target = join(sessionDir, `${Date.now()}_${sessionId}.jsonl`)
	const sourceFile = sessionManager.getSessionFile()
	const header: Record<string, unknown> = {
		type: "session",
		version: 3,
		id: sessionId,
		timestamp: new Date().toISOString(),
		cwd,
	}
	if (sourceFile) header.parentSession = sourceFile
	const branch = sessionManager.getBranch()
	if (branch.length > 0) {
		const lines = [
			JSON.stringify(header),
			...branch.map((entry: unknown) => JSON.stringify(entry)),
		]
		writeFileSync(target, `${lines.join("\n")}\n`, "utf8")
		return target
	}
	if (sourceFile && existsSync(sourceFile)) {
		const rawLines = readFileSync(sourceFile, "utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0)
		const body = rawLines.slice(1)
		writeFileSync(
			target,
			`${[JSON.stringify(header), ...body].join("\n")}\n`,
			"utf8",
		)
		return target
	}
	writeFileSync(target, `${JSON.stringify(header)}\n`, "utf8")
	return target
}

/** An agent's name and its intercom address, which is its Pi session ID. */
export type Address = { name: string; id: string }

/**
 * Appended to every agent's task: who is on the team and how to reach them.
 * Agents are separate Pi sessions, so the `intercom` tool, addressed by session ID, is how they talk.
 */
export function teamNote(
	me: Address,
	lead: string | undefined,
	peers: ReadonlyArray<Address>,
): string {
	const lines = [
		"---",
		`You are "${me.name}", a delegated subagent running in its own Pi session. Reach the lead or teammates with the \`intercom\` tool, addressed by session ID.`,
		`Your own intercom session ID is ${me.id}.`,
	]
	if (lead) lines.push(`- The lead that started you: ${lead}`)
	for (const peer of peers) lines.push(`- ${peer.name}: ${peer.id}`)
	lines.push(
		"Use intercom only when you need something from a teammate or the lead, and answer messages you get. Your final answer is collected for the lead automatically, so do not send it by intercom.",
	)
	return lines.join("\n")
}

export const STATUS_ICON = {
	starting: "○",
	running: "●",
	"needs input": "⌛",
	done: "✔",
	failed: "❌",
	closed: "■",
} satisfies Record<AgentStatus, string>

export const STATUS_COLOR = {
	starting: "dim",
	running: "accent",
	"needs input": "warning",
	done: "success",
	failed: "error",
	closed: "dim",
} as const satisfies Record<
	AgentStatus,
	"accent" | "dim" | "warning" | "success" | "error"
>

const RESULT_CAP = 6000

export type ReportAgent = LiveAgent & {
	result?: string
	worktree?: { dir: string; branch: string }
	intercom?: string
	profile?: string
	model?: string
}

/** What the tools return: every agent with its status, where it worked, how to reach it, and its final answer. */
export function summarize(agents: ReadonlyArray<ReportAgent>): string {
	return agents
		.map((agent) => {
			const where = agent.worktree
				? ` (branch ${agent.worktree.branch}, ${agent.worktree.dir})`
				: ""
			const detail = agent.detail ? ` (${agent.detail})` : ""
			const reach =
				agent.intercom && agent.backend === "rex"
					? ` (intercom ${agent.intercom})`
					: ""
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
