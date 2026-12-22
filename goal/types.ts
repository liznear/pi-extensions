export const GOAL_ENTRY_TYPE = "pi-goal-state"
export const GOAL_MESSAGE_TYPE = "pi-goal-message"
export const GOAL_WIDGET_ID = "goal"
export const GOAL_STATUS_ID = "goal"

export type GoalStatus =
	| "active"
	| "paused"
	| "blocked"
	| "waiting"
	| "complete"
	| "budget_reached"

export interface GoalBudget {
	maxTokens?: number
	maxTurns?: number
	maxCostUsd?: number
}

export interface GoalUsage {
	turns: number
	inputTokens: number
	outputTokens: number
	totalTokens: number
	costUsd: number
	activeMs: number
	continuations: number
}

export interface GoalVerificationRecord {
	passed: boolean
	summary: string
	feedback?: string
	checkedAt: number
	durationMs: number
}

export interface GoalState {
	id: string
	objective: string
	/** AI-generated concise one-line description displayed in the widget/header. */
	description?: string
	status: GoalStatus
	verify: boolean
	budget: GoalBudget
	usage: GoalUsage
	createdAt: number
	updatedAt: number
	reason?: string
	summary?: string
	evidence?: string
	recentFingerprints: string[]
	lastVerification?: GoalVerificationRecord
	showWidget: boolean
}

export interface MiniTaskProgress {
	total: number
	completed: number
	wip: number
	failed: number
	pending: number
	currentTitle?: string
}

export interface GoalEntryPayload {
	goal: GoalState | null
}

export interface GoalMessageDetails {
	kind:
		| "started"
		| "continuing"
		| "resumed"
		| "draft"
		| "revised"
		| "paused"
		| "blocked"
		| "waiting"
		| "complete"
		| "budget_reached"
		| "verification_failed"
	goalId: string
	objective: string
	turn?: number
	reason?: string
	usage?: GoalUsage
	budget?: GoalBudget
	tasks?: MiniTaskProgress
}

export type ParsedGoalCommand =
	| { action: "status" }
	| { action: "help" }
	| { action: "pause"; reason?: string }
	| {
			action: "resume"
			note?: string
			addTokens?: number
			addTurns?: number
			addCostUsd?: number
	  }
	| { action: "clear" }
	| { action: "revise"; objective: string }
	| {
			action: "draft"
			idea: string
			budget: GoalBudget
			verify: boolean
	  }
	| {
			action: "start"
			objective: string
			budget: GoalBudget
			verify: boolean
	  }
	| { action: "widget"; enabled: boolean }
	| { action: "verify"; enabled: boolean }
	| { action: "error"; message: string }
