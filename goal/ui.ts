import type {
	ExtensionContext,
	Theme,
	ThemeColor,
} from "@earendil-works/pi-coding-agent"
import { Text, truncateToWidth } from "@earendil-works/pi-tui"
import {
	formatBudgetSummary,
	formatCost,
	formatDuration,
	formatTokens,
} from "./state.ts"
import {
	GOAL_STATUS_ID,
	GOAL_WIDGET_ID,
	type GoalMessageDetails,
	type GoalState,
	type GoalStatus,
	type MiniTaskProgress,
} from "./types.ts"

const STATUS_STYLE: Record<
	GoalStatus,
	{ icon: string; label: string; color: ThemeColor }
> = {
	active: { icon: "●", label: "Goal", color: "accent" },
	waiting: { icon: "○", label: "Goal waiting", color: "warning" },
	paused: { icon: "⏸", label: "Goal paused", color: "muted" },
	blocked: { icon: "!", label: "Goal blocked", color: "warning" },
	complete: { icon: "✓", label: "Goal complete", color: "success" },
	budget_reached: { icon: "×", label: "Goal limit", color: "error" },
}

export function formatFooterStatus(
	goal: GoalState,
	tasks?: MiniTaskProgress,
): string {
	const style = STATUS_STYLE[goal.status]
	const parts: string[] = [`Goal ${style.icon}`]
	if (tasks) {
		parts.push(`${tasks.completed}/${tasks.total} tasks`)
	}
	const summary = formatBudgetSummary(goal.usage, goal.budget)
	if (summary) {
		parts.push(summary)
	}
	return parts.join(" · ")
}

export function formatGoalWidgetLines(
	goal: GoalState,
	tasks: MiniTaskProgress | undefined,
	theme: Theme,
	width: number,
	options?: { verifying?: boolean; generatingDescription?: boolean },
): string[] {
	const style = STATUS_STYLE[goal.status]
	const statusIcon = options?.verifying
		? theme.fg("accent", "◎")
		: theme.fg(style.color, style.icon)
	const heading = `${theme.bold("Goal")} ${statusIcon}`

	const metaParts: string[] = []
	if (tasks) {
		metaParts.push(`${tasks.completed}/${tasks.total} tasks`)
	}
	const summary = formatBudgetSummary(goal.usage, goal.budget)
	if (summary) {
		metaParts.push(summary)
	}
	if (goal.verify) {
		metaParts.push("verify")
	}
	const meta =
		metaParts.length > 0 ? `  ${theme.fg("dim", metaParts.join(" · "))}` : ""
	const descText = goal.description
		? `  ${goal.description.replace(/\s+/g, " ").trim()}`
		: options?.generatingDescription
			? `  ${theme.fg("muted", "Generating goal…")}`
			: ""

	const line1 = truncateToWidth(`${heading}${descText}${meta}`, width)
	const lines = [line1]

	if (goal.reason && goal.status !== "active") {
		const reasonText = goal.reason.replace(/\s+/g, " ").trim()
		const hint =
			goal.status === "paused" ||
			goal.status === "blocked" ||
			goal.status === "waiting" ||
			goal.status === "budget_reached"
				? " (/goal resume)"
				: ""
		lines.push(
			truncateToWidth(`  ${theme.fg("muted", `${reasonText}${hint}`)}`, width),
		)
	} else if (goal.summary && goal.status === "complete") {
		lines.push(
			truncateToWidth(
				`  ${theme.fg("success", goal.summary.replace(/\s+/g, " ").trim())}`,
				width,
			),
		)
	}

	return lines
}

/**
 * Stateful widget controller so updating goal progress re-renders in place
 * without deleting & re-inserting the widget at the bottom of the widget stack.
 */
export class GoalUiController {
	private mounted = false
	private currentGoal: GoalState | null = null
	private currentTasks: MiniTaskProgress | undefined
	private verifying = false
	private generatingDescription = false
	private requestRender: (() => void) | null = null
	private readonly onWidgetMounted?: () => void

