import { expect, test } from "bun:test"
import { SessionManager, type Theme } from "@earendil-works/pi-coding-agent"
import { visibleWidth } from "@earendil-works/pi-tui"
import { createMiniTaskExtension } from "./index.ts"
import type { HeadlessSpawn } from "./runner.ts"

// SAFETY: These are the only theme methods the Mini Task renderers use.
const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme

function harness(options?: {
	spawnHeadless?: HeadlessSpawn
	exec?: (
		bin: string,
		args: string[],
	) => Promise<{ code: number; stdout: string; stderr: string }>
}) {
	const sessionManager = SessionManager.inMemory()
	const extension = createMiniTaskExtension({
		spawnHeadless: options?.spawnHeadless,
	})
	type RenderedResult = {
		content: { type: "text"; text: string }[]
		details: { label: string }
		terminate?: boolean
	}
	type Tool = {
		execute(
			id: string,
			params: object,
			signal: undefined,
			update: undefined,
			ctx: unknown,
		): Promise<RenderedResult>
		renderResult(
			value: RenderedResult,
			options: { expanded: boolean },
			theme: Theme,
			context: { isError: boolean },
		): { render(width: number): string[] }
	}
	type Handler = (event: object, ctx: unknown) => unknown
	const tools = new Map<string, Tool>()
	const handlers = new Map<string, Handler>()
	const commands = new Map<
		string,
		(arg: string, ctx: unknown) => Promise<void>
	>()
	const listeners = new Map<string, Set<(payload: unknown) => void>>()
	const dispatches: [string, unknown][] = []
	const messages: unknown[] = []
	const emit = (name: string, event = {}) => handlers.get(name)?.(event, ctx)
	const events = {
		get(name: string) {
			const entries = listeners.get(name) ?? new Set()
			listeners.set(name, entries)
			return entries
		},
		on(name: string, callback: (payload: unknown) => void) {
			this.get(name).add(callback)
			return () => this.get(name).delete(callback)
		},
		emit(name: string, payload: unknown) {
			for (const callback of this.get(name)) callback(payload)
		},
	}
	let cancelNavigation = false
	type Widget = (
		tui: undefined,
		theme: Theme,
	) => { render(width: number): string[] }
	let widget: Widget | undefined
	const ctx = {
		isIdle: () => true,
		cwd: process.cwd(),
		hasUI: true,
		sessionManager,
		ui: {
			setWidget(_key: string, factory: Widget | undefined) {
				widget = factory
			},
			notify() {},
		},
		async waitForIdle() {},
		async navigateTree(targetId: string, options: { summarize: boolean }) {
			if (cancelNavigation) return { cancelled: true }
			expect(options.summarize).toBe(true)
			const response = emit("session_before_tree", {
				preparation: { targetId },
			}) as { summary: { summary: string; details: unknown } }
			sessionManager.branchWithSummary(
				targetId,
				response.summary.summary,
				response.summary.details,
				true,
			)
			emit("session_tree")
			return { cancelled: false }
		},
	}
	// SAFETY: This stand-in supplies the extension API methods exercised by these tests.
	extension({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (
			name: string,
			command: { handler: (arg: string, ctx: unknown) => Promise<void> },
		) => commands.set(name, command.handler),
		registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
		appendEntry: (name: string, data: unknown) =>
			sessionManager.appendCustomEntry(name, data),
		sendUserMessage: (value: string, options: unknown) =>
			dispatches.push([value, options]),
		sendMessage: (value: unknown) => messages.push(value),
		exec:
			options?.exec ??
			(async () => ({ code: 1, stdout: "", stderr: "not in rex" })),
		events,
	} as unknown as Parameters<typeof extension>[0])
	emit("session_start")
	const call = (name: string, params = {}) => {
		const tool = tools.get(`mini_task_${name}`)
		if (!tool) throw new Error(`Missing tool ${name}`)
		return tool.execute(name, params, undefined, undefined, ctx)
	}
	return {
		emit,
		call,
		events,
		sessionManager,
		dispatches,
		messages,
		cancelRewind: () => {
			cancelNavigation = true
		},
		rewind: () => commands.get("mini-task-handoff")?.("", ctx),
		status: async () => (await call("tree")).content[0]?.text ?? "",
		widget: (width: number) => widget?.(undefined, plainTheme).render(width),
		receipt: (
			name: string,
			value: RenderedResult,
			width: number,
			expanded = false,
		) =>
			tools
				.get(`mini_task_${name}`)
				?.renderResult(value, { expanded }, plainTheme, { isError: false })
				.render(width),
	}
}

