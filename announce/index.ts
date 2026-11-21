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
 * Prompt instructions ask the model to announce before each batch of work.
 * Once `nagAfterToolCalls` tool calls have run since the last announce, an
 * ephemeral reminder is appended to the next LLM request.
 *
 * Project-local `<cwd>/.pi/announce.json` overrides global
 * `~/.pi/agent/announce.json`:
 *
 *   { "nagAfterToolCalls": 3, "tabTitle": true }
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

const DEFAULT_NAG_AFTER_TOOL_CALLS = 3
const MIN_NAG_AFTER_TOOL_CALLS = 1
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

function resolveNagAfterToolCalls(config: Config): number {
	const raw = config.nagAfterToolCalls
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		return DEFAULT_NAG_AFTER_TOOL_CALLS
	}
	return Math.min(
		MAX_NAG_AFTER_TOOL_CALLS,
		Math.max(MIN_NAG_AFTER_TOOL_CALLS, Math.trunc(raw)),
	)
}

function resolveTabTitle(config: Config): boolean {
	return config.tabTitle !== false
}

// ---------------------------------------------------------------------------
// Announce tracker
// ---------------------------------------------------------------------------

export type AnnounceTracker = {
	reset: () => void
	countToolCall: () => void
	readonly toolCallsSinceAnnounce: number
}

export function createTracker(): AnnounceTracker {
	let toolCallsSinceAnnounce = 0
	return {
		reset() {
			toolCallsSinceAnnounce = 0
		},
		countToolCall() {
			toolCallsSinceAnnounce++
		},
		get toolCallsSinceAnnounce() {
			return toolCallsSinceAnnounce
		},
	}
}

// ---------------------------------------------------------------------------
// Nag reminder injection
// ---------------------------------------------------------------------------

type TextPart = { type: "text"; text: string }

/** Structural slice of a chat message: role plus optional content parts. */
export type ChatMessageLike = { role: string; content?: unknown }

/**
 * Append an ephemeral announce reminder to the last message, in place.
 * Returns the reminder text, or undefined when it cannot be attached (no
 * messages, or the last message is neither user nor toolResult). Callers
 * operate on the per-request deep copy from the `context` event, so the
 * reminder never lands in the persisted transcript.
 */
export function appendReminder(
	messages: ChatMessageLike[],
	toolCallsSinceAnnounce: number,
): string | undefined {
	const last = messages[messages.length - 1]
	if (!last) return undefined

	const reminder: TextPart = {
		type: "text",
		text: `[reminder] ${toolCallsSinceAnnounce} tool calls have run since your last announce. Call the announce tool now with a one-line status of what you are doing, then continue.`,
	}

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
		if (event.toolName === TOOL_NAME) {
			tracker.reset()
		} else {
			tracker.countToolCall()
		}
	})

	// Claude Code-style nag: while in announce debt, append an ephemeral
	// reminder to the last message of the next LLM request. The `context`
	// event works on a per-request deep copy, so the reminder never lands in
	// the persisted transcript and is not sent again once announce is called.
	pi.on("context", async (event, ctx) => {
		const config = loadConfig(ctx)
		if (tracker.toolCallsSinceAnnounce < resolveNagAfterToolCalls(config)) {
			return
		}
		if (
			appendReminder(event.messages, tracker.toolCallsSinceAnnounce) ===
			undefined
		) {
			return
		}
		return { messages: event.messages }
	})

	pi.registerTool({
		name: TOOL_NAME,
		label: "Announce",
		description:
			"Inform the user what you are about to do or are currently doing. Call it before starting a new step" +
			"The message replaces the 'Working...' status line while you work. " +
			"Use one plain line of at most ~12 words, naming files, commands, or the next step.",
		promptSnippet:
			"Broadcast a one-line status of what you are working on to the user",
		promptGuidelines: [
			`Call ${TOOL_NAME} with a one-line summary of what you are about to do before each batch of tool calls, and again whenever the focus of your work changes.`,
			`Keep ${TOOL_NAME} messages short and specific (file names, commands, next step); do not call ${TOOL_NAME} more than once per batch.`,
		],
		parameters: Type.Object({
			intention: Type.String({
				description:
					"One line (max ~12 words) describing what you are about to do or are currently doing",
			}),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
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
