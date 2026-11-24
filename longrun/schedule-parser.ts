import type {
	DeliveryMode,
	JobCheckWakeCondition,
	ScheduleTiming,
	ShellWakeCondition,
} from "./types"

const DURATION_TOKEN_RE = /(\d+)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|d)/gi
const FULL_DURATION_RE =
	/^(?:\d+\s*(?:ms|s|sec|secs|m|min|mins|h|hr|hrs|d)\s*)+$/i

const UNIT_MS: Record<string, number> = {
	ms: 1,
	s: 1_000,
	sec: 1_000,
	secs: 1_000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	h: 3_600_000,
	hr: 3_600_000,
	hrs: 3_600_000,
	d: 86_400_000,
}

const CRON_PRESETS: Record<string, string> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
}

/** Minimum interval (5 seconds) to prevent runaway tight loops. */
export const MIN_INTERVAL_MS = 5_000

/** Parse human duration strings like "30s", "5m", "1h30m" into milliseconds. */
export function parseDurationMs(input: string): number | null {
	const trimmed = input.trim()
	if (!trimmed || !FULL_DURATION_RE.test(trimmed)) return null

	let total = 0
	let matched = false
	for (const match of trimmed.matchAll(DURATION_TOKEN_RE)) {
		const amount = Number(match[1])
		const unit = (match[2] ?? "").toLowerCase()
		const factor = UNIT_MS[unit]
		if (!Number.isFinite(amount) || factor === undefined) return null
		total += amount * factor
		matched = true
	}
	return matched && total > 0 ? total : null
}

/** Format milliseconds into a compact human-readable duration (e.g. "2m14s"). */
export function formatDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1_000))
	const days = Math.floor(totalSeconds / 86_400)
	const hours = Math.floor((totalSeconds % 86_400) / 3_600)
	const minutes = Math.floor((totalSeconds % 3_600) / 60)
	const seconds = totalSeconds % 60

	if (days > 0) return `${days}d${hours}h`
	if (hours > 0) return `${hours}h${minutes}m${seconds}s`
	if (minutes > 0) return `${minutes}m${seconds}s`
	return `${seconds}s`
}

interface CronFields {
	minutes: Set<number>
	hours: Set<number>
	daysOfMonth: Set<number>
	months: Set<number>
	daysOfWeek: Set<number>
	domWildcard: boolean
	dowWildcard: boolean
}

function parseCronField(
	field: string,
	min: number,
	max: number,
	allowSevenAsZero = false,
): { values: Set<number>; wildcard: boolean } | null {
	const normalized = field.trim()
	if (normalized === "*" || normalized === "?") {
		const values = new Set<number>()
		for (let i = min; i <= max; i++) values.add(i)
		return { values, wildcard: true }
	}

	const values = new Set<number>()
	for (const part of normalized.split(",")) {
		const [rangePart, stepPart, extra] = part.split("/")
		if (!rangePart || extra !== undefined) return null

		const step = stepPart === undefined ? 1 : Number(stepPart)
		if (!Number.isInteger(step) || step <= 0) return null

		let start = min
		let end = max
		if (rangePart !== "*") {
			if (rangePart.includes("-")) {
				const [aStr, bStr, rangeExtra] = rangePart.split("-")
				if (!aStr || !bStr || rangeExtra !== undefined) return null
				start = Number(aStr)
				end = Number(bStr)
			} else {
				start = Number(rangePart)
				end = stepPart === undefined ? start : max
			}
		}

		if (allowSevenAsZero) {
			if (start === 7) start = 0
			if (end === 7 && start === 0) end = 0
		}

		const upperAllowed = allowSevenAsZero ? max + 1 : max
		if (
			!Number.isInteger(start) ||
			!Number.isInteger(end) ||
			start < min ||
			end > upperAllowed ||
			start > end
		) {
			return null
		}

		for (let v = start; v <= end; v += step) {
			values.add(allowSevenAsZero && v === 7 ? 0 : v)
		}
	}

	return values.size > 0 ? { values, wildcard: false } : null
}