test("the editor widget keeps distinct task type icons visible beside long CJK titles", async () => {
	const { call, widget } = harness()
	const title = "检查任务列表在窄终端中的显示效果"
	await call("plan", {
		tasks: [
			{ ...first, title },
			{ ...second, title, kind: "travel" },
			{ ...child, title },
			{ ...child, id: "background", title, async: true },
		],
	})
	const lines = widget(26) ?? []
	expect(lines.slice(1).map((line) => line.trim().split(/ {2,}/)[0])).toEqual([
		"○ [=]",
		"○ [<]",
		"○ [+]",
		"○ [>]",
	])
	expect(
		lines.slice(1).map((line) => visibleWidth(line.split("检")[0] ?? "")),
	).toEqual([9, 9, 9, 9])
	expect(lines.every((line) => visibleWidth(line) <= 26)).toBe(true)
})

test("restores a legacy task whose parent was removed by replanning", async () => {
	const { call, emit, sessionManager, status, widget } = harness()
	sessionManager.appendCustomEntry("mini-task-plan", { tasks: [first] })
	sessionManager.appendCustomEntry("mini-task-start", {
		id: first.id,
		parentId: "old-parent",
	})
	emit("session_start")

	expect(widget(60)).toEqual(["Mini tasks  0/1 done  ▾", "  ● [<]  First"])
	await call("handoff", { id: first.id, summary: "Finished" })
	expect(await status()).toContain("1/1 done")
})

test("the travel receipt stays on one line and reveals the summary when expanded", async () => {
	const { call, receipt } = harness()
	await call("plan", {
		tasks: [
			{ ...first, kind: "travel", title: "检查任务列表在窄终端中的显示效果" },
		],
	})
	await call("start", { id: first.id })
	const handoff = await call("handoff", {
		id: first.id,
		summary: "Keep this finding in context.",
	})
	const lines = receipt("handoff", handoff, 26) ?? []
	expect(lines).toHaveLength(1)
	expect(lines[0]).toContain("↶ Rewinding context")
	expect(visibleWidth(lines[0] ?? "")).toBeLessThanOrEqual(26)
	expect(receipt("handoff", handoff, 80, true)?.join("\n")).toContain(
		"Keep this finding in context.",
	)
})

const first = { id: "a", title: "First" }
const second = { id: "b", title: "Second" }
const child = {
	id: "child",
	title: "Child",
	kind: "subagent",
	agent: "worker",
	description: "Inspect the input",
}

test("rejects jumping ahead in the plan or starting an active task twice", async () => {
	const { call } = harness()
	await call("plan", { tasks: [first, second] })
	await expect(call("start", { id: "b" })).rejects.toThrow("Start a before b")
	await call("start", { id: "a" })
	await expect(call("start", { id: "a" })).rejects.toThrow("already wip")
	await expect(call("start", { id: "b" })).rejects.toThrow("Finish a")
	await call("done", { id: "a" })
	await call("start", { id: "b" })
})

test("persists the final todo completion across branch reload", async () => {
	const { emit, call, status, dispatches } = harness()
	await call("plan", { tasks: [first] })
	await call("start", { id: "a" })
	await call("done", { id: "a" })
	emit("session_tree")
	expect(await status()).toContain("✓ a: First")
	expect(dispatches).toEqual([])
})

test("rewind retains the plan and completed nested tasks, and injects the summary", async () => {
	const { call, sessionManager, status, rewind, dispatches, messages } =
		harness()
	await call("plan", {
		tasks: [
			{ ...first, kind: "travel" },
			{ ...second, parent_id: "a" },
		],
	})
	await call("start", { id: "a" })
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "start",
		toolName: "mini_task_start",
		content: [],
		isError: false,
		timestamp: 0,
	})
	await expect(call("handoff", { summary: "Too early" })).rejects.toThrow(
		"Finish b",
	)
	await call("start", { id: "b" })
	await call("done", { id: "b" })
	const workEntry = sessionManager.appendCustomEntry(
		"test-work",
		"Detailed working history",
	)
	const handoff = await call("handoff", { id: "a", summary: "Kept result" })
	expect(handoff.terminate).toBe(true)
	expect(dispatches).toEqual([
		[
			"/mini-task-handoff",
			{ deliverAs: "followUp", expandPromptTemplates: true },
		],
	])
	await rewind()
	expect(
		sessionManager.getBranch().some((entry) => entry.id === workEntry),
	).toBe(false)
	expect(
		sessionManager
			.getBranch()
			.some(
				(entry) =>
					entry.type === "branch_summary" &&
					entry.summary.includes("Kept result"),
			),
	).toBe(true)
	expect(await status()).toContain("2/2 done")
	expect(messages).toEqual([])
})

