import { describe, expect, test } from "bun:test"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import { cleanGoalDescription } from "../describe.ts"
import goalExtension from "../index.ts"
import {
	buildContinuationPrompt,
	buildDraftPrompt,
	buildVerificationPrompt,
} from "../prompts.ts"
import {
	applyBudgetTopUp,
	checkBudgetExceeded,
	computeTurnFingerprint,
	createGoalState,
	formatBudgetSummary,
	parseGoalCommand,
	parseTokenCount,
	readMiniTaskProgress,
	recordFingerprintAndCheckStall,
	restoreGoal,
} from "../state.ts"
import { GOAL_ENTRY_TYPE, GOAL_STATUS_ID, GOAL_WIDGET_ID } from "../types.ts"
import {
	formatFooterStatus,
	formatGoalStatusReport,
	formatGoalWidgetLines,
	GoalUiController,
} from "../ui.ts"
import { parseVerificationOutput } from "../verifier.ts"

describe("parseTokenCount", () => {
	test("parses plain integers and k/m suffixes", () => {
		expect(parseTokenCount("500")).toBe(500)
		expect(parseTokenCount("50k")).toBe(50_000)
		expect(parseTokenCount("1.5m")).toBe(1_500_000)
		expect(parseTokenCount("10_000")).toBe(10_000)
		expect(parseTokenCount("0")).toBeNull()
		expect(parseTokenCount("-5k")).toBeNull()
		expect(parseTokenCount("abc")).toBeNull()
	})
})

describe("cleanGoalDescription", () => {
	test("strips prefixes, quotes, trailing punctuation, and truncates cleanly", () => {
		expect(cleanGoalDescription('Goal: "Refine goal extension UI."')).toBe(
			"Refine goal extension UI",
		)
		expect(cleanGoalDescription("目标：优化 goal 插件体验。\n第二行忽略")).toBe(
			"优化 goal 插件体验",
		)
		expect(cleanGoalDescription("   ")).toBe("")
	})
})

describe("parseGoalCommand", () => {
	test("parses status, help, pause, clear, revise, widget, verify", () => {
		expect(parseGoalCommand("")).toEqual({ action: "status" })
		expect(parseGoalCommand("status")).toEqual({ action: "status" })
		expect(parseGoalCommand("help")).toEqual({ action: "help" })
		expect(parseGoalCommand("pause taking a break")).toEqual({
			action: "pause",
			reason: "taking a break",
		})
		expect(parseGoalCommand("clear")).toEqual({ action: "clear" })
		expect(parseGoalCommand("revise Ship v2 with tests")).toEqual({
			action: "revise",
			objective: "Ship v2 with tests",
		})
		expect(parseGoalCommand("widget off")).toEqual({
			action: "widget",
			enabled: false,
		})
		expect(parseGoalCommand("verify on")).toEqual({
			action: "verify",
			enabled: true,
		})
	})

	test("parses start with budget flags and --verify", () => {
		expect(
			parseGoalCommand(
				"--tokens 50k --turns 12 --cost 2.5 --verify Fix all failing tests",
			),
		).toEqual({
			action: "start",
			objective: "Fix all failing tests",
			budget: { maxTokens: 50_000, maxTurns: 12, maxCostUsd: 2.5 },
			verify: true,
		})
	})

	test("parses draft with options", () => {
		expect(
			parseGoalCommand("draft --turns 15 --verify Add CSV export"),
		).toEqual({
			action: "draft",
			idea: "Add CSV export",
			budget: { maxTurns: 15 },
			verify: true,
		})
	})

	test("parses resume with budget top-ups and note", () => {
		expect(
			parseGoalCommand(
				"resume --add-turns 5 --add-tokens 20k --add-cost 1.5 focus on integration tests",
			),
		).toEqual({
			action: "resume",
			addTurns: 5,
			addTokens: 20_000,
			addCostUsd: 1.5,
			note: "focus on integration tests",
		})
	})

	test("preserves quotes and multiline formatting in objective and resume note", () => {
		const start = parseGoalCommand(
			"--turns 5 Fix \"foo.ts\"\n1. Keep 'bar'\n2. Run tests",
		)
		expect(start).toEqual({
			action: "start",
			objective: "Fix \"foo.ts\"\n1. Keep 'bar'\n2. Run tests",
			budget: { maxTurns: 5 },
			verify: false,
		})

		const resumed = parseGoalCommand(
			'resume --add-turns 2 Check "edge case"\nnext line',
		)
		expect(resumed).toEqual({
			action: "resume",
			addTurns: 2,
			addTokens: undefined,
			addCostUsd: undefined,
			note: 'Check "edge case"\nnext line',
		})
	})

	test("returns error on invalid options", () => {
		expect(parseGoalCommand("--tokens nope Do something").action).toBe("error")
		expect(parseGoalCommand("--unknown Do something").action).toBe("error")
		expect(parseGoalCommand("revise").action).toBe("error")
	})
})