export function parseCronExpression(expr: string): CronFields | null {
	const trimmed = expr.trim().toLowerCase()
	const resolved = CRON_PRESETS[trimmed] ?? trimmed
	const parts = resolved.split(/\s+/)
	if (parts.length !== 5) return null

	const [minF, hourF, domF, monF, dowF] = parts
	if (!minF || !hourF || !domF || !monF || !dowF) return null

	const minutes = parseCronField(minF, 0, 59)
	const hours = parseCronField(hourF, 0, 23)
	const dom = parseCronField(domF, 1, 31)
	const months = parseCronField(monF, 1, 12)
	const dow = parseCronField(dowF, 0, 6, true)

	if (!minutes || !hours || !dom || !months || !dow) return null

	return {
		minutes: minutes.values,
		hours: hours.values,
		daysOfMonth: dom.values,
		months: months.values,
		daysOfWeek: dow.values,
		domWildcard: dom.wildcard,
		dowWildcard: dow.wildcard,
	}
}

/** Find the next matching local wall-clock instant strictly after `afterMs`. */
export function nextCronFireMs(expr: string, afterMs: number): number | null {
	const fields = parseCronExpression(expr)
	if (!fields) return null

	const candidate = new Date(afterMs)
	candidate.setSeconds(0, 0)
	candidate.setMinutes(candidate.getMinutes() + 1)

	// Search up to 366 days in 1-minute steps (527,040 iterations worst case, typically < 1440).
	const maxIterations = 366 * 24 * 60
	for (let i = 0; i < maxIterations; i++) {
		if (!fields.months.has(candidate.getMonth() + 1)) {
			candidate.setMonth(candidate.getMonth() + 1, 1)
			candidate.setHours(0, 0, 0, 0)
			continue
		}

		const domMatch = fields.daysOfMonth.has(candidate.getDate())
		const dowMatch = fields.daysOfWeek.has(candidate.getDay())
		const dayOk =
			fields.domWildcard && fields.dowWildcard
				? true
				: fields.domWildcard
					? dowMatch
					: fields.dowWildcard
						? domMatch
						: domMatch || dowMatch

		if (!dayOk) {
			candidate.setDate(candidate.getDate() + 1)
			candidate.setHours(0, 0, 0, 0)
			continue
		}

		if (!fields.hours.has(candidate.getHours())) {
			candidate.setHours(candidate.getHours() + 1, 0, 0, 0)
			continue
		}

		if (!fields.minutes.has(candidate.getMinutes())) {
			candidate.setMinutes(candidate.getMinutes() + 1, 0, 0)
			continue
		}

		return candidate.getTime()
	}

	return null
}

/** Build a validated `ScheduleTiming` from flexible input options. */
export function buildScheduleTiming(
	opts: {
		every?: string
		once?: string
		cron?: string
	},
	nowMs = Date.now(),
): { timing: ScheduleTiming } | { error: string } {
	const provided = [
		opts.every ? "every" : null,
		opts.once ? "once" : null,
		opts.cron ? "cron" : null,
	].filter(Boolean)

	if (provided.length === 0) {
		return {
			error: "Provide exactly one schedule timing: `every`, `once`, or `cron`.",
		}
	}
	if (provided.length > 1) {
		return {
			error: `Provide only one of \`every\`, \`once\`, or \`cron\` (got ${provided.join(", ")}).`,
		}
	}

	if (opts.every) {
		const raw = opts.every.trim().replace(/^@every\s+/i, "")
		const ms = parseDurationMs(raw)
		if (ms === null) {
			return {
				error: `Invalid interval "${opts.every}". Examples: "30s", "2m", "1h".`,
			}
		}
		if (ms < MIN_INTERVAL_MS) {
			return {
				error: `Interval must be at least ${MIN_INTERVAL_MS / 1000}s (got "${opts.every}").`,
			}
		}
		return {
			timing: { type: "every", intervalMs: ms, expr: raw },
		}
	}

	if (opts.once) {
		const raw = opts.once.trim()
		const ms = parseDurationMs(raw)
		if (ms === null) {
			return {
				error: `Invalid delay "${opts.once}". Examples: "30s", "5m", "1h".`,
			}
		}
		return {
			timing: {
				type: "once",
				delayMs: ms,
				fireAt: nowMs + ms,
				expr: raw,
			},
		}
	}

	const cronExpr = (opts.cron ?? "").trim()
	if (cronExpr.toLowerCase().startsWith("@every ")) {
		return buildScheduleTiming(
			{ every: cronExpr.slice("@every ".length) },
			nowMs,
		)
	}
	if (!parseCronExpression(cronExpr)) {
		return {
			error: `Invalid 5-field cron expression "${cronExpr}". Example: "*/5 * * * *" or "@hourly".`,
		}
	}
	return {
		timing: { type: "cron", expr: cronExpr },
	}
}

