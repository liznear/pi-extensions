import { formatBudgetSummary } from "./state.ts"
import type { GoalState, MiniTaskProgress } from "./types.ts"

export function buildContinuationPrompt(params: {
	goal: GoalState
	phase: "started" | "continuing" | "resumed"
	note?: string
	tasks?: MiniTaskProgress
	hasMiniTaskTool: boolean
}): string {
	const { goal, phase, note, tasks, hasMiniTaskTool } = params
	const lines: string[] = []

	if (phase === "started") {
		lines.push("[Goal Started]")
	} else if (phase === "resumed") {
		lines.push("[Goal Resumed]")
	} else {
		lines.push(`[Goal Continuing — turn ${goal.usage.turns + 1}]`)
	}

	lines.push(`Objective: ${goal.objective}`)
	const progress = formatBudgetSummary(goal.usage, goal.budget)
	if (progress) {
		lines.push(`Progress: ${progress}`)
	}

	if (tasks) {
		const taskLine = [
			`Mini tasks: ${tasks.completed}/${tasks.total} done`,
			tasks.wip > 0 ? `${tasks.wip} active` : null,
			tasks.failed > 0 ? `${tasks.failed} failed` : null,
			tasks.currentTitle ? `current: "${tasks.currentTitle}"` : null,
		]
			.filter(Boolean)
			.join(" · ")
		lines.push(taskLine)
	}

	if (note) {
		lines.push(`User note: ${note}`)
	}

	if (goal.lastVerification && !goal.lastVerification.passed) {
		lines.push(
			`Last independent review failed: ${goal.lastVerification.feedback ?? goal.lastVerification.summary}`,
		)
	}

	lines.push("")
	lines.push("Instructions:")
	lines.push(
		"- Keep working autonomously toward the objective using real workspace evidence.",
	)
	if (hasMiniTaskTool) {
		lines.push(
			"- For multi-step goals, use `mini_task_plan` / `mini_task_start` / `mini_task_done` to track steps and delegate isolated work with `subagent` when helpful.",
		)
	}
	lines.push(
		'- When the objective is fully satisfied and verified with concrete evidence, call `update_goal({ status: "complete", summary: "...", evidence: "..." })`.',
	)
	if (goal.verify) {
		lines.push(
			"- Independent read-only review is enabled: marking complete will run a fresh-context reviewer against your claimed evidence.",
		)
	}
	lines.push(
		'- If you are genuinely blocked on user input, credentials, or an external decision, call `update_goal({ status: "blocked", reason: "..." })`.',
	)
	lines.push(
		'- If you are waiting on a background command or async subagent to report back, call `update_goal({ status: "waiting", reason: "..." })` so automatic continuation pauses until the wake-up arrives.',
	)
	lines.push(
		"- Do not repeat identical failing actions; change approach if stuck.",
	)

	return lines.join("\n")
}

export function buildDraftPrompt(params: {
	idea: string
	budgetText?: string
	verify: boolean
}): string {
	const lines = ["[Goal Draft Request]", `User idea: ${params.idea}`]
	if (params.budgetText) {
		lines.push(`Requested budget: ${params.budgetText}`)
	}
	if (params.verify) {
		lines.push("Independent review: enabled (--verify)")
	}
	lines.push("")
	lines.push(
		"Help the user refine this into a crisp, verifiable goal before starting:",
	)
	lines.push(
		"1. Inspect any relevant workspace files quickly if needed, or ask up to 3 focused clarifying questions if scope is ambiguous.",
	)
	lines.push(
		"2. Propose a clear objective with concrete, evidence-based completion criteria (tests, commands, or observable outputs).",
	)
	lines.push(
		"3. Once the user confirms (or if the idea is already unambiguous and ready), call `create_goal` with the refined objective and the requested options to start autonomous execution.",
	)
	return lines.join("\n")
}

export function buildVerificationPrompt(params: {
	goal: GoalState
	summary: string
	evidence?: string
	tasks?: MiniTaskProgress
}): string {
	const { goal, summary, evidence, tasks } = params
	const lines = [
		"You are an independent read-only completion reviewer for an autonomous coding goal.",
		"Compare the user's full objective against the workspace and the worker's claimed summary/evidence.",
		"Inspect files and search the workspace using your read-only tools. Do NOT modify files.",
		"Look for omitted requirements, unverified claims, broken edges, or partial work presented as complete.",
		"",
		`Objective:\n${goal.objective}`,
		"",
		`Worker summary:\n${summary}`,
	]
	if (evidence) {
		lines.push("", `Worker evidence:\n${evidence}`)
	}
	if (tasks) {
		lines.push(
			"",
			`Mini-task plan status: ${tasks.completed}/${tasks.total} completed, ${tasks.wip} active, ${tasks.failed} failed, ${tasks.pending} pending.`,
		)
	}
	lines.push(
		"",
		"Return your verdict strictly in this format on the final lines:",
		"VERDICT: PASS  (or VERDICT: FAIL)",
		"SUMMARY: <one concise sentence>",
		"FEEDBACK: <if FAIL, concrete remaining items or missing evidence; if PASS, 'none'>",
	)
	return lines.join("\n")
}