describe("budget and stall detection", () => {
	test("detects exceeded budgets and supports top-up", () => {
		const goal = createGoalState({
			objective: "Ship feature",
			budget: { maxTurns: 5, maxTokens: 10_000, maxCostUsd: 1 },
		})
		goal.usage.turns = 5
		goal.usage.totalTokens = 12_000
		goal.usage.costUsd = 1.25

		expect(checkBudgetExceeded(goal.usage, goal.budget)).toContain(
			"turn budget",
		)

		const toppedUp = applyBudgetTopUp(goal, {
			addTurns: 3,
			addTokens: 5_000,
			addCostUsd: 1,
		})
		expect(toppedUp.maxTurns).toBe(8)
		expect(toppedUp.maxTokens).toBe(17_000)
		expect(toppedUp.maxCostUsd).toBe(2.25)
		expect(checkBudgetExceeded(goal.usage, toppedUp)).toBeNull()
	})

	test("flags stall after repeated identical turn fingerprints", () => {
		const fp = computeTurnFingerprint({
			toolCalls: [{ name: "bash", arguments: { command: "npm test" } }],
			toolErrorCount: 1,
			assistantText: "Retrying the same failing command",
		})
		let recent: string[] = []
		for (let i = 0; i < 3; i++) {
			const res = recordFingerprintAndCheckStall(recent, fp)
			expect(res.stalled).toBe(false)
			recent = res.next
		}
		const fourth = recordFingerprintAndCheckStall(recent, fp)
		expect(fourth.stalled).toBe(true)
	})

	test("does not flag distinct text-less command_run batches that only share the tool name", () => {
		// Regression: a normal code audit (four single-tool turns without prose)
		// was paused as "stalled" because the fingerprint ignored arguments.
		const batches = [
			[
				{
					command_type: "bash",
					parameters: { command: "git log -1; rg -n foo bot/src" },
				},
			],
			[
				{
					command_type: "bash",
					parameters: { command: "rg -n bar bot/src/risk.rs" },
				},
			],
			[
				{
					command_type: "read",
					parameters: { path: "bot/src/risk.rs", offset: 360 },
				},
			],
			[
				{
					command_type: "read",
					parameters: { path: "bot/src/dag_live.rs", offset: 675 },
				},
			],
		]
		let recent: string[] = []
		for (const commands of batches) {
			const fp = computeTurnFingerprint({
				toolCalls: [{ name: "command_run", arguments: { commands } }],
				toolErrorCount: 0,
				assistantText: "",
				toolResultText: "command_run: ok",
			})
			const res = recordFingerprintAndCheckStall(recent, fp)
			expect(res.stalled).toBe(false)
			recent = res.next
		}
	})

	test("does not flag polling when the same call returns changing output", () => {
		const call = {
			name: "bg_cmd",
			arguments: { action: "logs", id: "b19", lines: 2 },
		}
		let recent: string[] = []
		for (const log of [
			"compiling a",
			"compiling b",
			"compiling c",
			"linking",
		]) {
			const fp = computeTurnFingerprint({
				toolCalls: [call],
				toolErrorCount: 0,
				assistantText: "",
				toolResultText: `Job b19 State: running PID: 60438\n${log}`,
			})
			const res = recordFingerprintAndCheckStall(recent, fp)
			expect(res.stalled).toBe(false)
			recent = res.next
		}
	})

	test("identical calls with identical results still stall despite key order and timing noise", () => {
		const fingerprintWith = (args: Record<string, unknown>, output: string) =>
			computeTurnFingerprint({
				toolCalls: [{ name: "bash", arguments: args }],
				toolErrorCount: 0,
				assistantText: "",
				toolResultText: output,
			})
		const a = fingerprintWith(
			{ command: "npm test", timeout: 30 },
			"3 passed, 0 failed in 0.12s (pid 1234)",
		)
		const b = fingerprintWith(
			{ timeout: 30, command: "npm test" },
			"3 passed, 0 failed in 9.87s (pid 9876)",
		)
		expect(a).toBe(b)

		let recent: string[] = []
		for (let i = 0; i < 4; i++) {
			const res = recordFingerprintAndCheckStall(recent, a)
			recent = res.next
			expect(res.stalled).toBe(i === 3)
		}
	})
})