export function computeNextRunAt(
	timing: ScheduleTiming,
	fromMs: number,
): number | undefined {
	if (timing.type === "every") {
		return fromMs + timing.intervalMs
	}
	if (timing.type === "once") {
		return timing.fireAt
	}
	return nextCronFireMs(timing.expr, fromMs) ?? undefined
}

export function describeTiming(timing: ScheduleTiming): string {
	if (timing.type === "every") return `every ${timing.expr}`
	if (timing.type === "once") return `once in ${timing.expr}`
	return `cron(${timing.expr})`
}

export type ParsedScheduleCommand =
	| { action: "ui" }
	| { action: "list" }
	| { action: "help" }
	| { action: "pause"; id: string }
	| { action: "resume"; id: string }
	| { action: "run"; id: string }
	| { action: "cancel"; id: string }
	| {
			action: "create_watch"
			targetJobId: string
			every: string
			prompt?: string
			wakeOn?: JobCheckWakeCondition
			deliverAs?: DeliveryMode
	  }
	| {
			action: "create_prompt"
			every?: string
			once?: string
			cron?: string
			prompt: string
			deliverAs?: DeliveryMode
	  }
	| {
			action: "create_shell"
			every: string
			command: string
			wakeOn: ShellWakeCondition
			prompt?: string
			deliverAs?: DeliveryMode
	  }
	| { action: "error"; message: string }

/** Split command string into tokens while respecting single and double quotes. */
export function tokenizeArgs(raw: string): string[] {
	const tokens: string[] = []
	let current = ""
	let quote: "'" | '"' | null = null
	let escaped = false

	for (const ch of raw.trim()) {
		if (escaped) {
			current += ch
			escaped = false
			continue
		}
		if (ch === "\\") {
			escaped = true
			continue
		}
		if (quote) {
			if (ch === quote) {
				quote = null
			} else {
				current += ch
			}
			continue
		}
		if (ch === "'" || ch === '"') {
			quote = ch
			continue
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current)
				current = ""
			}
			continue
		}
		current += ch
	}
	if (current.length > 0) tokens.push(current)
	return tokens
}

/**
 * Parse `/schedule ...` slash command arguments.
 *
 * Supported forms:
 * - `/schedule` -> open interactive dashboard on Schedules tab
 * - `/schedule list`
 * - `/schedule watch <jobId|all> <interval> [prompt...]`
 * - `/schedule every <interval> <prompt...>`
 * - `/schedule once <delay> <prompt...>`
 * - `/schedule cron "<5-field>" <prompt...>`
 * - `/schedule shell <interval> <command> [--wake-on always|failure|success|output] [--prompt <text>]`
 * - `/schedule <interval> <prompt...>` (shorthand for `every`)
 * - `/schedule pause|resume|run|cancel <id|all>`
 */
