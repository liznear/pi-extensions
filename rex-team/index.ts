/**
 * Rex Team Extension
 *
 * `rex_team` starts one interactive Pi per agent. The agents of one call share a floating pane of the Rex
 * tab that holds this Pi, stacked one above another, and by default each works in its own git worktree.
 * A list above the editor shows every agent with the status Pi reports to Rex; click a row to show or
 * hide the pane. The tool returns at once, and the results arrive as a follow-up message once the whole
 * team has finished. See skills/rex-team/SKILL.md for how to use it.
 */

import { randomUUID } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type {
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent"
import type { Component, TUI } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import {
	type Address,
	type AgentStatus,
	branchName,
	type Hit,
	isFinal,
	lastAssistantText,
	layoutRows,
	nextStatus,
	piArgs,
	piCommand,
	reportedState,
	rowAt,
	summarize,
	teamNote,
	validateName,
	worktreeDir,
} from "./team"

const SHELL_FLAVOR = "com.superlogical.terminal.shell"
// The CLI inside Rex.app, used when `rex` is not on PATH.
const REX_FALLBACK =
	"/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
// shortcut: every team's pane takes the same spot (the right side of the tab), so two shown teams overlap, upgrade when two teams must be seen at once.
const SPOT = [0.55, 0, 0.45, 1]
const POLL_MS = 1000

type Agent = {
	name: string
	task: string
	/** The Rex session, the floating layer shared with the agent's team, and its own pane. */
	session_id: string
	layer_id: string
	block_id: string
	/** Where the agent's Pi writes its session. */
	sessionDir: string
	/** The agent's Pi session ID, which is also its intercom address. */
	intercom: string
	worktree?: { dir: string; branch: string; repo: string }
	shown: boolean
	status: AgentStatus
	detail?: string
	result?: string
	resultRead?: boolean
	busy?: boolean
}

/** Where the next agent's pane goes in its team's layer. */
type Team = { layer_id: string; anchor: string; index: number }

type Tab = { session_id: string; window_id: string }

type PaneOptions = { command: string[]; cwd: string }

/** The mouse events this list acts on, typed structurally: this repo's type packages predate pi-tui's mouse events. */
type MouseClick = { type: string; x: number; y: number; width: number }
type ClickableComponent = Component & {
	handleMouse?(event: MouseClick): { handled: boolean } | undefined
}

// shortcut: agents live in memory only, so `/reload` forgets them while Rex keeps the panes, upgrade when agents must outlive a reload.
const agents: Agent[] = []
const waiters = new Set<() => void>()
let pi: ExtensionAPI
let ui: ExtensionContext | undefined
let rexBin: string | undefined
let pollTimer: ReturnType<typeof setInterval> | undefined
let polling = false
let rerender = () => {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function rex(args: string[]): Promise<string> {
	if (!rexBin) {
		rexBin = "rex"
		try {
			if ((await pi.exec("rex", ["whoami"], { timeout: 5000 })).code !== 0)
				rexBin = REX_FALLBACK
		} catch {
			rexBin = REX_FALLBACK
		}
	}
	const result = await pi.exec(rexBin, args, { timeout: 10_000 })
	if (result.code !== 0)
		throw new Error(result.stderr.trim() || `rex ${args[0]} failed`)
	return result.stdout
}

async function api<T>(
	sessionId: string,
	method: string,
	args: Record<string, unknown>,
): Promise<T> {
	return JSON.parse(
		await rex(["api", "call", "-s", sessionId, method, JSON.stringify(args)]),
	) as T
}

/** The Rex session and tab (window) that holds this Pi's pane. */
async function locate(): Promise<Tab> {
	const me = JSON.parse(await rex(["whoami", "--json"])) as {
		session_id: string
		window_id?: string
	}
	if (!me.window_id) throw new Error("pi is not running inside a Rex tab")
	return { session_id: me.session_id, window_id: me.window_id }
}

async function setLayerState(
	agent: Agent,
	state: "normal" | "minimized",
): Promise<void> {
	await api(agent.session_id, "session.set_layer_state", {
		layer_id: agent.layer_id,
		state,
	})
}

async function git(args: string[], cwd: string): Promise<string> {
	const result = await pi.exec("git", args, { cwd, timeout: 20_000 })
	if (result.code !== 0)
		throw new Error(`git ${args.join(" ")}: ${result.stderr.trim()}`)
	return result.stdout.trim()
}

/** A checkout of HEAD on a new branch, for one agent. */
async function createWorktree(
	repo: string,
	name: string,
): Promise<NonNullable<Agent["worktree"]>> {
	const branch = branchName(name)
	const dir = worktreeDir(repo, name)
	const taken = await pi.exec(
		"git",
		["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
		{ cwd: repo },
	)
	if (taken.code === 0)
		throw new Error(
			`branch ${branch} already exists: close the agent that made it, or choose another name`,
		)
	mkdirSync(dirname(dir), { recursive: true })
	await git(["worktree", "add", "-b", branch, dir], repo)
	return { dir, branch, repo }
}

const paneBlock = (name: string, options: PaneOptions) => ({
	flavor: SHELL_FLAVOR,
	label: name,
	options,
})

/** A new floating layer at the team's spot, holding the first agent. */
async function newTeamPane(tab: Tab, name: string, options: PaneOptions) {
	const made = await api<{ layer_id: string; block_ids: string[] }>(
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

/** The next agent of a team, stacked under the one before it. */
async function addTeamPane(
	sessionId: string,
	team: Team,
	name: string,
	options: PaneOptions,
) {
	const made = await api<{ block_ids: string[] }>(
		sessionId,
		"session.new_split",
		{
			anchor_id: team.anchor,
			direction: "vertical",
			side: "after",
			// Keeps the panes as high as each other: pane k takes 1/k of the anchor's space.
			ratio: team.index / (team.index + 1),
			focus: false,
			layout: { block: paneBlock(name, options) },
		},
	)
	return { layer_id: team.layer_id, block_id: made.block_ids[0] }
}

/** Start an agent's Pi: in a new hidden pane, or in its team's pane. */
/** What an agent is told when it starts: its task, then the roster note. */
type AgentSpec = { name: string; task: string; note: string }

type Placement = {
	cwd: string
	worktree: Agent["worktree"]
	sessionDir: string
	team?: Team
}

/** Start an agent's Pi: in a new hidden pane, or in its team's pane. */
async function startAgent(
	tab: Tab,
	spec: AgentSpec,
	intercom: string,
	place: Placement,
): Promise<Agent> {
	const { name } = spec
	validateName(name)
	if (agents.some((agent) => agent.name === name))
		throw new Error(`an agent named "${name}" already exists`)
	const options: PaneOptions = {
		command: [
			...piCommand(),
			...piArgs({
				name,
				task: `${spec.task}\n\n${spec.note}`,
				sessionDir: place.sessionDir,
				sessionId: intercom,
				approve: place.worktree !== undefined,
			}),
		],
		cwd: place.cwd,
	}
	const pane = place.team
		? await addTeamPane(tab.session_id, place.team, name, options)
		: await newTeamPane(tab, name, options)
	if (!pane.block_id) throw new Error(`Rex made no pane for "${name}"`)
	const agent: Agent = {
		name,
		task: spec.task,
		session_id: tab.session_id,
		layer_id: pane.layer_id,
		block_id: pane.block_id,
		sessionDir: place.sessionDir,
		intercom,
		worktree: place.worktree,
		shown: false,
		status: "starting",
	}
	agents.push(agent)
	return agent
}

/** Read the agent's final answer from its session file. */
async function loadResult(agent: Agent): Promise<void> {
	let file: string | undefined
	try {
		file = readdirSync(agent.sessionDir).find((name) =>
			name.endsWith(`_${agent.intercom}.jsonl`),
		)
	} catch {
		return
	}
	if (!file) return
	agent.result = lastAssistantText(
		readFileSync(join(agent.sessionDir, file), "utf8"),
	)
}

/** What Pi last reported to Rex for the agent's pane; `closed` when the pane is gone. */
async function paneState(
	agent: Agent,
): Promise<{ state?: string; msg?: string }> {
	try {
		return reportedState(
			await rex([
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

/** A pane is polled while its agent is unfinished, or while it is shown. */
function needsPolling(agent: Agent): boolean {
	return !isFinal(agent.status) || agent.shown
}

function startPolling(): void {
	if (pollTimer || !agents.some(needsPolling)) return
	pollTimer = setInterval(() => void poll(), POLL_MS)
	pollTimer.unref?.()
}

async function poll(): Promise<void> {
	if (polling) return
	polling = true
	let changed = false
	try {
		for (const agent of agents) {
			if (!needsPolling(agent)) continue
			const before = `${agent.status}\n${agent.detail ?? ""}`
			const { state, msg } = await paneState(agent)
			const next = nextStatus(agent.status, state, msg)
			if (next.status) agent.status = next.status
			agent.detail = next.detail
			if (agent.status === "done" && !agent.resultRead) {
				// The session file can lag the report by a moment.
				for (
					let attempt = 0;
					attempt < 3 && agent.result === undefined;
					attempt++
				) {
					await loadResult(agent)
					if (agent.result === undefined) await sleep(300)
				}
				agent.resultRead = true
			}
			if (`${agent.status}\n${agent.detail ?? ""}` !== before) changed = true
		}
	} finally {
		polling = false
	}
	if (!agents.some(needsPolling)) {
		clearInterval(pollTimer)
		pollTimer = undefined
	}
	if (changed) rerender()
	for (const notify of [...waiters]) notify()
}

/** Runs `then` once every agent of the list has finished. */
function whenFinal(list: ReadonlyArray<Agent>, then: () => void): void {
	if (list.every((agent) => isFinal(agent.status))) {
		then()
		return
	}
	const check = () => {
		if (!list.every((agent) => isFinal(agent.status))) return
		waiters.delete(check)
		then()
	}
	waiters.add(check)
}

/** Resolves once every agent of the list has finished, or when the tool call is aborted. */
function waitUntilFinal(
	list: ReadonlyArray<Agent>,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise((resolve) => {
		whenFinal(list, resolve)
		signal?.addEventListener("abort", () => resolve(), { once: true })
	})
}

/** Show or hide the pane the agent's team shares. */
async function toggleTeam(agent: Agent): Promise<void> {
	if (agent.busy) return
	const team = agents.filter((item) => item.layer_id === agent.layer_id)
	for (const item of team) item.busy = true
	try {
		const shown = team.some((item) => item.shown)
		await setLayerState(agent, shown ? "minimized" : "normal")
		for (const item of team) item.shown = !shown
	} finally {
		for (const item of team) item.busy = false
	}
}

/** Close an agent's pane and remove its worktree. Branches are kept. Returns one line per agent. */
async function closeAgents(names?: string[]): Promise<string[]> {
	const targets = agents.filter((agent) => !names || names.includes(agent.name))
	const lines: string[] = []
	for (const agent of targets) {
		await api(agent.session_id, "block.close", {
			block_id: agent.block_id,
		}).catch(() => undefined)
		let note = ""
		if (agent.worktree) {
			const removed = await pi.exec(
				"git",
				["worktree", "remove", "--force", agent.worktree.dir],
				{ cwd: agent.worktree.repo, timeout: 20_000 },
			)
			if (removed.code !== 0)
				note = ` (worktree kept: ${removed.stderr.trim()})`
		}
		agents.splice(agents.indexOf(agent), 1)
		lines.push(
			`${agent.name} closed${agent.worktree ? `, branch ${agent.worktree.branch} kept` : ""}${note}`,
		)
	}
	return lines
}

const reportOf = (list: ReadonlyArray<Agent>) => ({
	content: [{ type: "text" as const, text: summarize(list) }],
	details: {
		agents: list.map(({ name, status, detail }) => ({ name, status, detail })),
	},
})

export default function (extension: ExtensionAPI) {
	pi = extension

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return
		ui = ctx
		ctx.ui.setWidget(
			"rex-team",
			(tui: TUI, theme: Theme): ClickableComponent => {
				let cache: { width: number; lines: string[]; hits: Hit[] } | undefined
				// The list for a width, rebuilt after invalidate() or when agents change.
				const layoutFor = (width: number) => {
					if (cache?.width !== width) {
						cache = {
							width,
							...layoutRows(
								agents,
								(color, text) => theme.fg(color, text),
								width,
							),
						}
					}
					return cache
				}
				rerender = () => {
					cache = undefined
					tui.requestRender()
				}
				return {
					render: (width) => layoutFor(width).lines,
					invalidate: () => {
						cache = undefined
					},
					handleMouse(event: MouseClick) {
						if (!ui || (event.type !== "press" && event.type !== "click"))
							return undefined
						const hit = rowAt(layoutFor(event.width).hits, event.x, event.y)
						if (!hit) return undefined
						// Claiming the press keeps pi's text selection away: a quick second click would
						// otherwise start a double-click word selection and never reach this handler.
						if (event.type === "click") void toggleByName(ui, hit.name)
						return { handled: true }
					},
				}
			},
		)
	})

	async function toggleByName(
		ctx: ExtensionContext,
		name: string,
	): Promise<void> {
		const agent = agents.find((item) => item.name === name)
		if (!agent) {
			const known = agents.map((item) => item.name).join(", ")
			ctx.ui.notify(
				`No agent named "${name}"${known ? ` (have ${known})` : ""}`,
				"warning",
			)
			return
		}
		try {
			await toggleTeam(agent)
		} catch (error) {
			ctx.ui.notify(
				`rex: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			)
		}
		rerender()
		startPolling()
	}

	pi.registerTool({
		name: "rex_team",
		label: "Rex team",
		description:
			"Start a team of agents: each is an interactive Pi in its own worktree, all shown in one floating pane of the current Rex tab. " +
			"The tool returns at once; a list above the editor shows each agent's status, and the results arrive as a follow-up message once the whole team has finished.",
		promptSnippet:
			"Start agents in a Rex pane and get their answers later: agents[{name, task}], worktree (default true), wait (default false)",
		promptGuidelines: [
			"Use rex_team when a goal splits into independent tasks that can run at the same time; follow the rex-team skill.",
			"After rex_team returns, tell the user the team is running and go on; use rex_team_status to check it, and wait: true only when the next step needs the results at once.",
			"Each agent is a separate Pi session, and the rex_team result gives its intercom session ID: use intercom send to give a running agent more instructions; intercom ask blocks you until it answers.",
		],
		parameters: Type.Object({
			agents: Type.Array(
				Type.Object({
					name: Type.String({
						description:
							"Short kebab-case label, unique in the session. Names the list row and the git branch.",
					}),
					task: Type.String({
						description:
							"Complete instructions for an agent that cannot see this conversation: goal, files, constraints, what done looks like.",
					}),
				}),
				{ minItems: 1 },
			),
			worktree: Type.Optional(
				Type.Boolean({
					description:
						"Give each agent its own git worktree from HEAD on branch rex-team/<name> (default true). " +
						"Set false only when agents only read, must share your directory, or the directory is not in a git repository.",
				}),
			),
			wait: Type.Optional(
				Type.Boolean({
					description:
						"Wait for every agent to finish and return their final answers (default false). " +
						"The results otherwise arrive as a follow-up message once the whole team has finished.",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const tab = await locate()
			const worktree = params.worktree ?? true
			const repo = worktree
				? await git(["rev-parse", "--show-toplevel"], ctx.cwd)
				: undefined
			const sessionDir = join(tmpdir(), "rex-team", randomUUID())
			mkdirSync(sessionDir, { recursive: true })
			for (const spec of params.agents) validateName(spec.name)
			// Addresses first, so that every agent can be told the whole roster before anyone starts.
			const roster: Address[] = params.agents.map((spec) => ({
				name: spec.name,
				id: randomUUID(),
			}))
			const lead = ctx.sessionManager.getSessionId()
			const started: Agent[] = []
			let team: Team | undefined
			for (const [index, spec] of params.agents.entries()) {
				const me = roster[index]
				if (!me) continue
				const checkout = repo
					? await createWorktree(repo, spec.name)
					: undefined
				const agent = await startAgent(
					tab,
					{
						name: spec.name,
						task: spec.task,
						note: teamNote(
							me,
							lead,
							roster.filter((_, other) => other !== index),
						),
					},
					me.id,
					{
						cwd: checkout?.dir ?? ctx.cwd,
						worktree: checkout,
						sessionDir,
						team,
					},
				)
				team = {
					layer_id: agent.layer_id,
					anchor: agent.block_id,
					index: index + 1,
				}
				started.push(agent)
				// The team's pane opens hidden.
				if (index === 0) await setLayerState(agent, "minimized")
			}
			rerender()
			startPolling()
			if (params.wait) {
				await waitUntilFinal(started, signal)
				return reportOf(started)
			}
			whenFinal(started, () => {
				// Wakes an idle agent; a busy one gets the message after its current run. Older type packages
				// type sendMessage as void, so wrap it instead of calling .catch directly.
				const sent = pi.sendMessage(
					{
						customType: "rex-team",
						content: `All agents of the Rex team have finished. Results:\n\n${summarize(started)}`,
						display: true,
						details: {
							agents: started.map(({ name, status }) => ({ name, status })),
						},
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				)
				void Promise.resolve(sent).catch(() => undefined)
			})
			return {
				content: [
					{
						type: "text",
						text: `Started ${started.map((agent) => `${agent.name} (intercom ${agent.intercom})`).join(", ")} in a hidden pane of this tab. The list above the editor shows their status; click a row to show or hide the pane. Their results arrive as a follow-up message once all of them have finished. Call rex_team_status to read their status and results sooner.`,
					},
				],
				details: reportOf(started).details,
			}
		},
	})

	pi.registerTool({
		name: "rex_team_status",
		label: "Rex team status",
		description:
			"Status, and once finished the final answer, of every agent this session started with rex_team.",
		parameters: Type.Object({}),

		async execute(_toolCallId, _params) {
			return {
				content: [
					{
						type: "text",
						text: agents.length ? summarize(agents) : "No agents.",
					},
				],
				details: {},
			}
		},
	})

	pi.registerTool({
		name: "rex_team_close",
		label: "Rex team close",
		description:
			"Close the panes of agents and remove their worktrees. Branches are kept. " +
			"Without names, closes every agent of this session.",
		parameters: Type.Object({
			names: Type.Optional(Type.Array(Type.String())),
		}),

		async execute(_toolCallId, params) {
			const lines = await closeAgents(params.names)
			rerender()
			return {
				content: [
					{ type: "text", text: lines.join("\n") || "Nothing to close." },
				],
				details: {},
			}
		},
	})

	pi.registerCommand("rex-toggle", {
		description:
			"Show or hide the pane of an agent's team, the same as clicking its row",
		handler: async (args, ctx) => toggleByName(ctx, (args ?? "").trim()),
	})

	pi.registerCommand("rex-close", {
		description:
			"Close an agent's pane and remove its worktree: /rex-close <name>, or /rex-close all",
		handler: async (args, ctx) => {
			const target = (args ?? "").trim()
			const lines = await closeAgents(
				target && target !== "all" ? [target] : undefined,
			)
			rerender()
			ctx.ui.notify(lines.join("\n") || "Nothing to close.", "info")
		},
	})
}
