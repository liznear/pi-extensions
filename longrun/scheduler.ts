import { spawn } from "node:child_process"
import * as fs from "node:fs"
import type { ProcessManager } from "./process-manager"
import {
	buildScheduleTiming,
	computeNextRunAt,
	describeTiming,
	formatDuration,
} from "./schedule-parser"
import type {
	BackgroundJob,
	DeliveryMode,
	JobCheckWakeCondition,
	ScheduledTask,
	ScheduleKind,
	ShellWakeCondition,
	WakeEvent,
} from "./types"

const MAX_TIMER_SLICE_MS = 30_000
const DEFAULT_SHELL_TIMEOUT_MS = 60_000

function resolveShellBinary(): string {
	if (fs.existsSync("/bin/bash")) return "/bin/bash"
	return "/bin/sh"
}

export interface RunShellResult {
	code: number
	output: string
	timedOut: boolean
}

export async function runShellCheck(
	command: string,
	cwd: string,
	timeoutMs = DEFAULT_SHELL_TIMEOUT_MS,
): Promise<RunShellResult> {
	return new Promise((resolve) => {
		const shell = resolveShellBinary()
		const child = spawn(shell, ["-c", command], {
			cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		})

		const chunks: Buffer[] = []
		let totalBytes = 0
		const maxBytes = 32_768
		let timedOut = false

		const onData = (chunk: Buffer) => {
			if (totalBytes >= maxBytes) return
			const slice = chunk.subarray(0, maxBytes - totalBytes)
			chunks.push(slice)
			totalBytes += slice.length
		}

		child.stdout?.on("data", onData)
		child.stderr?.on("data", onData)

		const timer = setTimeout(() => {
			timedOut = true
			if (child.pid) {
				try {
					process.kill(-child.pid, "SIGTERM")
				} catch {
					child.kill("SIGTERM")
				}
			}
		}, timeoutMs)
		timer.unref?.()

		child.on("error", (err) => {
			clearTimeout(timer)
			resolve({
				code: 1,
				output: err.message,
				timedOut: false,
			})
		})

		child.on("close", (code) => {
			clearTimeout(timer)
			resolve({
				code: code ?? (timedOut ? 124 : 1),
				output: Buffer.concat(chunks).toString("utf-8").trim(),
				timedOut,
			})
		})
	})
}

export interface CreateScheduleOptions {
	name?: string
	kind: ScheduleKind
	every?: string
	once?: string
	cron?: string
	maxRuns?: number
	deliverAs?: DeliveryMode
	targetJobId?: string
	jobWakeOn?: JobCheckWakeCondition
	autoStopOnExit?: boolean
	prompt?: string
	shellCommand?: string
	shellWakeOn?: ShellWakeCondition
}

export interface TaskSchedulerOptions {
	processManager: ProcessManager
	getCwd: () => string
	onWake?: (event: WakeEvent) => void
	onChange?: () => void
	now?: () => number
	shellRunner?: (
		command: string,
		cwd: string,
		timeoutMs?: number,
	) => Promise<RunShellResult>
}

export class TaskScheduler {
	private readonly pm: ProcessManager
	private readonly getCwd: () => string
	private readonly onWake?: (event: WakeEvent) => void
	private readonly onChange?: () => void
	private readonly now: () => number
	private readonly shellRunner: (
		command: string,
		cwd: string,
		timeoutMs?: number,
	) => Promise<RunShellResult>

	private nextId = 1
	private readonly tasks = new Map<string, ScheduledTask>()
	private readonly inFlight = new Set<string>()
	private readonly lastSeenJobStates = new Map<string, string>()
	private timer?: ReturnType<typeof setTimeout>
	private disposed = false

	constructor(options: TaskSchedulerOptions) {
		this.pm = options.processManager
		this.getCwd = options.getCwd
		this.onWake = options.onWake
		this.onChange = options.onChange
		this.now = options.now ?? (() => Date.now())
		this.shellRunner = options.shellRunner ?? runShellCheck
	}

	private notifyChange(): void {
		this.onChange?.()
	}

	private emitWake(event: WakeEvent): void {
		if (this.disposed) return
		this.onWake?.(event)
	}

