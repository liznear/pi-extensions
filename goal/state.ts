import { randomUUID } from "node:crypto"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { restoreTasks } from "../mini-task/state.ts"
import {
	GOAL_ENTRY_TYPE,
	type GoalBudget,
	type GoalEntryPayload,
	type GoalState,
	type GoalUsage,
	type MiniTaskProgress,
	type ParsedGoalCommand,
} from "./types.ts"

export const STALL_WINDOW = 4

export function emptyUsage(): GoalUsage {
	return {
		turns: 0,
		inputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		costUsd: 0,
		activeMs: 0,
		continuations: 0,
	}
}

export function createGoalState(params: {
	objective: string
	description?: string
	budget?: GoalBudget
	verify?: boolean
	showWidget?: boolean
	now?: number
}): GoalState {
	const now = params.now ?? Date.now()
	return {
		id: randomUUID().slice(0, 8),
		objective: params.objective.trim(),
		description: params.description?.trim() || undefined,
		status: "active",
		verify: params.verify ?? false,
		budget: normalizeBudget(params.budget ?? {}),
		usage: emptyUsage(),
		createdAt: now,
		updatedAt: now,
		recentFingerprints: [],
		showWidget: params.showWidget ?? true,
	}
}

export function normalizeBudget(budget: GoalBudget): GoalBudget {
	const result: GoalBudget = {}
	if (
		typeof budget.maxTokens === "number" &&
		Number.isFinite(budget.maxTokens) &&
		budget.maxTokens > 0
	) {
		result.maxTokens = Math.floor(budget.maxTokens)
	}
	if (
		typeof budget.maxTurns === "number" &&
		Number.isFinite(budget.maxTurns) &&
		budget.maxTurns > 0
	) {
		result.maxTurns = Math.floor(budget.maxTurns)
	}
	if (
		typeof budget.maxCostUsd === "number" &&
		Number.isFinite(budget.maxCostUsd) &&
		budget.maxCostUsd > 0
	) {
		result.maxCostUsd = Number(budget.maxCostUsd.toFixed(4))
	}
	return result
}

export function parseTokenCount(raw: string): number | null {
	const trimmed = raw.trim().toLowerCase().replaceAll("_", "")
	const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(trimmed)
	if (!match) return null
	const num = Number(match[1])
	if (!Number.isFinite(num) || num <= 0) return null
	const unit = match[2]
	if (unit === "k") return Math.round(num * 1_000)
	if (unit === "m") return Math.round(num * 1_000_000)
	return Math.round(num)
}

export function parsePositiveInt(raw: string): number | null {
	const trimmed = raw.trim()
	if (!/^\d+$/.test(trimmed)) return null
	const value = Number(trimmed)
	return Number.isSafeInteger(value) && value > 0 ? value : null
}

export function parsePositiveCost(raw: string): number | null {
	const trimmed = raw.trim().replace(/^\$/, "")
	if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return null
	const value = Number(trimmed)
	return Number.isFinite(value) && value > 0 ? value : null
}

export function formatTokens(n: number): string {
	if (n < 1_000) return `${n}`
	if (n < 1_000_000) return `${(n / 1_000).toFixed(1)}k`
	return `${(n / 1_000_000).toFixed(2)}m`
}

export function formatCost(usd: number): string {
	if (usd < 0.01) return `$${usd.toFixed(4)}`
	return `$${usd.toFixed(2)}`
}

export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000))
	const hours = Math.floor(totalSeconds / 3600)
	const minutes = Math.floor((totalSeconds % 3600) / 60)
	const seconds = totalSeconds % 60
	if (hours > 0) return `${hours}h${minutes}m`
	if (minutes > 0) return `${minutes}m${seconds}s`
	return `${seconds}s`
}

export function formatBudgetSummary(
	usage: GoalUsage,
	budget: GoalBudget,
): string {
	const parts: string[] = []
	if (budget.maxTurns) {
		parts.push(`${usage.turns}/${budget.maxTurns} turns`)
	} else if (usage.turns > 0) {
		parts.push(`${usage.turns} ${usage.turns === 1 ? "turn" : "turns"}`)
	}
	if (budget.maxTokens) {
		parts.push(
			`${formatTokens(usage.totalTokens)}/${formatTokens(budget.maxTokens)} tok`,
		)
	} else if (usage.totalTokens > 0) {
		parts.push(`${formatTokens(usage.totalTokens)} tok`)
	}
	if (budget.maxCostUsd) {
		parts.push(`${formatCost(usage.costUsd)}/${formatCost(budget.maxCostUsd)}`)
	} else if (usage.costUsd > 0) {
		parts.push(formatCost(usage.costUsd))
	}
	if (usage.activeMs >= 1_000) {
		parts.push(formatDuration(usage.activeMs))
	}
	return parts.join(" · ")
}

