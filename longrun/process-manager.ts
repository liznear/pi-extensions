import { type ChildProcess, spawn } from "node:child_process"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatDuration } from "./schedule-parser"
import type {
	BackgroundJob,
	DeliveryMode,
	ForegroundCommand,
	WakeEvent,
	WakeMatcherSpec,
} from "./types"

const REGEX_LITERAL_RE = /^\/(.+)\/([dgimsuvy]*)$/

export interface CompiledMatcher {
	spec: WakeMatcherSpec
	test: (line: string) => boolean
}

export function compileWakePattern(
	raw: string,
): { matcher: CompiledMatcher } | { error: string } {
	const trimmed = raw.trim()
	if (!trimmed) {
		return { error: "Wake pattern cannot be empty." }
	}
	const regexMatch = trimmed.match(REGEX_LITERAL_RE)
	if (regexMatch) {
		const body = regexMatch[1] ?? ""
		// Strip global/sticky flags so repeated `.test(line)` calls stay stateless.
		const flags = (regexMatch[2] ?? "").replace(/[gy]/g, "")
		try {
			const re = new RegExp(body, flags)
			return {
				matcher: {
					spec: { raw: trimmed, isRegex: true },
					test: (line: string) => re.test(line),
				},
			}
		} catch (err) {
			return {
				error: `Invalid regex "${trimmed}": ${err instanceof Error ? err.message : String(err)}`,
			}
		}
	}

	return {
		matcher: {
			spec: { raw: trimmed, isRegex: false },
			test: (line: string) => line.includes(trimmed),
		},
	}
}

function resolveShellBinary(): string {
	if (fs.existsSync("/bin/bash")) return "/bin/bash"
	return "/bin/sh"
}

function stripAnsi(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: standard ANSI CSI stripping
	return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
}

function isExpectedProcessOrFsError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false
	const code = (err as NodeJS.ErrnoException).code
	return (
		code === "ESRCH" ||
		code === "EBADF" ||
		code === "ENOENT" ||
		code === "EPERM"
	)
}

function safeCloseFd(fd: number | null): void {
	if (fd === null) return
	try {
		fs.closeSync(fd)
	} catch (err) {
		if (!isExpectedProcessOrFsError(err)) {
			console.error("pi-longrun: failed to close fd:", err)
		}
	}
}

function signalProcessGroup(
	pid: number | undefined,
	child: ChildProcess | null,
	sig: NodeJS.Signals,
): void {
	if (!pid) return
	try {
		process.kill(-pid, sig)
		return
	} catch (err) {
		if (!isExpectedProcessOrFsError(err)) {
			console.error(`pi-longrun: process group ${sig} failed:`, err)
		}
	}
	try {
		child?.kill(sig)
	} catch (err) {
		if (!isExpectedProcessOrFsError(err)) {
			console.error(`pi-longrun: child ${sig} failed:`, err)
		}
	}
}

export interface StartJobOptions {
	command: string
	cwd: string
	name?: string
	timeoutSeconds?: number
	wakeOnExit?: boolean
	wakeOnMatch?: string
	wakeNote?: string
	deliverAs?: DeliveryMode
	startedBy?: "agent" | "user"
	env?: Record<string, string | undefined>
}

export interface ProcessManagerOptions {
	baseDir?: string
	onWake?: (event: WakeEvent) => void
	onChange?: () => void
	matchDebounceMs?: number
	killGraceMs?: number
	wakePollMs?: number
}

interface InternalJob {
	info: BackgroundJob
	child: ChildProcess | null
	logFd: number | null
	lineRemainder: string
	matcher?: CompiledMatcher
	pendingMatchedLines: string[]
	matchTimer?: ReturnType<typeof setTimeout>
	timeoutTimer?: ReturnType<typeof setTimeout>
	killGraceTimer?: ReturnType<typeof setTimeout>
	wakeWatcher?: fs.FSWatcher
	wakeReadOffset: number
	stopRequested: boolean
	timedOut: boolean
}

export class ProcessManager {
	private readonly baseDir: string
	private readonly onWake?: (event: WakeEvent) => void
	private readonly onChange?: () => void
	private readonly matchDebounceMs: number
	private readonly killGraceMs: number
	private readonly wakePollMs: number