test.each(["before handoff", "while waiting for idle"])(
	"travel preserves user input received %s",
	async (when) => {
		const { call, emit, sessionManager, status, rewind, dispatches } = harness()
		sessionManager.appendCustomEntry("mini-task-plan", { tasks: [first] })
		sessionManager.appendCustomEntry("mini-task-start", { id: first.id })
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "start",
			toolName: "codemode",
			content: [],
			isError: false,
			timestamp: 0,
		})
		emit("session_start")
		const appendUser = () =>
			sessionManager.appendMessage({
				role: "user",
				content: "Continue with implementation",
				timestamp: 0,
			})
		let userEntry = when === "before handoff" ? appendUser() : undefined
		const handoff = await call("handoff", {
			id: first.id,
			summary: "Inspection complete",
		})
		if (userEntry) {
			expect(dispatches).toEqual([])
			expect(handoff.content[0]?.text).toContain("Inspection complete")
		} else {
			userEntry = appendUser()
		}
		await rewind()
		const branch = sessionManager.getBranch()
		expect(branch.some((entry) => entry.id === userEntry)).toBe(true)
		expect(branch.some((entry) => entry.type === "branch_summary")).toBe(false)
		expect(await status()).toContain("1/1 done")
	},
)

test("a cancelled rewind leaves the task completed on the original branch", async () => {
	const { call, emit, status, rewind, cancelRewind } = harness()
	await call("plan", { tasks: [{ ...first, kind: "travel" }] })
	await call("start", { id: "a" })
	await call("handoff", { summary: "Done" })
	cancelRewind()
	await rewind()
	emit("session_tree")
	expect(await status()).toContain("✓ a: First")
})

test("the final-turn reminder is bounded and never marks open work done", async () => {
	const { call, emit, status } = harness()
	await call("plan", { tasks: [first] })
	await call("start", { id: "a" })
	const final = {
		outcome: "completed",
		continue: false,
		context: { canContinue: true },
		entries: [],
	}
	expect(emit("agent_before_settle", final)).toMatchObject({ continue: true })
	expect(emit("agent_before_settle", final)).toBeUndefined()
	expect(await status()).toContain("● a: First")
})

test("synchronous subagent returns output and records completion", async () => {
	let spawnedCmd: string[] = []
	const { call, status } = harness({
		spawnHeadless: (command) => {
			spawnedCmd = command
			return {
				done: Promise.resolve({
					code: 0,
					stdout: "Child output",
					stderr: "",
				}),
				kill: () => {},
			}
		},
	})
	await call("plan", { tasks: [child] })
	expect((await call("start", { id: child.id })).content[0]?.text).toBe(
		"Child output",
	)
	expect(spawnedCmd).toContain("-p")
	expect(spawnedCmd).toContain(child.description)
	expect(await status()).toContain("✓ child: Child")
})

test("async subagent blocks dependents only, then marks its run done on completion", async () => {
	let resolveChild!: (value: {
		code: number
		stdout: string
		stderr: string
	}) => void
	const { call, status, emit } = harness({
		spawnHeadless: () => ({
			done: new Promise((resolve) => {
				resolveChild = resolve
			}),
			kill: () => {},
		}),
	})
	await call("plan", {
		tasks: [
			{ ...child, async: true },
			first,
			{ ...second, depends_on: [child.id] },
		],
	})
	await call("start", { id: child.id })
	await call("start", { id: "a" })
	await call("done", { id: "a" })
	await expect(call("start", { id: "b" })).rejects.toThrow(
		"blocked until child completes",
	)
	emit("session_tree")
	resolveChild({ code: 0, stdout: "Async output", stderr: "" })
	await Bun.sleep(10)
	await call("start", { id: "b" })
	expect(await status()).toContain("✓ child: Child")
})

test("failed subagent keeps the task retryable", async () => {
	const { call, status } = harness({
		spawnHeadless: () => ({
			done: Promise.resolve({ code: 1, stdout: "", stderr: "boom" }),
			kill: () => {},
		}),
	})
	await call("plan", { tasks: [child] })
	await expect(call("start", { id: child.id })).rejects.toThrow("boom")
	expect(await status()).toContain("! child: Child")
})

test("auto-clears a fully completed plan when the next user turn starts", async () => {
	const { call, emit, status, widget } = harness()
	await call("plan", { tasks: [first, second] })
	await call("start", { id: "a" })
	await call("done", { id: "a" })

	// Unfinished plan is preserved on a new user turn.
	await emit("before_agent_start", { prompt: "keep going" })
	expect(await status()).toContain("1/2 done")

	await call("start", { id: "b" })
	await call("done", { id: "b" })
	expect(widget(60)).toBeDefined()

	// Custom continuation (no prompt) does not clear the completed plan.
	await emit("before_agent_start", { messageType: "custom" })
	expect(await status()).toContain("2/2 done")

	// Next user turn clears and persists the empty plan.
	await emit("before_agent_start", {
		messageType: "user",
		prompt: "something new",
	})
	expect(widget(60)).toBeUndefined()
	emit("session_tree")
	expect(await status()).toBe("Mini tasks  0/0 done")
})