export function checkBudgetExceeded(
	usage: GoalUsage,
	budget: GoalBudget,
): string | null {
	if (budget.maxTurns !== undefined && usage.turns >= budget.maxTurns) {
		return `turn budget reached (${usage.turns}/${budget.maxTurns} turns)`
	}
	if (budget.maxTokens !== undefined && usage.totalTokens >= budget.maxTokens) {
		return `token budget reached (${formatTokens(usage.totalTokens)}/${formatTokens(budget.maxTokens)} tokens)`
	}
	if (budget.maxCostUsd !== undefined && usage.costUsd >= budget.maxCostUsd) {
		return `cost budget reached (${formatCost(usage.costUsd)}/${formatCost(budget.maxCostUsd)})`
	}
	return null
}

export function applyBudgetTopUp(
	goal: GoalState,
	topUp: { addTokens?: number; addTurns?: number; addCostUsd?: number },
): GoalBudget {
	const next: GoalBudget = { ...goal.budget }
	if (topUp.addTurns) {
		const base = Math.max(next.maxTurns ?? 0, goal.usage.turns)
		next.maxTurns = base + topUp.addTurns
	}
	if (topUp.addTokens) {
		const base = Math.max(next.maxTokens ?? 0, goal.usage.totalTokens)
		next.maxTokens = base + topUp.addTokens
	}
	if (topUp.addCostUsd) {
		const base = Math.max(next.maxCostUsd ?? 0, goal.usage.costUsd)
		next.maxCostUsd = Number((base + topUp.addCostUsd).toFixed(4))
	}
	return normalizeBudget(next)
}

/**
 * Detect repeated no-progress turns. If the last STALL_WINDOW fingerprints are
 * non-empty and all identical (e.g. same failing tool call or same idle text),
 * return a human-readable stall reason.
 */
export function recordFingerprintAndCheckStall(
	recent: string[],
	fingerprint: string,
	windowSize = STALL_WINDOW,
): { next: string[]; stalled: boolean } {
	const normalized = fingerprint.trim()
	if (!normalized) {
		return { next: recent.slice(-windowSize), stalled: false }
	}
	const next = [...recent, normalized].slice(-windowSize)
	const stalled =
		next.length >= windowSize && next.every((entry) => entry === normalized)
	return { next, stalled }
}

/**
 * Build a compact turn fingerprint from tool calls (name + arguments), tool
 * error count, tool result text and assistant text. Only a turn that repeats
 * the same actions and gets the same outcome yields the same fingerprint.
 */
export function computeTurnFingerprint(params: {
	toolCalls: Array<{ name: string; arguments?: unknown }>
	toolErrorCount: number
	assistantText: string
	toolResultText?: string
}): string {
	const calls =
		params.toolCalls
			.map(
				(call) =>
					`${call.name}#${hashString(stableStringify(call.arguments ?? null))}`,
			)
			.join(",") || "none"
	// Mask digit runs so timestamps, durations and PIDs in tool output cannot
	// hide a result that is otherwise identical to the previous one.
	const results = params.toolResultText
		? hashString(params.toolResultText.replace(/\d+/g, "#"))
		: "-"
	const textHead = params.assistantText
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120)
		.toLowerCase()
	return `${calls}|err:${params.toolErrorCount}|res:${results}|${textHead}`
}

/** JSON with recursively sorted keys, so key order cannot hide an identical call. */
function stableStringify(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableStringify).join(",")}]`
	}
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
			.join(",")}}`
	}
	return JSON.stringify(value) ?? "null"
}

/** FNV-1a 32-bit hash in base36; keeps persisted fingerprints short. */
function hashString(text: string): string {
	let hash = 0x811c9dc5
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i)
		hash = Math.imul(hash, 0x01000193) >>> 0
	}
	return hash.toString(36)
}

export function restoreGoal(ctx: ExtensionContext): GoalState | null {
	let state: GoalState | null = null
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== GOAL_ENTRY_TYPE) {
			continue
		}
		const payload = entry.data as GoalEntryPayload | undefined
		if (!payload || !("goal" in payload)) continue
		state = payload.goal ? cloneGoal(payload.goal) : null
	}
	return state
}