export function parseScheduleCommandArgs(args: string): ParsedScheduleCommand {
	const trimmed = args.trim()
	if (!trimmed) return { action: "ui" }

	const tokens = tokenizeArgs(trimmed)
	const sub = (tokens[0] ?? "").toLowerCase()

	if (sub === "help" || sub === "-h" || sub === "--help") {
		return { action: "help" }
	}
	if (sub === "list" || sub === "ls") {
		return { action: "list" }
	}
	if (sub === "pause" || sub === "stop" || sub === "disable") {
		const id = tokens[1]
		return id
			? { action: "pause", id }
			: { action: "error", message: "Usage: /schedule pause <schedule-id>" }
	}
	if (sub === "resume" || sub === "enable") {
		const id = tokens[1]
		return id
			? { action: "resume", id }
			: { action: "error", message: "Usage: /schedule resume <schedule-id>" }
	}
	if (sub === "run" || sub === "now") {
		const id = tokens[1]
		return id
			? { action: "run", id }
			: { action: "error", message: "Usage: /schedule run <schedule-id>" }
	}
	if (sub === "cancel" || sub === "rm" || sub === "delete" || sub === "clear") {
		const id = tokens[1] ?? (sub === "clear" ? "all" : undefined)
		return id
			? { action: "cancel", id }
			: {
					action: "error",
					message: "Usage: /schedule cancel <schedule-id|all>",
				}
	}

	if (sub === "watch" || sub === "check") {
		const targetJobId = tokens[1]
		const every = tokens[2]
		if (!targetJobId || !every) {
			return {
				action: "error",
				message:
					"Usage: /schedule watch <job-id|all> <interval> [prompt]  (e.g. /schedule watch b1 30s Check for errors)",
			}
		}
		let wakeOn: JobCheckWakeCondition | undefined
		const promptParts: string[] = []
		for (let i = 3; i < tokens.length; i++) {
			const tok = tokens[i] ?? ""
			if (tok === "--wake-on" && tokens[i + 1]) {
				const val = tokens[i + 1] as JobCheckWakeCondition
				if (val === "always" || val === "activity" || val === "exit") {
					wakeOn = val
					i++
					continue
				}
			}
			promptParts.push(tok)
		}
		return {
			action: "create_watch",
			targetJobId,
			every,
			prompt: promptParts.length > 0 ? promptParts.join(" ") : undefined,
			wakeOn,
		}
	}

	if (sub === "every") {
		const every = tokens[1]
		const prompt = tokens.slice(2).join(" ").trim()
		if (!every || !prompt) {
			return {
				action: "error",
				message: "Usage: /schedule every <interval> <prompt>",
			}
		}
		return { action: "create_prompt", every, prompt }
	}

	if (sub === "once" || sub === "in") {
		const once = tokens[1]
		const prompt = tokens.slice(2).join(" ").trim()
		if (!once || !prompt) {
			return {
				action: "error",
				message: "Usage: /schedule once <delay> <prompt>",
			}
		}
		return { action: "create_prompt", once, prompt }
	}

	if (sub === "cron") {
		const cron = tokens[1]
		const prompt = tokens.slice(2).join(" ").trim()
		if (!cron || !prompt) {
			return {
				action: "error",
				message: 'Usage: /schedule cron "<5-field-cron>" <prompt>',
			}
		}
		return { action: "create_prompt", cron, prompt }
	}

	if (sub === "shell") {
		const every = tokens[1]
		const command = tokens[2]
		if (!every || !command) {
			return {
				action: "error",
				message:
					'Usage: /schedule shell <interval> "<command>" [--wake-on always|failure|success|output] [--prompt "<text>"]',
			}
		}
		let wakeOn: ShellWakeCondition = "failure"
		const promptParts: string[] = []
		for (let i = 3; i < tokens.length; i++) {
			const tok = tokens[i] ?? ""
			if (tok === "--wake-on" && tokens[i + 1]) {
				const val = tokens[i + 1] as ShellWakeCondition
				if (
					val === "always" ||
					val === "failure" ||
					val === "success" ||
					val === "output"
				) {
					wakeOn = val
					i++
					continue
				}
			}
			if (tok === "--prompt" && tokens[i + 1]) {
				promptParts.push(...tokens.slice(i + 1))
				break
			}
			promptParts.push(tok)
		}
		return {
			action: "create_shell",
			every,
			command,
			wakeOn,
			prompt: promptParts.length > 0 ? promptParts.join(" ") : undefined,
		}
	}

	// Shorthand: `/schedule 1m Check background jobs`
	if (parseDurationMs(tokens[0] ?? "") !== null) {
		const every = tokens[0] ?? ""
		const prompt = tokens.slice(1).join(" ").trim()
		if (!prompt) {
			return {
				action: "error",
				message:
					"Usage: /schedule <interval> <prompt>  (or `/schedule watch all <interval>`)",
			}
		}
		return { action: "create_prompt", every, prompt }
	}

	return {
		action: "error",
		message: `Unknown subcommand "${tokens[0] ?? ""}". Run /schedule help for usage.`,
	}
}
