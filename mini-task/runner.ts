/**
 * Unified subagent execution engine supporting two backends:
 * - Rex backend: interactive Pi in a floating Rex pane (clickable toggle, intercom, live status polling).
 * - Headless backend: non-interactive `pi -p` child process when Pi is not running inside Rex.
 */

import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { resolveProfile } from "./profiles.ts"
import {
	type Address,
	type AgentBackend,
	type AgentStatus,
	branchName,
	isFinal,
	lastAssistantText,
	nextStatus,
	piArgs,
	piCommand,
	reportedState,
	summarize,
	teamNote,
	toAgentName,
	validateName,
	worktreeDir,
	writeForkedSession,
} from "./team.ts"

const SHELL_FLAVOR = "com.superlogical.terminal.shell"
const REX_FALLBACK =
	"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
const SPOT = [0.55, 0, 0.45, 1]
const POLL_MS = 1000

/**
 * Rex panes do not put the CLI on PATH; they export `TERM_PROGRAM=rex`, `REX_BIN_DIR`,
 * and `REX_SERVER` instead. Presence of these is the cheap "am I inside Rex?" signal.
 */
export function rexEnvHint(): boolean {
	return process.env.TERM_PROGRAM === "rex" || Boolean(process.env.REX_SERVER)
}

export type ManagedAgent = {
	name: string
	task: string
	backend: AgentBackend
	/** Rex identifiers (present when backend === "rex"). */
	session_id?: string
	layer_id?: string
	block_id?: string
	/** Child process handle (present when backend === "headless"). */
	child?: ChildProcess
	sessionDir: string
	sessionFile?: string
	intercom: string
	worktree?: { dir: string; branch: string; repo: string }
	profile?: string
	model?: string
	shown: boolean
	status: AgentStatus
	detail?: string
	result?: string
	resultRead?: boolean
	reportedByStatus?: boolean
	busy?: boolean
	group?: string
	taskId?: string
}

/**
 * The persisted slice of a Rex agent, saved to the session so a `/reload` can re-attach
 * to its still-alive floating pane (click to toggle, poll status, close on cleanup).
 */
export type AgentRecord = {
	name: string
	task?: string
	backend: AgentBackend
	session_id?: string
	layer_id?: string
	block_id?: string
	sessionDir: string
	sessionFile?: string
	intercom: string
	worktree?: { dir: string; branch: string; repo: string }
	profile?: string
	model?: string
	group?: string
	taskId?: string
	status: AgentStatus
}

export type LaunchSpec = {
	name?: string
	task: string
	agent?: string
	model?: string
	thinking?: string
	tools?: string[]
	context?: "fresh" | "fork"
	taskId?: string
}

export type LaunchBatchOptions = {
	worktree?: boolean
	wait?: boolean
	group?: string
	signal?: AbortSignal
	/** Whether to deliver unread results when the async batch finishes. */
	notifyOnComplete?: boolean
	/** Validate explicit names strictly (used by standalone subagent tool) vs normalizing task IDs. */
	strictNames?: boolean
}

export type HeadlessSpawn = (
	command: string[],
	cwd: string,
) => {
	child?: ChildProcess
	done: Promise<{ code: number; stdout: string; stderr: string }>
	kill: () => void
}

type Team = { layer_id: string; anchor: string; index: number }
type Tab = { session_id: string; window_id: string }
type PaneOptions = { command: string[]; cwd: string }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const paneBlock = (name: string, options: PaneOptions) => ({
	flavor: SHELL_FLAVOR,
	label: name,
	options,
})

function defaultHeadlessSpawn(command: string[], cwd: string) {
	const [bin = "pi", ...args] = command
	const child = spawn(bin, args, {
		cwd,
		stdio: ["ignore", "pipe", "pipe"],
	})
	let stdout = ""
	let stderr = ""
	child.stdout?.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8")
	})
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8")
	})
	const done = new Promise<{ code: number; stdout: string; stderr: string }>(
		(resolve) => {
			child.on("error", (err) => {
				resolve({ code: 1, stdout, stderr: err.message })
			})
			child.on("close", (code) => {
				resolve({ code: code ?? 1, stdout, stderr })
			})
		},
	)
	return {
		child,
		done,
		kill: () => {
			try {
				child.kill("SIGTERM")
			} catch {
				// Ignore already-exited child.
			}
		},
	}
}

