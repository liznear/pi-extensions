import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent"
import {
	type Component,
	matchesKey,
	Text,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui"
import { Type } from "typebox"
import { discoverProfiles } from "./profiles.ts"
import {
	AgentManager,
	type AgentRecord,
	type HeadlessSpawn,
	type LaunchSpec,
	type ManagedAgent,
} from "./runner.ts"
import {
	restoreTasks,
	snapshotType,
	type Task,
	TaskParams,
	validatePlan,
} from "./state.ts"
import { summarize, toAgentName } from "./team.ts"
import { type Hit, layoutUnified, rowAt, taskLines } from "./widget.ts"

interface Receipt {
	label: string
}

function result(label: string, text = label): AgentToolResult<Receipt> {
	return { content: [{ type: "text", text }], details: { label } }
}

function error(text: string): never {
	throw new Error(text)
}

function renderReceipt(
	value: AgentToolResult<Receipt>,
	options: { expanded: boolean },
	theme: Theme,
	context: { isError: boolean },
) {
	const text = value.content
		.flatMap((item) => (item.type === "text" ? [item.text] : []))
		.join("\n")
	if (options.expanded) return new Text(text, 0, 0)
	const label = (value.details?.label ?? text).replace(/\s+/g, " ").trim()
	return {
		invalidate() {},
		render: (width: number) => [
			truncateToWidth(
				theme.fg(context.isError ? "error" : "text", `  ${label}`),
				width,
			),
		],
	}
}

const renderOptions = {
	executionMode: "sequential",
	renderShell: "self",
	renderCall(_args: unknown, theme: Theme, context: { isPartial: boolean }) {
		return context.isPartial
			? new Text(theme.fg("dim", "  Mini tasks…"), 0, 0)
			: { invalidate() {}, render: () => [] }
	},
	renderResult: renderReceipt,
} as const

interface Rewind {
	anchor: string
	id: string
	summary: string
	next: string
}

/** Mouse events for clickable widget rows (typed structurally for older pi-tui declarations). */
type MouseClick = { type: string; x: number; y: number; width: number }
type ClickableComponent = Component & {
	handleMouse?(event: MouseClick): { handled: boolean } | undefined
}

const SubagentItemParams = Type.Object({
	name: Type.String({
		description:
			"Short kebab-case label, unique in the session. Names the list row and git branch.",
	}),
	task: Type.String({
		description:
			"Complete instructions for the agent: goal, files, constraints, what done looks like.",
	}),
	agent: Type.Optional(
		Type.String({
			description:
				"Optional agent profile name (e.g. scout, worker, reviewer, or a .pi/agents/*.md profile).",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional model override (e.g. provider/model-id).",
		}),
	),
	thinking: Type.Optional(
		Type.String({
			description:
				"Optional thinking level: off, minimal, low, medium, high, xhigh, max.",
		}),
	),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional tool allowlist overriding the profile's tools.",
		}),
	),
	context: Type.Optional(
		Type.Union([Type.Literal("fresh"), Type.Literal("fork")], {
			description:
				"Context mode: 'fresh' (default) starts clean; 'fork' inherits the current conversation.",
		}),
	),
})

const reportOf = (list: ReadonlyArray<ManagedAgent>) => ({
	content: [{ type: "text" as const, text: summarize(list) }],
	details: {
		agents: list.map(({ name, backend, status, detail }) => ({
			name,
			backend,
			status,
			detail,
		})),
	},
})