describe("session restore and mini-task integration", () => {
	function mockContext(entries: unknown[]): ExtensionContext {
		return {
			sessionManager: {
				getBranch: () => entries,
			},
		} as unknown as ExtensionContext
	}

	test("restores latest goal entry and handles clear", () => {
		const g1 = createGoalState({ objective: "First" })
		const g2 = createGoalState({ objective: "Second", verify: true })

		const ctx = mockContext([
			{ type: "custom", customType: GOAL_ENTRY_TYPE, data: { goal: g1 } },
			{ type: "custom", customType: GOAL_ENTRY_TYPE, data: { goal: g2 } },
		])
		const restored = restoreGoal(ctx)
		expect(restored?.objective).toBe("Second")
		expect(restored?.verify).toBe(true)

		const clearedCtx = mockContext([
			{ type: "custom", customType: GOAL_ENTRY_TYPE, data: { goal: g2 } },
			{ type: "custom", customType: GOAL_ENTRY_TYPE, data: { goal: null } },
		])
		expect(restoreGoal(clearedCtx)).toBeNull()
	})

	test("ignores stale completed mini-tasks from before current goal started", () => {
		const newGoal = createGoalState({ objective: "Brand new goal" })
		const ctx = mockContext([
			{
				type: "custom",
				customType: "mini-task-state",
				data: [
					{ id: "old1", title: "Old step 1", status: "completed" },
					{ id: "old2", title: "Old step 2", status: "completed" },
				],
			},
			{
				type: "custom",
				customType: GOAL_ENTRY_TYPE,
				data: { goal: newGoal },
			},
		])
		expect(readMiniTaskProgress(ctx, newGoal.id)).toBeUndefined()

		// Unfinished pre-existing tasks are still visible
		const ctxWithOpen = mockContext([
			{
				type: "custom",
				customType: "mini-task-state",
				data: [
					{ id: "t1", title: "Done", status: "completed" },
					{ id: "t2", title: "Still open", status: "wip" },
				],
			},
			{
				type: "custom",
				customType: GOAL_ENTRY_TYPE,
				data: { goal: newGoal },
			},
		])
		expect(readMiniTaskProgress(ctxWithOpen, newGoal.id)?.completed).toBe(1)
	})

	test("reads mini-task progress from session entries", () => {
		const ctx = mockContext([
			{
				type: "custom",
				customType: "mini-task-state",
				data: [
					{ id: "t1", title: "Inspect", status: "completed" },
					{ id: "t2", title: "Implement", status: "wip" },
					{ id: "t3", title: "Verify", status: "pending" },
				],
			},
		])
		expect(readMiniTaskProgress(ctx)).toEqual({
			total: 3,
			completed: 1,
			wip: 1,
			failed: 0,
			pending: 1,
			currentTitle: "Implement",
		})
	})
})

