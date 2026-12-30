/**
 * longrun Extension — Antigravity-style background command monitor, `/schedule`
 * status checks, and proactive agent wake-ups for Pi.
 *
 * Capabilities:
 *   1. Inspect all agent-launched long-running commands (both detached `bg_cmd`
 *      processes and in-flight foreground `bash` / `command_run` calls) via live
 *      above-editor widget, `/ps`, and `ctrl+alt+j` overlay dashboard.
 *   2. `/schedule` command + `schedule_task` tool to periodically inspect
 *      long-running commands (`watch`), run silent shell health checks, or send
 *      recurring/delayed wake prompts.
 *   3. Proactive command-to-agent wake-ups:
 *      - Automatic wake on exit/timeout (`wakeOnExit`, default true)
 *      - Live stdout/stderr pattern or `/regex/flags` wake (`wakeOnMatch`)
 *      - Explicit self-wake from inside the command via `pi_wake "message"`
 *        (or appending to `$PI_LONGRUN_WAKE_FILE`).
 */

import { StringEnum } from "@earendil-works/pi-ai"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import type { AutocompleteItem } from "@earendil-works/pi-tui"
import { Text } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import { ProcessManager } from "./process-manager"
import {
	describeTiming,
	formatDuration,
	parseScheduleCommandArgs,
	tokenizeArgs,
} from "./schedule-parser"
import { TaskScheduler } from "./scheduler"
import type { BackgroundJob, WakeEvent } from "./types"
import {
	LONGRUN_STATUS_KEY,
	LONGRUN_WAKE_MESSAGE_TYPE,
	longrunWakeRenderer,
	openLongrunDashboard,
	syncStatusSurface,
} from "./ui"

export { ProcessManager } from "./process-manager"
export {
	buildScheduleTiming,
	formatDuration,
	nextCronFireMs,
	parseCronExpression,
	parseDurationMs,
	parseScheduleCommandArgs,
} from "./schedule-parser"
export { TaskScheduler } from "./scheduler"

const SCHEDULE_HELP_TEXT = [
	"Usage:",
	"  /schedule                                      Open interactive Schedules dashboard",
	"  /schedule watch <job-id|all> <every> [prompt]  Periodically check long-running job(s)",
	"  /schedule every <every> <prompt>               Recurring agent wake (e.g. 30s, 5m, 1h)",
	"  /schedule <every> <prompt>                     Shorthand for `/schedule every`",
	"  /schedule once <delay> <prompt>                One-shot delayed wake (e.g. 2m)",
	'  /schedule cron "<5-field>" <prompt>            Cron schedule (e.g. "*/5 * * * *")',
	'  /schedule shell <every> "<cmd>" [--wake-on failure|always|success|output]',
	"  /schedule list | pause <id> | resume <id> | run <id> | cancel <id|all>",
].join("\n")

const PS_HELP_TEXT = [
	"Usage:",
	"  /ps                    Open interactive Commands & Schedules dashboard",
	"  /ps list               Print summary of tracked commands",
	"  /ps run <command>      Start a background command",
	"  /ps logs <job-id>      Open dashboard focused on <job-id> logs",
	"  /ps stop <job-id|all>  Stop a running background command (or all)",
	"  /ps clear              Clear finished background commands",
].join("\n")

function extractCommandRunBashSummary(args: unknown): string | null {
	if (!args || typeof args !== "object") return null
	const commands = (args as { commands?: unknown }).commands
	if (!Array.isArray(commands)) return null

	const bashCmds: string[] = []
	for (const item of commands) {
		if (!item || typeof item !== "object") continue
		const rec = item as {
			command_type?: unknown
			parameters?: Record<string, unknown>
		}
		if (
			rec.command_type === "bash" &&
			typeof rec.parameters?.command === "string"
		) {
			bashCmds.push(rec.parameters.command)
		}
	}
	return bashCmds.length > 0 ? bashCmds.join(" ; ") : null
}

function formatJobDetailsText(job: BackgroundJob, tail?: string): string {
	const elapsed = formatDuration((job.endedAt ?? Date.now()) - job.startedAt)
	const lines = [
		`Job: ${job.id} (${job.name})`,
		`State: ${job.state}${job.exitCode !== undefined && job.exitCode !== null ? ` (exitCode=${job.exitCode})` : ""}${job.signal ? ` (signal=${job.signal})` : ""}`,
		`PID: ${job.pid ?? "-"}`,
		`Elapsed: ${elapsed}`,
		`Command: ${job.command}`,
		`CWD: ${job.cwd}`,
		`Log: ${job.logPath}`,
		`Wake: exit=${job.wakeOnExit}${job.wakeOnMatch ? `, match=${job.wakeOnMatch.raw}` : ""}, pi_wake=enabled (deliverAs=${job.deliverAs})`,
	]
	if (tail !== undefined) {
		lines.push("", tail ? `Output:\n${tail}` : "(no output yet)")
	}
	return lines.join("\n")
}