export function createMiniTaskExtension(options?: {
	spawnHeadless?: HeadlessSpawn
}) {
	return function miniTask(pi: ExtensionAPI) {
		let enabled = true
		let collapsed = false
		let tasks: Task[] = []
		let pendingRewind: Rewind | undefined
		let session: ExtensionContext | undefined
		let reminderSent = false
		let rerender = () => {}
		const REGISTRY_TYPE = "subagent-agents"

		const saveRegistry = () => {
			pi.appendEntry(REGISTRY_TYPE, manager.toRecords())
		}

		const manager = new AgentManager({
			pi,
			spawnHeadless: options?.spawnHeadless,
			onChange: () => {
				if (session) refresh(session)
				rerender()
			},
			onAgentFinal: (agent) => {
				if (!session || !agent.taskId) return
				const task = tasks.find(
					(item) => item.id === agent.taskId && item.status === "wip",
				)
				if (task) {
					update(session, task.id, {
						status: agent.status === "done" ? "completed" : "failed",
					})
				}
			},
		})

		function hasWidgetContent(): boolean {
			return (enabled && tasks.length > 0) || manager.agents.length > 0
		}

		function refresh(ctx: ExtensionContext) {
			if (!hasWidgetContent()) {
				rerender = () => {}
				ctx.ui.setWidget("mini-task", undefined)
				return
			}
			ctx.ui.setWidget(
				"mini-task",
				(tui: TUI, theme: Theme): ClickableComponent => {
					let cache: { width: number; lines: string[]; hits: Hit[] } | undefined
					const layoutFor = (width: number) => {
						if (cache?.width !== width) {
							cache = {
								width,
								...layoutUnified(
									enabled ? tasks : [],
									manager.agents,
									theme,
									width,
									false,
									collapsed,
								),
							}
						}
						return cache
					}
					rerender = () => {
						cache = undefined
						tui?.requestRender?.()
					}
					return {
						render: (width) => layoutFor(width).lines,
						invalidate: () => {
							cache = undefined
						},
						handleMouse(event: MouseClick) {
							if (
								!session ||
								(event.type !== "press" && event.type !== "click")
							)
								return undefined
							const hit = rowAt(layoutFor(event.width).hits, event.x, event.y)
							if (!hit) return undefined
							// Claim the press too, so pi routes the release and its click back here
							// instead of starting a text selection or a double-click word pick.
							if (event.type === "click") {
								if (hit.kind === "collapse") {
									collapsed = !collapsed
									cache = undefined
									tui?.requestRender?.()
								} else {
									void manager.toggleByName(session, hit.name)
								}
							}
							return { handled: true }
						},
					}
				},
			)
		}

		pi.events?.on?.("goal:widget-mounted", () => {
			if (session && hasWidgetContent()) refresh(session)
		})

		function save(ctx: ExtensionContext, next: Task[]) {
			pi.appendEntry(snapshotType, next)
			tasks = next
			refresh(ctx)
		}

		function update(ctx: ExtensionContext, id: string, changes: Partial<Task>) {
			save(
				ctx,
				tasks.map((task) => (task.id === id ? { ...task, ...changes } : task)),
			)
		}

		function currentLocal() {
			return tasks.findLast(
				(task) => task.status === "wip" && task.kind !== "subagent",
			)
		}

		pi.on("session_start", (_event, ctx) => {
			session = ctx
			// Re-attach to Rex panes started before a reload before rendering the widget.
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "custom" && entry.customType === REGISTRY_TYPE) {
					manager.restoreRecords((entry.data as AgentRecord[]) ?? [])
				}
			}
			tasks = restoreTasks(ctx)
			refresh(ctx)
		})
		pi.on("session_tree", (_event, ctx) => {
			tasks = restoreTasks(ctx)
			refresh(ctx)
		})
		pi.on("session_shutdown", () => {
			manager.stopPolling()
			session = undefined
			pendingRewind = undefined
		})
		// A tool turn already has a next model call. Let status consume results first.
		pi.on("turn_end", ({ toolResults }, ctx) => {
			if (toolResults.length && !ctx.signal?.aborted)
				manager.flushResults("steer")
		})
		pi.on("agent_settled", (event) => {
			const aborted = "aborted" in event && event.aborted === true
			manager.flushResults("followUp", !aborted)
		})
		pi.on("before_agent_start", async (event, ctx) => {
			// A reminder or subagent follow-up is a custom continuation, not a new user turn.
			if (!event.prompt) return
			reminderSent = false
			if (manager.allFinal()) {
				await manager.closeAgents()
				saveRegistry()
			}
			if (
				!pendingRewind &&
				tasks.length > 0 &&
				tasks.every(
					(task) => task.status === "completed" || task.status === "cancelled",
				)
			) {
				save(ctx, [])
			}
		})

		// SAFETY: Pi 1.8 supplies this boundary event and accepts entries plus a
		// continuation flag. The older SDK used for type checking omits the overload.
		const onBeforeSettle = pi.on as unknown as (
			name: "agent_before_settle",
			handler: (event: {
				outcome: string
				continue: boolean
				context: { canContinue: boolean }
				entries: unknown[]
			}) => unknown,
		) => void
		onBeforeSettle("agent_before_settle", (event) => {
			if (
				!enabled ||
				pendingRewind ||
				reminderSent ||
				event.outcome !== "completed" ||
				event.continue ||
				!event.context.canContinue
			)
				return
			const task = currentLocal()
			if (!task) return
			reminderSent = true
			const completion =
				task.kind === "travel"
					? "call mini_task_handoff (with an empty next_step if ready to finish)"
					: `call mini_task_done for ${task.id}`
			return {
				continue: true,
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: "mini-task-reminder",
						display: false,
						content: `Mini task ${task.id} is still in progress. If its work is complete, ${completion} before reporting. If it is blocked or waiting for the user, leave it open and report why.`,
					},
				],
			}
		})

		pi.registerCommand("mini-task", {
			description: "Show mini tasks, or turn tracking on/off",
			async handler(args, ctx) {
				const command = args.trim()
				if (command === "off" || command === "on") {
					enabled = command === "on"
					refresh(ctx)
					return
				}
				if (!ctx.hasUI) return
				await ctx.ui.custom<void>((_tui, theme, _kb, done) => ({
					invalidate() {},
					handleInput: (key: string) => {
						if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c")) done()
					},
					render: (width: number) => [
						...taskLines(tasks, theme, width, true),
						truncateToWidth(theme.fg("dim", "  Esc to close"), width),
					],
				}))
			},
		})

		pi.registerCommand("subagent-toggle", {
			description:
				"Show or hide the Rex floating pane of a subagent, the same as clicking its row",
			handler: async (args, ctx) =>
				manager.toggleByName(ctx, (args ?? "").trim()),
		})

		pi.registerCommand("subagent-close", {
			description:
				"Close a subagent pane/process and remove its worktree: /subagent-close <name>, or /subagent-close all",
			handler: async (args, ctx) => {
				const target = (args ?? "").trim()
				const lines = await manager.closeAgents(
					target && target !== "all" ? [target] : undefined,
				)
				saveRegistry()
				ctx.ui.notify(lines.join("\n") || "Nothing to close.", "info")
			},
		})

		pi.on("session_before_tree", (event) => {
			if (!pendingRewind || event.preparation.targetId !== pendingRewind.anchor)
				return
			return {
				summary: {
					summary: pendingRewind.summary,
					details: { miniTasks: tasks },
				},
			}
		})

		pi.registerCommand("mini-task-handoff", {
			description: "Apply a pending mini task context rewind",
			async handler(_args, ctx) {
				const rewind = pendingRewind
				if (!rewind) return
				await ctx.waitForIdle()
				if (pendingRewind !== rewind) return
				const blocker = rewindBlocker(ctx, rewind.anchor)
				if (blocker) {
					pendingRewind = undefined
					ctx.ui.notify(
						`${blocker} ${rewind.id} is still marked done.`,
						"warning",
					)
					return
				}
				let failure: string | undefined
				try {
					if (
						(await ctx.navigateTree(rewind.anchor, { summarize: true }))
							.cancelled
					)
						failure = "Context rewind cancelled."
				} catch (err) {
					failure = `Context rewind failed: ${err instanceof Error ? err.message : String(err)}`
				} finally {
					pendingRewind = undefined
				}
				if (failure)
					ctx.ui.notify(
						`${failure} ${rewind.id} is still marked done.`,
						"warning",
					)
				if (rewind.next) {
					pi.sendMessage(
						{
							customType: "mini-task-continuation",
							display: false,
							content: `${rewind.id} is complete. ${failure ?? ""}\nNext: ${rewind.next}`,
						},
						{ triggerTurn: true },
					)
				}
			},
		})

		pi.registerTool({
			name: "subagent",
			label: "Subagent",
			description:
				"Run one subagent (with `task`) or a parallel team (with `agents`). " +
				"Inside Rex, each agent runs as an interactive Pi in a clickable floating pane with intercom support; " +
				"outside Rex, agents run headlessly via `pi -p`. Returns at once by default and delivers unread results once all finish.",
			promptSnippet:
				"Start one subagent (`task`, optional `agent`/`model`/`context`/`worktree`) or a parallel team (`agents[{name, task, ...}]`); `wait: true` blocks for results",
			promptGuidelines: [
				"Use subagent for delegated research, review, or independent parallel work; follow the subagent skill.",
				"Pass `task` for a single agent (worktree defaults to false) or `agents` for a parallel team (worktree defaults to true).",
				"By default `wait` is false: tell the user the agent(s) are running and continue; pass `wait: true` only when the next step needs the result immediately.",
			],
			parameters: Type.Object({
				task: Type.Optional(
					Type.String({
						description:
							"Instructions for a single subagent. Provide either `task` or `agents`.",
					}),
				),
				name: Type.Optional(
					Type.String({
						description:
							"Optional short kebab-case name for a single subagent.",
					}),
				),
				agent: Type.Optional(
					Type.String({
						description:
							"Optional agent profile name (e.g. scout, worker, reviewer, or a .pi/agents/*.md profile).",
					}),
				),
				model: Type.Optional(
					Type.String({
						description: "Optional model override (e.g. provider/model-id).",
					}),
				),
				thinking: Type.Optional(
					Type.String({
						description:
							"Optional thinking level: off, minimal, low, medium, high, xhigh, max.",
					}),
				),
				tools: Type.Optional(
					Type.Array(Type.String(), {
						description:
							"Optional tool allowlist overriding the profile's tools.",
					}),
				),
				context: Type.Optional(
					Type.Union([Type.Literal("fresh"), Type.Literal("fork")], {
						description:
							"Context mode: 'fresh' (default) starts clean; 'fork' inherits this conversation.",
					}),
				),
				agents: Type.Optional(
					Type.Array(SubagentItemParams, {
						minItems: 1,
						description:
							"Parallel team of subagents. Provide either `agents` or `task`.",
					}),
				),
				worktree: Type.Optional(
					Type.Boolean({
						description:
							"Give each agent its own git worktree on branch subagent/<name>. Defaults to false for single `task`, true for `agents` team.",
					}),
				),
				wait: Type.Optional(
					Type.Boolean({
						description:
							"Wait for all agents to finish and return their answers (default false).",
					}),
				),
			}),
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				if (params.agents?.length && params.task) {
					return error("Provide either `task` or `agents`, not both.")
				}
				const isTeam = Boolean(params.agents?.length)
				const specs: LaunchSpec[] = params.agents?.length
					? params.agents
					: params.task?.trim()
						? [
								{
									name: params.name,
									task: params.task,
									agent: params.agent,
									model: params.model,
									thinking: params.thinking,
									tools: params.tools,
									context: params.context,
								},
							]
						: []
				if (specs.length === 0) {
					return error(
						"Provide `task` for a single subagent or `agents` for a team.",
					)
				}
				// Auto-register each launch as a lightweight subagent task so it joins the same
				// plan tree and the "N/N done" header, whether it runs inline or delegated.
				const takenIds = new Set(tasks.map((task) => task.id))
				const batchAsync = !(params.wait ?? false)
				const autoTasks: Task[] = []
				for (const spec of specs) {
					const id = toAgentName(
						spec.name || spec.taskId || spec.agent || "task",
						takenIds,
					)
					takenIds.add(id)
					spec.taskId = spec.taskId ?? id
					autoTasks.push({
						id,
						title: spec.name || id,
						kind: "subagent",
						description: spec.task,
						async: batchAsync,
						status: "wip",
						ephemeral: true,
					})
				}
				if (autoTasks.length && session) save(session, [...tasks, ...autoTasks])
				const started = await manager.launchBatch(ctx, specs, {
					worktree: params.worktree ?? isTeam,
					wait: params.wait ?? false,
					strictNames: isTeam || Boolean(params.name),
					signal,
				})
				saveRegistry()
				if (params.wait) return reportOf(started)
				const backend = started[0]?.backend ?? "headless"
				const summary = started
					.map((agent) =>
						agent.backend === "rex"
							? `${agent.name} (intercom ${agent.intercom})`
							: agent.name,
					)
					.join(", ")
				const where =
					backend === "rex"
						? "in a hidden Rex floating pane (click a row above the editor to show or hide)"
						: "headlessly in the background"
				return {
					content: [
						{
							type: "text",
							text: `Started ${summary} ${where}. Unread results will arrive once all finish. Call subagent_status to inspect progress sooner.`,
						},
					],
					details: reportOf(started).details,
				}
			},
		})

		pi.registerTool({
			name: "subagent_status",
			label: "Subagent status",
			description:
				"Status, and once finished the final answer, of every subagent started in this session.",
			parameters: Type.Object({}),
			async execute() {
				return {
					content: [
						{
							type: "text",
							text: manager.statusReport(),
						},
					],
					details: {},
				}
			},
		})

		pi.registerTool({
			name: "subagent_close",
			label: "Subagent close",
			description:
				"Close subagent panes / stop headless processes and remove their worktrees. Branches are kept. Without names, closes every subagent of this session.",
			parameters: Type.Object({
				names: Type.Optional(Type.Array(Type.String())),
			}),
			async execute(_toolCallId, params) {
				const lines = await manager.closeAgents(params.names)
				saveRegistry()
				return {
					content: [
						{ type: "text", text: lines.join("\n") || "Nothing to close." },
					],
					details: {},
				}
			},
		})

		pi.registerTool({
			name: "subagent_agents",
			label: "Subagent profiles",
			description:
				"List available subagent profiles (built-in, ~/.pi/agent/agents/*.md, and <cwd>/.pi/agents/*.md).",
			parameters: Type.Object({}),
			async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
				const profiles = discoverProfiles(ctx.cwd)
				const text = profiles
					.map((profile) => {
						const meta = [
							profile.source,
							profile.model ? `model=${profile.model}` : "",
							profile.tools ? `tools=${profile.tools.join(",")}` : "",
						]
							.filter(Boolean)
							.join(", ")
						return `- ${profile.name} (${meta})${profile.description ? `: ${profile.description}` : ""}`
					})
					.join("\n")
				return {
					content: [{ type: "text", text: text || "No profiles found." }],
					details: { profiles },
				}
			},
		})

		pi.registerTool({
			...renderOptions,
			name: "mini_task_plan",
			label: "Mini tasks · Plan",
			description:
				"Set the ordered mini-task plan. IDs are unique. Default kind is todo; use travel for context rewind, or subagent to delegate to a subagent (uses Rex floating panes inside Rex, or headless pi -p outside Rex).",
			promptSnippet: "Set an ordered mini-task plan for multi-step work",
			promptGuidelines: [
				"List tasks in execution order and declare dependencies. Preserve active IDs and parents when updating a plan.",
			],
			parameters: Type.Object({ tasks: Type.Array(TaskParams) }),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				if (!enabled)
					return error("Mini tasks are off. Use /mini-task on to enable them.")
				if (pendingRewind)
					return error(
						"Wait for the pending context rewind before changing the plan.",
					)
				const specs = params.tasks.map((spec) => {
					const previous = tasks.find(
						(task) => task.id === spec.id && task.title === spec.title,
					)
					return { ...spec, kind: spec.kind ?? previous?.kind ?? "todo" }
				})
				const invalid = validatePlan(specs, tasks)
				if (invalid) return error(invalid)
				save(
					ctx,
					specs.map((spec) => {
						const previous = tasks.find(
							(task) =>
								task.id === spec.id &&
								(task.status === "wip" || task.title === spec.title),
						)
						return {
							...spec,
							status: previous?.status ?? "pending",
							startEntryId: previous?.startEntryId,
							runId: previous?.runId,
						}
					}),
				)
				return result(
					`Plan · ${tasks.length} tasks`,
					taskLines(tasks, undefined, Infinity, true).join("\n"),
				)
			},
		})

		pi.registerTool({
			...renderOptions,
			name: "mini_task_start",
			label: "Mini tasks · Start",
			description:
				"Start the next planned mini task. Run this tool by itself before working. The earliest unfinished sibling goes first. A launched async subagent can overlap independent work.",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, params, signal, _onUpdate, ctx) {
				if (!enabled) return error("Mini tasks are off.")
				if (pendingRewind) return error("Wait for the pending context rewind.")
				const task = tasks.find((item) => item.id === params.id)
				if (!task) return error(`Unknown task ${params.id}. Plan it first.`)
				if (task.status !== "pending" && task.status !== "failed")
					return error(`Task ${task.id} is already ${task.status}.`)
				const parent = currentLocal()?.id
				if (task.parent_id !== parent)
					return error(
						parent
							? `Finish ${parent} or start one of its planned children.`
							: `Start parent ${task.parent_id} first.`,
					)
				const next = tasks.find(
					(item) =>
						item.parent_id === parent &&
						(item.status === "pending" || item.status === "failed"),
				)
				if (task !== next) return error(`Start ${next?.id} before ${task.id}.`)
				const blocked = (task.depends_on ?? []).find(
					(dep) =>
						!tasks.some(
							(item) => item.id === dep && item.status === "completed",
						),
				)
				if (blocked)
					return error(`${task.id} is blocked until ${blocked} completes.`)
				const leafBeforeStart = ctx.sessionManager.getLeafId()
				update(ctx, task.id, {
					status: "wip",
					startEntryId: leafBeforeStart ?? undefined,
					runId: undefined,
				})
				if (task.kind === "subagent") {
					try {
						if (!task.description?.trim())
							throw new Error("Missing subagent brief.")
						const isAsync = task.async ?? false
						const [agent] = await manager.launchBatch(
							ctx,
							[
								{
									name: task.id,
									task: task.description,
									agent: task.agent,
									model: task.model,
									thinking: task.thinking,
									context: task.context,
									taskId: task.id,
								},
							],
							{
								worktree: task.worktree ?? false,
								wait: !isAsync,
								group: "mini-task",
								signal,
							},
						)
						saveRegistry()
						if (!agent) throw new Error("Failed to launch subagent.")
						if (isAsync) {
							update(ctx, task.id, { runId: agent.intercom })
							const where =
								agent.backend === "rex"
									? `in Rex as ${agent.name} (intercom ${agent.intercom})`
									: `headlessly as ${agent.name}`
							return result(
								`● ${task.title} · async`,
								`${task.id} launched ${where}. Results will arrive when it finishes. Continue independent work or yield while waiting.`,
							)
						}
						if (agent.status !== "done") {
							throw new Error(
								agent.result ?? agent.detail ?? `Subagent ${agent.status}.`,
							)
						}
						update(ctx, task.id, { status: "completed" })
						return result(
							`✓ ${task.title} · subagent`,
							agent.result ?? "No output returned.",
						)
					} catch (err) {
						update(ctx, task.id, { status: "failed" })
						return error(
							`${task.id} failed: ${err instanceof Error ? err.message : String(err)}`,
						)
					}
				}
				const finish =
					task.kind === "travel" ? "mini_task_handoff" : "mini_task_done"
				return result(
					`● ${task.title}${task.kind === "travel" ? " · travel" : ""}`,
					`Started ${task.id}. Call ${finish} when the work is complete.`,
				)
			},
		})

		function canFinish(task: Task) {
			const openChild = tasks.find(
				(item) =>
					item.parent_id === task.id &&
					item.status !== "completed" &&
					item.status !== "cancelled",
			)
			return openChild
				? `Finish ${openChild.id} before closing ${task.id}.`
				: undefined
		}

		pi.registerTool({
			...renderOptions,
			name: "mini_task_done",
			label: "Mini tasks · Done",
			description:
				"Mark the current todo done and persist it without changing context. Call it immediately after finishing the work, including the last task, before the final reply.",
			promptSnippet:
				"Mark a finished todo complete before moving on or replying",
			parameters: Type.Object({
				id: Type.String(),
				summary: Type.Optional(Type.String()),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				if (!enabled || pendingRewind)
					return error("Mini tasks are off or rewinding.")
				const task = currentLocal()
				if (task?.id !== params.id || task.kind === "travel")
					return error(
						`${params.id} is not the current todo. Travel tasks use mini_task_handoff.`,
					)
				const blocked = canFinish(task)
				if (blocked) return error(blocked)
				update(ctx, task.id, { status: "completed" })
				return result(
					`✓ ${task.title}`,
					params.summary
						? `${task.id} complete. ${params.summary}`
						: `${task.id} complete.`,
				)
			},
		})

		pi.registerTool({
			...renderOptions,
			name: "mini_task_handoff",
			label: "Mini tasks · Handoff",
			description:
				"Complete the current travel task and inject a summary. Rewind to its start only when no later user message would be removed. An empty next_step leaves Pi idle after a rewind. For ordinary todos, use mini_task_done.",
			promptSnippet:
				"Complete a travel task and replace its working history with a summary",
			parameters: Type.Object({
				id: Type.Optional(Type.String()),
				summary: Type.String({ minLength: 1 }),
				files_changed: Type.Optional(Type.Array(Type.String())),
				decisions: Type.Optional(Type.Array(Type.String())),
				findings: Type.Optional(Type.String()),
				next_step: Type.Optional(Type.String()),
			}),
			async execute(_id, params, _signal, _onUpdate, ctx) {
				if (!enabled || pendingRewind)
					return error("Mini tasks are off or rewinding.")
				const task = currentLocal()
				if (!task || (params.id && task.id !== params.id))
					return error("No matching active mini task.")
				const blocked = canFinish(task)
				if (blocked) return error(blocked)
				const next = params.next_step?.trim() ?? ""
				const anchor =
					task.kind === "travel" ? rewindAnchor(ctx, task) : undefined
				update(ctx, task.id, { status: "completed" })
				if (task.kind !== "travel")
					return result(
						`✓ ${task.title}`,
						`${task.id} complete. ${params.summary}`,
					)
				const summary = [
					`Mini task ${task.id} (${task.title}) completed.`,
					params.summary,
					params.files_changed?.length
						? `Files: ${params.files_changed.join(", ")}`
						: "",
					params.decisions?.length
						? `Decisions: ${params.decisions.join("\n")}`
						: "",
					params.findings ? `Findings: ${params.findings}` : "",
				]
					.filter(Boolean)
					.join("\n")
				const blocker = rewindBlocker(ctx, anchor)
				if (!anchor || blocker)
					return result(`✓ ${task.title} · no rewind`, `${summary}\n${blocker}`)
				pendingRewind = { id: task.id, anchor, next, summary }
				const dispatch = {
					deliverAs: "followUp" as const,
					expandPromptTemplates: true,
				}
				pi.sendUserMessage("/mini-task-handoff", dispatch)
				return {
					...result(
						`↶ Rewinding context · ${task.title}`,
						pendingRewind.summary,
					),
					terminate: true,
				}
			},
		})

		pi.registerTool({
			...renderOptions,
			name: "mini_task_tree",
			label: "Mini tasks · Status",
			description: "Show the current ordered task plan, nesting, and statuses.",
			parameters: Type.Object({}),
			async execute() {
				const lines = taskLines(tasks, undefined, Infinity, true)
				return result(lines[0] ?? "Mini tasks  0/0 done", lines.join("\n"))
			},
		})
	}
}

export default createMiniTaskExtension()

function rewindBlocker(
	ctx: ExtensionContext,
	anchor: string | undefined,
): string | undefined {
	const branch = ctx.sessionManager.getBranch()
	const index = branch.findIndex((entry) => entry.id === anchor)
	if (index < 0)
		return "The saved start point is missing from the current branch."
	if (
		branch
			.slice(index + 1)
			.some(
				(entry) => entry.type === "message" && entry.message.role === "user",
			)
	) {
		return "Context rewind skipped to preserve newer user messages."
	}
}

function rewindAnchor(ctx: ExtensionContext, task: Task): string | undefined {
	const branch = ctx.sessionManager.getBranch()
	const start = branch.findIndex((entry) => entry.id === task.startEntryId)
	if (start < 0) return undefined
	let anchor: string | undefined
	for (const entry of branch.slice(start + 1)) {
		if (entry.type !== "message") continue
		if (entry.message.role !== "toolResult") break
		// Keep the complete batch of tool results from the assistant start call.
		anchor = entry.id
	}
	return anchor ?? task.startEntryId
}
