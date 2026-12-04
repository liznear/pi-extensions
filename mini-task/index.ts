import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	Theme,
} from "@earendil-works/pi-coding-agent"
import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import {
	restoreTasks,
	snapshotType,
	type Task,
	TaskParams,
	validatePlan,
} from "./state.ts"
import { launchSubagent, subagentOutput } from "./subagent.ts"

const status = {
	pending: ["○", "dim"],
	wip: ["●", "accent"],
	completed: ["✓", "success"],
	failed: ["!", "error"],
	cancelled: ["×", "muted"],
} as const

function taskLines(
	tasks: Task[],
	theme?: Theme,
	width = Infinity,
	showIds = false,
): string[] {
	const done = tasks.filter((task) => task.status === "completed").length
	const heading = `Mini tasks  ${done}/${tasks.length} done`
	const lines = [
		theme
			? `${theme.bold("Mini tasks")}  ${theme.fg("muted", `${done}/${tasks.length} done`)}`
			: heading,
	]
	function rows(parent?: string, depth = 0) {
		for (const task of tasks) {
			if (task.parent_id !== parent) continue
			const [glyph, color] = status[task.status]
			const title = `${showIds ? `${task.id}: ` : ""}${task.title.replace(/\s+/g, " ")}`
			const [kind, icon] = taskKind(task)
			const label = theme
				? theme.fg(task.status === "completed" ? "dim" : "text", title)
				: title
			lines.push(
				theme
					? `${"  ".repeat(depth + 1)}${theme.fg(color, glyph)} ${theme.fg("muted", icon)}  ${label}`
					: `${"  ".repeat(depth + 1)}${glyph} ${title} [${kind}]`,
			)
			rows(task.id, depth + 1)
		}
	}
	rows()
	return width === Infinity
		? lines
		: lines.map((line) => truncateToWidth(line, width))
}

function taskKind(task: Task): [label: string, icon: string] {
	if (task.kind === "travel") return ["Travel", "[<]"]
	if (task.kind === "subagent") {
		return task.async ? ["Async agent", "[>]"] : ["Subagent", "[+]"]
	}
	return ["Todo", "[=]"]
}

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

interface ChildCompletion {
	id?: string
	runId?: string
	success: boolean
}

export default function miniTask(pi: ExtensionAPI) {
	let enabled = true
	let tasks: Task[] = []
	let pendingRewind: Rewind | undefined
	let launchCompletions: Map<string, ChildCompletion> | undefined
	let session: ExtensionContext | undefined
	let reminderSent = false

	function refresh(ctx: ExtensionContext) {
		ctx.ui.setWidget(
			"mini-task",
			enabled && tasks.length
				? (_tui, theme) => ({
						invalidate() {},
						render: (width: number) => taskLines(tasks, theme, width),
					})
				: undefined,
		)
	}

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
		tasks = restoreTasks(ctx)
		refresh(ctx)
	})
	pi.on("session_tree", (_event, ctx) => {
		tasks = restoreTasks(ctx)
		refresh(ctx)
	})
	pi.on("session_shutdown", () => {
		session = undefined
		pendingRewind = undefined
	})
	pi.on("before_agent_start", (event) => {
		// A reminder is a custom continuation, so it must not reset its own guard.
		if (event.prompt) reminderSent = false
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

	function completeChild(ctx: ExtensionContext, event: ChildCompletion) {
		const runId = event.runId ?? event.id
		if (!runId) return
		const task = tasks.find(
			(item) => item.runId === runId && item.status === "wip",
		)
		if (task)
			update(ctx, task.id, { status: event.success ? "completed" : "failed" })
		else launchCompletions?.set(runId, event)
	}

	pi.events.on("subagent:async-complete", (payload) => {
		if (session) completeChild(session, payload as ChildCompletion)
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
					(await ctx.navigateTree(rewind.anchor, { summarize: true })).cancelled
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
		...renderOptions,
		name: "mini_task_plan",
		label: "Mini tasks · Plan",
		description:
			"Set the ordered mini-task plan. IDs are unique. Default kind is todo; use travel for context rewind, or subagent for an explicitly authorized fresh pi-subagents run.",
		promptSnippet: "Set an ordered mini-task plan for multi-step work",
		promptGuidelines: [
			"List tasks in execution order and declare dependencies. Preserve active IDs and parents when updating a plan. Use subagent tasks only when the operator authorized delegation.",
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
					!tasks.some((item) => item.id === dep && item.status === "completed"),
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
				launchCompletions = new Map()
				try {
					if (!task.agent || !task.description)
						throw new Error("Missing subagent profile or brief.")
					const child = await launchSubagent(
						pi,
						ctx,
						{
							agent: task.agent,
							task: task.description,
							async: task.async ?? false,
							worktree: task.worktree,
						},
						signal,
					)
					if (task.async) {
						const runId = child.details?.asyncId
						if (!runId)
							throw new Error(
								"pi-subagents did not return a background run ID.",
							)
						update(ctx, task.id, { runId })
						const earlyCompletion = launchCompletions.get(runId)
						if (earlyCompletion) completeChild(ctx, earlyCompletion)
						return result(
							`● ${task.title} · async`,
							`${task.id} launched as ${runId}. pi-subagents will deliver the result. Continue independent work or yield while waiting.`,
						)
					}
					const outcome = child.details?.results?.[0]
					if (
						outcome?.success === false ||
						outcome?.stopped ||
						(outcome?.exitCode ?? 0) !== 0
					)
						throw new Error(subagentOutput(child))
					update(ctx, task.id, { status: "completed" })
					return result(`✓ ${task.title} · subagent`, subagentOutput(child))
				} catch (err) {
					update(ctx, task.id, { status: "failed" })
					return error(
						`${task.id} failed: ${err instanceof Error ? err.message : String(err)}`,
					)
				} finally {
					launchCompletions = undefined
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
		promptSnippet: "Mark a finished todo complete before moving on or replying",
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
				...result(`↶ Rewinding context · ${task.title}`, pendingRewind.summary),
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
			return result(lines[0], lines.join("\n"))
		},
	})
}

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