export interface LongrunRuntimeOptions {
	baseDir?: string
	matchDebounceMs?: number
	killGraceMs?: number
	wakePollMs?: number
}

export default function longrunExtension(
	pi: ExtensionAPI,
	runtimeOptions: LongrunRuntimeOptions = {},
): void {
	let activeCtx: ExtensionContext | undefined
	let pm: ProcessManager | undefined
	let scheduler: TaskScheduler | undefined

	const pendingMatches = new Map<string, WakeEvent>()
	const pendingExits: WakeEvent[] = []

	const sendWake = (
		events: WakeEvent[],
		deliverAs: WakeEvent["deliverAs"],
		triggerTurn = true,
	): void => {
		pi.sendMessage<Pick<WakeEvent, "title">>(
			{
				customType: LONGRUN_WAKE_MESSAGE_TYPE,
				content: events
					.map(
						(event) =>
							`[longrun:${event.reason}] ${event.title}\n\n${event.body}`,
					)
					.join("\n\n"),
				display: events.some((event) => event.reason !== "output_match"),
				details:
					events.length === 1
						? events[0]
						: { title: events.map((event) => event.title).join(", ") },
			},
			{ triggerTurn, deliverAs },
		)
	}

	const deliverWake = (event: WakeEvent): void => {
		if (event.jobId) {
			const defer =
				event.deliverAs === "followUp" && activeCtx && !activeCtx.isIdle()
			if (event.reason === "job_exit" || event.reason === "job_timeout") {
				pendingMatches.delete(event.jobId)
				if (defer) {
					pendingExits.push(event)
					return
				}
			} else if (event.reason === "output_match") {
				// Hold default follow-ups outside Pi so a later exit can supersede them.
				if (defer) {
					pendingMatches.set(event.jobId, event)
					return
				}
				pendingMatches.delete(event.jobId)
			}
		}
		sendWake([event], event.deliverAs)
	}

	// A tool turn already has a next model call. Follow-ups would wait until after the answer.
	pi.on("turn_end", ({ toolResults }, ctx) => {
		if (toolResults.length && pendingExits.length && !ctx.signal?.aborted) {
			sendWake(pendingExits.splice(0), "steer")
		}
	})

	pi.on("agent_settled", (event) => {
		const matches = [...pendingMatches.entries()].flatMap(([id, event]) => {
			const job = pm?.get(id)
			return job && (job.state === "running" || !job.wakeOnExit) ? [event] : []
		})
		pendingMatches.clear()
		const remaining = pendingExits.splice(0).concat(matches)
		if (!remaining.length) return
		// Pi 1.x reports Escape here. Record the results without restarting the agent.
		const aborted = "aborted" in event && event.aborted === true
		sendWake(remaining, "followUp", !aborted)
	})

	const ensureRuntime = (ctx?: ExtensionContext) => {
		if (ctx) activeCtx = ctx
		if (!pm) {
			pm = new ProcessManager({
				baseDir: runtimeOptions.baseDir,
				matchDebounceMs: runtimeOptions.matchDebounceMs,
				killGraceMs: runtimeOptions.killGraceMs,
				wakePollMs: runtimeOptions.wakePollMs,
				onWake: deliverWake,
				onChange: () => {
					if (pm && scheduler) syncStatusSurface(activeCtx, pm, scheduler)
				},
			})
		}
		if (!scheduler) {
			scheduler = new TaskScheduler({
				processManager: pm,
				getCwd: () => activeCtx?.cwd ?? process.cwd(),
				onWake: deliverWake,
				onChange: () => {
					if (pm && scheduler) syncStatusSurface(activeCtx, pm, scheduler)
				},
			})
		}
		return { pm, scheduler }
	}

	const triggerManualJobWake = (job: BackgroundJob): void => {
		const { pm: mgr } = ensureRuntime()
		const tail = mgr.readTail(job.id, 30)
		deliverWake({
			reason: "manual",
			timestamp: Date.now(),
			deliverAs: job.deliverAs,
			title: `Manual status wake for ${job.id} (${job.name})`,
			body: formatJobDetailsText(job, tail),
			jobId: job.id,
		})
	}

	// Custom message renderer for wake events
	pi.registerMessageRenderer(LONGRUN_WAKE_MESSAGE_TYPE, longrunWakeRenderer)

	// Session lifecycle: lazy init & idempotent teardown
	pi.on("session_start", (_event, ctx) => {
		const { pm: mgr, scheduler: sched } = ensureRuntime(ctx)
		syncStatusSurface(ctx, mgr, sched)
	})

	pi.on("session_shutdown", () => {
		if (activeCtx?.hasUI) {
			activeCtx.ui.setStatus(LONGRUN_STATUS_KEY, undefined)
		}
		pendingMatches.clear()
		pendingExits.length = 0
		scheduler?.dispose()
		pm?.dispose()
		scheduler = undefined
		pm = undefined
		activeCtx = undefined
	})

	// Track in-flight foreground `bash` and `command_run` calls so `/ps` & widget show ALL running agent commands
	pi.on("tool_execution_start", (event, ctx) => {
		const { pm: mgr } = ensureRuntime(ctx)
		if (event.toolName === "bash" && typeof event.args?.command === "string") {
			mgr.trackForegroundStart({
				toolCallId: event.toolCallId,
				toolName: "bash",
				command: event.args.command,
				cwd: ctx.cwd,
				startedAt: Date.now(),
			})
			return
		}
		if (event.toolName === "command_run") {
			const summary = extractCommandRunBashSummary(event.args)
			if (summary) {
				mgr.trackForegroundStart({
					toolCallId: event.toolCallId,
					toolName: "command_run",
					command: summary,
					cwd: ctx.cwd,
					startedAt: Date.now(),
				})
			}
		}
	})

	pi.on("tool_execution_end", (event, ctx) => {
		activeCtx = ctx
		pm?.trackForegroundEnd(event.toolCallId)
	})

	// -------------------------------------------------------------------------
	// Tool 1: bg_cmd
	// -------------------------------------------------------------------------
	pi.registerTool({
		name: "bg_cmd",
		label: "Background Command",
		description:
			'Start, list, inspect logs, watch, or stop long-running background shell commands. Started commands run in their own detached process group, stream stdout/stderr to disk, and proactively wake the agent on exit (`wakeOnExit`), output match (`wakeOnMatch` substring or `/regex/flags`), or when the command itself calls `pi_wake "message"`.',
		promptSnippet:
			"Run and monitor long-running background commands with automatic exit/output/pi_wake agent wake-ups",
		promptGuidelines: [
			"Use bg_cmd (action='start') for long-running servers, watchers, builds, or slow suites instead of blocking bash or manual `nohup ... &` + `sleep` polling.",
			"Keep the default `wakeOnExit: true` when you need to act on the result. For unattended jobs, set `wakeOnExit: false`, omit `wakeOnMatch`, and avoid `pi_wake`.",
			'Use `wakeOnMatch` or `pi_wake "reason"` only for actionable signals such as server readiness. Leave routine progress in the logs. Return control instead of sleeping to poll.',
		],
		parameters: Type.Object({
			action: StringEnum([
				"start",
				"list",
				"logs",
				"watch",
				"stop",
				"clear",
			] as const),
			command: Type.Optional(
				Type.String({
					description: "Shell command to execute (required for action='start')",
				}),
			),
			name: Type.Optional(
				Type.String({
					description: "Short display label for the background command",
				}),
			),
			cwd: Type.Optional(
				Type.String({
					description: "Working directory override (defaults to session cwd)",
				}),
			),
			id: Type.Optional(
				Type.String({
					description:
						"Job ID (e.g. 'b1') for logs/watch/stop, or 'all' for stop",
				}),
			),
			timeoutSeconds: Type.Optional(
				Type.Number({
					description:
						"Optional max runtime in seconds before SIGTERM/SIGKILL (omit or 0 for uncapped servers/watchers)",
				}),
			),
			wakeOnExit: Type.Optional(
				Type.Boolean({
					description:
						"Wake the agent automatically when the command exits or times out (default: true)",
				}),
			),
			wakeOnMatch: Type.Optional(
				Type.String({
					description:
						"Wake the agent when stdout/stderr matches this substring or `/regex/flags` (pass '' in action='watch' to clear)",
				}),
			),
			wakeNote: Type.Optional(
				Type.String({
					description:
						"Reminder note included in wake-up notifications so you know what to do next",
				}),
			),
			deliverAs: Type.Optional(
				StringEnum(["followUp", "steer"] as const, {
					description:
						"Busy delivery: 'followUp' (default) batches exits for the next tool turn boundary or a single follow-up. 'steer' queues each wake immediately.",
				}),
			),
			lines: Type.Optional(
				Type.Number({
					description:
						"Max log lines to return for action='logs' (default: 50)",
				}),
			),
			sinceLastRead: Type.Optional(
				Type.Boolean({
					description:
						"For action='logs': return only new output appended since the previous incremental read",
				}),
			),
			grep: Type.Optional(
				Type.String({
					description:
						"For action='logs': filter log file by substring or `/regex/flags`",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { pm: mgr } = ensureRuntime(ctx)

			switch (params.action) {
				case "start": {
					if (!params.command?.trim()) {
						throw new Error("`command` is required when action='start'.")
					}
					const res = mgr.start({
						command: params.command,
						name: params.name,
						cwd: params.cwd ?? ctx.cwd,
						timeoutSeconds: params.timeoutSeconds,
						wakeOnExit: params.wakeOnExit,
						wakeOnMatch: params.wakeOnMatch,
						wakeNote: params.wakeNote,
						deliverAs: params.deliverAs,
						startedBy: "agent",
					})
					if ("error" in res) {
						throw new Error(res.error)
					}
					const { job } = res
					return {
						content: [
							{
								type: "text",
								text: [
									`Started background job \`${job.id}\` (${job.name}), pid=${job.pid ?? "unknown"}.`,
									`Log file: ${job.logPath}`,
									`Wake triggers: exit=${job.wakeOnExit}${job.wakeOnMatch ? `, match=${job.wakeOnMatch.raw}` : ""}, command helper=\`pi_wake "msg"\` ($PI_LONGRUN_WAKE_FILE).`,
									"Use `bg_cmd` logs to inspect progress on demand. Return control instead of sleep-polling.",
								].join("\n"),
							},
						],
						details: { job },
					}
				}

				case "list": {
					return {
						content: [{ type: "text", text: mgr.formatSnapshot() }],
						details: {
							jobs: mgr.list(),
							foreground: mgr.listForeground(),
						},
					}
				}

				case "logs": {
					if (!params.id) {
						throw new Error("`id` is required when action='logs'.")
					}
					const job = mgr.get(params.id)
					if (!job) {
						throw new Error(`Unknown job "${params.id}".`)
					}
					let body: string
					const details: {
						job: BackgroundJob
						matches?: number
						bytesRead?: number
					} = { job }
					if (params.grep) {
						const grepRes = mgr.grepLogs(
							job.id,
							params.grep,
							params.lines ?? 50,
						)
						if ("error" in grepRes) {
							throw new Error(grepRes.error)
						}
						details.matches = grepRes.matches.length
						body =
							grepRes.matches.length > 0
								? grepRes.matches.join("\n")
								: `(no lines matched ${params.grep})`
					} else if (params.sinceLastRead) {
						const delta = mgr.readNewOutput(job.id, "tool", params.lines ?? 60)
						details.bytesRead = delta.bytesRead
						body = delta.hasNewOutput
							? delta.text
							: "(no new output since last read)"
					} else {
						body = mgr.readTail(job.id, params.lines ?? 50)
					}

					// A successful log read already reports the exit. Keep any extra wake instructions.
					let text = formatJobDetailsText(job, body)
					const index = pendingExits.findIndex(
						(event) => event.jobId === job.id,
					)
					if (index >= 0) {
						const reminder = pendingExits.splice(index, 1)[0]?.details?.reminder
						if (reminder) text += `\n\n${reminder}`
					}
					return { content: [{ type: "text", text }], details }
				}

				case "watch": {
					if (!params.id) {
						throw new Error("`id` is required when action='watch'.")
					}
					const updated = mgr.updateWatch(params.id, {
						wakeOnExit: params.wakeOnExit,
						wakeOnMatch: params.wakeOnMatch,
						wakeNote: params.wakeNote,
						deliverAs: params.deliverAs,
					})
					if ("error" in updated) {
						throw new Error(updated.error)
					}
					return {
						content: [
							{
								type: "text",
								text: `Updated watch settings for \`${updated.job.id}\`:\n${formatJobDetailsText(updated.job)}`,
							},
						],
						details: { job: updated.job },
					}
				}

				case "stop": {
					if (!params.id) {
						throw new Error("`id` (or 'all') is required when action='stop'.")
					}
					if (params.id === "all") {
						const stopped = mgr.stopAll()
						return {
							content: [
								{
									type: "text",
									text: `Sent SIGTERM to ${stopped} running background job(s).`,
								},
							],
							details: { stopped },
						}
					}
					const stopped = mgr.stop(params.id)
					if ("error" in stopped) {
						throw new Error(stopped.error)
					}
					return {
						content: [
							{
								type: "text",
								text: `Stopping job \`${stopped.job.id}\` (${stopped.job.name}).`,
							},
						],
						details: { job: stopped.job },
					}
				}

				case "clear": {
					const cleared = mgr.clearFinished()
					return {
						content: [
							{
								type: "text",
								text: `Cleared ${cleared} finished job(s).`,
							},
						],
						details: { cleared },
					}
				}
			}
		},
		renderCall(args, theme, context) {
			const text =
				(context.lastComponent as Text | undefined) ?? new Text("", 0, 0)
			let line = theme.fg("toolTitle", theme.bold("bg_cmd "))
			line += theme.fg("accent", args.action)
			if (args.id) line += ` ${theme.fg("muted", args.id)}`
			if (args.command) {
				line += ` ${theme.fg("dim", `\`${args.command.slice(0, 72)}\``)}`
			}
			text.setText(line)
			return text
		},
	})

	// -------------------------------------------------------------------------
	// Tool 2: schedule_task
	// -------------------------------------------------------------------------
	pi.registerTool({
		name: "schedule_task",
		label: "Schedule Task",
		description:
			"Create, list, pause, resume, run, or cancel scheduled checks and wake-ups. Supports `job_check` (periodically inspect long-running `bg_cmd` job status + incremental new log output, auto-stopping when finished), `prompt` (periodic/one-shot instructions), and `shell` (run a silent check command and wake only on failure/success/output/always).",
		promptSnippet:
			"Schedule periodic status checks on long-running commands (`job_check`), shell monitors, or timed agent wake-ups",
		promptGuidelines: [
			"Use schedule_task (action='create', kind='job_check') when the user or workflow asks to periodically check long-running command progress, health, or stalls.",
		],
		parameters: Type.Object({
			action: StringEnum([
				"create",
				"list",
				"pause",
				"resume",
				"run_now",
				"cancel",
			] as const),
			id: Type.Optional(
				Type.String({
					description:
						"Schedule ID (e.g. 's1') for pause/resume/run_now/cancel, or 'all' for cancel",
				}),
			),
			name: Type.Optional(Type.String({ description: "Short schedule label" })),
			kind: Type.Optional(
				StringEnum(["job_check", "prompt", "shell"] as const, {
					description:
						"Schedule kind for action='create' (default: 'job_check')",
				}),
			),
			every: Type.Optional(
				Type.String({
					description:
						"Recurring interval such as '30s', '2m', '1h' (minimum 5s)",
				}),
			),
			once: Type.Optional(
				Type.String({
					description: "One-shot delay such as '30s', '5m', '1h'",
				}),
			),
			cron: Type.Optional(
				Type.String({
					description:
						"5-field cron expression such as '*/5 * * * *' or '@hourly'",
				}),
			),
			maxRuns: Type.Optional(
				Type.Number({
					description: "Optional cap on number of executions before auto-stop",
				}),
			),
			targetJobId: Type.Optional(
				Type.String({
					description:
						"For kind='job_check': job ID like 'b1', or 'all' (default: 'all')",
				}),
			),
			jobWakeOn: Type.Optional(
				StringEnum(["always", "activity", "exit"] as const, {
					description:
						"For kind='job_check': wake on every tick ('always'), only when new output/state change ('activity'), or only on exit ('exit')",
				}),
			),
			autoStopOnExit: Type.Optional(
				Type.Boolean({
					description:
						"For kind='job_check': automatically disable once watched job(s) finish (default: true)",
				}),
			),
			prompt: Type.Optional(
				Type.String({
					description:
						"Instruction delivered to the agent when woken (required for kind='prompt')",
				}),
			),
			shellCommand: Type.Optional(
				Type.String({
					description:
						"Shell command executed on each tick (required for kind='shell')",
				}),
			),
			shellWakeOn: Type.Optional(
				StringEnum(["failure", "always", "success", "output"] as const, {
					description:
						"For kind='shell': condition that wakes the agent (default: 'failure')",
				}),
			),
			deliverAs: Type.Optional(
				StringEnum(["followUp", "steer"] as const, {
					description: "Delivery mode while busy (default: 'followUp')",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { scheduler: sched } = ensureRuntime(ctx)

			switch (params.action) {
				case "create": {
					const created = sched.create({
						name: params.name,
						kind: params.kind ?? "job_check",
						every: params.every,
						once: params.once,
						cron: params.cron,
						maxRuns: params.maxRuns,
						deliverAs: params.deliverAs,
						targetJobId: params.targetJobId,
						jobWakeOn: params.jobWakeOn,
						autoStopOnExit: params.autoStopOnExit,
						prompt: params.prompt,
						shellCommand: params.shellCommand,
						shellWakeOn: params.shellWakeOn,
					})
					if ("error" in created) {
						throw new Error(created.error)
					}
					const t = created.task
					return {
						content: [
							{
								type: "text",
								text: `Created schedule \`${t.id}\` (${t.name}) [${t.kind}, ${describeTiming(t.timing)}].`,
							},
						],
						details: { task: t },
					}
				}

				case "list": {
					const list = sched.list()
					if (list.length === 0) {
						return {
							content: [{ type: "text", text: "No scheduled tasks." }],
							details: { tasks: [] },
						}
					}
					const text = list
						.map(
							(s) =>
								`- [${s.id}] ${s.enabled ? "active" : `stopped(${s.terminatedReason ?? "paused"})`} | ${s.kind} | ${describeTiming(s.timing)} | runs=${s.runCount} | last=${s.lastOutcome ?? "-"} | ${s.name}`,
						)
						.join("\n")
					return {
						content: [{ type: "text", text }],
						details: { tasks: list },
					}
				}

				case "pause": {
					if (!params.id) {
						throw new Error("`id` is required.")
					}
					const res = sched.pause(params.id)
					if ("error" in res) {
						throw new Error(res.error)
					}
					return {
						content: [
							{ type: "text", text: `Paused schedule \`${res.task.id}\`.` },
						],
						details: { task: res.task },
					}
				}

				case "resume": {
					if (!params.id) {
						throw new Error("`id` is required.")
					}
					const res = sched.resume(params.id)
					if ("error" in res) {
						throw new Error(res.error)
					}
					return {
						content: [
							{ type: "text", text: `Resumed schedule \`${res.task.id}\`.` },
						],
						details: { task: res.task },
					}
				}

				case "run_now": {
					if (!params.id) {
						throw new Error("`id` is required.")
					}
					const res = await sched.runNow(params.id)
					if ("error" in res) {
						throw new Error(res.error)
					}
					return {
						content: [
							{
								type: "text",
								text: `Executed schedule \`${res.task.id}\` (outcome: ${res.task.lastOutcome ?? "ok"}).`,
							},
						],
						details: { task: res.task },
					}
				}

				case "cancel": {
					if (!params.id) {
						throw new Error("`id` (or 'all') is required.")
					}
					if (params.id === "all") {
						const removed = sched.cancelAll()
						return {
							content: [
								{ type: "text", text: `Cancelled ${removed} schedule(s).` },
							],
							details: { removed },
						}
					}
					const ok = sched.cancel(params.id)
					if (!ok) {
						throw new Error(`Unknown schedule "${params.id}".`)
					}
					return {
						content: [
							{ type: "text", text: `Cancelled schedule \`${params.id}\`.` },
						],
						details: { id: params.id },
					}
				}
			}
		},
		renderCall(args, theme, context) {
			const text =
				(context.lastComponent as Text | undefined) ?? new Text("", 0, 0)
			let line = theme.fg("toolTitle", theme.bold("schedule_task "))
			line += theme.fg("accent", args.action)
			if (args.kind) line += ` ${theme.fg("muted", `[${args.kind}]`)}`
			if (args.id) line += ` ${theme.fg("muted", args.id)}`
			if (args.every) line += ` ${theme.fg("dim", `every ${args.every}`)}`
			text.setText(line)
			return text
		},
	})

	// -------------------------------------------------------------------------
	// Slash Command 1: /ps (view & control all long-running commands)
	// -------------------------------------------------------------------------
	pi.registerCommand("ps", {
		description:
			"Inspect and manage long-running background/foreground commands (/ps [list|run|logs|stop|clear])",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const trimmed = prefix.trimStart()
			const parts = trimmed.split(/\s+/)
			if (parts.length <= 1) {
				const subs = [
					{ value: "list", label: "list", description: "Show command summary" },
					{
						value: "run ",
						label: "run <cmd>",
						description: "Start a background command",
					},
					{
						value: "logs ",
						label: "logs <id>",
						description: "Inspect logs for a background job",
					},
					{
						value: "stop ",
						label: "stop <id|all>",
						description: "Terminate a running job",
					},
					{
						value: "clear",
						label: "clear",
						description: "Remove finished jobs from list",
					},
					{ value: "help", label: "help", description: "Show /ps usage" },
				]
				const matches = subs.filter((s) => s.value.startsWith(trimmed))
				return matches.length > 0 ? matches : null
			}

			const sub = parts[0]?.toLowerCase()
			const argPrefix = parts[1] ?? ""
			if ((sub === "logs" || sub === "stop") && parts.length === 2 && pm) {
				const items: AutocompleteItem[] = pm.list().map((j) => ({
					value: `${sub} ${j.id}`,
					label: `${j.id} (${j.state})`,
					description: j.command,
				}))
				if (sub === "stop") {
					items.unshift({
						value: "stop all",
						label: "all",
						description: "Stop all running jobs",
					})
				}
				const filtered = items.filter((i) =>
					i.value.toLowerCase().startsWith(`${sub} ${argPrefix.toLowerCase()}`),
				)
				return filtered.length > 0 ? filtered : null
			}
			return null
		},
		handler: async (args, ctx) => {
			const { pm: mgr, scheduler: sched } = ensureRuntime(ctx)
			const trimmed = args.trim()

			if (!trimmed || trimmed === "ui" || trimmed === "browse") {
				await openLongrunDashboard(ctx, mgr, sched, {
					initialTab: "commands",
					onManualWakeJob: triggerManualJobWake,
				})
				syncStatusSurface(ctx, mgr, sched)
				return
			}

			const tokens = tokenizeArgs(trimmed)
			const sub = (tokens[0] ?? "").toLowerCase()

			if (sub === "help" || sub === "-h" || sub === "--help") {
				if (ctx.hasUI) ctx.ui.notify(PS_HELP_TEXT, "info")
				return
			}

			if (sub === "list" || sub === "ls") {
				if (ctx.hasUI) ctx.ui.notify(mgr.formatSnapshot(), "info")
				return
			}

			if (sub === "run" || sub === "start") {
				const rawCmd = trimmed.replace(/^(?:run|start)\s+/i, "").trim()
				if (!rawCmd) {
					if (ctx.hasUI) ctx.ui.notify("Usage: /ps run <command>", "warning")
					return
				}
				const res = mgr.start({
					command: rawCmd,
					cwd: ctx.cwd,
					wakeOnExit: true,
					startedBy: "user",
				})
				if ("error" in res) {
					if (ctx.hasUI) ctx.ui.notify(res.error, "error")
					return
				}
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Started ${res.job.id} (pid=${res.job.pid ?? "-"}): ${res.job.command}`,
						"info",
					)
				}
				return
			}

			if (sub === "logs" || sub === "log") {
				const id = tokens[1]
				if (!id) {
					if (ctx.hasUI) ctx.ui.notify("Usage: /ps logs <job-id>", "warning")
					return
				}
				if (!mgr.get(id)) {
					if (ctx.hasUI) ctx.ui.notify(`Unknown job "${id}".`, "error")
					return
				}
				await openLongrunDashboard(ctx, mgr, sched, {
					initialTab: "commands",
					focusJobId: id,
					onManualWakeJob: triggerManualJobWake,
				})
				return
			}

			if (sub === "stop" || sub === "kill") {
				const id = tokens[1]
				if (!id) {
					if (ctx.hasUI) {
						ctx.ui.notify("Usage: /ps stop <job-id|all>", "warning")
					}
					return
				}
				if (id === "all") {
					const count = mgr.stopAll()
					if (ctx.hasUI) {
						ctx.ui.notify(`Stopped ${count} running job(s).`, "info")
					}
					return
				}
				const res = mgr.stop(id)
				if ("error" in res) {
					if (ctx.hasUI) ctx.ui.notify(res.error, "error")
				} else if (ctx.hasUI) {
					ctx.ui.notify(`Stopping ${res.job.id}...`, "info")
				}
				return
			}

			if (sub === "clear") {
				const cleared = mgr.clearFinished()
				if (ctx.hasUI) {
					ctx.ui.notify(`Cleared ${cleared} finished job(s).`, "info")
				}
				return
			}

			if (ctx.hasUI) ctx.ui.notify(PS_HELP_TEXT, "warning")
		},
	})

	// -------------------------------------------------------------------------
	// Slash Command 2: /schedule (check long-running commands & schedule wakes)
	// -------------------------------------------------------------------------
	pi.registerCommand("schedule", {
		description:
			"Schedule status checks on long-running commands or recurring/delayed agent wakes (/schedule watch|every|once|cron|shell|list|...)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const trimmed = prefix.trimStart()
			const parts = trimmed.split(/\s+/)
			if (parts.length <= 1) {
				const subs: AutocompleteItem[] = [
					{
						value: "watch ",
						label: "watch <job|all> <every>",
						description: "Periodically inspect long-running command(s)",
					},
					{
						value: "every ",
						label: "every <interval> <prompt>",
						description: "Recurring agent wake (e.g. 30s, 5m)",
					},
					{
						value: "once ",
						label: "once <delay> <prompt>",
						description: "One-shot delayed agent wake",
					},
					{
						value: "cron ",
						label: 'cron "<expr>" <prompt>',
						description: "5-field cron schedule",
					},
					{
						value: "shell ",
						label: 'shell <every> "<cmd>"',
						description: "Silent shell health check",
					},
					{ value: "list", label: "list", description: "List schedules" },
					{
						value: "pause ",
						label: "pause <id>",
						description: "Pause a schedule",
					},
					{
						value: "resume ",
						label: "resume <id>",
						description: "Resume a schedule",
					},
					{
						value: "run ",
						label: "run <id>",
						description: "Trigger a schedule immediately",
					},
					{
						value: "cancel ",
						label: "cancel <id|all>",
						description: "Cancel schedule(s)",
					},
					{ value: "help", label: "help", description: "Show /schedule usage" },
				]
				const matches = subs.filter((s) => s.value.startsWith(trimmed))
				return matches.length > 0 ? matches : null
			}

			const sub = parts[0]?.toLowerCase()
			const second = parts[1] ?? ""

			if ((sub === "watch" || sub === "check") && parts.length === 2) {
				const jobItems: AutocompleteItem[] = [
					{
						value: `${sub} all `,
						label: "all",
						description: "Watch all tracked background commands",
					},
					...(pm?.list() ?? []).map((j) => ({
						value: `${sub} ${j.id} `,
						label: `${j.id} (${j.state})`,
						description: j.command,
					})),
				]
				const matches = jobItems.filter((i) =>
					i.value.toLowerCase().startsWith(`${sub} ${second.toLowerCase()}`),
				)
				return matches.length > 0 ? matches : null
			}

			if (
				(sub === "pause" ||
					sub === "resume" ||
					sub === "run" ||
					sub === "cancel") &&
				parts.length === 2 &&
				scheduler
			) {
				const schedItems: AutocompleteItem[] = scheduler.list().map((s) => ({
					value: `${sub} ${s.id}`,
					label: `${s.id} (${s.enabled ? "active" : "stopped"})`,
					description: `${s.kind} · ${describeTiming(s.timing)} · ${s.name}`,
				}))
				if (sub === "cancel") {
					schedItems.unshift({
						value: "cancel all",
						label: "all",
						description: "Cancel all schedules",
					})
				}
				const matches = schedItems.filter((i) =>
					i.value.toLowerCase().startsWith(`${sub} ${second.toLowerCase()}`),
				)
				return matches.length > 0 ? matches : null
			}

			return null
		},
		handler: async (args, ctx) => {
			const { pm: mgr, scheduler: sched } = ensureRuntime(ctx)
			const parsed = parseScheduleCommandArgs(args)

			switch (parsed.action) {
				case "ui": {
					await openLongrunDashboard(ctx, mgr, sched, {
						initialTab: "schedules",
						onManualWakeJob: triggerManualJobWake,
					})
					syncStatusSurface(ctx, mgr, sched)
					return
				}
				case "help": {
					if (ctx.hasUI) ctx.ui.notify(SCHEDULE_HELP_TEXT, "info")
					return
				}
				case "list": {
					const tasks = sched.list()
					if (tasks.length === 0) {
						if (ctx.hasUI) ctx.ui.notify("No scheduled tasks.", "info")
						return
					}
					const msg = tasks
						.map(
							(s) =>
								`[${s.id}] ${s.enabled ? "active" : "stopped"} · ${s.kind} · ${describeTiming(s.timing)} · runs=${s.runCount} · ${s.name}`,
						)
						.join("\n")
					if (ctx.hasUI) ctx.ui.notify(msg, "info")
					return
				}
				case "pause": {
					const res = sched.pause(parsed.id)
					if (ctx.hasUI) {
						ctx.ui.notify(
							"error" in res ? res.error : `Paused ${res.task.id}.`,
							"error" in res ? "error" : "info",
						)
					}
					return
				}
				case "resume": {
					const res = sched.resume(parsed.id)
					if (ctx.hasUI) {
						ctx.ui.notify(
							"error" in res ? res.error : `Resumed ${res.task.id}.`,
							"error" in res ? "error" : "info",
						)
					}
					return
				}
				case "run": {
					const res = await sched.runNow(parsed.id)
					if (ctx.hasUI) {
						ctx.ui.notify(
							"error" in res
								? res.error
								: `Triggered ${res.task.id} (${res.task.lastOutcome ?? "ok"}).`,
							"error" in res ? "error" : "info",
						)
					}
					return
				}
				case "cancel": {
					if (parsed.id === "all") {
						const n = sched.cancelAll()
						if (ctx.hasUI) ctx.ui.notify(`Cancelled ${n} schedule(s).`, "info")
						return
					}
					const ok = sched.cancel(parsed.id)
					if (ctx.hasUI) {
						ctx.ui.notify(
							ok
								? `Cancelled ${parsed.id}.`
								: `Unknown schedule "${parsed.id}".`,
							ok ? "info" : "error",
						)
					}
					return
				}
				case "create_watch": {
					const res = sched.create({
						kind: "job_check",
						targetJobId: parsed.targetJobId,
						every: parsed.every,
						prompt: parsed.prompt,
						jobWakeOn: parsed.wakeOn,
						deliverAs: parsed.deliverAs,
					})
					if (ctx.hasUI) {
						ctx.ui.notify(
							"error" in res
								? res.error
								: `Scheduled check ${res.task.id}: watching ${res.task.targetJobId} (${describeTiming(res.task.timing)}).`,
							"error" in res ? "error" : "info",
						)
					}
					return
				}
				case "create_prompt": {
					const res = sched.create({
						kind: "prompt",
						every: parsed.every,
						once: parsed.once,
						cron: parsed.cron,
						prompt: parsed.prompt,
						deliverAs: parsed.deliverAs,
					})
					if (ctx.hasUI) {
						ctx.ui.notify(
							"error" in res
								? res.error
								: `Scheduled ${res.task.id} (${describeTiming(res.task.timing)}): ${res.task.name}`,
							"error" in res ? "error" : "info",
						)
					}
					return
				}
				case "create_shell": {
					const res = sched.create({
						kind: "shell",
						every: parsed.every,
						shellCommand: parsed.command,
						shellWakeOn: parsed.wakeOn,
						prompt: parsed.prompt,
						deliverAs: parsed.deliverAs,
					})
					if (ctx.hasUI) {
						ctx.ui.notify(
							"error" in res
								? res.error
								: `Scheduled shell check ${res.task.id} (${describeTiming(res.task.timing)}, wakeOn=${res.task.shellWakeOn}).`,
							"error" in res ? "error" : "info",
						)
					}
					return
				}
				case "error": {
					if (ctx.hasUI) ctx.ui.notify(parsed.message, "warning")
				}
			}
		},
	})

	// Keyboard shortcut to open dashboard at any time
	pi.registerShortcut("ctrl+alt+j", {
		description: "Open Longrun Commands & Schedules dashboard",
		handler: async (ctx) => {
			const { pm: mgr, scheduler: sched } = ensureRuntime(ctx)
			await openLongrunDashboard(ctx, mgr, sched, {
				initialTab: "commands",
				onManualWakeJob: triggerManualJobWake,
			})
			syncStatusSurface(ctx, mgr, sched)
		},
	})
}
