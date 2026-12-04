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
		isIdle: () => true,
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
		expect(h.widgets.get("longrun")).toEqual([
			"Long run  1 running",
			expect.stringMatching(/^ {2}● \[=\] {2}sleep 10 {2}\S+$/),
		])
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

		expect(h.widgets.get("longrun")).toEqual([
			"Long run  1 scheduled",
			expect.stringMatching(/^ {2}○ \[@\] {2}watch:b1 {2}/),
		])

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
})