export function cloneGoal(goal: GoalState): GoalState {
	return {
		...goal,
		budget: { ...goal.budget },
		usage: { ...goal.usage },
		recentFingerprints: [...goal.recentFingerprints],
		lastVerification: goal.lastVerification
			? { ...goal.lastVerification }
			: undefined,
	}
}

export function readMiniTaskProgress(
	ctx: ExtensionContext,
	goalId?: string,
): MiniTaskProgress | undefined {
	const tasks = restoreTasks(ctx)
	if (tasks.length === 0) return undefined

	let completed = 0
	let wip = 0
	let failed = 0
	let pending = 0
	let currentTitle: string | undefined
	for (const task of tasks) {
		switch (task.status) {
			case "completed":
				completed++
				break
			case "wip":
				wip++
				if (!currentTitle) currentTitle = task.title
				break
			case "failed":
				failed++
				break
			case "pending":
				pending++
				break
			default:
				break
		}
	}

	// Ignore a completed mini-task plan left over from before the current goal started.
	if (goalId && completed === tasks.length) {
		const branch = ctx.sessionManager.getBranch()
		let firstGoalIdx = -1
		let lastTaskIdx = -1
		for (let i = 0; i < branch.length; i++) {
			const entry = branch[i] as {
				type?: string
				customType?: string
				data?: unknown
			}
			if (entry.type !== "custom") continue
			if (entry.customType === GOAL_ENTRY_TYPE && firstGoalIdx === -1) {
				const payload = entry.data as GoalEntryPayload | undefined
				if (payload?.goal?.id === goalId) {
					firstGoalIdx = i
				}
			}
			if (
				entry.customType === "mini-task-state" ||
				entry.customType === "mini-task-plan" ||
				entry.customType === "mini-task-start" ||
				entry.customType === "mini-task-complete"
			) {
				lastTaskIdx = i
			}
		}
		if (
			firstGoalIdx !== -1 &&
			lastTaskIdx !== -1 &&
			lastTaskIdx < firstGoalIdx
		) {
			return undefined
		}
	}

	return {
		total: tasks.length,
		completed,
		wip,
		failed,
		pending,
		currentTitle,
	}
}

/**
 * Consume the next whitespace-delimited token from `raw` starting at `pos`,
 * returning the token value and the index immediately after it in `raw`.
 */
function nextTokenSpan(
	raw: string,
	start: number,
): { token: string; nextPos: number } | null {
	let i = start
	while (i < raw.length && /\s/.test(raw[i] ?? "")) i++
	if (i >= raw.length) return null
	let j = i
	while (j < raw.length && !/\s/.test(raw[j] ?? "")) j++
	return { token: raw.slice(i, j), nextPos: j }
}

function parseStartOptions(raw: string):
	| {
			ok: true
			budget: GoalBudget
			verify: boolean
			rest: string
	  }
	| { ok: false; message: string } {
	const budget: GoalBudget = {}
	let verify = false
	let pos = 0

	while (pos < raw.length) {
		const span = nextTokenSpan(raw, pos)
		if (!span) break
		const { token, nextPos } = span

		if (token === "--") {
			pos = nextPos
			break
		}
		if (token === "--verify") {
			verify = true
			pos = nextPos
			continue
		}
		if (token === "--no-verify") {
			verify = false
			pos = nextPos
			continue
		}
		if (token === "--tokens") {
			const valSpan = nextTokenSpan(raw, nextPos)
			if (!valSpan) {
				return {
					ok: false,
					message: "--tokens requires a value (e.g. 50k)",
				}
			}
			const parsed = parseTokenCount(valSpan.token)
			if (!parsed) {
				return {
					ok: false,
					message: `Invalid --tokens value: "${valSpan.token}"`,
				}
			}
			budget.maxTokens = parsed
			pos = valSpan.nextPos
			continue
		}
		if (token === "--turns") {
			const valSpan = nextTokenSpan(raw, nextPos)
			if (!valSpan) {
				return {
					ok: false,
					message: "--turns requires a positive integer",
				}
			}
			const parsed = parsePositiveInt(valSpan.token)
			if (!parsed) {
				return {
					ok: false,
					message: `Invalid --turns value: "${valSpan.token}"`,
				}
			}
			budget.maxTurns = parsed
			pos = valSpan.nextPos
			continue
		}
		if (token === "--cost") {
			const valSpan = nextTokenSpan(raw, nextPos)
			if (!valSpan) {
				return {
					ok: false,
					message: "--cost requires a USD amount (e.g. 2.50)",
				}
			}
			const parsed = parsePositiveCost(valSpan.token)
			if (!parsed) {
				return {
					ok: false,
					message: `Invalid --cost value: "${valSpan.token}"`,
				}
			}
			budget.maxCostUsd = parsed
			pos = valSpan.nextPos
			continue
		}
		if (token.startsWith("--")) {
			return { ok: false, message: `Unknown option: ${token}` }
		}
		break
	}

	return {
		ok: true,
		budget: normalizeBudget(budget),
		verify,
		rest: raw.slice(pos).trim(),
	}
}

