import type {
	ExtensionContext,
	KeybindingsManager,
	MessageRenderer,
	Theme,
} from "@earendil-works/pi-coding-agent"
import {
	type Component,
	matchesKey,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui"
import type { ProcessManager } from "./process-manager"
import { describeTiming, formatDuration } from "./schedule-parser"
import type { TaskScheduler } from "./scheduler"
import type {
	BackgroundJob,
	ForegroundCommand,
	ScheduledTask,
	WakeEvent,
} from "./types"

export const LONGRUN_WIDGET_KEY = "longrun"
export const LONGRUN_STATUS_KEY = "longrun"
export const LONGRUN_WAKE_MESSAGE_TYPE = "longrun-wake"

const MAX_WIDGET_ITEM_ROWS = 4

function padRight(text: string, targetWidth: number): string {
	const w = visibleWidth(text)
	if (w >= targetWidth) return truncateToWidth(text, targetWidth)
	return text + " ".repeat(targetWidth - w)
}

function jobBadge(job: BackgroundJob, theme: Theme): string {
	if (job.state === "running") return theme.fg("accent", "●")
	if (job.state === "exited") return theme.fg("success", "✓")
	if (job.state === "killed") return theme.fg("warning", "■")
	return theme.fg("error", "✗")
}

function formatCountdown(targetMs: number | undefined, nowMs: number): string {
	if (targetMs === undefined) return "-"
	const diff = targetMs - nowMs
	if (diff <= 0) return "due"
	return `in ${formatDuration(diff)}`
}

/** Build the lines shown in the pinned widget above the editor when work is active. */
export function buildWidgetLines(
	pm: ProcessManager,
	scheduler: TaskScheduler,
	theme: Theme,
	width: number,
	nowMs = Date.now(),
): string[] {
	const runningJobs = pm.listRunning()
	const fgCommands = pm.listForeground()
	const activeSchedules = scheduler.listActive()

	const totalCommands = runningJobs.length + fgCommands.length
	if (totalCommands === 0 && activeSchedules.length === 0) {
		return []
	}

	const summaryParts: string[] = [
		` ${theme.fg("accent", "◆")} ${theme.bold("Longrun")}`,
	]
	if (totalCommands > 0) {
		summaryParts.push(
			theme.fg(
				"text",
				`${totalCommands} running cmd${totalCommands === 1 ? "" : "s"}`,
			),
		)
	}
	if (activeSchedules.length > 0) {
		summaryParts.push(
			theme.fg(
				"warning",
				`${activeSchedules.length} schedule${activeSchedules.length === 1 ? "" : "s"}`,
			),
		)
	}
	summaryParts.push(theme.fg("dim", "(/ps · /schedule · ctrl+alt+j)"))

	const lines: string[] = [
		truncateToWidth(summaryParts.join(theme.fg("dim", " · ")), width),
	]

	const itemBodies: string[] = []
	for (const job of runningJobs) {
		const elapsed = formatDuration(nowMs - job.startedAt)
		const wakeTags: string[] = []
		if (job.wakeOnExit) wakeTags.push("exit")
		if (job.wakeOnMatch) wakeTags.push(`match:${job.wakeOnMatch.raw}`)
		const wakeLabel =
			wakeTags.length > 0
				? theme.fg("dim", ` [wake:${wakeTags.join(",")}]`)
				: ""
		const tail = job.lastOutputLine
			? theme.fg("dim", ` — ${job.lastOutputLine}`)
			: ""
		itemBodies.push(
			`${theme.fg("accent", "●")} ${theme.bold(job.id)} ${job.name} ${theme.fg("muted", `(${elapsed})`)}${wakeLabel}${tail}`,
		)
	}

	for (const fg of fgCommands) {
		const elapsed = formatDuration(nowMs - fg.startedAt)
		const compactCmd = fg.command.replace(/\s+/g, " ").trim()
		itemBodies.push(
			`${theme.fg("warning", "●")} ${theme.fg("muted", `[fg:${fg.toolName}]`)} ${compactCmd} ${theme.fg("muted", `(${elapsed})`)}`,
		)
	}

	for (const sched of activeSchedules) {
		const nextText = formatCountdown(sched.nextRunAt, nowMs)
		itemBodies.push(
			`${theme.fg("warning", "◇")} ${theme.bold(sched.id)} ${sched.name} ${theme.fg("muted", `(${describeTiming(sched.timing)}, ${nextText}, runs:${sched.runCount})`)}`,
		)
	}

	const visibleItems = itemBodies.slice(0, MAX_WIDGET_ITEM_ROWS)
	const hasOverflow = itemBodies.length > MAX_WIDGET_ITEM_ROWS
	for (let i = 0; i < visibleItems.length; i++) {
		const isLast = !hasOverflow && i === visibleItems.length - 1
		const branch = theme.fg("dim", isLast ? "┗━" : "┣━")
		lines.push(truncateToWidth(`  ${branch} ${visibleItems[i] ?? ""}`, width))
	}
	if (hasOverflow) {
		lines.push(
			truncateToWidth(
				`  ${theme.fg("dim", `┗━ … +${itemBodies.length - MAX_WIDGET_ITEM_ROWS} more (/ps to inspect)`)}`,
				width,
			),
		)
	}

	return lines
}

/** Sync both the above-editor widget and footer status for the active session. */
export function syncStatusSurface(
	ctx: ExtensionContext | undefined,
	pm: ProcessManager,
	scheduler: TaskScheduler,
): void {
	if (!ctx?.hasUI) return

	const runningJobs = pm.listRunning().length
	const fgCount = pm.listForeground().length
	const activeScheds = scheduler.listActive().length
	const hasActive = runningJobs + fgCount + activeScheds > 0

	if (!hasActive) {
		ctx.ui.setStatus(LONGRUN_STATUS_KEY, undefined)
		ctx.ui.setWidget(LONGRUN_WIDGET_KEY, undefined)
		return
	}

	const statusBits: string[] = []
	if (runningJobs + fgCount > 0)
		statusBits.push(`● ${runningJobs + fgCount} cmd`)
	if (activeScheds > 0) statusBits.push(`◇ ${activeScheds} sched`)
	ctx.ui.setStatus(
		LONGRUN_STATUS_KEY,
		ctx.ui.theme.fg("accent", statusBits.join(" · ")),
	)

	if (ctx.mode !== "tui") {
		const plainLines = buildWidgetLines(pm, scheduler, ctx.ui.theme, 100)
		ctx.ui.setWidget(
			LONGRUN_WIDGET_KEY,
			plainLines.length > 0 ? plainLines : undefined,
		)
		return
	}

	ctx.ui.setWidget(LONGRUN_WIDGET_KEY, (tui: TUI, theme: Theme) => {
		const timer = setInterval(() => tui.requestRender(), 1_000)
		timer.unref?.()
		return {
			dispose() {
				clearInterval(timer)
			},
			invalidate() {},
			render(width: number): string[] {
				return buildWidgetLines(pm, scheduler, theme, width)
			},
		}
	})
}

export type DashboardTab = "commands" | "schedules"

export interface DashboardOptions {
	initialTab?: DashboardTab
	focusJobId?: string
	onManualWakeJob?: (job: BackgroundJob) => void
}

type UnifiedCommandEntry =
	| { kind: "bg"; job: BackgroundJob }
	| { kind: "fg"; cmd: ForegroundCommand }

export class LongrunDashboardComponent implements Component {
	private tab: DashboardTab
	private selectedCmdIndex = 0
	private selectedSchedIndex = 0
	private logScrollFromBottom = 0
	private followTail = true
	private statusFlash = ""
	private readonly timer: ReturnType<typeof setInterval>

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly pm: ProcessManager,
		private readonly scheduler: TaskScheduler,
		private readonly done: (value: undefined) => void,
		private readonly options: DashboardOptions = {},
	) {
		this.tab = options.initialTab ?? "commands"
		if (options.focusJobId) {
			const idx = this.getCommandEntries().findIndex(
				(e) => e.kind === "bg" && e.job.id === options.focusJobId,
			)
			if (idx >= 0) this.selectedCmdIndex = idx
		}

		this.timer = setInterval(() => {
			this.tui.requestRender()
		}, 1_000)
		this.timer.unref?.()
	}

	dispose(): void {
		clearInterval(this.timer)
	}

	invalidate(): void {}

	private getCommandEntries(): UnifiedCommandEntry[] {
		const entries: UnifiedCommandEntry[] = []
		for (const cmd of this.pm.listForeground()) {
			entries.push({ kind: "fg", cmd })
		}
		// Newest / running first
		const jobs = this.pm.list().sort((a, b) => {
			if (a.state === "running" && b.state !== "running") return -1
			if (a.state !== "running" && b.state === "running") return 1
			return b.startedAt - a.startedAt
		})
		for (const job of jobs) {
			entries.push({ kind: "bg", job })
		}
		return entries
	}

	handleInput(data: string): void {
		this.statusFlash = ""

		if (
			this.keybindings.matches(data, "tui.select.cancel") ||
			matchesKey(data, "escape") ||
			data === "q"
		) {
			this.done(undefined)
			return
		}

		if (matchesKey(data, "tab") || data === "1" || data === "2") {
			if (data === "1") this.tab = "commands"
			else if (data === "2") this.tab = "schedules"
			else this.tab = this.tab === "commands" ? "schedules" : "commands"
			this.tui.requestRender()
			return
		}

		if (this.tab === "commands") {
			this.handleCommandsInput(data)
		} else {
			this.handleSchedulesInput(data)
		}
		this.tui.requestRender()
	}

	private handleCommandsInput(data: string): void {
		const entries = this.getCommandEntries()
		if (entries.length === 0) return
		this.selectedCmdIndex = Math.min(this.selectedCmdIndex, entries.length - 1)

		if (matchesKey(data, "up") || data === "k") {
			this.selectedCmdIndex = Math.max(0, this.selectedCmdIndex - 1)
			this.logScrollFromBottom = 0
			return
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selectedCmdIndex = Math.min(
				entries.length - 1,
				this.selectedCmdIndex + 1,
			)
			this.logScrollFromBottom = 0
			return
		}
		if (matchesKey(data, "pageUp") || data === "u") {
			this.followTail = false
			this.logScrollFromBottom += 8
			return
		}
		if (matchesKey(data, "pageDown") || data === "d") {
			this.logScrollFromBottom = Math.max(0, this.logScrollFromBottom - 8)
			if (this.logScrollFromBottom === 0) this.followTail = true
			return
		}
		if (data === "f") {
			this.followTail = !this.followTail
			if (this.followTail) this.logScrollFromBottom = 0
			this.statusFlash = this.followTail ? "Follow tail ON" : "Follow tail OFF"
			return
		}
		if (data === "c") {
			const cleared = this.pm.clearFinished()
			this.selectedCmdIndex = 0
			this.statusFlash = `Cleared ${cleared} finished job(s)`
			return
		}

		const current = entries[this.selectedCmdIndex]
		if (current?.kind !== "bg") return

		if (data === "x") {
			if (current.job.state === "running") {
				this.pm.stop(current.job.id)
				this.statusFlash = `Stopping ${current.job.id}...`
			} else {
				this.statusFlash = `${current.job.id} is already ${current.job.state}`
			}
			return
		}
		if (data === "w") {
			this.options.onManualWakeJob?.(current.job)
			this.statusFlash = `Sent wake for ${current.job.id} to agent`
		}
	}

	private handleSchedulesInput(data: string): void {
		const tasks = this.scheduler.list()
		if (tasks.length === 0) return
		this.selectedSchedIndex = Math.min(
			this.selectedSchedIndex,
			tasks.length - 1,
		)

		if (matchesKey(data, "up") || data === "k") {
			this.selectedSchedIndex = Math.max(0, this.selectedSchedIndex - 1)
			return
		}
		if (matchesKey(data, "down") || data === "j") {
			this.selectedSchedIndex = Math.min(
				tasks.length - 1,
				this.selectedSchedIndex + 1,
			)
			return
		}

		const current = tasks[this.selectedSchedIndex]
		if (!current) return

		if (data === "p") {
			if (current.enabled) {
				this.scheduler.pause(current.id)
				this.statusFlash = `Paused ${current.id}`
			} else {
				this.scheduler.resume(current.id)
				this.statusFlash = `Resumed ${current.id}`
			}
			return
		}
		if (data === "r") {
			this.statusFlash = `Running ${current.id} now...`
			void this.scheduler.runNow(current.id).then(() => {
				this.statusFlash = `Triggered ${current.id}`
				this.tui.requestRender()
			})
			return
		}
		if (data === "x") {
			this.scheduler.cancel(current.id)
			this.selectedSchedIndex = Math.max(0, this.selectedSchedIndex - 1)
			this.statusFlash = `Cancelled ${current.id}`
		}
	}

	render(width: number): string[] {
		const innerWidth = Math.max(20, width - 4)
		const border = this.theme.fg("borderAccent", "─".repeat(innerWidth + 2))
		const top = this.theme.fg("borderAccent", `╭${"─".repeat(innerWidth + 2)}╮`)
		const bottom = this.theme.fg(
			"borderAccent",
			`╰${"─".repeat(innerWidth + 2)}╯`,
		)
		const frameLine = (content = "") => {
			const side = this.theme.fg("borderAccent", "│")
			return `${side} ${padRight(content, innerWidth)} ${side}`
		}

		const entries = this.getCommandEntries()
		const schedules = this.scheduler.list()

		const tab1Label = ` 1 Commands (${entries.length}) `
		const tab2Label = ` 2 Schedules (${schedules.length}) `
		const tab1 =
			this.tab === "commands"
				? this.theme.fg("accent", this.theme.bold(tab1Label))
				: this.theme.fg("muted", tab1Label)
		const tab2 =
			this.tab === "schedules"
				? this.theme.fg("accent", this.theme.bold(tab2Label))
				: this.theme.fg("muted", tab2Label)

		const flash = this.statusFlash
			? `  ${this.theme.fg("warning", this.statusFlash)}`
			: ""

		const out: string[] = [
			top,
			frameLine(
				`${this.theme.bold("Longrun Monitor")}  ${tab1}${this.theme.fg("dim", "│")}${tab2}${flash}`,
			),
			this.theme.fg("borderAccent", `├${border}┤`),
		]

		const nowMs = Date.now()
		if (this.tab === "commands") {
			out.push(
				...this.renderCommandsBody(entries, innerWidth, nowMs, frameLine),
			)
			out.push(this.theme.fg("borderAccent", `├${border}┤`))
			out.push(
				frameLine(
					this.theme.fg(
						"dim",
						"↑/↓ select · u/d scroll · f follow · x stop · w wake agent · c clear done · Tab schedules · q close",
					),
				),
			)
		} else {
			out.push(
				...this.renderSchedulesBody(schedules, innerWidth, nowMs, frameLine),
			)
			out.push(this.theme.fg("borderAccent", `├${border}┤`))
			out.push(
				frameLine(
					this.theme.fg(
						"dim",
						"↑/↓ select · p pause/resume · r run now · x cancel · Tab commands · q close",
					),
				),
			)
		}

		out.push(bottom)
		return out
	}

	private renderCommandsBody(
		entries: UnifiedCommandEntry[],
		innerWidth: number,
		nowMs: number,
		frameLine: (line?: string) => string,
	): string[] {
		if (entries.length === 0) {
			return [
				frameLine(this.theme.fg("muted", "No active or recent commands.")),
				frameLine(
					this.theme.fg(
						"dim",
						"Agent starts jobs with `bg_cmd`, or run `/ps run <command>`.",
					),
				),
			]
		}

		this.selectedCmdIndex = Math.min(this.selectedCmdIndex, entries.length - 1)
		const rows: string[] = []
		const maxListRows = 6
		const startIdx = Math.max(
			0,
			Math.min(
				this.selectedCmdIndex - Math.floor(maxListRows / 2),
				Math.max(0, entries.length - maxListRows),
			),
		)
		const visibleEntries = entries.slice(startIdx, startIdx + maxListRows)

		for (let i = 0; i < visibleEntries.length; i++) {
			const actualIdx = startIdx + i
			const selected = actualIdx === this.selectedCmdIndex
			const pointer = selected ? this.theme.fg("accent", "▸") : " "
			const item = visibleEntries[i]
			if (!item) continue

			if (item.kind === "fg") {
				const dur = formatDuration(nowMs - item.cmd.startedAt)
				const line = `${pointer} ${this.theme.fg("warning", "●")} [fg:${item.cmd.toolName}] (${dur}) ${item.cmd.command.replace(/\s+/g, " ")}`
				rows.push(frameLine(selected ? this.theme.bold(line) : line))
			} else {
				const job = item.job
				const dur = formatDuration((job.endedAt ?? nowMs) - job.startedAt)
				const exitTag =
					job.state === "running"
						? "running"
						: `${job.state}${job.exitCode !== undefined && job.exitCode !== null ? `(${job.exitCode})` : ""}`
				const line = `${pointer} ${jobBadge(job, this.theme)} ${job.id.padEnd(4)} ${job.name}  ${this.theme.fg("muted", `${exitTag} · ${dur}`)}`
				rows.push(frameLine(selected ? this.theme.bold(line) : line))
			}
		}

		rows.push(frameLine(this.theme.fg("dim", "─".repeat(innerWidth))))

		const current = entries[this.selectedCmdIndex]
		if (!current) return rows
		if (current.kind === "fg") {
			rows.push(
				frameLine(
					`${this.theme.fg("accent", "Foreground tool:")} ${current.cmd.toolName} (${current.cmd.toolCallId})`,
				),
			)
			rows.push(
				frameLine(
					`${this.theme.fg("muted", "Command:")} ${current.cmd.command}`,
				),
			)
			rows.push(
				frameLine(`${this.theme.fg("muted", "CWD:")}     ${current.cmd.cwd}`),
			)
			return rows
		}

		const job = current.job
		const wakeDesc = [
			job.wakeOnExit ? "exit" : null,
			job.wakeOnMatch ? `match(${job.wakeOnMatch.raw})` : null,
			"pi_wake",
		]
			.filter(Boolean)
			.join(", ")

		rows.push(
			frameLine(
				`${this.theme.fg("muted", "Cmd:")} ${job.command}  ${this.theme.fg("dim", `[pid:${job.pid ?? "-"} · wakes:${job.wakeCount} · on:${wakeDesc}]`)}`,
			),
		)
		rows.push(frameLine(`${this.theme.fg("muted", "Log:")} ${job.logPath}`))

		const rawTail = this.pm.readTail(job.id, 120)
		const allLines = rawTail ? rawTail.split("\n") : ["(no output yet)"]
		const viewHeight = 10
		const endIdx = Math.max(
			viewHeight,
			allLines.length - (this.followTail ? 0 : this.logScrollFromBottom),
		)
		const sliceStart = Math.max(0, endIdx - viewHeight)
		const shown = allLines.slice(sliceStart, sliceStart + viewHeight)

		rows.push(
			frameLine(
				this.theme.fg(
					"dim",
					`Output (${sliceStart + 1}-${sliceStart + shown.length}/${allLines.length}${this.followTail ? " · following" : ""}):`,
				),
			),
		)
		for (const logLine of shown) {
			rows.push(frameLine(`  ${logLine}`))
		}
		return rows
	}

	private renderSchedulesBody(
		tasks: ScheduledTask[],
		innerWidth: number,
		nowMs: number,
		frameLine: (line?: string) => string,
	): string[] {
		if (tasks.length === 0) {
			return [
				frameLine(this.theme.fg("muted", "No scheduled tasks.")),
				frameLine(
					this.theme.fg(
						"dim",
						'Examples: `/schedule watch all 30s` · `/schedule 2m Check build` · `/schedule shell 1m "curl -sf localhost:3000/health"`',
					),
				),
			]
		}

		this.selectedSchedIndex = Math.min(
			this.selectedSchedIndex,
			tasks.length - 1,
		)
		const rows: string[] = []
		for (let i = 0; i < tasks.length; i++) {
			const t = tasks[i]
			if (!t) continue
			const selected = i === this.selectedSchedIndex
			const pointer = selected ? this.theme.fg("accent", "▸") : " "
			const icon = t.enabled
				? this.theme.fg("warning", "◇")
				: this.theme.fg("muted", "○")
			const nextStr = t.enabled
				? formatCountdown(t.nextRunAt, nowMs)
				: `stopped${t.terminatedReason ? `:${t.terminatedReason}` : ""}`
			const line = `${pointer} ${icon} ${t.id.padEnd(4)} [${t.kind}] ${t.name}  ${this.theme.fg("muted", `${describeTiming(t.timing)} · ${nextStr} · runs:${t.runCount}`)}`
			rows.push(frameLine(selected ? this.theme.bold(line) : line))
		}

		rows.push(frameLine(this.theme.fg("dim", "─".repeat(innerWidth))))
		const sel = tasks[this.selectedSchedIndex]
		if (!sel) return rows
		rows.push(
			frameLine(
				`${this.theme.fg("muted", "Timing:")} ${describeTiming(sel.timing)}   ${this.theme.fg("muted", "Deliver:")} ${sel.deliverAs}   ${this.theme.fg("muted", "Last:")} ${sel.lastOutcome ?? "-"}`,
			),
		)
		if (sel.kind === "job_check") {
			rows.push(
				frameLine(
					`${this.theme.fg("muted", "Target job:")} ${sel.targetJobId ?? "all"}   ${this.theme.fg("muted", "Wake on:")} ${sel.jobWakeOn ?? "always"}   ${this.theme.fg("muted", "Auto-stop:")} ${sel.autoStopOnExit !== false ? "yes" : "no"}`,
				),
			)
		}
		if (sel.shellCommand) {
			rows.push(
				frameLine(
					`${this.theme.fg("muted", "Shell cmd:")} ${sel.shellCommand} (wakeOn=${sel.shellWakeOn ?? "failure"})`,
				),
			)
		}
		if (sel.prompt) {
			rows.push(frameLine(`${this.theme.fg("muted", "Prompt:")} ${sel.prompt}`))
		}
		return rows
	}
}

