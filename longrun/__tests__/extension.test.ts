import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	RegisteredCommand,
} from "@earendil-works/pi-coding-agent"
import longrunExtension from "../index"
import type { BackgroundJob } from "../types"

interface SentMessageRecord {
	message: {
		customType: string
		content: string
		display: boolean
		details?: unknown
	}
	options?: {
		triggerTurn?: boolean
		deliverAs?: "steer" | "followUp" | "nextTurn"
	}
}

type EventHandlerFn = (
	event: Record<string, unknown>,
	ctx: ExtensionContext,
) => Promise<unknown> | unknown

interface StubTool {
	name: string
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: ExtensionContext,
	) => Promise<AgentToolResult<unknown>>
}

function createStubHarness(cwd: string) {
	const handlers = new Map<string, EventHandlerFn[]>()
	const tools = new Map<string, StubTool>()
	const commands = new Map<
		string,
		Omit<RegisteredCommand, "name" | "sourceInfo">
	>()
	const shortcuts = new Map<
		string,
		(ctx: ExtensionContext) => Promise<void> | void
	>()
	const sentMessages: SentMessageRecord[] = []
	const notifications: Array<{ message: string; type?: string }> = []
	const statuses = new Map<string, string | undefined>()
	const widgets = new Map<string, unknown>()
	let idle = true

	const pi = {
		on(event: string, handler: EventHandlerFn) {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		},
		registerTool(tool: StubTool) {
			tools.set(tool.name, tool)
		},
		registerCommand(
			name: string,
			opts: Omit<RegisteredCommand, "name" | "sourceInfo">,
		) {
			commands.set(name, opts)
		},
		registerShortcut(
			key: string,
			opts: { handler: (ctx: ExtensionContext) => Promise<void> | void },
		) {
			shortcuts.set(key, opts.handler)
		},
		registerMessageRenderer() {},
		sendMessage(
			message: SentMessageRecord["message"],
			options?: SentMessageRecord["options"],
		) {
			sentMessages.push({ message, options })
		},
	} as unknown as ExtensionAPI

	const ctx = {
		cwd,
		mode: "rpc",
		hasUI: true,
		isIdle: () => idle,
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type })
			},
			setStatus(key: string, text: string | undefined) {
				statuses.set(key, text)
			},
			setWidget(key: string, content: unknown) {
				widgets.set(key, content)
			},
			theme: {
				fg: (_color: string, t: string) => t,
				bold: (t: string) => t,
			},
		},
	} as unknown as ExtensionCommandContext

	async function emit(event: string, payload: Record<string, unknown> = {}) {
		for (const h of handlers.get(event) ?? []) {
			await h({ type: event, ...payload }, ctx)
		}
	}

	return {
		pi,
		ctx,
		tools,
		commands,
		shortcuts,
		sentMessages,
		notifications,
		statuses,
		widgets,
		setIdle(value: boolean) {
			idle = value
		},
		emit,
	}
}

