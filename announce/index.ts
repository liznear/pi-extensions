/**
 * Announce Extension
 *
 * Gives the LLM an `announce` tool to broadcast what it is currently doing.
 * The latest intention replaces the built-in "Working..." streaming message
 * (the spinner is kept), so the user can follow along while the agent works. The intention is also mirrored
 * to the terminal tab title (OSC 0 for Orca's embedded terminal, iTerm2,
 * Ghostty, WezTerm, ...; `tmux rename-window` under tmux; `screen -X title`
 * under GNU screen) and restored once the agent settles.
 *
 * Prompt instructions ask the model to announce once per task or phase of
 * work, not per batch of tool calls. As a fallback, once `nagAfterToolCalls`
 * tool calls have run without an announce, an ephemeral status-check reminder
 * is appended to the next LLM request; it asks for a new announce only if the
 * task has changed since the last one.
 *
 * Project-local `<cwd>/.pi/announce.json` overrides global
 * `~/.pi/agent/announce.json`:
 *
 *   { "nagAfterToolCalls": 10, "tabTitle": true }
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { Text } from "@earendil-works/pi-tui"
import { Type } from "typebox"

const TOOL_NAME = "announce"
// Default pi config dir. Newer pi versions export CONFIG_DIR_NAME; hardcode
// here for cross-version compatibility (same as auto-title).
const PROJECT_CONFIG_DIR = ".pi"
const CONFIG_FILE_NAME = "announce.json"
const GLOBAL_CONFIG_PATH = join(homedir(), ".pi", "agent", "announce.json")

const DEFAULT_NAG_AFTER_TOOL_CALLS = 10
const MAX_NAG_AFTER_TOOL_CALLS = 50
const MAX_INTENTION_CHARS = 110
const MAX_TRANSCRIPT_CHARS = 80
const MAX_TAB_TITLE_CHARS = 60

type Config = {
	nagAfterToolCalls?: number
	tabTitle?: boolean
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

function readJsonIfExists(path: string): Config {
	try {
		if (!existsSync(path)) return {}
		return JSON.parse(readFileSync(path, "utf-8")) as Config
	} catch {
		return {}
	}
}

function loadConfig(ctx: ExtensionContext): Config {
	const globalCfg = readJsonIfExists(GLOBAL_CONFIG_PATH)
	const projectCfg = readJsonIfExists(
		join(ctx.cwd, PROJECT_CONFIG_DIR, CONFIG_FILE_NAME),
	)
	// Project-local overrides global.
	return { ...globalCfg, ...projectCfg }
}

/** Tool calls between two status-check reminders; `0` disables them. */
export function resolveNagAfterToolCalls(config: Config): number {
	const raw = config.nagAfterToolCalls
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		return DEFAULT_NAG_AFTER_TOOL_CALLS
	}
	if (raw <= 0) return 0
	return Math.min(MAX_NAG_AFTER_TOOL_CALLS, Math.max(1, Math.trunc(raw)))
}

function resolveTabTitle(config: Config): boolean {
	return config.tabTitle !== false
}

// ---------------------------------------------------------------------------
// Announce tracker
// ---------------------------------------------------------------------------

export type AnnounceTracker = {
	/** Start a fresh turn: forget the last announce and the tool-call count. */
	reset: () => void
	countToolCall: () => void
	/** Record an announce: the count starts over and the intention is kept. */
	recordAnnounce: (intention: string) => void
	readonly lastIntention: string | undefined
	/** Tool calls run since the last announce or the last delivered reminder. */
	readonly toolCallsSinceCheckpoint: number
	/** True once at least `interval` tool calls have run since the checkpoint. */
	reminderDue: (interval: number) => boolean
	/** Call after a reminder was delivered so the next one waits an interval. */
	markReminded: () => void
}

export function createTracker(): AnnounceTracker {
	let toolCallsSinceCheckpoint = 0
	let lastIntention: string | undefined
	return {
		reset() {
			toolCallsSinceCheckpoint = 0
			lastIntention = undefined
		},
		countToolCall() {
			toolCallsSinceCheckpoint++
		},
		recordAnnounce(intention) {
			toolCallsSinceCheckpoint = 0
			lastIntention = intention
		},
		get lastIntention() {
			return lastIntention
		},
		get toolCallsSinceCheckpoint() {
			return toolCallsSinceCheckpoint
		},
		reminderDue(interval) {
			return interval > 0 && toolCallsSinceCheckpoint >= interval
		},
		markReminded() {
			toolCallsSinceCheckpoint = 0
		},
	}
}