	create(
		opts: CreateScheduleOptions,
	): { task: ScheduledTask } | { error: string } {
		if (this.disposed) return { error: "Scheduler is disposed." }

		const nowMs = this.now()
		const timingResult = buildScheduleTiming(
			{ every: opts.every, once: opts.once, cron: opts.cron },
			nowMs,
		)
		if ("error" in timingResult) return timingResult

		if (opts.kind === "job_check") {
			const target = opts.targetJobId?.trim() || "all"
			if (target !== "all" && !this.pm.get(target)) {
				return {
					error: `Unknown background job "${target}". Use "all" or a valid job ID from bg_cmd/list.`,
				}
			}
		} else if (opts.kind === "prompt") {
			if (!opts.prompt?.trim()) {
				return { error: '`prompt` is required when kind is "prompt".' }
			}
		} else if (opts.kind === "shell") {
			if (!opts.shellCommand?.trim()) {
				return { error: '`shellCommand` is required when kind is "shell".' }
			}
		}

		const id = `s${this.nextId++}`
		const nextRunAt = computeNextRunAt(timingResult.timing, nowMs)
		const defaultName =
			opts.name?.trim() ||
			(opts.kind === "job_check"
				? `watch:${opts.targetJobId?.trim() || "all"}`
				: opts.kind === "shell"
					? `shell:${(opts.shellCommand ?? "").slice(0, 24).trim()}`
					: (opts.prompt ?? "").slice(0, 28).trim() || id)

		const task: ScheduledTask = {
			id,
			name: defaultName,
			kind: opts.kind,
			timing: timingResult.timing,
			enabled: true,
			createdAt: nowMs,
			nextRunAt,
			runCount: 0,
			maxRuns:
				opts.maxRuns && opts.maxRuns > 0 ? Math.floor(opts.maxRuns) : undefined,
			deliverAs: opts.deliverAs ?? "followUp",
			targetJobId:
				opts.kind === "job_check"
					? opts.targetJobId?.trim() || "all"
					: undefined,
			jobWakeOn:
				opts.kind === "job_check" ? (opts.jobWakeOn ?? "always") : undefined,
			autoStopOnExit:
				opts.kind === "job_check" ? (opts.autoStopOnExit ?? true) : undefined,
			prompt: opts.prompt?.trim() || undefined,
			shellCommand: opts.shellCommand?.trim() || undefined,
			shellWakeOn:
				opts.kind === "shell" ? (opts.shellWakeOn ?? "failure") : undefined,
		}

		// Baselineincremental log offsets when creating `job_check`?
		// Keep offset at 0 on first check or current end? Keeping at current size or 0:
		// Reading from 0 on first check gives initial context, then strictly delta afterwards!
		this.tasks.set(id, task)
		this.rearmTimer()
		this.notifyChange()
		return { task: { ...task } }
	}

	pause(id: string): { task: ScheduledTask } | { error: string } {
		const task = this.tasks.get(id)
		if (!task) return { error: `Unknown schedule "${id}".` }
		task.enabled = false
		task.nextRunAt = undefined
		this.rearmTimer()
		this.notifyChange()
		return { task: { ...task } }
	}

	resume(id: string): { task: ScheduledTask } | { error: string } {
		const task = this.tasks.get(id)
		if (!task) return { error: `Unknown schedule "${id}".` }
		const nowMs = this.now()
		if (task.timing.type === "once") {
			task.timing = {
				...task.timing,
				fireAt: nowMs + task.timing.delayMs,
			}
		}
		task.enabled = true
		task.terminatedReason = undefined
		task.nextRunAt = computeNextRunAt(task.timing, nowMs)
		this.rearmTimer()
		this.notifyChange()
		return { task: { ...task } }
	}

	cancel(id: string): boolean {
		const deleted = this.tasks.delete(id)
		if (deleted) {
			for (const key of this.lastSeenJobStates.keys()) {
				if (key.startsWith(`${id}:`)) this.lastSeenJobStates.delete(key)
			}
			this.rearmTimer()
			this.notifyChange()
		}
		return deleted
	}

	cancelAll(): number {
		const count = this.tasks.size
		this.tasks.clear()
		this.lastSeenJobStates.clear()
		this.rearmTimer()
		if (count > 0) this.notifyChange()
		return count
	}

	get(id: string): ScheduledTask | undefined {
		const task = this.tasks.get(id)
		return task ? { ...task } : undefined
	}

	list(): ScheduledTask[] {
		return [...this.tasks.values()].map((t) => ({ ...t }))
	}

	listActive(): ScheduledTask[] {
		return [...this.tasks.values()]
			.filter((t) => t.enabled)
			.map((t) => ({ ...t }))
	}