describe("longrunExtension integration", () => {
	let testDir: string

	beforeEach(() => {
		testDir = fs.mkdtempSync(join(tmpdir(), "pi-longrun-ext-"))
	})

	afterEach(() => {
		fs.rmSync(testDir, { recursive: true, force: true })
	})

	test("registers tools, /ps, /schedule, tracks foreground bash, and delivers wake messages", async () => {
		const h = createStubHarness(testDir)
		longrunExtension(h.pi, {
			baseDir: testDir,
			wakePollMs: 30,
			matchDebounceMs: 40,
			killGraceMs: 150,
		})

		expect(h.tools.has("bg_cmd")).toBe(true)
		expect(h.tools.has("schedule_task")).toBe(true)
		expect(h.commands.has("ps")).toBe(true)
		expect(h.commands.has("schedule")).toBe(true)
		expect(h.shortcuts.has("ctrl+alt+j")).toBe(true)

		await h.emit("session_start", { reason: "startup" })

		// 1. Track foreground bash execution
		await h.emit("tool_execution_start", {
			toolCallId: "fg-1",
			toolName: "bash",
			args: { command: "sleep 10" },
		})
		expect(h.statuses.get("longrun")).toContain("1 cmd")
		expect(h.widgets.size).toBe(0)
		await h.emit("tool_execution_end", {
			toolCallId: "fg-1",
			toolName: "bash",
			result: {},
			isError: false,
		})
		expect(h.statuses.get("longrun")).toBeUndefined()

		// 2. Agent starts a background command via `bg_cmd` that calls `pi_wake` and exits
		const bgTool = h.tools.get("bg_cmd")!
		await expect(
			bgTool.execute(
				"call-invalid",
				{ action: "start" },
				undefined,
				undefined,
				h.ctx,
			),
		).rejects.toThrow("`command` is required")

		const startResult = await bgTool.execute(
			"call-1",
			{
				action: "start",
				command: 'pi_wake "migration halfway"; echo "all done"',
				name: "migrate",
				wakeOnExit: true,
			},
			undefined,
			undefined,
			h.ctx,
		)
		expect(startResult.content[0]).toEqual(
			expect.objectContaining({ type: "text" }),
		)

		// Wait for both `command_signal` and `job_exit` wake messages
		const deadline = Date.now() + 5_000
		while (h.sentMessages.length < 2 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 25))
		}

		expect(h.sentMessages.length).toBeGreaterThanOrEqual(2)
		expect(
			h.sentMessages.some(
				(m) =>
					m.options?.triggerTurn === true &&
					m.message.content.includes("migration halfway"),
			),
		).toBe(true)
		expect(
			h.sentMessages.some(
				(m) =>
					m.options?.triggerTurn === true &&
					m.message.content.includes("exited with code 0"),
			),
		).toBe(true)

		// 3. `/schedule watch b1 10s` + `/schedule run s1` triggers a scheduled check wake
		const schedCmd = h.commands.get("schedule")!
		await schedCmd.handler("watch b1 10s Verify migration logs", h.ctx)
		expect(
			h.notifications.some((n) => n.message.includes("Scheduled check s1")),
		).toBe(true)

		expect(h.statuses.get("longrun")).toBe("◇ 1 sched")
		expect(h.widgets.size).toBe(0)

		const comps = schedCmd.getArgumentCompletions?.("run ")
		expect(comps).not.toBeNull()

		const beforeCount = h.sentMessages.length
		await schedCmd.handler("run s1", h.ctx)
		expect(h.sentMessages.length).toBe(beforeCount + 1)
		expect(h.sentMessages.at(-1)?.message.content).toContain(
			"Verify migration logs",
		)

		// 4. Clean teardown on session_shutdown
		await h.emit("session_shutdown", { reason: "quit" })
		expect(h.statuses.get("longrun")).toBeUndefined()
	})

	for (const phase of ["tools", "final answer", "abort"]) {
		test(`batch busy exits once during ${phase}`, async () => {
			const withTools = phase === "tools"
			const aborted = phase === "abort"
			const h = createStubHarness(testDir)
			longrunExtension(h.pi, { baseDir: testDir })
			await h.emit("session_start")
			h.setIdle(false)
			const bg = h.tools.get("bg_cmd")!
			try {
				for (const job of [
					{ command: "echo done" },
					{ command: "exit 7" },
					{ command: "sleep 10", timeoutSeconds: 0.1 },
				]) {
					await bg.execute(
						job.command,
						{ action: "start", ...job },
						undefined,
						undefined,
						h.ctx,
					)
				}
				const deadline = Date.now() + 2_000
				while (h.statuses.get("longrun") && Date.now() < deadline) {
					await Bun.sleep(10)
				}
				expect(h.statuses.get("longrun")).toBeUndefined()
				expect(h.sentMessages).toHaveLength(0)
				if (withTools) {
					await h.emit("turn_end", { toolResults: [{}] })
					expect(h.sentMessages).toHaveLength(1)
				}
				await h.emit("turn_end", { toolResults: [] })
				h.setIdle(true)
				await h.emit("agent_settled", { aborted })
				await h.emit("agent_settled")
				expect(h.sentMessages).toHaveLength(1)
				const { message, options } = h.sentMessages[0]!
				expect(options?.deliverAs).toBe(withTools ? "steer" : "followUp")
				expect(options?.triggerTurn).toBe(!aborted)
				expect(message.content).toContain("[longrun:job_timeout] b3 timed out")
				expect(message.content).toContain("b1 exited with code 0")
				expect(message.content).toContain("b2 exited with code 7")
			} finally {
				await h.emit("session_shutdown")
			}
		})
	}

	for (const read of [
		{ lines: 1 },
		{ sinceLastRead: true },
		{ grep: "done" },
	]) {
		test(`finished logs consume only that job's queued exit ${JSON.stringify(read)}`, async () => {
			const h = createStubHarness(testDir)
			longrunExtension(h.pi, { baseDir: testDir, matchDebounceMs: 10_000 })
			await h.emit("session_start")
			h.setIdle(false)
			const bg = (params: Record<string, unknown>) =>
				h.tools
					.get("bg_cmd")!
					.execute("call", params, undefined, undefined, h.ctx)
			try {
				await bg({
					action: "start",
					command: "echo READY; echo done",
					wakeOnMatch: "READY",
					wakeNote: "check the report",
				})
				await bg({ action: "start", command: "exit 7" })
				const deadline = Date.now() + 2_000
				while (h.statuses.get("longrun") && Date.now() < deadline) {
					await Bun.sleep(10)
				}
				expect(h.statuses.get("longrun")).toBeUndefined()
				const result = await bg({ action: "logs", id: "b1", ...read })
				await expect(
					bg({ action: "logs", id: "b2", grep: "/[/" }),
				).rejects.toThrow()
				await h.emit("turn_end", { toolResults: [result] })
				h.setIdle(true)
				await h.emit("agent_settled")
				expect(h.sentMessages).toHaveLength(1)
				const wake = h.sentMessages[0]!.message.content
				expect(wake).toContain("b2 exited with code 7")
				expect(wake).not.toContain("b1 exited")
				const content = result.content[0]!
				if (content.type !== "text") throw new Error("Expected text logs")
				expect(content.text).toContain("State: exited (exitCode=0)")
				expect(content.text).toContain("Note: check the report")
				expect(content.text).toContain("> READY")
			} finally {
				await h.emit("session_shutdown")
			}
		})
	}

	test("reading a running job does not suppress a later timeout", async () => {
		const h = createStubHarness(testDir)
		longrunExtension(h.pi, { baseDir: testDir })
		await h.emit("session_start")
		h.setIdle(false)
		const bg = (params: Record<string, unknown>) =>
			h.tools
				.get("bg_cmd")!
				.execute("call", params, undefined, undefined, h.ctx)
		try {
			await bg({ action: "start", command: "sleep 10", timeoutSeconds: 0.1 })
			const result = await bg({ action: "logs", id: "b1" })
			const deadline = Date.now() + 2_000
			while (h.statuses.get("longrun") && Date.now() < deadline) {
				await Bun.sleep(10)
			}
			await h.emit("turn_end", { toolResults: [result] })
			expect(h.sentMessages).toHaveLength(1)
			expect(h.sentMessages[0]!.message.content).toContain("b1 timed out")
		} finally {
			await h.emit("session_shutdown")
		}
	})

	for (const exitBeforeSettle of [false, true]) {
		test(
			exitBeforeSettle
				? "exit supersedes queued matches"
				: "only the latest match wakes after settling",
			async () => {
				const h = createStubHarness(testDir)
				longrunExtension(h.pi, { baseDir: testDir, matchDebounceMs: 10 })
				await h.emit("session_start")
				h.setIdle(false)
				const bg = (params: Record<string, unknown>) =>
					h.tools
						.get("bg_cmd")!
						.execute("call", params, undefined, undefined, h.ctx)

				async function waitForJob(predicate: (job: BackgroundJob) => boolean) {
					const deadline = Date.now() + 2_000
					while (Date.now() < deadline) {
						const result = await bg({ action: "list" })
						const job = (result.details as { jobs: BackgroundJob[] }).jobs[0]
						if (job && predicate(job)) return
						await Bun.sleep(10)
					}
					throw new Error("Timed out waiting for background job state")
				}

				try {
					await bg({
						action: "start",
						command:
							"echo READY-first; while [ ! -f next ]; do sleep 0.02; done; echo READY-latest; while [ ! -f finish ]; do sleep 0.02; done",
						wakeOnMatch: "READY",
					})
					await waitForJob((job) => job.wakeCount === 1)
					expect(h.statuses.get("longrun")).toBe("● 1 cmd (b1)")
					fs.writeFileSync(join(testDir, "next"), "")
					await waitForJob((job) => job.wakeCount === 2)
					expect(h.sentMessages).toHaveLength(0)

					if (exitBeforeSettle) {
						fs.writeFileSync(join(testDir, "finish"), "")
						await waitForJob((job) => job.state === "exited")
					}
					h.setIdle(true)
					await h.emit("agent_settled")
					await h.emit("agent_settled")
					expect(h.sentMessages).toHaveLength(1)
					const { message, options } = h.sentMessages[0]!
					expect(options).toEqual({ triggerTurn: true, deliverAs: "followUp" })
					if (exitBeforeSettle) {
						expect(message.content).toStartWith("[longrun:job_exit]")
					} else {
						expect(message.display).toBe(false)
						expect(message.content).toContain(
							"Matched output:\n  > READY-latest\n",
						)
					}
				} finally {
					await h.emit("session_shutdown")
				}
			},
		)
	}
})