export class AgentManager {
	readonly agents: ManagedAgent[] = []
	private readonly waiters = new Set<() => void>()
	private readonly headlessKillers = new Map<string, () => void>()
	private readonly finalized = new Set<string>()
	private readonly pendingResults: ManagedAgent[] = []
	private rexBin: string | undefined
	private pollTimer: ReturnType<typeof setInterval> | undefined
	private polling = false
	private readonly pi: ExtensionAPI
	private readonly onChange: () => void
	private readonly onAgentFinal?: (agent: ManagedAgent) => void
	private readonly spawnHeadless: HeadlessSpawn

	constructor(options: {
		pi: ExtensionAPI
		onChange: () => void
		onAgentFinal?: (agent: ManagedAgent) => void
		spawnHeadless?: HeadlessSpawn
	}) {
		this.pi = options.pi
		this.onChange = options.onChange
		this.onAgentFinal = options.onAgentFinal
		this.spawnHeadless = options.spawnHeadless ?? defaultHeadlessSpawn
	}

	private pollMs(): number {
		return Number(process.env.REX_TEAM_POLL_MS) || POLL_MS
	}

	private async rex(args: string[]): Promise<string> {
		if (!this.rexBin) {
			// Rex pins the per-version CLI at $REX_BIN_DIR; prefer it over PATH and the app-bundle fallback.
			const fromEnv = process.env.REX_BIN_DIR
				? join(process.env.REX_BIN_DIR, "rex")
				: undefined
			this.rexBin = fromEnv && existsSync(fromEnv) ? fromEnv : "rex"
			if (this.rexBin === "rex") {
				try {
					if (
						(await this.pi.exec("rex", ["whoami"], { timeout: 5000 })).code !==
						0
					)
						this.rexBin = REX_FALLBACK
				} catch {
					this.rexBin = REX_FALLBACK
				}
			}
		}
		const result = await this.pi.exec(this.rexBin, args, { timeout: 10_000 })
		if (result.code !== 0)
			throw new Error(result.stderr.trim() || `rex ${args[0]} failed`)
		return result.stdout
	}

	private async api<T>(
		sessionId: string,
		method: string,
		args: Record<string, unknown>,
	): Promise<T> {
		return JSON.parse(
			await this.rex([
				"api",
				"call",
				"-s",
				sessionId,
				method,
				JSON.stringify(args),
			]),
		) as T
	}

	/** Locate the Rex tab holding this Pi, or return undefined when outside Rex. */
	async locateRex(): Promise<Tab | undefined> {
		if (!rexEnvHint()) return undefined
		try {
			const me = JSON.parse(await this.rex(["whoami", "--json"])) as {
				session_id?: string
				window_id?: string
			}
			if (!me.session_id || !me.window_id) return undefined
			return { session_id: me.session_id, window_id: me.window_id }
		} catch {
			return undefined
		}
	}

	private async setLayerState(
		agent: ManagedAgent,
		state: "normal" | "minimized",
	): Promise<void> {
		if (!agent.session_id || !agent.layer_id) return
		await this.api(agent.session_id, "session.set_layer_state", {
			layer_id: agent.layer_id,
			state,
		})
	}