describe("verification output parser, prompts, and UI", () => {
	test("parses PASS and FAIL verdicts", () => {
		const pass = parseVerificationOutput(
			"Checked all files.\nVERDICT: PASS\nSUMMARY: All requirements met.\nFEEDBACK: none",
		)
		expect(pass).toEqual({
			passed: true,
			summary: "All requirements met.",
		})

		const fail = parseVerificationOutput(
			"VERDICT: FAIL\nSUMMARY: Missing edge case tests.\nFEEDBACK: Add tests for empty input.",
		)
		expect(fail).toEqual({
			passed: false,
			summary: "Missing edge case tests.",
			feedback: "Add tests for empty input.",
		})

		const malformed = parseVerificationOutput("Looks okay to me")
		expect(malformed.passed).toBe(false)
	})

	test("formats continuation, draft, and verification prompts and readable turns", () => {
		const goal = createGoalState({
			objective: "Refactor auth module",
			description: "Refactor auth module",
			budget: { maxTurns: 10 },
			verify: true,
		})
		const tasks = {
			total: 3,
			completed: 1,
			wip: 1,
			failed: 0,
			pending: 1,
			currentTitle: "Update handlers",
		}

		const cont = buildContinuationPrompt({
			goal,
			phase: "continuing",
			tasks,
			hasMiniTaskTool: true,
		})
		expect(cont).toContain("Refactor auth module")
		expect(cont).toContain("Mini tasks: 1/3 done")
		expect(cont).toContain("mini_task_plan")
		expect(cont).toContain("Independent read-only review is enabled")

		const draft = buildDraftPrompt({
			idea: "Add dark mode",
			budgetText: "--turns 10",
			verify: true,
		})
		expect(draft).toContain("Add dark mode")
		expect(draft).toContain("create_goal")

		const verifyPrompt = buildVerificationPrompt({
			goal,
			summary: "Refactored auth",
			evidence: "bun test passed",
			tasks,
		})
		expect(verifyPrompt).toContain("VERDICT: PASS")
		expect(verifyPrompt).toContain("bun test passed")

		expect(formatBudgetSummary(goal.usage, goal.budget)).toBe("0/10 turns")
		expect(formatBudgetSummary(goal.usage, {})).toBe("")
		expect(formatFooterStatus(goal, tasks)).toContain("1/3 tasks")
		expect(formatGoalStatusReport(goal, tasks)).toContain(
			"Refactor auth module",
		)
	})

	test("formatGoalWidgetLines renders bold Goal with status symbol and hides raw prompt", () => {
		const theme = {
			bold: (s: string) => `<b>${s}</b>`,
			fg: (_color: string, s: string) => s,
		} as unknown as Parameters<typeof formatGoalWidgetLines>[2]

		const goal = createGoalState({
			objective: "Raw user prompt that should not appear in widget",
			description: "AI summary",
		})
		const activeLines = formatGoalWidgetLines(goal, undefined, theme, 120)
		expect(activeLines[0]).toBe("<b>Goal</b> ●  AI summary")

		const completeGoal = { ...goal, status: "complete" as const }
		const completeLines = formatGoalWidgetLines(
			completeGoal,
			undefined,
			theme,
			120,
		)
		expect(completeLines[0]).toBe("<b>Goal</b> ✓  AI summary")

		const verifyingLines = formatGoalWidgetLines(goal, undefined, theme, 120, {
			verifying: true,
		})
		expect(verifyingLines[0]).toBe("<b>Goal</b> ◎  AI summary")

		const noDescGoal = createGoalState({
			objective: "Raw user prompt that should not appear in widget",
		})
		const noDescLines = formatGoalWidgetLines(noDescGoal, undefined, theme, 120)
		expect(noDescLines[0]).toBe("<b>Goal</b> ●")
		expect(noDescLines[0]).not.toContain("Raw user prompt")
	})

	test("GoalUiController mounts widget once, avoids duplicate footer status, and emits mount signal", () => {
		let widgetSetCalls = 0
		let mountedEvents = 0
		let renderRequests = 0
		const statuses = new Map<string, string | undefined>()
		const widgets = new Map<string, unknown>()

		const ctx = {
			hasUI: true,
			ui: {
				setStatus(key: string, val: string | undefined) {
					statuses.set(key, val)
				},
				setWidget(key: string, factory: unknown) {
					widgetSetCalls++
					widgets.set(key, factory)
					if (typeof factory === "function") {
						factory(
							{
								requestRender: () => {
									renderRequests++
								},
							},
							{ fg: (_c: string, s: string) => s },
						)
					}
				},
			},
		} as unknown as ExtensionContext

		const controller = new GoalUiController({
			onWidgetMounted: () => {
				mountedEvents++
			},
		})

		const goal = createGoalState({
			objective: "Iterate goal plugin",
			description: "Iterate goal plugin",
			showWidget: true,
		})

		controller.sync(ctx, goal)
		expect(widgetSetCalls).toBe(1)
		expect(mountedEvents).toBe(1)
		expect(statuses.get(GOAL_STATUS_ID)).toBeUndefined()
		expect(widgets.get(GOAL_WIDGET_ID)).toBeDefined()

		// Updating progress re-renders in place instead of re-mounting widget
		goal.usage.turns = 2
		controller.sync(ctx, goal)
		expect(widgetSetCalls).toBe(1)
		expect(renderRequests).toBe(1)
		expect(statuses.get(GOAL_STATUS_ID)).toBeUndefined()

		// Switching widget off clears widget and switches to footer status
		goal.showWidget = false
		controller.sync(ctx, goal)
		expect(widgets.get(GOAL_WIDGET_ID)).toBeUndefined()
		expect(statuses.get(GOAL_STATUS_ID)).toContain("2 turns")
	})
})