	private nextId = 1
	private readonly jobs = new Map<string, InternalJob>()
	private readonly readOffsets = new Map<string, number>()
	private readonly foregroundCalls = new Map<string, ForegroundCommand>()
	private wakePollTimer?: ReturnType<typeof setInterval>
	private disposed = false

	constructor(options: ProcessManagerOptions = {}) {
		this.baseDir =
			options.baseDir ??
			join(
				tmpdir(),
				"pi-longrun",
				`s-${process.pid}-${Date.now().toString(36)}`,
			)
		this.onWake = options.onWake
		this.onChange = options.onChange
		this.matchDebounceMs = options.matchDebounceMs ?? 400
		this.killGraceMs = options.killGraceMs ?? 3_000
		this.wakePollMs = options.wakePollMs ?? 200
	}

	private ensureBaseDir(): void {
		fs.mkdirSync(this.baseDir, { recursive: true })
	}

	private notifyChange(): void {
		this.onChange?.()
	}

	private emitWake(event: WakeEvent): void {
		if (this.disposed) return
		this.onWake?.(event)
	}

	private ensureWakePolling(): void {
		if (this.wakePollTimer || this.disposed) return
		const hasRunning = [...this.jobs.values()].some(
			(j) => j.info.state === "running",
		)
		if (!hasRunning) return

		this.wakePollTimer = setInterval(() => {
			let anyRunning = false
			for (const entry of this.jobs.values()) {
				if (entry.info.state === "running") {
					anyRunning = true
					this.drainWakeFile(entry)
				}
			}
			if (!anyRunning && this.wakePollTimer) {
				clearInterval(this.wakePollTimer)
				this.wakePollTimer = undefined
			}
		}, this.wakePollMs)
		this.wakePollTimer.unref?.()
	}

	/** Start a detached background command in its own process group. */
	start(opts: StartJobOptions): { job: BackgroundJob } | { error: string } {
		if (this.disposed) {
			return { error: "ProcessManager is disposed." }
		}
		const command = opts.command.trim()
		if (!command) {
			return { error: "Command cannot be empty." }
		}

		let compiledMatcher: CompiledMatcher | undefined
		if (opts.wakeOnMatch !== undefined && opts.wakeOnMatch.trim() !== "") {
			const res = compileWakePattern(opts.wakeOnMatch)
			if ("error" in res) return res
			compiledMatcher = res.matcher
		}

		this.ensureBaseDir()
		const id = `b${this.nextId++}`
		const logPath = join(this.baseDir, `${id}.log`)
		const wakeFilePath = join(this.baseDir, `${id}.wake`)

		fs.writeFileSync(logPath, "")
		fs.writeFileSync(wakeFilePath, "")
		const logFd = fs.openSync(logPath, "a")

		const shortName =
			opts.name?.trim() || command.replace(/\s+/g, " ").slice(0, 36).trim()

		const startedBy = opts.startedBy ?? "agent"
		const info: BackgroundJob = {
			id,
			name: shortName,
			command,
			cwd: opts.cwd,
			pid: undefined,
			state: "running",
			startedAt: Date.now(),
			logPath,
			wakeFilePath,
			timeoutSeconds:
				opts.timeoutSeconds && opts.timeoutSeconds > 0
					? opts.timeoutSeconds
					: undefined,
			wakeOnExit: opts.wakeOnExit ?? startedBy === "agent",
			wakeOnMatch: compiledMatcher?.spec,
			wakeNote: opts.wakeNote?.trim() || undefined,
			deliverAs: opts.deliverAs ?? "followUp",
			startedBy,
			wakeCount: 0,
		}

		// Inject `pi_wake` shell helper so any command or child bash script can proactively wake the agent.
		const shellPrelude = [
			'pi_wake() { printf "%s\\n" "$*" >> "$PI_LONGRUN_WAKE_FILE"; }',
			"export -f pi_wake 2>/dev/null || true",
		].join("\n")
		const wrappedScript = `${shellPrelude}\n${command}\n`

		const shell = resolveShellBinary()
		const child = spawn(shell, ["-c", wrappedScript], {
			cwd: opts.cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				...opts.env,
				PI_LONGRUN_JOB_ID: id,
				PI_LONGRUN_WAKE_FILE: wakeFilePath,
				PI_LONGRUN_LOG_FILE: logPath,
			},
		})

