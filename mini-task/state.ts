import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { type Static, Type } from "typebox"

export const TaskParams = Type.Object({
	id: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]*$" }),
	title: Type.String({ minLength: 1 }),
	description: Type.Optional(Type.String()),
	depends_on: Type.Optional(Type.Array(Type.String())),
	parent_id: Type.Optional(
		Type.String({ description: "Explicit parent task for nested work." }),
	),
	kind: Type.Optional(
		Type.Union([
			Type.Literal("todo"),
			Type.Literal("travel"),
			Type.Literal("subagent"),
		]),
	),
	agent: Type.Optional(
		Type.String({
			description:
				"Optional agent profile name (e.g. scout, worker, reviewer, or a .pi/agents/*.md profile).",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional model override for a subagent task.",
		}),
	),
	thinking: Type.Optional(
		Type.String({
			description:
				"Optional thinking level for a subagent task (off, minimal, low, medium, high, xhigh, max).",
		}),
	),
	context: Type.Optional(
		Type.Union([Type.Literal("fresh"), Type.Literal("fork")], {
			description:
				"Context mode for a subagent task: 'fresh' (default) starts clean; 'fork' inherits this conversation.",
		}),
	),
	async: Type.Optional(
		Type.Boolean({
			description: "Run a subagent in the background. Defaults to false.",
		}),
	),
	worktree: Type.Optional(
		Type.Boolean({
			description: "Run a subagent in an isolated git worktree.",
		}),
	),
})

export type TaskSpec = Static<typeof TaskParams>
export type TaskStatus =
	| "pending"
	| "wip"
	| "completed"
	| "failed"
	| "cancelled"
export type Task = TaskSpec & {
	status: TaskStatus
	startEntryId?: string
	runId?: string
	/** Auto-registered entry (e.g. a standalone subagent launch); dropped by an explicit replan. */
	ephemeral?: boolean
}

export const snapshotType = "mini-task-state"

export function restoreTasks(ctx: ExtensionContext): Task[] {
	let tasks: Task[] = []
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "branch_summary") {
			const snapshot = (entry.details as { miniTasks?: Task[] } | undefined)
				?.miniTasks
			if (snapshot) tasks = snapshot
			continue
		}
		if (entry.type !== "custom") continue
		if (entry.customType === snapshotType) tasks = entry.data as Task[]
		// Older sessions persisted a plan followed by separate start/complete records.
		if (entry.customType === "mini-task-plan") {
			const plan = entry.data as { tasks?: Task[] } | undefined
			tasks = (plan?.tasks ?? []).map((task) => ({
				...task,
				status: task.status ?? "pending",
			}))
		}
		if (
			entry.customType === "mini-task-start" ||
			entry.customType === "mini-task-complete"
		) {
			const data = entry.data as
				| { id?: string; parentId?: string | null }
				| undefined
			tasks = tasks.map((task) =>
				task.id !== data?.id
					? task
					: entry.customType === "mini-task-start"
						? {
								...task,
								kind: task.kind ?? "travel",
								status: "wip",
								parent_id: data.parentId ?? undefined,
								startEntryId: entry.id,
							}
						: { ...task, status: "completed" },
			)
		}
	}
	// Legacy starts can reference a parent excluded by an old replacement plan.
	const ids = new Set(tasks.map((task) => task.id))
	return tasks.map((task) =>
		task.parent_id && !ids.has(task.parent_id)
			? { ...task, parent_id: undefined }
			: task,
	)
}

export function validatePlan(
	specs: TaskSpec[],
	previous: Task[],
): string | undefined {
	const byId = new Map(specs.map((task, index) => [task.id, { task, index }]))
	if (byId.size !== specs.length) return "Task IDs must be unique."
	const active = previous.filter(
		(task) => task.status === "wip" && !task.ephemeral,
	)
	for (const task of active) {
		const replacement = byId.get(task.id)?.task
		if (
			!replacement ||
			(replacement.kind ?? task.kind) !== task.kind ||
			replacement.parent_id !== task.parent_id
		) {
			return `Keep active task ${task.id} with its current kind and parent when replanning.`
		}
		if (task.kind !== "subagent") {
			const position = byId.get(task.id)?.index ?? 0
			const earlier = specs.slice(0, position).find((spec) => {
				if (spec.parent_id !== task.parent_id) return false
				const old = previous.find(
					(item) => item.id === spec.id && item.title === spec.title,
				)
				return (
					!old ||
					(old.status !== "completed" &&
						!(old.status === "wip" && old.kind === "subagent"))
				)
			})
			if (earlier)
				return `Keep active task ${task.id} before unfinished task ${earlier.id}.`
		}
	}
	const ancestors: string[] = []
	for (const [index, task] of specs.entries()) {
		while (ancestors.length && ancestors.at(-1) !== task.parent_id)
			ancestors.pop()
		if (task.parent_id && ancestors.at(-1) !== task.parent_id) {
			return `List ${task.id} within the contiguous group for parent ${task.parent_id}.`
		}
		ancestors.push(task.id)
		if (task.kind === "subagent" && !task.description?.trim()) {
			return `Subagent task ${task.id} requires a description with its brief.`
		}
		if (
			task.kind !== "subagent" &&
			(task.agent !== undefined ||
				task.model !== undefined ||
				task.thinking !== undefined ||
				task.context !== undefined ||
				task.async !== undefined ||
				task.worktree !== undefined)
		) {
			return `Task ${task.id} uses options reserved for the subagent kind.`
		}
		const parent = task.parent_id ? byId.get(task.parent_id) : undefined
		if (
			task.parent_id &&
			(!parent || parent.index >= index || parent.task.kind === "subagent")
		) {
			return `Parent of ${task.id} must be an earlier todo or travel task.`
		}
		for (const dependency of task.depends_on ?? []) {
			const required = byId.get(dependency)
			if (!required || required.index >= index)
				return `Dependency ${dependency} of ${task.id} must appear earlier in the plan.`
			for (
				let ancestor = parent?.task;
				ancestor;
				ancestor = ancestor.parent_id
					? byId.get(ancestor.parent_id)?.task
					: undefined
			) {
				if (ancestor.id === dependency)
					return `${task.id} cannot depend on completing its own parent ${dependency}.`
			}
		}
	}
}