	private async git(args: string[], cwd: string): Promise<string> {
		const result = await this.pi.exec("git", args, { cwd, timeout: 20_000 })
		if (result.code !== 0)
			throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`)
		return result.stdout.trim()
	}

	private async createWorktree(
		repo: string,
		name: string,
	): Promise<NonNullable<ManagedAgent["worktree"]>> {
		const branch = branchName(name)
		const dir = worktreeDir(repo, name)
		const taken = await this.pi.exec(
			"git",
			["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
			{ cwd: repo },
		)
		if (taken.code === 0)
			throw new Error(
				`branch ${branch} already exists: close the agent that made it, or choose another name`,
			)
		mkdirSync(dirname(dir), { recursive: true })
		await this.git(["worktree", "add", "-b", branch, dir], repo)
		return { dir, branch, repo }
	}

	private async newTeamPane(tab: Tab, name: string, options: PaneOptions) {
		const made = await this.api<{ layer_id: string; block_ids: string[] }>(
			tab.session_id,
			"session.new_layer",
			{
				window_id: tab.window_id,
				bounds: SPOT,
				focus: false,
				layout: { block: paneBlock(name, options) },
			},
		)
		return { layer_id: made.layer_id, block_id: made.block_ids[0] }
	}

	private async addTeamPane(
		sessionId: string,
		team: Team,
		name: string,
		options: PaneOptions,
	) {
		const made = await this.api<{ block_ids: string[] }>(
			sessionId,
			"session.new_split",
			{
				anchor_id: team.anchor,
				direction: "vertical",
				side: "after",
				ratio: team.index / (team.index + 1),
				focus: false,
				layout: { block: paneBlock(name, options) },
			},
		)
		return { layer_id: team.layer_id, block_id: made.block_ids[0] }
	}

	private existingGroupTeam(group: string): Team | undefined {
		const peers = this.agents.filter(
			(agent) =>
				agent.backend === "rex" &&
				agent.group === group &&
				agent.status !== "closed" &&
				agent.layer_id &&
				agent.block_id,
		)
		const last = peers.at(-1)
		if (!last?.layer_id || !last.block_id) return undefined
		return {
			layer_id: last.layer_id,
			anchor: last.block_id,
			index: peers.length,
		}
	}

	private async loadResult(agent: ManagedAgent): Promise<void> {
		const target = agent.sessionFile
			? agent.sessionFile
			: (() => {
					try {
						const file = readdirSync(agent.sessionDir).find((name) =>
							name.endsWith(`_${agent.intercom}.jsonl`),
						)
						return file ? join(agent.sessionDir, file) : undefined
					} catch {
						return undefined
					}
				})()
		if (!target) return
		try {
			agent.result = lastAssistantText(readFileSync(target, "utf8"))
		} catch {
			// Ignore transient read errors while session file is being flushed.
		}
	}

	private async paneState(
		agent: ManagedAgent,
	): Promise<{ state?: string; msg?: string }> {
		if (!agent.session_id || !agent.block_id) return {}
		try {
			return reportedState(
				await this.rex([
					"block",
					"call",
					"-s",
					agent.session_id,
					"-b",
					agent.block_id,
					"program_status",
				]),
			)
		} catch (error) {
			return /not found/.test(String(error)) ? { state: "closed" } : {}
		}
	}

	private needsPolling(agent: ManagedAgent): boolean {
		return agent.backend === "rex" && (!isFinal(agent.status) || agent.shown)
	}

	stopPolling(): void {
		if (!this.pollTimer) return
		clearInterval(this.pollTimer)
		this.pollTimer = undefined
	}

	startPolling(): void {
		if (this.pollTimer || !this.agents.some((a) => this.needsPolling(a))) return
		this.pollTimer = setInterval(() => void this.poll(), this.pollMs())
		this.pollTimer.unref?.()
	}

	private notifyFinalized(agent: ManagedAgent): void {
		if (!isFinal(agent.status) || this.finalized.has(agent.intercom)) return
		this.finalized.add(agent.intercom)
		this.onAgentFinal?.(agent)
	}

	private notifyWaiters(): void {
		for (const notify of [...this.waiters]) notify()
	}

	private async poll(): Promise<void> {
		if (this.polling) return
		this.polling = true
		let changed = false
		try {
			for (const agent of [...this.agents]) {
				if (!this.needsPolling(agent)) continue
				const before = `${agent.status}\n${agent.detail ?? ""}`
				const { state, msg } = await this.paneState(agent)
				const next = nextStatus(agent.status, state, msg)
				if (next.status) agent.status = next.status
				agent.detail = next.detail
				if (agent.status === "done" && !agent.resultRead) {
					for (
						let attempt = 0;
						attempt < 3 && agent.result === undefined;
						attempt++
					) {
						await this.loadResult(agent)
						if (agent.result === undefined) await sleep(150)
					}
					agent.resultRead = true
				}
				if (isFinal(agent.status)) this.notifyFinalized(agent)
				if (`${agent.status}\n${agent.detail ?? ""}` !== before) changed = true
			}
		} finally {
			this.polling = false
		}
		if (!this.agents.some((a) => this.needsPolling(a))) this.stopPolling()
		if (changed) this.onChange()
		this.notifyWaiters()
	}

	whenFinal(list: ReadonlyArray<ManagedAgent>, then: () => void): void {
		if (list.every((agent) => isFinal(agent.status))) {
			then()
			return
		}
		const check = () => {
			if (!list.every((agent) => isFinal(agent.status))) return
			this.waiters.delete(check)
			then()
		}
		this.waiters.add(check)
	}

	waitUntilFinal(
		list: ReadonlyArray<ManagedAgent>,
		signal?: AbortSignal,
	): Promise<void> {
		return new Promise((resolve) => {
			this.whenFinal(list, resolve)
			signal?.addEventListener("abort", () => resolve(), { once: true })
		})
	}

	statusReport(): string {
		for (const agent of this.agents) {
			// Rex can show done while the session file is still being read.
			if (this.finalized.has(agent.intercom)) agent.reportedByStatus = true
		}
		return summarize(this.agents) || "No agents."
	}

	flushResults(deliverAs: "steer" | "followUp", triggerTurn = true): void {
		const list = this.pendingResults
			.splice(0)
			.filter((a) => !a.reportedByStatus)
		if (!list.length) return
		const sent = this.pi.sendMessage(
			{
				customType: "subagent",
				content: `Subagent run finished. Results:\n\n${summarize(list)}`,
				display: true,
				details: {
					agents: list.map(({ name, status }) => ({ name, status })),
				},
			},
			{ triggerTurn, deliverAs },
		)
		void Promise.resolve(sent).catch(() => undefined)
	}

	async launchBatch(
		ctx: ExtensionContext,
		specs: ReadonlyArray<LaunchSpec>,
		options: LaunchBatchOptions = {},
	): Promise<ManagedAgent[]> {
		const tab = await this.locateRex()
		const backend: AgentBackend = tab ? "rex" : "headless"
		const worktree = options.worktree ?? false
		const repo = worktree
			? await this.git(["rev-parse", "--show-toplevel"], ctx.cwd)
			: undefined
		const sessionDir = join(tmpdir(), "pi-subagent", randomUUID())
		mkdirSync(sessionDir, { recursive: true })

		const taken = new Set(this.agents.map((agent) => agent.name))
		const resolvedNames: string[] = []
		for (const spec of specs) {
			if (options.strictNames && spec.name) {
				validateName(spec.name)
				if (taken.has(spec.name))
					throw new Error(`an agent named "${spec.name}" already exists`)
				taken.add(spec.name)
				resolvedNames.push(spec.name)
			} else {
				const candidate = toAgentName(
					spec.name || spec.taskId || spec.agent || "agent",
					taken,
				)
				taken.add(candidate)
				resolvedNames.push(candidate)
			}
		}

		const roster: Address[] = resolvedNames.map((name) => ({
			name,
			id: randomUUID(),
		}))
		const lead = ctx.sessionManager.getSessionId()
		const started: ManagedAgent[] = []
		let team: Team | undefined =
			backend === "rex" && options.group
				? this.existingGroupTeam(options.group)
				: undefined
		const reusedLayer = team !== undefined

		for (const [index, spec] of specs.entries()) {
			const me = roster[index]
			if (!me) continue
			const profile = resolveProfile(spec.agent, ctx.cwd)
			if (spec.agent && !profile) {
				throw new Error(
					`Unknown agent profile "${spec.agent}". Use subagent_agents to list available profiles.`,
				)
			}
			const checkout = repo
				? await this.createWorktree(repo, me.name)
				: undefined
			const cwd = checkout?.dir ?? ctx.cwd
			const sessionFile =
				spec.context === "fork"
					? writeForkedSession(ctx.sessionManager, sessionDir, me.id, cwd)
					: undefined

			const peers =
				backend === "rex"
					? [
							...roster.filter((_, other) => other !== index),
							...this.agents
								.filter(
									(existing) =>
										existing.backend === "rex" &&
										!isFinal(existing.status) &&
										!roster.some((r) => r.id === existing.intercom),
								)
								.map((existing) => ({
									name: existing.name,
									id: existing.intercom,
								})),
						]
					: []

			const taskText =
				backend === "rex"
					? `${spec.task}\n\n${teamNote(me, lead, peers)}`
					: spec.task

			const command = [
				...piCommand(),
				...piArgs({
					name: me.name,
					task: taskText,
					sessionDir,
					sessionId: me.id,
					sessionFile,
					print: backend === "headless",
					approve: checkout !== undefined,
					model: spec.model ?? profile?.model,
					thinking: spec.thinking ?? profile?.thinking,
					tools: spec.tools ?? profile?.tools,
					appendSystemPrompt: profile?.systemPrompt,
				}),
			]

			if (backend === "rex" && tab) {
				const pane = team
					? await this.addTeamPane(tab.session_id, team, me.name, {
							command,
							cwd,
						})
					: await this.newTeamPane(tab, me.name, { command, cwd })
				if (!pane.block_id) throw new Error(`Rex made no pane for "${me.name}"`)
				const agent: ManagedAgent = {
					name: me.name,
					task: spec.task,
					backend: "rex",
					session_id: tab.session_id,
					layer_id: pane.layer_id,
					block_id: pane.block_id,
					sessionDir,
					sessionFile,
					intercom: me.id,
					worktree: checkout,
					profile: profile?.name,
					model: spec.model ?? profile?.model,
					shown: false,
					status: "starting",
					group: options.group,
					taskId: spec.taskId,
				}
				this.agents.push(agent)
				started.push(agent)
				if (!reusedLayer && index === 0) {
					await this.setLayerState(agent, "minimized")
				}
				team = {
					layer_id: pane.layer_id,
					anchor: pane.block_id,
					index: (team?.index ?? 0) + 1,
				}
			} else {
				const spawned = this.spawnHeadless(command, cwd)
				const agent: ManagedAgent = {
					name: me.name,
					task: spec.task,
					backend: "headless",
					child: spawned.child,
					sessionDir,
					sessionFile,
					intercom: me.id,
					worktree: checkout,
					profile: profile?.name,
					model: spec.model ?? profile?.model,
					shown: false,
					status: "running",
					group: options.group,
					taskId: spec.taskId,
				}
				this.agents.push(agent)
				started.push(agent)
				this.headlessKillers.set(me.id, spawned.kill)
				void spawned.done.then(async ({ code, stdout, stderr }) => {
					this.headlessKillers.delete(me.id)
					if (agent.status === "closed") return
					await this.loadResult(agent)
					if (!agent.result && stdout.trim()) agent.result = stdout.trim()
					agent.resultRead = true
					if (code === 0) {
						agent.status = "done"
					} else {
						agent.status = "failed"
						agent.detail = stderr.trim() || `exit code ${code}`
					}
					this.notifyFinalized(agent)
					this.onChange()
					this.notifyWaiters()
				})
			}
		}

		this.onChange()
		if (backend === "rex") this.startPolling()

		if (options.wait) {
			await this.waitUntilFinal(started, options.signal)
			return started
		}

		if (options.notifyOnComplete !== false) {
			this.whenFinal(started, () => {
				this.pendingResults.push(...started)
				if (ctx.isIdle()) this.flushResults("followUp")
			})
		}
		return started
	}

	async toggleByName(ctx: ExtensionContext, name: string): Promise<void> {
		const agent = this.agents.find((item) => item.name === name)
		if (!agent) {
			const known = this.agents.map((item) => item.name).join(", ")
			ctx.ui.notify(
				`No agent named "${name}"${known ? ` (have ${known})` : ""}`,
				"warning",
			)
			return
		}
		if (agent.backend !== "rex" || !agent.layer_id) {
			ctx.ui.notify(
				`Agent "${name}" is running in headless mode (no Rex pane to toggle).`,
				"info",
			)
			return
		}
		if (agent.busy) return
		const team = this.agents.filter(
			(item) => item.backend === "rex" && item.layer_id === agent.layer_id,
		)
		for (const item of team) item.busy = true
		try {
			const shown = team.some((item) => item.shown)
			await this.setLayerState(agent, shown ? "minimized" : "normal")
			for (const item of team) item.shown = !shown
		} catch (error) {
			ctx.ui.notify(
				`rex: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			)
		} finally {
			for (const item of team) item.busy = false
		}
		this.onChange()
		this.startPolling()
	}

	async closeAgents(names?: string[]): Promise<string[]> {
		const targets = this.agents.filter(
			(agent) => !names || names.includes(agent.name),
		)
		const lines: string[] = []
		for (const agent of targets) {
			if (agent.backend === "rex" && agent.session_id && agent.block_id) {
				await this.api(agent.session_id, "block.close", {
					block_id: agent.block_id,
				}).catch(() => undefined)
			} else if (agent.backend === "headless") {
				agent.status = "closed"
				const kill = this.headlessKillers.get(agent.intercom)
				kill?.()
				this.headlessKillers.delete(agent.intercom)
			}
			let note = ""
			if (agent.worktree) {
				const removed = await this.pi.exec(
					"git",
					["worktree", "remove", "--force", agent.worktree.dir],
					{ cwd: agent.worktree.repo, timeout: 20_000 },
				)
				if (removed.code !== 0)
					note = ` (worktree kept: ${removed.stderr.trim()})`
			}
			const index = this.agents.indexOf(agent)
			if (index >= 0) this.agents.splice(index, 1)
			lines.push(
				`${agent.name} closed${agent.worktree ? `, branch ${agent.worktree.branch} kept` : ""}${note}`,
			)
		}
		if (!this.agents.some((a) => this.needsPolling(a))) this.stopPolling()
		this.onChange()
		return lines
	}

	allFinal(): boolean {
		return (
			this.agents.length > 0 &&
			this.agents.every((agent) => isFinal(agent.status))
		)
	}

	/** The persisted slice of all Rex agents, for surviving a `/reload`. */
	toRecords(): AgentRecord[] {
		return this.agents
			.filter((agent) => agent.backend === "rex")
			.map((agent) => ({
				name: agent.name,
				task: agent.task,
				backend: agent.backend,
				session_id: agent.session_id,
				layer_id: agent.layer_id,
				block_id: agent.block_id,
				sessionDir: agent.sessionDir,
				sessionFile: agent.sessionFile,
				intercom: agent.intercom,
				worktree: agent.worktree,
				profile: agent.profile,
				model: agent.model,
				group: agent.group,
				taskId: agent.taskId,
				status: agent.status,
			}))
	}

	/** Re-attach agents restored from the session registry (Rex panes outlive a reload). */
	restoreRecords(records: ReadonlyArray<AgentRecord>): void {
		for (const record of records) {
			if (!record?.name || this.agents.some((a) => a.name === record.name))
				continue
			this.agents.push({
				name: record.name,
				task: record.task ?? "",
				backend: "rex",
				session_id: record.session_id,
				layer_id: record.layer_id,
				block_id: record.block_id,
				sessionDir: record.sessionDir,
				sessionFile: record.sessionFile,
				intercom: record.intercom,
				worktree: record.worktree,
				profile: record.profile,
				model: record.model,
				shown: false,
				status: record.status ?? "starting",
				group: record.group,
				taskId: record.taskId,
			})
		}
		if (this.agents.some((a) => this.needsPolling(a))) this.startPolling()
		this.onChange()
	}
}