describe("goalExtension lifecycle integration", () => {
	function createHarness() {
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx: ExtensionContext) => unknown>
		>()
		const tools = new Map<
			string,
			{ execute: (...args: unknown[]) => Promise<unknown> }
		>()
		const commands = new Map<
			string,
			{ handler: (args: string, ctx: ExtensionContext) => Promise<void> }
		>()
		const entries: Array<{
			type: "custom"
			customType: string
			data: unknown
		}> = []
		const messages: Array<{ message: unknown; options?: unknown }> = []
		const notifications: Array<{ text: string; level: string }> = []
		const emittedEvents: string[] = []
		let activeTools = ["read", "bash", "create_goal", "get_goal", "update_goal"]

		const pi = {
			events: {
				emit(name: string) {
					emittedEvents.push(name)
				},
				on() {},
			},
			on(
				event: string,
				handler: (event: unknown, ctx: ExtensionContext) => unknown,
			) {
				const list = handlers.get(event) ?? []
				list.push(handler)
				handlers.set(event, list)
			},
			registerTool(tool: {
				name: string
				execute: (...args: unknown[]) => Promise<unknown>
			}) {
				tools.set(tool.name, tool)
			},
			registerCommand(
				name: string,
				cmd: {
					handler: (args: string, ctx: ExtensionContext) => Promise<void>
				},
			) {
				commands.set(name, cmd)
			},
			registerMessageRenderer() {},
			appendEntry(customType: string, data: unknown) {
				entries.push({ type: "custom", customType, data })
			},
			sendMessage(message: unknown, options?: unknown) {
				messages.push({ message, options })
			},
			getAllTools: () => [
				{ name: "mini_task_plan" },
				{ name: "create_goal" },
				{ name: "get_goal" },
				{ name: "update_goal" },
			],
			getActiveTools: () => [...activeTools],
			setActiveTools(next: string[]) {
				activeTools = [...next]
			},
		} as unknown as ExtensionAPI

		const ctx = {
			hasUI: true,
			cwd: process.cwd(),
			isIdle: () => true,
			sessionManager: {
				getBranch: () => entries,
			},
			ui: {
				notify(text: string, level = "info") {
					notifications.push({ text, level })
				},
				setStatus() {},
				setWidget() {},
				confirm: async () => true,
			},
		} as unknown as ExtensionContext

		goalExtension(pi)

		const emit = async (eventName: string, event: unknown) => {
			for (const h of handlers.get(eventName) ?? []) {
				await h(event, ctx)
			}
		}

		return {
			ctx,
			tools,
			commands,
			entries,
			messages,
			notifications,
			emittedEvents,
			getActiveTools: () => [...activeTools],
			emit,
		}
	}

	test("handles start, turn accounting, continuation, waiting/wake, abort pause, and completion", async () => {
		const h = createHarness()

		// On session_start with no goal, get_goal/update_goal are hidden
		await h.emit("session_start", {})
		expect(h.getActiveTools()).not.toContain("get_goal")
		expect(h.getActiveTools()).not.toContain("update_goal")

		// Start goal via /goal command with turn budget
		await h.commands.get("goal")!.handler("--turns 3 Ship feature X", h.ctx)
		expect(h.getActiveTools()).toContain("get_goal")
		expect(h.getActiveTools()).toContain("update_goal")
		expect(h.emittedEvents).toContain("goal:widget-mounted")
		expect(h.messages).toHaveLength(1)

		// Turn 1 runs and agent_end queues a continuation
		await h.emit("turn_start", { turnIndex: 0, timestamp: Date.now() })
		await h.emit("turn_end", {
			turnIndex: 0,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Working on step 1" }],
				usage: { input: 100, output: 50, cost: { total: 0.01 } },
			},
			toolResults: [],
		})
		await h.emit("agent_end", {
			messages: [
				{
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: "Working on step 1" }],
				},
			],
		})
		expect(h.messages).toHaveLength(2)

		// Agent marks goal waiting -> agent_end does NOT continue
		await h.tools
			.get("update_goal")!
			.execute(
				"c1",
				{ status: "waiting", reason: "waiting for build" },
				undefined,
				undefined,
				h.ctx,
			)
		await h.emit("agent_end", { messages: [] })
		expect(h.messages).toHaveLength(2)

		// Wake-up triggers before_agent_start -> waiting returns to active
		await h.emit("before_agent_start", {})
		const afterWake = restoreGoal(h.ctx)
		expect(afterWake?.status).toBe("active")

		// Esc interrupt (stopReason: "aborted") pauses the goal
		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "aborted", content: [] }],
		})
		expect(restoreGoal(h.ctx)?.status).toBe("paused")
		expect(h.getActiveTools()).not.toContain("update_goal")

		// Resume via /goal resume
		await h.commands.get("goal")!.handler("resume continue now", h.ctx)
		expect(restoreGoal(h.ctx)?.status).toBe("active")

		// Complete goal via update_goal
		await h.tools.get("update_goal")!.execute(
			"c2",
			{
				status: "complete",
				summary: "Shipped feature X",
				evidence: "bun test passed",
			},
			undefined,
			undefined,
			h.ctx,
		)
		const done = restoreGoal(h.ctx)
		expect(done?.status).toBe("complete")
		expect(done?.summary).toBe("Shipped feature X")
		expect(h.getActiveTools()).not.toContain("update_goal")
	})

	test("wake-up delivered as a follow-up continuation (no before_agent_start) reactivates a waiting goal", async () => {
		const h = createHarness()
		await h.commands.get("goal")!.handler("Ship feature X", h.ctx)

		const turn = async (index: number, text: string) => {
			await h.emit("turn_start", { turnIndex: index, timestamp: Date.now() })
			await h.emit("turn_end", {
				turnIndex: index,
				message: {
					role: "assistant",
					content: [{ type: "text", text }],
					usage: { input: 100, output: 50 },
				},
				toolResults: [],
			})
		}
		const agentEnds = () =>
			h.emit("agent_end", {
				messages: [{ role: "assistant", stopReason: "stop", content: [] }],
			})

		// The agent starts a bg_cmd, marks the goal waiting and ends its run.
		await turn(0, "Starting build")
		await h.tools
			.get("update_goal")!
			.execute(
				"c1",
				{ status: "waiting", reason: "waiting for build" },
				undefined,
				undefined,
				h.ctx,
			)
		await agentEnds()
		expect(h.messages).toHaveLength(1)
		expect(restoreGoal(h.ctx)?.status).toBe("waiting")

		// A longrun/subagent wake-up arrives while the run is still finishing. Pi
		// queues it as a follow-up and drains it with agent.continue(), which emits
		// agent_start + turn_start but NOT before_agent_start.
		await h.emit("agent_start", {})
		expect(restoreGoal(h.ctx)?.status).toBe("active")

		// The wake-up turn is accounted and the goal keeps continuing afterwards.
		await turn(1, "Build finished, checking output")
		expect(restoreGoal(h.ctx)?.usage.turns).toBe(2)
		await agentEnds()
		expect(h.messages).toHaveLength(2)
		expect(restoreGoal(h.ctx)?.usage.continuations).toBe(1)
	})

	test("keeps working through consecutive text-less command_run turns instead of pausing as stalled", async () => {
		const h = createHarness()
		await h.commands.get("goal")!.handler("Ship feature X", h.ctx)

		// Real sequence from a stalled-by-mistake session: the model audits code with
		// one command_run per turn and no prose. Only the arguments differ.
		const batches = [
			[{ command_type: "bash", parameters: { command: "git log -1" } }],
			[{ command_type: "bash", parameters: { command: "rg -n foo bot/src" } }],
			[
				{
					command_type: "read",
					parameters: { path: "bot/src/risk.rs", offset: 360 },
				},
			],
			[
				{
					command_type: "read",
					parameters: { path: "bot/src/dag_live.rs", offset: 675 },
				},
			],
			[{ command_type: "edit", parameters: { path: "bot/src/risk.rs" } }],
		]
		for (const [i, commands] of batches.entries()) {
			await h.emit("turn_start", { turnIndex: i, timestamp: Date.now() })
			await h.emit("turn_end", {
				turnIndex: i,
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{
							type: "toolCall",
							id: `call-${i}`,
							name: "command_run",
							arguments: { commands },
						},
					],
					usage: { input: 100, output: 20 },
				},
				toolResults: [
					{
						role: "toolResult",
						toolCallId: `call-${i}`,
						toolName: "command_run",
						isError: false,
						content: [
							{ type: "text", text: `command_run: ${commands.length} ok` },
						],
					},
				],
			})
			expect(restoreGoal(h.ctx)?.status).toBe("active")
		}

		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "stop", content: [] }],
		})
		expect(h.messages).toHaveLength(2)
		expect(h.notifications).toEqual([])
	})

	test("pauses active goal on reload and enforces turn budget with top-up resume", async () => {
		const h = createHarness()
		await h.commands.get("goal")!.handler("--turns 1 Quick task", h.ctx)

		// Simulate reload via session_start -> active goal auto-pauses
		await h.emit("session_start", {})
		expect(restoreGoal(h.ctx)?.status).toBe("paused")

		// Resume and exhaust turn budget
		await h.commands.get("goal")!.handler("resume", h.ctx)
		await h.emit("turn_start", { turnIndex: 0, timestamp: Date.now() })
		await h.emit("turn_end", {
			turnIndex: 0,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Did 1 turn" }],
				usage: { input: 50, output: 50 },
			},
			toolResults: [],
		})
		expect(restoreGoal(h.ctx)?.status).toBe("budget_reached")

		// Resume without top-up is rejected
		await h.commands.get("goal")!.handler("resume", h.ctx)
		expect(restoreGoal(h.ctx)?.status).toBe("budget_reached")

		// Resume with --add-turns succeeds
		await h.commands.get("goal")!.handler("resume --add-turns 2", h.ctx)
		const resumed = restoreGoal(h.ctx)
		expect(resumed?.status).toBe("active")
		expect(resumed?.budget.maxTurns).toBe(3)
	})

	test("does not burn turn budget on aborted turn before agent_end pauses", async () => {
		const h = createHarness()
		await h.commands.get("goal")!.handler("--turns 1 Careful task", h.ctx)

		await h.emit("turn_start", { turnIndex: 0, timestamp: Date.now() })
		await h.emit("turn_end", {
			turnIndex: 0,
			message: {
				role: "assistant",
				stopReason: "aborted",
				content: [],
			},
			toolResults: [],
		})
		expect(restoreGoal(h.ctx)?.usage.turns).toBe(0)
		expect(restoreGoal(h.ctx)?.status).toBe("active")

		await h.emit("agent_end", {
			messages: [{ role: "assistant", stopReason: "aborted", content: [] }],
		})
		expect(restoreGoal(h.ctx)?.status).toBe("paused")
		expect(restoreGoal(h.ctx)?.reason).toBe("interrupted by user")
	})
})