	constructor(options?: { onWidgetMounted?: () => void }) {
		this.onWidgetMounted = options?.onWidgetMounted
	}

	sync(
		ctx: ExtensionContext,
		goal: GoalState | null,
		tasks?: MiniTaskProgress,
		options?: { verifying?: boolean; generatingDescription?: boolean },
	): void {
		this.currentGoal = goal
		this.currentTasks = tasks
		this.verifying = options?.verifying ?? false
		this.generatingDescription = options?.generatingDescription ?? false

		if (!ctx.hasUI) return

		if (!goal) {
			ctx.ui.setStatus(GOAL_STATUS_ID, undefined)
			if (this.mounted) {
				ctx.ui.setWidget(GOAL_WIDGET_ID, undefined)
				this.mounted = false
				this.requestRender = null
			}
			return
		}

		if (goal.showWidget) {
			ctx.ui.setStatus(GOAL_STATUS_ID, undefined)
			if (!this.mounted) {
				this.mounted = true
				ctx.ui.setWidget(GOAL_WIDGET_ID, (tui, theme) => {
					this.requestRender = () => tui.requestRender()
					return {
						invalidate() {},
						render: (width: number) => {
							if (!this.currentGoal) return []
							return formatGoalWidgetLines(
								this.currentGoal,
								this.currentTasks,
								theme,
								width,
								{
									verifying: this.verifying,
									generatingDescription: this.generatingDescription,
								},
							)
						},
					}
				})
				this.onWidgetMounted?.()
			} else {
				this.requestRender?.()
			}
			return
		}

		if (this.mounted) {
			ctx.ui.setWidget(GOAL_WIDGET_ID, undefined)
			this.mounted = false
			this.requestRender = null
		}
		const footerText = this.verifying
			? "Goal ◎"
			: formatFooterStatus(goal, tasks)
		ctx.ui.setStatus(GOAL_STATUS_ID, footerText)
	}

	reset(): void {
		this.mounted = false
		this.verifying = false
		this.generatingDescription = false
		this.requestRender = null
	}
}

export function syncGoalUi(
	ctx: ExtensionContext,
	goal: GoalState | null,
	tasks?: MiniTaskProgress,
): void {
	if (!ctx.hasUI) return
	if (!goal) {
		ctx.ui.setStatus(GOAL_STATUS_ID, undefined)
		ctx.ui.setWidget(GOAL_WIDGET_ID, undefined)
		return
	}

	if (goal.showWidget) {
		ctx.ui.setStatus(GOAL_STATUS_ID, undefined)
		ctx.ui.setWidget(GOAL_WIDGET_ID, (_tui, theme) => ({
			invalidate() {},
			render(width: number) {
				return formatGoalWidgetLines(goal, tasks, theme, width)
			},
		}))
		return
	}

	ctx.ui.setWidget(GOAL_WIDGET_ID, undefined)
	ctx.ui.setStatus(GOAL_STATUS_ID, formatFooterStatus(goal, tasks))
}