// ---------------------------------------------------------------------------
// Reminder injection
// ---------------------------------------------------------------------------

type TextPart = { type: "text"; text: string }

/** Structural slice of a chat message: role plus optional content parts. */
export type ChatMessageLike = { role: string; content?: unknown }

/**
 * Text of the ephemeral status-check reminder. It quotes the last announce so
 * the model can tell whether the task has changed, and asks for a new announce
 * only in that case.
 */
export function buildReminder(lastIntention: string | undefined): string {
	const status = lastIntention
		? `your last announce was "${clip(lastIntention, MAX_TRANSCRIPT_CHARS)}"`
		: "you have not called announce in this turn"
	const ask = lastIntention
		? "Only if you have since moved on to a different task or phase, call the announce tool with the new focus; otherwise continue without announcing."
		: "If you are working on a task or phase the user cannot see, call the announce tool once with it; otherwise continue without announcing."
	return `[reminder] Status check: ${status}. ${ask}`
}

/**
 * Append an ephemeral announce reminder to the last message, in place.
 * Returns the reminder text, or undefined when it cannot be attached (no
 * messages, or the last message is neither user nor toolResult). Callers
 * operate on the per-request deep copy from the `context` event, so the
 * reminder never lands in the persisted transcript.
 */
export function appendReminder(
	messages: ChatMessageLike[],
	text: string,
): string | undefined {
	const last = messages[messages.length - 1]
	if (!last) return undefined

	const reminder: TextPart = { type: "text", text }

	if (last.role === "user") {
		last.content =
			typeof last.content === "string"
				? [{ type: "text", text: last.content }, reminder]
				: [...(last.content as TextPart[]), reminder]
	} else if (last.role === "toolResult") {
		last.content = [...(last.content as TextPart[]), reminder]
	} else {
		return undefined
	}
	return reminder.text
}

// ---------------------------------------------------------------------------
// Working message
// ---------------------------------------------------------------------------

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function showIntention(
	ctx: ExtensionContext,
	intention: string | undefined,
): void {
	if (!ctx.hasUI) return
	// An empty intention restores the default "Working..." message.
	if (!intention?.trim()) {
		ctx.ui.setWorkingMessage()
		return
	}
	ctx.ui.setWorkingMessage(clip(intention.trim(), MAX_INTENTION_CHARS))
}

// ---------------------------------------------------------------------------
// Tab title (multi-environment)
// ---------------------------------------------------------------------------

/** Terminal hosting this pi process, resolved once at load time. */
type TerminalEnv = {
	/** Inside tmux ($TMUX set): OSC titles are usually swallowed by tmux. */
	tmux: boolean
	/** Inside GNU screen ($STY set, or TERM=screen* outside tmux). */
	screen: boolean
}

function detectTerminalEnv(): TerminalEnv {
	const tmux = Boolean(process.env.TMUX)
	return {
		tmux,
		screen:
			!tmux &&
			(Boolean(process.env.STY) ||
				(process.env.TERM ?? "").startsWith("screen")),
	}
}

/**
 * Strip characters that would break OSC sequences or tmux/screen arguments,
 * collapse whitespace, and clip to a tab-friendly length.
 */
function sanitizeTitle(text: string): string {
	// Strip control characters without spelling them out in a regex pattern
	// (biome flags control-char escapes inside regex character classes).
	const printable = [...text]
		.filter((ch) => {
			const code = ch.codePointAt(0) ?? 0
			return code >= 0x20 && code !== 0x7f
		})
		.join("")
	return clip(printable.replace(/\s+/g, " ").trim(), MAX_TAB_TITLE_CHARS)
}

