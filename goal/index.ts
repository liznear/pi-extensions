/**
 * goal Extension — Persistent autonomous goals for Pi.
 *
 * Capabilities:
 * - `/goal [--tokens 50k] [--turns 20] [--cost 5] [--verify] <objective>`
 * - `/goal draft <idea>` — collaboratively refine an objective before starting
 * - `/goal status | pause | resume [--add-tokens ...] [--add-turns ...] [--add-cost ...] [note] | revise <objective> | clear`
 * - `/goal verify on|off` — toggle fresh-context read-only completion review
 * - `/goal widget on|off` — toggle compact above-editor status widget
 * - Reuses `mini-task` state & `piCommand()` for task progress visibility and
 *   independent read-only verification.
 * - Integrates cleanly with `waiting` status for `longrun` background jobs and
 *   async `mini-task` subagents.
 */

import { StringEnum } from "@earendil-works/pi-ai"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import type { AutocompleteItem } from "@earendil-works/pi-tui"
import { Type } from "typebox"
import { generateGoalDescription } from "./describe.ts"
import { buildContinuationPrompt, buildDraftPrompt } from "./prompts.ts"
import {
	applyBudgetTopUp,
	checkBudgetExceeded,
	computeTurnFingerprint,
	createGoalState,
	formatCost,
	formatTokens,
	normalizeBudget,
	parseGoalCommand,
	parseTokenCount,
	readMiniTaskProgress,
	recordFingerprintAndCheckStall,
	restoreGoal,
} from "./state.ts"
import {
	GOAL_ENTRY_TYPE,
	GOAL_MESSAGE_TYPE,
	type GoalBudget,
	type GoalEntryPayload,
	type GoalMessageDetails,
	type GoalState,
	type GoalStatus,
} from "./types.ts"
import {
	formatGoalStatusReport,
	GoalUiController,
	renderGoalCustomMessage,
} from "./ui.ts"
import { runIndependentVerification } from "./verifier.ts"

const GOAL_HELP_TEXT = [
	"Usage:",
	"  /goal                                         Show current goal status",
	"  /goal [options] <objective>                   Start a persistent goal",
	"  /goal draft [options] <idea>                  Refine objective with Pi before starting",
	"  /goal pause [reason]                          Pause autonomous continuation",
	"  /goal resume [--add-turns N] [--add-tokens K] [--add-cost USD] [note]",
	"                                                Resume a paused, blocked, waiting, or limited goal",
	"  /goal revise <new objective>                  Update the current goal objective",
	"  /goal verify on|off                           Toggle independent read-only completion review",
	"  /goal widget on|off                           Show or hide the above-editor goal widget",
	"  /goal clear                                   Remove the current goal",
	"",
	"Options for /goal and /goal draft:",
	"  --tokens <n|50k|1m>   Token budget (input + output)",
	"  --turns <n>           Maximum model turns",
	"  --cost <usd>          Maximum provider-reported cost in USD",
	"  --verify              Require fresh-context read-only review before completion",
].join("\n")

const SUBCOMMAND_COMPLETIONS: AutocompleteItem[] = [
	{
		value: "status",
		label: "status",
		description: "Show current goal and usage",
	},
	{
		value: "draft",
		label: "draft",
		description: "Collaboratively draft a goal",
	},
	{
		value: "pause",
		label: "pause",
		description: "Pause autonomous continuation",
	},
	{
		value: "resume",
		label: "resume",
		description: "Resume a paused/blocked/limited goal",
	},
	{
		value: "revise",
		label: "revise",
		description: "Revise the goal objective",
	},
	{
		value: "verify",
		label: "verify",
		description: "Toggle independent completion review (on|off)",
	},
	{
		value: "widget",
		label: "widget",
		description: "Toggle above-editor widget (on|off)",
	},
	{ value: "clear", label: "clear", description: "Remove the current goal" },
	{ value: "help", label: "help", description: "Show /goal command help" },
]

const ACTIVE_GOAL_TOOLS = ["get_goal", "update_goal"] as const

interface AssistantLikeMessage {
	role?: string
	stopReason?: string
	content?: unknown
	usage?: {
		input?: number
		output?: number
		totalTokens?: number
		cost?: { total?: number }
	}
}