	/** Force immediate execution of a schedule by ID. */
	async runNow(
		id: string,
	): Promise<{ task: ScheduledTask } | { error: string }> {
		const task = this.tasks.get(id)
		if (!task) return { error: `Unknown schedule "${id}".` }
		await this.executeTask(task, true)
		return { task: { ...task } }
	}

	private rearmTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
		if (this.disposed) return

		let earliest: number | undefined
		for (const task of this.tasks.values()) {
			if (!task.enabled || task.nextRunAt === undefined) continue
			if (earliest === undefined || task.nextRunAt < earliest) {
				earliest = task.nextRunAt
			}
		}
		if (earliest === undefined) return

		const delay = Math.min(
			MAX_TIMER_SLICE_MS,
			Math.max(10, earliest - this.now()),
		)
		this.timer = setTimeout(() => {
			this.timer = undefined
			void this.tick()
		}, delay)
		this.timer.unref?.()
	}

	/** Process any due tasks as of `this.now()`. Exposed for deterministic testing. */
	async tick(): Promise<void> {
		if (this.disposed) return
		const nowMs = this.now()
		const due: ScheduledTask[] = []

		for (const task of this.tasks.values()) {
			if (
				task.enabled &&
				!this.inFlight.has(task.id) &&
				task.nextRunAt !== undefined &&
				task.nextRunAt <= nowMs
			) {
				due.push(task)
			}
		}

		await Promise.all(due.map((task) => this.executeTask(task, false)))
		this.rearmTimer()
	}

	private advanceAfterRun(task: ScheduledTask, manual: boolean): void {
		const nowMs = this.now()
		task.lastRunAt = nowMs
		task.runCount++

		if (!manual && task.timing.type === "once") {
			task.enabled = false
			task.terminatedReason = "once"
			task.nextRunAt = undefined
			return
		}

		if (task.maxRuns !== undefined && task.runCount >= task.maxRuns) {
			task.enabled = false
			task.terminatedReason = "max_runs"
			task.nextRunAt = undefined
			return
		}

		if (task.enabled) {
			task.nextRunAt = computeNextRunAt(task.timing, nowMs)
		}
	}

	private async executeTask(
		task: ScheduledTask,
		manual: boolean,
	): Promise<void> {
		if (this.inFlight.has(task.id) || this.disposed) return
		this.inFlight.add(task.id)

		try {
			this.advanceAfterRun(task, manual)

			if (task.kind === "job_check") {
				this.runJobCheck(task, manual)
			} else if (task.kind === "prompt") {
				this.runPromptWake(task)
			} else if (task.kind === "shell") {
				await this.runShellWake(task, manual)
			}
		} finally {
			this.inFlight.delete(task.id)
			this.notifyChange()
		}
	}

	private runJobCheck(task: ScheduledTask, manual: boolean): void {
		const nowMs = this.now()
		const targetId = task.targetJobId ?? "all"
		let targets: BackgroundJob[] = []

		if (targetId === "all") {
			targets = this.pm.list()
		} else {
			const job = this.pm.get(targetId)
			if (job) targets = [job]
		}

		if (targets.length === 0) {
			task.lastOutcome =
				targetId === "all" ? "skipped (no jobs)" : `missing (${targetId})`
			if (targetId !== "all" && task.autoStopOnExit !== false) {
				task.enabled = false
				task.terminatedReason = "job_finished"
				task.nextRunAt = undefined
			}
			return
		}

		let anyActivity = false
		let anyExitedTransition = false
		const jobReports: string[] = []

		for (const job of targets) {
			const stateKey = `${task.id}:${job.id}`
			const prevState = this.lastSeenJobStates.get(stateKey)
			const stateChanged = prevState !== undefined && prevState !== job.state
			this.lastSeenJobStates.set(stateKey, job.state)

			if (job.state !== "running" && prevState !== job.state) {
				anyExitedTransition = true
			}

			const delta = this.pm.readNewOutput(job.id, `schedule:${task.id}`, 40)
			if (delta.hasNewOutput || stateChanged) {
				anyActivity = true
			}

			const dur = formatDuration((job.endedAt ?? nowMs) - job.startedAt)
			const exitInfo =
				job.state === "running"
					? ""
					: ` (exit=${job.exitCode ?? "null"}${job.signal ? `, signal=${job.signal}` : ""})`

			const header = `### Job \`${job.id}\` (${job.name}) — **${job.state}**${exitInfo}, elapsed ${dur}`
			const cmdLine = `Command: \`${job.command}\``

			let logSection: string
			if (delta.hasNewOutput) {
				logSection = `New output (+${delta.bytesRead}B):\n\`\`\`text\n${delta.text}\n\`\`\``
			} else {
				const tail = this.pm.readTail(job.id, 12)
				logSection = tail
					? `No new output since last check. Latest tail:\n\`\`\`text\n${tail}\n\`\`\``
					: "No output yet."
			}

			jobReports.push([header, cmdLine, logSection].join("\n"))
		}

		// Auto-stop if watching a specific job that is no longer running (or `all` when every tracked job finished).
		const allFinished = targets.every((j) => j.state !== "running")
		if (allFinished && task.autoStopOnExit !== false && !manual) {
			task.enabled = false
			task.terminatedReason = "job_finished"
			task.nextRunAt = undefined
		}

		const wakeMode = task.jobWakeOn ?? "always"
		const shouldWake =
			manual ||
			wakeMode === "always" ||
			(wakeMode === "activity" && (anyActivity || anyExitedTransition)) ||
			(wakeMode === "exit" && (allFinished || anyExitedTransition))

		if (!shouldWake) {
			task.lastOutcome = "quiet (no new activity)"
			return
		}

		task.lastOutcome = "woke agent"
		const instruction =
			task.prompt ??
			"Inspect the status and output of the long-running command(s) above. Take action if any command failed, stalled, or completed."

		const body = [
			`Scheduled check \`${task.id}\` (${describeTiming(task.timing)}, run #${task.runCount})${task.terminatedReason === "job_finished" ? " — target job finished, schedule auto-completed" : ""}.`,
			"",
			...jobReports,
			"",
			`Instruction: ${instruction}`,
		].join("\n")

		this.emitWake({
			reason: "schedule_job_check",
			timestamp: nowMs,
			deliverAs: task.deliverAs,
			title: `Schedule ${task.id} checked ${targetId}`,
			body,
			scheduleId: task.id,
			jobId: targetId !== "all" ? targetId : undefined,
			details: {
				scheduleId: task.id,
				targetJobId: targetId,
				runCount: task.runCount,
				autoStopped: task.terminatedReason === "job_finished",
			},
		})
	}

	private runPromptWake(task: ScheduledTask): void {
		const nowMs = this.now()
		task.lastOutcome = "woke agent"
		const snapshot = this.pm.formatSnapshot(nowMs)
		const body = [
			`Scheduled wake \`${task.id}\` (${describeTiming(task.timing)}, run #${task.runCount}):`,
			"",
			task.prompt ?? "",
			"",
			"Active / tracked commands snapshot:",
			snapshot,
		].join("\n")

		this.emitWake({
			reason: "schedule_prompt",
			timestamp: nowMs,
			deliverAs: task.deliverAs,
			title: `Schedule ${task.id}: ${task.name}`,
			body,
			scheduleId: task.id,
			details: {
				scheduleId: task.id,
				runCount: task.runCount,
			},
		})
	}

	private async runShellWake(
		task: ScheduledTask,
		manual: boolean,
	): Promise<void> {
		const cmd = task.shellCommand ?? ""
		const result = await this.shellRunner(cmd, this.getCwd())
		if (this.disposed) return

		const cond = task.shellWakeOn ?? "failure"
		const shouldWake =
			manual ||
			cond === "always" ||
			(cond === "failure" && result.code !== 0) ||
			(cond === "success" && result.code === 0) ||
			(cond === "output" && result.output.length > 0)

		if (!shouldWake) {
			task.lastOutcome = `silent (exit=${result.code})`
			return
		}

		task.lastOutcome = `woke agent (exit=${result.code})`
		const body = [
			`Scheduled shell check \`${task.id}\` (${describeTiming(task.timing)}, run #${task.runCount}) exited with code ${result.code}${result.timedOut ? " (timed out)" : ""}.`,
			`Command: \`${cmd}\``,
			...(result.output
				? ["", "Output:", "```text", result.output, "```"]
				: ["", "(no output)"]),
			...(task.prompt ? ["", `Instruction: ${task.prompt}`] : []),
		].join("\n")

		this.emitWake({
			reason: "schedule_shell",
			timestamp: this.now(),
			deliverAs: task.deliverAs,
			title: `Schedule ${task.id} shell exit=${result.code}`,
			body,
			scheduleId: task.id,
			details: {
				scheduleId: task.id,
				exitCode: result.code,
				timedOut: result.timedOut,
			},
		})
	}

	dispose(): void {
		if (this.disposed) return
		this.disposed = true
		if (this.timer) {
			clearTimeout(this.timer)
			this.timer = undefined
		}
		this.inFlight.clear()
	}
}