export async function openLongrunDashboard(
	ctx: ExtensionContext,
	pm: ProcessManager,
	scheduler: TaskScheduler,
	options: DashboardOptions = {},
): Promise<void> {
	if (ctx.mode !== "tui") {
		const summary = [
			"=== Commands ===",
			pm.formatSnapshot(),
			"",
			"=== Schedules ===",
			scheduler.list().length === 0
				? "No scheduled tasks."
				: scheduler
						.list()
						.map(
							(s) =>
								`- [${s.id}] ${s.enabled ? "active" : "paused"} (${s.kind}, ${describeTiming(s.timing)}, runs=${s.runCount}) ${s.name}`,
						)
						.join("\n"),
		].join("\n")
		if (ctx.hasUI) ctx.ui.notify(summary, "info")
		return
	}

	await ctx.ui.custom<undefined>(
		(tui, theme, keybindings, done) =>
			new LongrunDashboardComponent(
				tui,
				theme,
				keybindings,
				pm,
				scheduler,
				done,
				options,
			),
		{
			overlay: true,
			overlayOptions: {
				width: "88%",
				maxHeight: "84%",
				anchor: "center",
			},
		},
	)
}

export const longrunWakeRenderer: MessageRenderer<WakeEvent> = (
	message,
	options,
	theme,
) => {
	const details = message.details as WakeEvent | undefined
	const headerLabel = details?.title ?? "background event"
	const badge = `${theme.fg("accent", "◆")} ${theme.fg("accent", theme.bold("longrun"))}`
	let text = `${badge} ${theme.bold(headerLabel)}`

	const contentStr =
		typeof message.content === "string"
			? message.content
			: message.content
					.filter((c) => c.type === "text")
					.map((c) => c.text)
					.join("\n")

	if (options.expanded) {
		text += `\n${theme.fg("muted", contentStr)}`
	} else {
		const firstLine =
			contentStr
				.split("\n")
				.find((l) => l.trim().length > 0)
				?.trim() ?? ""
		if (firstLine) {
			text += `\n${theme.fg("dim", truncateToWidth(firstLine, 110))}`
		}
	}

	return new Text(text, options.outputPad, 0)
}