/** Fire-and-forget external command; tab titles are best-effort. */
function runBestEffort(
	pi: ExtensionAPI,
	command: string,
	args: string[],
): void {
	pi.exec(command, args, { timeout: 2000 }).catch(() => {})
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
	const tracker = createTracker()

	// --- Tab title ----------------------------------------------------------
	const termEnv = detectTerminalEnv()
	// Captured `automatic-rename` value so tmux windows return to their
	// previous naming behavior when we restore.
	let tmuxAutomaticRename: string | undefined

	function captureTmuxAutomaticRename(): void {
		if (!termEnv.tmux) return
		pi.exec("tmux", ["show-option", "-wv", "automatic-rename"], {
			timeout: 2000,
		})
			.then((result) => {
				const value = result.stdout.trim()
				if (result.code === 0 && value) tmuxAutomaticRename = value
			})
			.catch(() => {})
	}

	function setTabTitle(ctx: ExtensionContext, title: string): void {
		if (!ctx.hasUI || !title) return
		ctx.ui.setTitle(title)
		if (termEnv.tmux) {
			runBestEffort(pi, "tmux", ["rename-window", title])
		} else if (termEnv.screen) {
			runBestEffort(pi, "screen", ["-X", "title", title])
		}
	}

	/** Restore uses the same format as auto-title, so both compose. */
	function restoreTabTitle(ctx: ExtensionContext): void {
		if (!ctx.hasUI || !resolveTabTitle(loadConfig(ctx))) return
		const name = pi.getSessionName()
		const folder = basename(ctx.cwd)
		const base = name ? `π - ${name} - ${folder}` : `π - ${folder}`
		ctx.ui.setTitle(base)
		if (termEnv.tmux) {
			runBestEffort(pi, "tmux", ["rename-window", base])
			if (tmuxAutomaticRename !== undefined) {
				runBestEffort(pi, "tmux", [
					"set-option",
					"-w",
					`automatic-rename=${tmuxAutomaticRename}`,
				])
			}
		} else if (termEnv.screen) {
			runBestEffort(pi, "screen", ["-X", "title", base])
		}
	}

	pi.on("session_start", (_event, ctx) => {
		tracker.reset()
		showIntention(ctx, undefined)
		captureTmuxAutomaticRename()
		restoreTabTitle(ctx)
	})

	pi.on("before_agent_start", (_event, ctx) => {
		tracker.reset()
		showIntention(ctx, undefined)
		restoreTabTitle(ctx)
	})

	// Work fully settled: the intention is stale, restore the default
	// working message and put the tab title back to its resting form.
	pi.on("agent_settled", (_event, ctx) => {
		showIntention(ctx, undefined)
		restoreTabTitle(ctx)
	})

	pi.on("session_shutdown", (_event, ctx) => {
		restoreTabTitle(ctx)
	})

	pi.on("tool_call", (event) => {
		// announce itself is recorded by its execute(), never counted.
		if (event.toolName !== TOOL_NAME) tracker.countToolCall()
	})

	// Sparse status check: every `nagAfterToolCalls` tool calls without an
	// announce, append one ephemeral reminder to the last message of the next
	// LLM request. It quotes the last announce and asks for a new one only if
	// the task has changed since. The `context` event works on a per-request
	// deep copy, so the reminder never lands in the persisted transcript.
	pi.on("context", async (event, ctx) => {
		const interval = resolveNagAfterToolCalls(loadConfig(ctx))
		if (!tracker.reminderDue(interval)) return
		const text = buildReminder(tracker.lastIntention)
		if (appendReminder(event.messages, text) === undefined) return
		tracker.markReminded()
		return { messages: event.messages }
	})

	pi.registerTool({
		name: TOOL_NAME,
		label: "Announce",
		description:
			"Inform the user what you are about to do or are currently doing. Call it when you begin a task or move to a new phase of the work, not before every tool batch. " +
			"The message replaces the 'Working...' status line while you work. " +
			"Use one plain line of at most ~12 words, naming files, commands, or the next step.",
		promptSnippet:
			"Broadcast a one-line status of what you are working on to the user",
		promptGuidelines: [
			`Call ${TOOL_NAME} once when you begin a task, and again only when you move to a meaningfully different task or phase of the work (for example from investigating to editing, or from editing to verifying).`,
			`Do not call ${TOOL_NAME} before each batch of tool calls: several related reads, commands, or edits within one phase need no new announce.`,
			`Keep ${TOOL_NAME} messages short and specific (files, commands, next step).`,
		],
		parameters: Type.Object({
			intention: Type.String({
				description:
					"One line (max ~12 words) describing what you are about to do or are currently doing",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			tracker.recordAnnounce(params.intention)
			showIntention(ctx, params.intention)
			if (resolveTabTitle(loadConfig(ctx))) {
				setTabTitle(ctx, sanitizeTitle(params.intention))
			}
			return {
				content: [{ type: "text", text: "ok" }],
				details: { intention: params.intention },
			}
		},
		renderCall(args, theme, context) {
			const text =
				(context.lastComponent as Text | undefined) ?? new Text("", 0, 0)
			const intention =
				(args as { intention?: string } | undefined)?.intention ?? ""
			text.setText(
				theme.fg("toolTitle", theme.bold("announce ")) +
					theme.fg("muted", clip(intention, MAX_TRANSCRIPT_CHARS)),
			)
			return text
		},
		renderResult() {
			// The streaming working message is the real output; keep the
			// transcript row minimal.
			return new Text("", 0, 0)
		},
	})
}