export function formatGoalStatusReport(
	goal: GoalState | null,
	tasks?: MiniTaskProgress,
): string {
	if (!goal) {
		return [
			"No active goal.",
			"Start one with `/goal <objective>` or draft one with `/goal draft <idea>`.",
		].join("\n")
	}

	const style = STATUS_STYLE[goal.status]
	const lines: string[] = [
		`${style.icon} ${style.label} [${goal.id}]${goal.description ? ` — ${goal.description}` : ""}`,
		`Objective: ${goal.objective}`,
		`Status: ${goal.status}${goal.reason ? ` (${goal.reason})` : ""}`,
		`Verification: ${goal.verify ? "independent read-only review enabled" : "self-verified (enable with /goal verify on)"}`,
		`Usage: ${goal.usage.turns} turns · ${formatTokens(goal.usage.totalTokens)} tokens (in ${formatTokens(goal.usage.inputTokens)} / out ${formatTokens(goal.usage.outputTokens)}) · ${formatCost(goal.usage.costUsd)} · ${formatDuration(goal.usage.activeMs)}`,
	]

	const budgetParts: string[] = []
	if (goal.budget.maxTurns) budgetParts.push(`${goal.budget.maxTurns} turns`)
	if (goal.budget.maxTokens) {
		budgetParts.push(`${formatTokens(goal.budget.maxTokens)} tokens`)
	}
	if (goal.budget.maxCostUsd) {
		budgetParts.push(formatCost(goal.budget.maxCostUsd))
	}
	lines.push(
		`Budget: ${budgetParts.length > 0 ? budgetParts.join(", ") : "unlimited"}`,
	)

	if (tasks) {
		lines.push(
			`Mini tasks: ${tasks.completed}/${tasks.total} done` +
				(tasks.wip > 0 ? `, ${tasks.wip} active` : "") +
				(tasks.failed > 0 ? `, ${tasks.failed} failed` : "") +
				(tasks.currentTitle ? ` (current: ${tasks.currentTitle})` : ""),
		)
	}

	if (goal.summary) {
		lines.push(`Summary: ${goal.summary}`)
	}
	if (goal.lastVerification) {
		lines.push(
			`Last review: ${goal.lastVerification.passed ? "PASS" : "FAIL"} — ${goal.lastVerification.summary}`,
		)
	}

	return lines.join("\n")
}

export function renderGoalCustomMessage(
	message: { content: unknown; details?: GoalMessageDetails },
	options: { expanded: boolean },
	theme: Theme,
) {
	const rawText =
		typeof message.content === "string"
			? message.content
			: Array.isArray(message.content)
				? message.content
						.map((item) =>
							typeof item === "object" && item && "text" in item
								? String((item as { text?: unknown }).text ?? "")
								: "",
						)
						.join("\n")
				: ""

	if (options.expanded) {
		return new Text(rawText, 0, 0)
	}

	const d = message.details
	let color: ThemeColor = "accent"
	let headline = "Goal update"
	if (d) {
		switch (d.kind) {
			case "started":
				color = "accent"
				headline = `● Goal started: ${d.objective}`
				break
			case "continuing":
				color = "accent"
				headline = `● Goal continuing${d.turn ? ` (turn ${d.turn})` : ""}`
				break
			case "resumed":
				color = "accent"
				headline = `● Goal resumed: ${d.objective}`
				break
			case "draft":
				color = "accent"
				headline = `○ Drafting goal: ${d.objective}`
				break
			case "revised":
				color = "accent"
				headline = `● Goal revised: ${d.objective}`
				break
			case "paused":
				color = "muted"
				headline = `⏸ Goal paused${d.reason ? `: ${d.reason}` : ""}`
				break
			case "blocked":
				color = "warning"
				headline = `! Goal blocked${d.reason ? `: ${d.reason}` : ""}`
				break
			case "waiting":
				color = "warning"
				headline = `○ Goal waiting${d.reason ? `: ${d.reason}` : ""}`
				break
			case "complete":
				color = "success"
				headline = `✓ Goal complete${d.reason ? `: ${d.reason}` : ""}`
				break
			case "budget_reached":
				color = "error"
				headline = `! Goal limit reached${d.reason ? `: ${d.reason}` : ""}`
				break
			case "verification_failed":
				color = "warning"
				headline = `! Independent review rejected completion${d.reason ? `: ${d.reason}` : ""}`
				break
		}
	}

	const compact = headline.replace(/\s+/g, " ").trim()
	const budgetText =
		d?.usage && d?.budget ? formatBudgetSummary(d.usage, d.budget) : ""
	const suffix = budgetText ? `  ${theme.fg("dim", budgetText)}` : ""

	return {
		invalidate() {},
		render(width: number) {
			return [truncateToWidth(`${theme.fg(color, compact)}${suffix}`, width)]
		},
	}
}