function extractAssistantText(content: unknown): string {
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	return content
		.filter(
			(block): block is { type: "text"; text: string } =>
				Boolean(block) &&
				typeof block === "object" &&
				(block as { type?: string }).type === "text" &&
				typeof (block as { text?: unknown }).text === "string",
		)
		.map((block) => block.text)
		.join("\n")
}

function extractToolCalls(
	content: unknown,
): Array<{ name: string; arguments?: unknown }> {
	if (!Array.isArray(content)) return []
	return content
		.filter(
			(
				block,
			): block is { type: "toolCall"; name: string; arguments?: unknown } =>
				Boolean(block) &&
				typeof block === "object" &&
				(block as { type?: string }).type === "toolCall" &&
				typeof (block as { name?: unknown }).name === "string",
		)
		.map((block) => ({ name: block.name, arguments: block.arguments }))
}

function formatBudgetFlags(budget: GoalBudget): string {
	const parts: string[] = []
	if (budget.maxTokens) parts.push(`--tokens ${formatTokens(budget.maxTokens)}`)
	if (budget.maxTurns) parts.push(`--turns ${budget.maxTurns}`)
	if (budget.maxCostUsd) parts.push(`--cost ${formatCost(budget.maxCostUsd)}`)
	return parts.join(" ")
}

function isUnfinishedStatus(status: GoalStatus): boolean {
	return (
		status === "active" ||
		status === "paused" ||
		status === "blocked" ||
		status === "waiting" ||
		status === "budget_reached"
	)
}