		info.pid = child.pid

		const entry: InternalJob = {
			info,
			child,
			logFd,
			lineRemainder: "",
			matcher: compiledMatcher,
			pendingMatchedLines: [],
			wakeReadOffset: 0,
			stopRequested: false,
			timedOut: false,
		}
		this.jobs.set(id, entry)

		try {
			entry.wakeWatcher = fs.watch(wakeFilePath, () => {
				this.drainWakeFile(entry)
			})
			entry.wakeWatcher.unref?.()
		} catch (err) {
			// Fallback polling in `ensureWakePolling` still covers wake files on any fs.
			if (!isExpectedProcessOrFsError(err)) {
				entry.wakeWatcher = undefined
			}
		}

		const onChunk = (chunk: Buffer) => {
			this.handleOutputChunk(entry, chunk)
		}
		child.stdout?.on("data", onChunk)
		child.stderr?.on("data", onChunk)

		child.on("error", (err) => {
			const msg = `[spawn error] ${err.message}\n`
			this.handleOutputChunk(entry, Buffer.from(msg, "utf-8"))
		})

		child.on("close", (code, signal) => {
			this.handleProcessClose(entry, code, signal)
		})

		if (info.timeoutSeconds && info.timeoutSeconds > 0) {
			entry.timeoutTimer = setTimeout(() => {
				if (entry.info.state !== "running") return
				entry.timedOut = true
				this.terminateEntry(entry)
			}, info.timeoutSeconds * 1_000)
			entry.timeoutTimer.unref?.()
		}

