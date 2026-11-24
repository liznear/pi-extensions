export type DeliveryMode = "steer" | "followUp"

export type JobState = "running" | "exited" | "failed" | "killed" | "timed_out"

export interface WakeMatcherSpec {
	/** Original user/model pattern string (substring or `/regex/flags`). */
	raw: string
	/** Compiled matcher description for display. */
	isRegex: boolean
}

export interface BackgroundJob {
	id: string
	name: string
	command: string
	cwd: string
	pid: number | undefined
	state: JobState
	startedAt: number
	endedAt?: number
	exitCode?: number | null
	signal?: NodeJS.Signals | null
	logPath: string
	wakeFilePath: string
	timeoutSeconds?: number
	wakeOnExit: boolean
	wakeOnMatch?: WakeMatcherSpec
	wakeNote?: string
	deliverAs: DeliveryMode
	startedBy: "agent" | "user"
	wakeCount: number
	lastOutputLine?: string
}

export interface ForegroundCommand {
	toolCallId: string
	toolName: string
	command: string
	cwd: string
	startedAt: number
}

export type WakeReason =
	| "job_exit"
	| "job_timeout"
	| "output_match"
	| "command_signal"
	| "schedule_job_check"
	| "schedule_prompt"
	| "schedule_shell"
	| "manual"

export interface WakeEvent {
	reason: WakeReason
	timestamp: number
	deliverAs: DeliveryMode
	title: string
	body: string
	jobId?: string
	scheduleId?: string
	details?: Record<string, unknown>
}

export type ScheduleTiming =
	| { type: "every"; intervalMs: number; expr: string }
	| { type: "once"; delayMs: number; fireAt: number; expr: string }
	| { type: "cron"; expr: string }

export type ScheduleKind = "job_check" | "prompt" | "shell"

export type ShellWakeCondition = "always" | "failure" | "success" | "output"

export type JobCheckWakeCondition = "always" | "activity" | "exit"

export interface ScheduledTask {
	id: string
	name: string
	kind: ScheduleKind
	timing: ScheduleTiming
	enabled: boolean
	terminatedReason?: "once" | "max_runs" | "job_finished"
	createdAt: number
	nextRunAt?: number
	lastRunAt?: number
	lastOutcome?: string
	runCount: number
	maxRuns?: number
	deliverAs: DeliveryMode
	/** For `job_check`: specific job ID (e.g. "b1") or "all". */
	targetJobId?: string
	/** For `job_check`: when to wake the agent. Defaults to "always". */
	jobWakeOn?: JobCheckWakeCondition
	/** For `job_check`: auto-disable once target job finishes. Defaults to true. */
	autoStopOnExit?: boolean
	/** Prompt instruction delivered to the agent when waking. */
	prompt?: string
	/** For `shell`: command executed on each tick. */
	shellCommand?: string
	/** For `shell`: condition that triggers an agent wake. */
	shellWakeOn?: ShellWakeCondition
}