export function parseGoalCommand(rawArgs: string): ParsedGoalCommand {
	const trimmed = rawArgs.trim()
	if (!trimmed) return { action: "status" }

	const firstSpace = trimmed.search(/\s/)
	const head = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)
	const tail = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim()

	switch (head) {
		case "status":
			return { action: "status" }
		case "help":
		case "-h":
		case "--help":
			return { action: "help" }
		case "pause":
			return { action: "pause", reason: tail || undefined }
		case "clear":
			return { action: "clear" }
		case "revise": {
			if (!tail) {
				return {
					action: "error",
					message: "Usage: /goal revise <new objective>",
				}
			}
			return { action: "revise", objective: tail }
		}
		case "widget": {
			if (tail === "on") return { action: "widget", enabled: true }
			if (tail === "off") return { action: "widget", enabled: false }
			return {
				action: "error",
				message: "Usage: /goal widget on|off",
			}
		}
		case "verify": {
			if (tail === "on") return { action: "verify", enabled: true }
			if (tail === "off") return { action: "verify", enabled: false }
			return {
				action: "error",
				message: "Usage: /goal verify on|off",
			}
		}
		case "resume": {
			let addTokens: number | undefined
			let addTurns: number | undefined
			let addCostUsd: number | undefined
			let pos = 0
			while (pos < tail.length) {
				const span = nextTokenSpan(tail, pos)
				if (!span) break
				const { token, nextPos } = span
				if (token === "--") {
					pos = nextPos
					break
				}
				if (token === "--add-tokens") {
					const valSpan = nextTokenSpan(tail, nextPos)
					const parsed = valSpan ? parseTokenCount(valSpan.token) : null
					if (!valSpan || !parsed) {
						return {
							action: "error",
							message: `Invalid --add-tokens value: "${valSpan?.token ?? ""}"`,
						}
					}
					addTokens = parsed
					pos = valSpan.nextPos
					continue
				}
				if (token === "--add-turns") {
					const valSpan = nextTokenSpan(tail, nextPos)
					const parsed = valSpan ? parsePositiveInt(valSpan.token) : null
					if (!valSpan || !parsed) {
						return {
							action: "error",
							message: `Invalid --add-turns value: "${valSpan?.token ?? ""}"`,
						}
					}
					addTurns = parsed
					pos = valSpan.nextPos
					continue
				}
				if (token === "--add-cost") {
					const valSpan = nextTokenSpan(tail, nextPos)
					const parsed = valSpan ? parsePositiveCost(valSpan.token) : null
					if (!valSpan || !parsed) {
						return {
							action: "error",
							message: `Invalid --add-cost value: "${valSpan?.token ?? ""}"`,
						}
					}
					addCostUsd = parsed
					pos = valSpan.nextPos
					continue
				}
				if (token.startsWith("--")) {
					return { action: "error", message: `Unknown option: ${token}` }
				}
				break
			}
			const note = tail.slice(pos).trim() || undefined
			return {
				action: "resume",
				note,
				addTokens,
				addTurns,
				addCostUsd,
			}
		}
		case "draft": {
			const parsed = parseStartOptions(tail)
			if (!parsed.ok) return { action: "error", message: parsed.message }
			if (!parsed.rest) {
				return {
					action: "error",
					message:
						"Usage: /goal draft [--tokens 50k] [--turns 20] [--cost 5] [--verify] <idea>",
				}
			}
			return {
				action: "draft",
				idea: parsed.rest,
				budget: parsed.budget,
				verify: parsed.verify,
			}
		}
		default: {
			const parsed = parseStartOptions(trimmed)
			if (!parsed.ok) return { action: "error", message: parsed.message }
			if (!parsed.rest) {
				return {
					action: "error",
					message:
						"Usage: /goal [--tokens 50k] [--turns 20] [--cost 5] [--verify] <objective>",
				}
			}
			return {
				action: "start",
				objective: parsed.rest,
				budget: parsed.budget,
				verify: parsed.verify,
			}
		}
	}
}