		this.ensureWakePolling()
		this.notifyChange()
		return { job: { ...info } }
	}

	private handleOutputChunk(entry: InternalJob, chunk: Buffer): void {
		if (entry.logFd !== null) {
			try {
				fs.writeSync(entry.logFd, chunk)
			} catch (err) {
				if (!isExpectedProcessOrFsError(err)) {
					console.error("pi-longrun: log write failed:", err)
				}
			}
		}

		const text = chunk.toString("utf-8")
		const combined = entry.lineRemainder + text
		const parts = combined.split(/\r?\n/)
		entry.lineRemainder = parts.pop() ?? ""

		for (const rawLine of parts) {
			this.processOutputLine(entry, rawLine)
		}
		this.notifyChange()
	}

	private processOutputLine(entry: InternalJob, rawLine: string): void {
		const clean = stripAnsi(rawLine).trim()
		if (clean) {
			entry.info.lastOutputLine = clean.slice(0, 200)
		}
		if (
			entry.info.state === "running" &&
			entry.matcher &&
			entry.matcher.test(clean || rawLine)
		) {
			entry.pendingMatchedLines.push((clean || rawLine).slice(0, 300))
			if (!entry.matchTimer) {
				entry.matchTimer = setTimeout(() => {
					entry.matchTimer = undefined
					this.flushMatchedLines(entry)
				}, this.matchDebounceMs)
				entry.matchTimer.unref?.()
			}
		}
	}

	private flushMatchedLines(entry: InternalJob): void {
		if (this.disposed || entry.pendingMatchedLines.length === 0) return
		const matched = entry.pendingMatchedLines.splice(0)
		entry.info.wakeCount++

		const elapsed = formatDuration(Date.now() - entry.info.startedAt)
		const tail = this.readTail(entry.info.id, 20)
		const bodyLines = [
			`Job \`${entry.info.id}\` (${entry.info.name}) matched wake pattern \`${entry.info.wakeOnMatch?.raw ?? ""}\` while ${entry.info.state} (${elapsed}).`,
			...(entry.info.wakeNote ? [`Note: ${entry.info.wakeNote}`] : []),
			"",
			"Matched output:",
			...matched.slice(0, 15).map((l) => `  > ${l}`),
			...(matched.length > 15
				? [`  ... (${matched.length - 15} more matched lines)`]
				: []),
			...(tail ? ["", "Recent log tail:", "```text", tail, "```"] : []),
		]

		this.emitWake({
			reason: "output_match",
			timestamp: Date.now(),
			deliverAs: entry.info.deliverAs,
			title: `${entry.info.id} matched ${entry.info.wakeOnMatch?.raw ?? "pattern"}`,
			body: bodyLines.join("\n"),
			jobId: entry.info.id,
			details: {
				jobId: entry.info.id,
				matchedCount: matched.length,
				state: entry.info.state,
			},
		})
	}

	private drainWakeFile(entry: InternalJob): void {
		if (this.disposed) return
		let stat: fs.Stats
		try {
			stat = fs.statSync(entry.info.wakeFilePath)
		} catch {
			return
		}
		if (stat.size <= entry.wakeReadOffset) return

		const length = stat.size - entry.wakeReadOffset
		const buf = Buffer.alloc(length)
		let bytesRead = 0
		let fd: number | null = null
		try {
			fd = fs.openSync(entry.info.wakeFilePath, "r")
			bytesRead = fs.readSync(fd, buf, 0, length, entry.wakeReadOffset)
		} catch (err) {
			if (!isExpectedProcessOrFsError(err)) {
				console.error("pi-longrun: wake read failed:", err)
			}
			return
		} finally {
			safeCloseFd(fd)
		}
		if (bytesRead <= 0) return

		const slice = buf.subarray(0, bytesRead).toString("utf-8")
		// Only consume complete newline-terminated messages (unless process already exited).
		const lastNewline = slice.lastIndexOf("\n")
		let readyText: string
		if (lastNewline === -1) {
			if (entry.info.state === "running") return
			readyText = slice
			entry.wakeReadOffset += bytesRead
		} else {
			const consumedBytes = Buffer.byteLength(
				slice.slice(0, lastNewline + 1),
				"utf-8",
			)
			readyText = slice.slice(0, lastNewline)
			entry.wakeReadOffset += consumedBytes
		}

		const messages = readyText
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean)
		if (messages.length === 0) return

		entry.info.wakeCount++
		const elapsed = formatDuration(Date.now() - entry.info.startedAt)
		const tail = this.readTail(entry.info.id, 20)
		const bodyLines = [
			`Job \`${entry.info.id}\` (${entry.info.name}) explicitly signaled a wake via \`pi_wake\` (${elapsed}, state: ${entry.info.state}).`,
			...(entry.info.wakeNote ? [`Note: ${entry.info.wakeNote}`] : []),
			"",
			"Signal message(s):",
			...messages.map((m) => `- ${m}`),
			...(tail ? ["", "Recent log tail:", "```text", tail, "```"] : []),
		]

		this.emitWake({
			reason: "command_signal",
			timestamp: Date.now(),
			deliverAs: entry.info.deliverAs,
			title: `${entry.info.id} wake signal: ${messages[0]?.slice(0, 60) ?? ""}`,
			body: bodyLines.join("\n"),
			jobId: entry.info.id,
			details: {
				jobId: entry.info.id,
				messages,
			},
		})
	}

	private handleProcessClose(
		entry: InternalJob,
		code: number | null,
		signal: NodeJS.Signals | null,
	): void {
		if (entry.lineRemainder) {
			this.processOutputLine(entry, entry.lineRemainder)
			entry.lineRemainder = ""
		}

		if (entry.timeoutTimer) {
			clearTimeout(entry.timeoutTimer)
			entry.timeoutTimer = undefined
		}
		if (entry.killGraceTimer) {
			clearTimeout(entry.killGraceTimer)
			entry.killGraceTimer = undefined
		}
		if (entry.wakeWatcher) {
			entry.wakeWatcher.close()
			entry.wakeWatcher = undefined
		}

		entry.child = null
		safeCloseFd(entry.logFd)
		entry.logFd = null

		entry.info.endedAt = Date.now()
		entry.info.exitCode = code
		entry.info.signal = signal

		if (entry.timedOut) {
			entry.info.state = "timed_out"
		} else if (entry.stopRequested) {
			entry.info.state = "killed"
		} else if (code === 0) {
			entry.info.state = "exited"
		} else {
			entry.info.state = "failed"
		}

		// Drain any final `pi_wake` signals written right before exit.
		this.drainWakeFile(entry)

		if (entry.matchTimer) {
			clearTimeout(entry.matchTimer)
			entry.matchTimer = undefined
		}

		// If wakeOnExit is false, still flush any pending matched lines; otherwise fold them into the exit wake.
		if (!entry.info.wakeOnExit) {
			if (entry.pendingMatchedLines.length > 0) {
				this.flushMatchedLines(entry)
			}
			this.notifyChange()
			return
		}

		// Skip waking when the user or agent explicitly stopped the job via `stop` (unless it timed out).
		if (entry.stopRequested && !entry.timedOut) {
			entry.pendingMatchedLines.length = 0
			this.notifyChange()
			return
		}

		const pendingMatches = entry.pendingMatchedLines.splice(0)
		entry.info.wakeCount++
		const duration = formatDuration(entry.info.endedAt - entry.info.startedAt)
		const tail = this.readTail(entry.info.id, 30)

		const statusSummary = entry.timedOut
			? `timed out after ${entry.info.timeoutSeconds}s`
			: code !== null
				? `exited with code ${code}`
				: `terminated by signal ${signal ?? "unknown"}`

		const reminder = [
			...(entry.info.wakeNote ? [`Note: ${entry.info.wakeNote}`] : []),
			...(pendingMatches.length > 0
				? [
						"",
						`Matched lines (${pendingMatches.length}):`,
						...pendingMatches.slice(0, 10).map((l) => `  > ${l}`),
					]
				: []),
		].join("\n")
		const bodyLines = [
			`Job \`${entry.info.id}\` (${entry.info.name}) ${statusSummary} (duration: ${duration}).`,
			`Command: \`${entry.info.command}\``,
			`Log file: \`${entry.info.logPath}\``,
			...(reminder ? [reminder] : []),
			...(tail
				? ["", "Log tail:", "```text", tail, "```"]
				: ["", "(no output)"]),
		]

		this.emitWake({
			reason: entry.timedOut ? "job_timeout" : "job_exit",
			timestamp: Date.now(),
			deliverAs: entry.info.deliverAs,
			title: `${entry.info.id} ${statusSummary}`,
			body: bodyLines.join("\n"),
			jobId: entry.info.id,
			details: {
				jobId: entry.info.id,
				state: entry.info.state,
				exitCode: code,
				signal,
				reminder,
				durationMs: entry.info.endedAt - entry.info.startedAt,
				logPath: entry.info.logPath,
			},
		})
		this.notifyChange()
	}

	private terminateEntry(entry: InternalJob): void {
		const pid = entry.info.pid
		if (!pid || entry.info.state !== "running") return

		signalProcessGroup(pid, entry.child, "SIGTERM")

		if (!entry.killGraceTimer) {
			entry.killGraceTimer = setTimeout(() => {
				entry.killGraceTimer = undefined
				if (entry.info.state !== "running") return
				signalProcessGroup(pid, entry.child, "SIGKILL")
			}, this.killGraceMs)
			entry.killGraceTimer.unref?.()
		}
	}

	/** Update wake settings on an existing job without restarting it. */
	updateWatch(
		id: string,
		opts: {
			wakeOnExit?: boolean
			wakeOnMatch?: string | null
			wakeNote?: string | null
			deliverAs?: DeliveryMode
		},
	): { job: BackgroundJob } | { error: string } {
		const entry = this.jobs.get(id)
		if (!entry) return { error: `Unknown job "${id}".` }

		if (opts.wakeOnMatch !== undefined) {
			if (opts.wakeOnMatch === null || opts.wakeOnMatch === "") {
				entry.matcher = undefined
				entry.info.wakeOnMatch = undefined
			} else {
				const compiled = compileWakePattern(opts.wakeOnMatch)
				if ("error" in compiled) return compiled
				entry.matcher = compiled.matcher
				entry.info.wakeOnMatch = compiled.matcher.spec
			}
		}

		if (opts.wakeOnExit !== undefined) {
			entry.info.wakeOnExit = opts.wakeOnExit
		}
		if (opts.wakeNote !== undefined) {
			entry.info.wakeNote = opts.wakeNote?.trim() || undefined
		}
		if (opts.deliverAs !== undefined) {
			entry.info.deliverAs = opts.deliverAs
		}

		this.notifyChange()
		return { job: { ...entry.info } }
	}

	/** Stop a running job's entire process group. */
	stop(id: string): { job: BackgroundJob } | { error: string } {
		const entry = this.jobs.get(id)
		if (!entry) return { error: `Unknown job "${id}".` }
		if (entry.info.state !== "running") {
			return { job: { ...entry.info } }
		}
		entry.stopRequested = true
		this.terminateEntry(entry)
		this.notifyChange()
		return { job: { ...entry.info } }
	}

	stopAll(): number {
		let count = 0
		for (const entry of this.jobs.values()) {
			if (entry.info.state === "running") {
				entry.stopRequested = true
				this.terminateEntry(entry)
				count++
			}
		}
		if (count > 0) this.notifyChange()
		return count
	}

	/** Remove non-running jobs from the in-memory list. */
	clearFinished(): number {
		let removed = 0
		for (const [id, entry] of this.jobs.entries()) {
			if (entry.info.state !== "running") {
				this.jobs.delete(id)
				for (const key of this.readOffsets.keys()) {
					if (key.startsWith(`${id}:`)) this.readOffsets.delete(key)
				}
				removed++
			}
		}
		if (removed > 0) this.notifyChange()
		return removed
	}

	get(id: string): BackgroundJob | undefined {
		const entry = this.jobs.get(id)
		return entry ? { ...entry.info } : undefined
	}

	list(): BackgroundJob[] {
		return [...this.jobs.values()].map((e) => ({ ...e.info }))
	}

	listRunning(): BackgroundJob[] {
		return [...this.jobs.values()]
			.filter((e) => e.info.state === "running")
			.map((e) => ({ ...e.info }))
	}

	/** Read the last `maxLines` lines of a job's log file (bounded by `maxBytes`). */
	readTail(id: string, maxLines = 40, maxBytes = 24_576): string {
		const entry = this.jobs.get(id)
		if (!entry) return ""
		let stat: fs.Stats
		try {
			stat = fs.statSync(entry.info.logPath)
		} catch {
			return ""
		}
		if (stat.size === 0) return ""

		const readLen = Math.min(stat.size, maxBytes)
		const start = stat.size - readLen
		const buf = Buffer.alloc(readLen)
		let fd: number | null = null
		try {
			fd = fs.openSync(entry.info.logPath, "r")
			fs.readSync(fd, buf, 0, readLen, start)
		} catch (err) {
			if (!isExpectedProcessOrFsError(err)) {
				console.error("pi-longrun: tail read failed:", err)
			}
			return ""
		} finally {
			safeCloseFd(fd)
		}

		const raw = stripAnsi(buf.toString("utf-8")).replace(/\r\n/g, "\n")
		const lines = raw.split("\n")
		if (lines.at(-1) === "") lines.pop()
		return lines.slice(-maxLines).join("\n")
	}

	/**
	 * Read only new log output appended since `consumerKey` last read `id`.
	 * Ideal for `/schedule watch` and incremental `bg_cmd` `logs` checks.
	 */
	readNewOutput(
		id: string,
		consumerKey = "tool",
		maxLines = 60,
		maxBytes = 24_576,
	): {
		text: string
		bytesRead: number
		totalBytes: number
		hasNewOutput: boolean
	} {
		const entry = this.jobs.get(id)
		if (!entry) {
			return { text: "", bytesRead: 0, totalBytes: 0, hasNewOutput: false }
		}
		let stat: fs.Stats
		try {
			stat = fs.statSync(entry.info.logPath)
		} catch {
			return { text: "", bytesRead: 0, totalBytes: 0, hasNewOutput: false }
		}

		const offsetKey = `${id}:${consumerKey}`
		const prevOffset = this.readOffsets.get(offsetKey) ?? 0
		if (stat.size <= prevOffset) {
			this.readOffsets.set(offsetKey, stat.size)
			return {
				text: "",
				bytesRead: 0,
				totalBytes: stat.size,
				hasNewOutput: false,
			}
		}

		const unreadBytes = stat.size - prevOffset
		const readLen = Math.min(unreadBytes, maxBytes)
		const startOffset = stat.size - readLen
		const buf = Buffer.alloc(readLen)
		let fd: number | null = null
		try {
			fd = fs.openSync(entry.info.logPath, "r")
			fs.readSync(fd, buf, 0, readLen, startOffset)
		} catch (err) {
			if (!isExpectedProcessOrFsError(err)) {
				console.error("pi-longrun: incremental log read failed:", err)
			}
			return {
				text: "",
				bytesRead: 0,
				totalBytes: stat.size,
				hasNewOutput: false,
			}
		} finally {
			safeCloseFd(fd)
		}

		this.readOffsets.set(offsetKey, stat.size)
		const raw = stripAnsi(buf.toString("utf-8")).replace(/\r\n/g, "\n")
		const lines = raw.split("\n")
		if (lines.at(-1) === "") lines.pop()
		const sliced = lines.slice(-maxLines).join("\n")

		return {
			text: sliced,
			bytesRead: unreadBytes,
			totalBytes: stat.size,
			hasNewOutput: sliced.length > 0,
		}
	}

	/** Search a job's log file for matching lines (substring or `/regex/flags`). */
	grepLogs(
		id: string,
		pattern: string,
		maxMatches = 50,
	): { matches: string[] } | { error: string } {
		const entry = this.jobs.get(id)
		if (!entry) return { error: `Unknown job "${id}".` }
		const compiled = compileWakePattern(pattern)
		if ("error" in compiled) return compiled

		let content = ""
		try {
			content = stripAnsi(fs.readFileSync(entry.info.logPath, "utf-8"))
		} catch {
			return { matches: [] }
		}

		const matches: string[] = []
		const lines = content.split(/\r?\n/)
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i] ?? ""
			if (compiled.matcher.test(line)) {
				matches.push(`L${i + 1}: ${line}`)
				if (matches.length >= maxMatches) break
			}
		}
		return { matches }
	}

	/** Track an in-flight foreground command (e.g. built-in `bash` or `command_run`). */
	trackForegroundStart(cmd: ForegroundCommand): void {
		this.foregroundCalls.set(cmd.toolCallId, cmd)
		this.notifyChange()
	}

	trackForegroundEnd(toolCallId: string): void {
		if (this.foregroundCalls.delete(toolCallId)) {
			this.notifyChange()
		}
	}

	listForeground(): ForegroundCommand[] {
		return [...this.foregroundCalls.values()]
	}

	/** Format a compact summary of active jobs for prompt/schedule context. */
	formatSnapshot(nowMs = Date.now()): string {
		const jobs = this.list()
		const fg = this.listForeground()
		if (jobs.length === 0 && fg.length === 0) {
			return "No tracked background or foreground commands."
		}

		const lines: string[] = []
		for (const j of jobs) {
			const end = j.endedAt ?? nowMs
			const dur = formatDuration(end - j.startedAt)
			const exitPart =
				j.state === "running"
					? ""
					: j.exitCode !== undefined && j.exitCode !== null
						? ` exit=${j.exitCode}`
						: j.signal
							? ` sig=${j.signal}`
							: ""
			const lastLine = j.lastOutputLine ? ` | last: "${j.lastOutputLine}"` : ""
			lines.push(
				`- [${j.id}] ${j.state}${exitPart} (${dur}) \`${j.command}\`${lastLine}`,
			)
		}
		for (const f of fg) {
			const dur = formatDuration(nowMs - f.startedAt)
			lines.push(`- [fg:${f.toolName}] running (${dur}) \`${f.command}\``)
		}
		return lines.join("\n")
	}

	/** Idempotent cleanup on session shutdown. */
	dispose(): void {
		if (this.disposed) return
		this.disposed = true

		if (this.wakePollTimer) {
			clearInterval(this.wakePollTimer)
			this.wakePollTimer = undefined
		}

		for (const entry of this.jobs.values()) {
			if (entry.matchTimer) clearTimeout(entry.matchTimer)
			if (entry.timeoutTimer) clearTimeout(entry.timeoutTimer)
			if (entry.killGraceTimer) clearTimeout(entry.killGraceTimer)
			entry.wakeWatcher?.close()

			if (entry.info.state === "running" && entry.info.pid) {
				signalProcessGroup(entry.info.pid, entry.child, "SIGTERM")
			}

			safeCloseFd(entry.logFd)
			entry.logFd = null
		}

		this.foregroundCalls.clear()
	}
}