export default function goalExtension(pi: ExtensionAPI) {
	let currentGoal: GoalState | null = null
	let turnStartedAt: number | null = null
	let turnWasGoalActive = false
	let isVerifying = false
	let generatingDescriptionForGoalId: string | null = null

	const uiController = new GoalUiController({
		onWidgetMounted: () => {
			pi.events?.emit?.("goal:widget-mounted", undefined)
		},
	})

	function syncUi(ctx: ExtensionContext): void {
		uiController.sync(
			ctx,
			currentGoal,
			readMiniTaskProgress(ctx, currentGoal?.id),
			{
				verifying: isVerifying,
				generatingDescription:
					currentGoal !== null &&
					generatingDescriptionForGoalId === currentGoal.id,
			},
		)
	}

	function scheduleDescriptionGeneration(
		ctx: ExtensionContext,
		goalId: string,
		objective: string,
	): void {
		generatingDescriptionForGoalId = goalId
		syncUi(ctx)
		void generateGoalDescription(ctx, objective).then((description) => {
			if (generatingDescriptionForGoalId === goalId) {
				generatingDescriptionForGoalId = null
			}
			if (!currentGoal || currentGoal.id !== goalId) return
			if (currentGoal.objective !== objective) return
			if (!description || currentGoal.description === description) {
				syncUi(ctx)
				return
			}
			persistGoal(ctx, {
				...currentGoal,
				description,
				updatedAt: Date.now(),
			})
		})
	}

	async function generateDescriptionUpfront(
		ctx: ExtensionContext,
		goal: GoalState,
	): Promise<GoalState> {
		generatingDescriptionForGoalId = goal.id
		uiController.sync(ctx, goal, readMiniTaskProgress(ctx, goal.id), {
			generatingDescription: true,
		})
		try {
			const description = await generateGoalDescription(ctx, goal.objective)
			return description ? { ...goal, description } : goal
		} finally {
			if (generatingDescriptionForGoalId === goal.id) {
				generatingDescriptionForGoalId = null
			}
		}
	}

	function hasMiniTaskTool(): boolean {
		return pi.getAllTools().some((tool) => tool.name === "mini_task_plan")
	}

	function syncActiveTools(): void {
		const expose =
			currentGoal !== null &&
			(currentGoal.status === "active" || currentGoal.status === "waiting")
		const current = pi.getActiveTools()
		const set = new Set(current)
		let changed = false

		for (const name of ACTIVE_GOAL_TOOLS) {
			if (expose && !set.has(name)) {
				set.add(name)
				changed = true
			} else if (!expose && set.has(name)) {
				set.delete(name)
				changed = true
			}
		}

		if (changed) {
			pi.setActiveTools([...set])
		}
	}

	function persistGoal(ctx: ExtensionContext, next: GoalState | null): void {
		currentGoal = next
		const payload: GoalEntryPayload = { goal: next }
		pi.appendEntry(GOAL_ENTRY_TYPE, payload)
		syncActiveTools()
		syncUi(ctx)
	}

	function sendGoalPrompt(
		ctx: ExtensionContext,
		goal: GoalState,
		phase: "started" | "continuing" | "resumed",
		options?: { note?: string; deliverAs?: "followUp" | "steer" },
	): void {
		const tasks = readMiniTaskProgress(ctx, goal.id)
		const content = buildContinuationPrompt({
			goal,
			phase,
			note: options?.note,
			tasks,
			hasMiniTaskTool: hasMiniTaskTool(),
		})
		const details: GoalMessageDetails = {
			kind: phase,
			goalId: goal.id,
			objective: goal.description ?? goal.objective,
			turn: goal.usage.turns + 1,
			usage: { ...goal.usage },
			budget: { ...goal.budget },
			tasks,
		}
		pi.sendMessage(
			{
				customType: GOAL_MESSAGE_TYPE,
				content,
				display: true,
				details,
			},
			{
				triggerTurn: true,
				deliverAs: options?.deliverAs ?? "followUp",
			},
		)
	}

	function sendGoalNotice(
		kind: GoalMessageDetails["kind"],
		goal: GoalState,
		text: string,
		reason?: string,
	): void {
		const details: GoalMessageDetails = {
			kind,
			goalId: goal.id,
			objective: goal.description ?? goal.objective,
			reason,
			usage: { ...goal.usage },
			budget: { ...goal.budget },
		}
		pi.sendMessage(
			{
				customType: GOAL_MESSAGE_TYPE,
				content: text,
				display: true,
				details,
			},
			{ triggerTurn: false },
		)
	}

	function restoreFromSession(
		ctx: ExtensionContext,
		pauseIfActive: boolean,
	): void {
		uiController.reset()
		isVerifying = false
		generatingDescriptionForGoalId = null
		const restored = restoreGoal(ctx)
		if (restored && pauseIfActive && restored.status === "active") {
			restored.status = "paused"
			restored.reason = "paused on session reload"
			restored.updatedAt = Date.now()
			persistGoal(ctx, restored)
			if (!restored.description) {
				scheduleDescriptionGeneration(ctx, restored.id, restored.objective)
			}
			if (ctx.hasUI) {
				ctx.ui.notify(
					"Active goal was paused on reload. Run /goal resume to continue.",
					"info",
				)
			}
			return
		}
		currentGoal = restored
		syncActiveTools()
		syncUi(ctx)
		if (currentGoal && !currentGoal.description) {
			scheduleDescriptionGeneration(ctx, currentGoal.id, currentGoal.objective)
		}
	}

	pi.registerMessageRenderer<GoalMessageDetails>(
		GOAL_MESSAGE_TYPE,
		renderGoalCustomMessage,
	)

	pi.on("session_start", (_event, ctx) => {
		restoreFromSession(ctx, true)
	})

	pi.on("session_tree", (_event, ctx) => {
		restoreFromSession(ctx, false)
	})

	pi.on("session_compact", (_event, ctx) => {
		restoreFromSession(ctx, false)
	})

	pi.on("input", (event, ctx) => {
		if (!currentGoal) return
		if (event.source === "extension") return
		const trimmed = event.text.trim()
		if (trimmed.startsWith("/goal")) return

		if (currentGoal.status === "waiting" || currentGoal.status === "blocked") {
			currentGoal = {
				...currentGoal,
				status: "active",
				reason: undefined,
				recentFingerprints: [],
				updatedAt: Date.now(),
			}
			persistGoal(ctx, currentGoal)
		}
	})

	/**
	 * A `waiting` goal resumes as soon as the next turn starts, whatever started
	 * it (longrun wake-up, async subagent result, user message).
	 */
	function reactivateIfWaiting(ctx: ExtensionContext): void {
		if (currentGoal?.status !== "waiting") return
		currentGoal = {
			...currentGoal,
			status: "active",
			reason: undefined,
			recentFingerprints: [],
			updatedAt: Date.now(),
		}
		persistGoal(ctx, currentGoal)
	}

	pi.on("before_agent_start", (_event, ctx) => {
		reactivateIfWaiting(ctx)
	})

	// before_agent_start only fires once per run started through prompt(). Wake-ups
	// that arrive while a run is still finishing are queued as follow-ups and
	// drained by agent.continue(), which emits agent_start (and turn_start) but
	// never before_agent_start. Without this hook the goal stays `waiting`, its
	// wake-up turns are not accounted, and agent_end skips the continuation.
	pi.on("agent_start", (_event, ctx) => {
		reactivateIfWaiting(ctx)
	})

	pi.on("turn_start", () => {
		turnStartedAt = Date.now()
		turnWasGoalActive = currentGoal?.status === "active"
	})

	pi.on("tool_execution_end", (event, ctx) => {
		if (!currentGoal) return
		if (event.toolName.startsWith("mini_task_")) {
			syncUi(ctx)
		}
	})

	pi.on("turn_end", (event, ctx) => {
		if (!currentGoal) {
			turnStartedAt = null
			turnWasGoalActive = false
			return
		}
		const shouldAccount = turnWasGoalActive || currentGoal.status === "active"
		const elapsedMs = turnStartedAt
			? Math.max(0, Date.now() - turnStartedAt)
			: 0
		turnStartedAt = null
		turnWasGoalActive = false

		if (!shouldAccount) {
			syncUi(ctx)
			return
		}

		const msg = event.message as AssistantLikeMessage
		const abortedOrErrored =
			msg.stopReason === "aborted" || msg.stopReason === "error"
		const inputTokens = msg.usage?.input ?? 0
		const outputTokens = msg.usage?.output ?? 0
		const deltaTokens =
			inputTokens + outputTokens > 0
				? inputTokens + outputTokens
				: (msg.usage?.totalTokens ?? 0)
		const deltaCost = msg.usage?.cost?.total ?? 0

		const nextUsage = {
			...currentGoal.usage,
			turns: currentGoal.usage.turns + (abortedOrErrored ? 0 : 1),
			inputTokens: currentGoal.usage.inputTokens + inputTokens,
			outputTokens: currentGoal.usage.outputTokens + outputTokens,
			totalTokens: currentGoal.usage.totalTokens + deltaTokens,
			costUsd: Number((currentGoal.usage.costUsd + deltaCost).toFixed(6)),
			activeMs: currentGoal.usage.activeMs + elapsedMs,
		}

		let nextStatus: GoalStatus = currentGoal.status
		let nextReason = currentGoal.reason
		let nextFingerprints = currentGoal.recentFingerprints

		if (nextStatus === "active" && !abortedOrErrored) {
			const toolErrorCount = event.toolResults.filter((r) => r.isError).length
			const fingerprint = computeTurnFingerprint({
				toolCalls: extractToolCalls(msg.content),
				toolErrorCount,
				assistantText: extractAssistantText(msg.content),
				toolResultText: event.toolResults
					.map((result) => extractAssistantText(result.content))
					.join("\n"),
			})
			const stall = recordFingerprintAndCheckStall(
				currentGoal.recentFingerprints,
				fingerprint,
			)
			nextFingerprints = stall.next

			const budgetReason = checkBudgetExceeded(nextUsage, currentGoal.budget)
			if (budgetReason) {
				nextStatus = "budget_reached"
				nextReason = budgetReason
			} else if (stall.stalled) {
				nextStatus = "paused"
				nextReason = "stalled: repeated identical turns without progress"
			}
		}

		const updated: GoalState = {
			...currentGoal,
			status: nextStatus,
			reason: nextReason,
			usage: nextUsage,
			recentFingerprints: nextFingerprints,
			updatedAt: Date.now(),
		}
		persistGoal(ctx, updated)

		if (nextStatus === "budget_reached") {
			sendGoalNotice(
				"budget_reached",
				updated,
				`Goal stopped: ${nextReason}. Run /goal resume --add-turns / --add-tokens / --add-cost to continue.`,
				nextReason,
			)
		} else if (nextStatus === "paused" && nextReason?.startsWith("stalled:")) {
			sendGoalNotice(
				"paused",
				updated,
				`Goal paused automatically (${nextReason}). Inspect progress and run /goal resume [note] to guide the next step.`,
				nextReason,
			)
		}
	})

	pi.on("agent_end", (event, ctx) => {
		if (currentGoal?.status !== "active") {
			syncUi(ctx)
			return
		}

		const lastAssistant = [...event.messages]
			.reverse()
			.find(
				(message) => (message as AssistantLikeMessage).role === "assistant",
			) as AssistantLikeMessage | undefined

		if (lastAssistant?.stopReason === "aborted") {
			const paused: GoalState = {
				...currentGoal,
				status: "paused",
				reason: "interrupted by user",
				updatedAt: Date.now(),
			}
			persistGoal(ctx, paused)
			sendGoalNotice(
				"paused",
				paused,
				"Goal paused because the turn was interrupted. Run /goal resume to continue.",
				paused.reason,
			)
			return
		}

		if (lastAssistant?.stopReason === "error") {
			const paused: GoalState = {
				...currentGoal,
				status: "paused",
				reason: "paused after model error",
				updatedAt: Date.now(),
			}
			persistGoal(ctx, paused)
			sendGoalNotice(
				"paused",
				paused,
				"Goal paused after a model/provider error. Run /goal resume to retry.",
				paused.reason,
			)
			return
		}

		const budgetReason = checkBudgetExceeded(
			currentGoal.usage,
			currentGoal.budget,
		)
		if (budgetReason) {
			const limited: GoalState = {
				...currentGoal,
				status: "budget_reached",
				reason: budgetReason,
				updatedAt: Date.now(),
			}
			persistGoal(ctx, limited)
			sendGoalNotice(
				"budget_reached",
				limited,
				`Goal stopped: ${budgetReason}.`,
				budgetReason,
			)
			return
		}

		const continuing: GoalState = {
			...currentGoal,
			usage: {
				...currentGoal.usage,
				continuations: currentGoal.usage.continuations + 1,
			},
			updatedAt: Date.now(),
		}
		persistGoal(ctx, continuing)
		sendGoalPrompt(ctx, continuing, "continuing")
	})

	pi.registerTool({
		name: "create_goal",
		label: "Create Goal",
		description:
			"Create or replace the session's persistent autonomous goal. Only call when the user explicitly asks to set a goal or confirms a drafted goal.",
		promptSnippet:
			"Create a persistent autonomous goal when explicitly requested by the user",
		parameters: Type.Object({
			objective: Type.String({
				minLength: 1,
				description:
					"Clear objective with concrete, evidence-based completion criteria.",
			}),
			description: Type.Optional(
				Type.String({
					description:
						"Concise one-line display description for the goal header (under 60 chars).",
				}),
			),
			maxTokens: Type.Optional(
				Type.String({
					description: "Optional token budget, e.g. '50k' or '1m'.",
				}),
			),
			maxTurns: Type.Optional(
				Type.Number({
					description: "Optional maximum number of model turns.",
				}),
			),
			maxCostUsd: Type.Optional(
				Type.Number({
					description: "Optional maximum provider-reported cost in USD.",
				}),
			),
			verify: Type.Optional(
				Type.Boolean({
					description:
						"Enable independent fresh-context read-only review before marking complete.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const budget: GoalBudget = {}
			if (params.maxTokens) {
				const parsed = parseTokenCount(params.maxTokens)
				if (!parsed) {
					throw new Error(`Invalid maxTokens value: "${params.maxTokens}"`)
				}
				budget.maxTokens = parsed
			}
			if (params.maxTurns !== undefined) budget.maxTurns = params.maxTurns
			if (params.maxCostUsd !== undefined) budget.maxCostUsd = params.maxCostUsd

			const draftGoal = createGoalState({
				objective: params.objective,
				description: params.description,
				budget: normalizeBudget(budget),
				verify: params.verify ?? false,
				showWidget: currentGoal?.showWidget ?? true,
			})
			const goal = draftGoal.description
				? draftGoal
				: await generateDescriptionUpfront(ctx, draftGoal)
			persistGoal(ctx, goal)

			return {
				content: [
					{
						type: "text",
						text: [
							`Goal [${goal.id}] is now active.`,
							`Objective: ${goal.objective}`,
							`Verification: ${goal.verify ? "independent review enabled" : "self-verified"}`,
							'Continue working autonomously and call `update_goal({ status: "complete", summary, evidence })` when done.',
						].join("\n"),
					},
				],
				details: { goalId: goal.id, status: goal.status },
			}
		},
	})

	pi.registerTool({
		name: "get_goal",
		label: "Get Goal",
		description:
			"Inspect the current persistent goal objective, status, budget, usage, and linked mini-task progress.",
		promptSnippet: "Inspect the active goal's objective, status, and budget",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const tasks = readMiniTaskProgress(ctx, currentGoal?.id)
			return {
				content: [
					{
						type: "text",
						text: formatGoalStatusReport(currentGoal, tasks),
					},
				],
				details: { goal: currentGoal, tasks },
			}
		},
	})

	pi.registerTool({
		name: "update_goal",
		label: "Update Goal",
		description:
			"Report completion (`complete`), a blocker needing user input (`blocked`), or waiting on a background job/subagent (`waiting`).",
		promptSnippet:
			"Update the active goal to complete (with evidence), blocked, or waiting",
		parameters: Type.Object({
			status: StringEnum(["complete", "blocked", "waiting"] as const, {
				description:
					"'complete' when all objective criteria are verified; 'blocked' when user intervention is required; 'waiting' when waiting for a background command or async subagent.",
			}),
			summary: Type.Optional(
				Type.String({
					description:
						"Concise summary of completed work (required for status='complete').",
				}),
			),
			evidence: Type.Optional(
				Type.String({
					description:
						"Concrete verification evidence (commands run, test results, files inspected/changed).",
				}),
			),
			reason: Type.Optional(
				Type.String({
					description:
						"Why the goal is blocked or what background work it is waiting on.",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!currentGoal) {
				throw new Error("No active goal to update.")
			}

			if (params.status === "blocked") {
				const reason = params.reason?.trim() || "needs user input to proceed"
				const updated: GoalState = {
					...currentGoal,
					status: "blocked",
					reason,
					updatedAt: Date.now(),
				}
				persistGoal(ctx, updated)
				return {
					content: [
						{
							type: "text",
							text: `Goal marked blocked: ${reason}. Autonomous continuation is paused until the user replies or runs /goal resume.`,
						},
					],
					details: { goalId: updated.id, status: updated.status },
				}
			}

			if (params.status === "waiting") {
				const reason = params.reason?.trim() || "waiting for background work"
				const updated: GoalState = {
					...currentGoal,
					status: "waiting",
					reason,
					updatedAt: Date.now(),
				}
				persistGoal(ctx, updated)
				return {
					content: [
						{
							type: "text",
							text: `Goal marked waiting: ${reason}. Automatic continuation will pause until the next wake-up or user message.`,
						},
					],
					details: { goalId: updated.id, status: updated.status },
				}
			}

			const summary = params.summary?.trim()
			if (!summary) {
				throw new Error(
					'status="complete" requires a concise `summary` of what was achieved.',
				)
			}

			if (currentGoal.verify) {
				onUpdate?.({
					content: [
						{
							type: "text",
							text: "Running independent fresh-context read-only review…",
						},
					],
					details: { verifying: true },
				})
				isVerifying = true
				syncUi(ctx)

				const tasks = readMiniTaskProgress(ctx, currentGoal.id)
				let verification: Awaited<ReturnType<typeof runIndependentVerification>>
				try {
					verification = await runIndependentVerification({
						goal: currentGoal,
						summary,
						evidence: params.evidence,
						tasks,
						cwd: ctx.cwd,
						provider: ctx.model?.provider,
						model: ctx.model?.id,
						signal,
					})
				} finally {
					isVerifying = false
				}

				if (!verification.passed) {
					const rejected: GoalState = {
						...currentGoal,
						status: "active",
						lastVerification: verification,
						recentFingerprints: [],
						updatedAt: Date.now(),
					}
					persistGoal(ctx, rejected)
					return {
						content: [
							{
								type: "text",
								text: [
									`Independent review REJECTED completion: ${verification.summary}`,
									verification.feedback
										? `Feedback:\n${verification.feedback}`
										: "",
									"Address the reviewer feedback and call `update_goal` again once verified.",
								]
									.filter(Boolean)
									.join("\n\n"),
							},
						],
						details: {
							goalId: rejected.id,
							status: rejected.status,
							verification,
						},
					}
				}

				const completed: GoalState = {
					...currentGoal,
					status: "complete",
					reason: undefined,
					summary,
					evidence: params.evidence,
					lastVerification: verification,
					updatedAt: Date.now(),
				}
				persistGoal(ctx, completed)
				return {
					content: [
						{
							type: "text",
							text: `Goal [${completed.id}] verified and marked complete: ${summary}\nReviewer: ${verification.summary}`,
						},
					],
					details: {
						goalId: completed.id,
						status: completed.status,
						verification,
					},
				}
			}

			const completed: GoalState = {
				...currentGoal,
				status: "complete",
				reason: undefined,
				summary,
				evidence: params.evidence,
				updatedAt: Date.now(),
			}
			persistGoal(ctx, completed)
			return {
				content: [
					{
						type: "text",
						text: `Goal [${completed.id}] marked complete: ${summary}`,
					},
				],
				details: { goalId: completed.id, status: completed.status },
			}
		},
	})

	pi.registerCommand("goal", {
		description:
			"Manage a persistent autonomous goal (/goal <objective>, draft, status, pause, resume, revise, verify, widget, clear)",
		getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
			const trimmed = prefix.trimStart()
			if (trimmed.includes(" ")) return null
			const matches = SUBCOMMAND_COMPLETIONS.filter((item) =>
				item.value.startsWith(trimmed),
			)
			return matches.length > 0 ? matches : null
		},
		async handler(args, ctx) {
			const parsed = parseGoalCommand(args)

			if (parsed.action === "error") {
				if (ctx.hasUI) ctx.ui.notify(parsed.message, "error")
				return
			}

			if (parsed.action === "help") {
				if (ctx.hasUI) ctx.ui.notify(GOAL_HELP_TEXT, "info")
				return
			}

			if (parsed.action === "status") {
				const report = formatGoalStatusReport(
					currentGoal,
					readMiniTaskProgress(ctx, currentGoal?.id),
				)
				if (ctx.hasUI) ctx.ui.notify(report, "info")
				return
			}

			if (parsed.action === "clear") {
				if (!currentGoal) {
					if (ctx.hasUI) ctx.ui.notify("No active goal to clear.", "info")
					return
				}
				const clearedId = currentGoal.id
				persistGoal(ctx, null)
				if (ctx.hasUI) {
					ctx.ui.notify(`Cleared goal [${clearedId}].`, "info")
				}
				return
			}

			if (parsed.action === "widget") {
				if (!currentGoal) {
					if (ctx.hasUI) {
						ctx.ui.notify(
							"No goal in this session yet. Start one with /goal <objective>.",
							"info",
						)
					}
					return
				}
				const updated: GoalState = {
					...currentGoal,
					showWidget: parsed.enabled,
					updatedAt: Date.now(),
				}
				persistGoal(ctx, updated)
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Goal widget ${parsed.enabled ? "enabled" : "hidden"}.`,
						"info",
					)
				}
				return
			}

			if (parsed.action === "verify") {
				if (!currentGoal) {
					if (ctx.hasUI) {
						ctx.ui.notify(
							"No goal in this session yet. Use `/goal --verify <objective>` when starting.",
							"info",
						)
					}
					return
				}
				const updated: GoalState = {
					...currentGoal,
					verify: parsed.enabled,
					updatedAt: Date.now(),
				}
				persistGoal(ctx, updated)
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Independent completion review ${parsed.enabled ? "enabled" : "disabled"} for goal [${updated.id}].`,
						"info",
					)
				}
				return
			}

			if (parsed.action === "pause") {
				if (!currentGoal) {
					if (ctx.hasUI) ctx.ui.notify("No goal to pause.", "info")
					return
				}
				if (currentGoal.status === "complete") {
					if (ctx.hasUI) {
						ctx.ui.notify("Goal is already complete.", "info")
					}
					return
				}
				const updated: GoalState = {
					...currentGoal,
					status: "paused",
					reason: parsed.reason ?? "paused by user",
					updatedAt: Date.now(),
				}
				persistGoal(ctx, updated)
				sendGoalNotice(
					"paused",
					updated,
					`Goal paused${parsed.reason ? `: ${parsed.reason}` : ""}. Run /goal resume to continue.`,
					updated.reason,
				)
				return
			}

			if (parsed.action === "revise") {
				if (!currentGoal) {
					if (ctx.hasUI) {
						ctx.ui.notify(
							"No goal to revise. Start one with /goal <objective>.",
							"warning",
						)
					}
					return
				}
				const revisedBase: GoalState = {
					...currentGoal,
					objective: parsed.objective,
					description: undefined,
					recentFingerprints: [],
					updatedAt: Date.now(),
				}
				const updated = await generateDescriptionUpfront(ctx, revisedBase)
				persistGoal(ctx, updated)
				sendGoalNotice(
					"revised",
					updated,
					`Goal objective revised to: ${updated.objective}`,
				)
				if (ctx.hasUI) {
					ctx.ui.notify("Goal objective updated.", "info")
				}
				return
			}

			if (parsed.action === "resume") {
				if (!currentGoal) {
					if (ctx.hasUI) {
						ctx.ui.notify(
							"No goal to resume. Start one with /goal <objective>.",
							"warning",
						)
					}
					return
				}
				if (currentGoal.status === "complete") {
					if (ctx.hasUI) {
						ctx.ui.notify(
							"Goal is already complete. Start a new one with /goal <objective>.",
							"info",
						)
					}
					return
				}

				const nextBudget = applyBudgetTopUp(currentGoal, {
					addTokens: parsed.addTokens,
					addTurns: parsed.addTurns,
					addCostUsd: parsed.addCostUsd,
				})
				const stillExceeded = checkBudgetExceeded(currentGoal.usage, nextBudget)
				if (stillExceeded) {
					if (ctx.hasUI) {
						ctx.ui.notify(
							`Cannot resume: ${stillExceeded}. Pass --add-turns, --add-tokens, or --add-cost.`,
							"warning",
						)
					}
					return
				}

				const resumed: GoalState = {
					...currentGoal,
					status: "active",
					reason: undefined,
					budget: nextBudget,
					recentFingerprints: [],
					updatedAt: Date.now(),
				}
				persistGoal(ctx, resumed)
				sendGoalPrompt(ctx, resumed, "resumed", {
					note: parsed.note,
					deliverAs: ctx.isIdle() ? "followUp" : "steer",
				})
				return
			}

			if (parsed.action === "draft") {
				const budgetText = formatBudgetFlags(parsed.budget)
				const prompt = buildDraftPrompt({
					idea: parsed.idea,
					budgetText: budgetText || undefined,
					verify: parsed.verify,
				})
				pi.sendMessage(
					{
						customType: GOAL_MESSAGE_TYPE,
						content: prompt,
						display: true,
						details: {
							kind: "draft",
							goalId: "draft",
							objective: parsed.idea,
						} satisfies GoalMessageDetails,
					},
					{
						triggerTurn: true,
						deliverAs: ctx.isIdle() ? "followUp" : "steer",
					},
				)
				return
			}

			// parsed.action === "start"
			if (currentGoal && isUnfinishedStatus(currentGoal.status) && ctx.hasUI) {
				const confirmed = await ctx.ui.confirm(
					"Replace unfinished goal?",
					`Current goal (${currentGoal.status}): "${currentGoal.objective}"\n\nReplace it with the new objective?`,
				)
				if (!confirmed) {
					ctx.ui.notify("Kept existing goal.", "info")
					return
				}
			}

			const draftCreated = createGoalState({
				objective: parsed.objective,
				budget: parsed.budget,
				verify: parsed.verify,
				showWidget: currentGoal?.showWidget ?? true,
			})
			const created = await generateDescriptionUpfront(ctx, draftCreated)
			persistGoal(ctx, created)
			sendGoalPrompt(ctx, created, "started", {
				deliverAs: ctx.isIdle() ? "followUp" : "steer",
			})
		},
	})
}
