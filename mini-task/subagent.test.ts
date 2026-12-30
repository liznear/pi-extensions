import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { SessionManager, type Theme } from "@earendil-works/pi-coding-agent"
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui"
import { createMiniTaskExtension } from "./index.ts"
import {
	discoverProfiles,
	parseProfileMarkdown,
	resolveProfile,
} from "./profiles.ts"
import type { HeadlessSpawn } from "./runner.ts"
import {
	branchName,
	lastAssistantText,
	nextStatus,
	piArgs,
	reportedState,
	STATUS_ICON,
	summarize,
	teamNote,
	toAgentName,
	validateName,
	worktreeDir,
	writeForkedSession,
} from "./team.ts"
import { layoutUnified, rowAt } from "./widget.ts"

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme

describe("profiles", () => {
	test("parses frontmatter fields including tools list and system prompt body", () => {
		const parsed = parseProfileMarkdown(
			[
				"---",
				"name: security",
				"description: Audit security issues",
				"model: anthropic/claude-sonnet",
				"thinking: high",
				"tools: read, grep, find",
				"---",
				"Inspect carefully for vulnerabilities.",
			].join("\n"),
			"fallback",
		)
		expect(parsed).toEqual({
			name: "security",
			description: "Audit security issues",
			model: "anthropic/claude-sonnet",
			thinking: "high",
			tools: ["read", "grep", "find"],
			systemPrompt: "Inspect carefully for vulnerabilities.",
		})
	})

	test("discovers built-ins and lets user/project profiles override them", () => {
		const root = mkdtempSync(join(tmpdir(), "subagent-profiles-"))
		const userDir = join(root, "user")
		const projectDir = join(root, "project")
		mkdirSync(userDir, { recursive: true })
		mkdirSync(projectDir, { recursive: true })
		writeFileSync(
			join(userDir, "scout.md"),
			"---\nname: scout\nmodel: user-model\n---\nUser scout",
		)
		writeFileSync(
			join(projectDir, "scout.md"),
			"---\nname: scout\nmodel: project-model\n---\nProject scout",
		)
		writeFileSync(
			join(projectDir, "custom.md"),
			"---\nname: custom\nallowed_tools:\n  - read\n  - ls\n---\nCustom body",
		)
		const profiles = discoverProfiles(root, { userDir, projectDir })
		expect(profiles.map((p) => p.name)).toContain("worker")
		expect(
			resolveProfile("scout", root, { userDir, projectDir }),
		).toMatchObject({
			model: "project-model",
			source: "project",
		})
		expect(
			resolveProfile("custom", root, { userDir, projectDir }),
		).toMatchObject({
			tools: ["read", "ls"],
			source: "project",
		})
	})
})

describe("team helpers", () => {
	test("maps Pi program_status states and idle transitions", () => {
		expect(nextStatus("starting", "working")).toEqual({ status: "running" })
		expect(nextStatus("running", "blocked", "Allow?")).toEqual({
			status: "needs input",
			detail: "Allow?",
		})
		expect(nextStatus("running", "done")).toEqual({ status: "done" })
		expect(nextStatus("running", "error", "boom")).toEqual({
			status: "failed",
			detail: "boom",
		})
		expect(nextStatus("starting", "idle")).toEqual({})
		expect(nextStatus("running", "idle")).toEqual({
			status: "done",
			detail: "cancelled",
		})
		expect(reportedState('{"records":[{"state":"working"}]}')).toEqual({
			state: "working",
			msg: undefined,
		})
	})

	test("parses last assistant text from JSONL", () => {
		const jsonl = [
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "old" }],
				},
			}),
			JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "final answer" }],
				},
			}),
		].join("\n")
		expect(lastAssistantText(jsonl)).toBe("final answer")
	})

	test("validates and normalizes agent names, branches, and worktrees", () => {
		expect(() => validateName("auth-2")).not.toThrow()
		expect(() => validateName("Bad Name")).toThrow("invalid agent name")
		expect(toAgentName("Fix_Auth")).toBe("fix-auth")
		expect(toAgentName("check", new Set(["check"]))).toBe("check-2")
		expect(branchName("auth")).toBe("subagent/auth")
		expect(worktreeDir("/Users/me/app", "auth")).toBe(
			`${process.env.HOME}/.pi-subagent/worktrees/app/auth`,
		)
	})

	test("builds piArgs for headless, profile, model, tools, and forked session", () => {
		expect(
			piArgs({
				name: "scout",
				task: "inspect",
				sessionDir: "/tmp/s",
				sessionId: "id-1",
				sessionFile: "/tmp/s/fork.jsonl",
				print: true,
				approve: true,
				model: "openai/gpt-5",
				thinking: "medium",
				tools: ["read", "grep"],
				appendSystemPrompt: "Be brief.",
			}),
		).toEqual([
			"-p",
			"--approve",
			"--model",
			"openai/gpt-5",
			"--thinking",
			"medium",
			"--tools",
			"read,grep",
			"--append-system-prompt",
			"Be brief.",
			"--session",
			"/tmp/s/fork.jsonl",
			"--name",
			"scout",
			"--",
			"inspect",
		])
	})

	test("forks current session branch into a new JSONL file with target session ID", () => {
		const sm = SessionManager.inMemory()
		sm.appendMessage({ role: "user", content: "remember X=42", timestamp: 1 })
		const dir = mkdtempSync(join(tmpdir(), "subagent-fork-"))
		const file = writeForkedSession(sm, dir, "child-id", "/tmp/work")
		const lines = readFileSync(file, "utf8").trim().split("\n")
		expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
			type: "session",
			id: "child-id",
			cwd: "/tmp/work",
		})
		expect(lines[1]).toContain("remember X=42")
	})

	test("formats teamNote, STATUS_ICON widths, and summarize", () => {
		const note = teamNote({ name: "a", id: "id-a" }, "lead-1", [
			{ name: "b", id: "id-b" },
		])
		expect(note).toContain("Your own intercom session ID is id-a.")
		expect(note).toContain("- b: id-b")
		for (const icon of Object.values(STATUS_ICON)) {
			expect([1, 2]).toContain(visibleWidth(icon))
		}
		expect(
			summarize([
				{
					name: "a",
					backend: "rex",
					shown: false,
					status: "done",
					intercom: "id-a",
					result: "ok",
				},
			]),
		).toBe("## a: done (intercom id-a)\nok")
	})
})

describe("unified widget", () => {
	test("attaches clickable Rex toggle directly to linked mini-task rows and lists standalone agents below", () => {
		const { lines, hits } = layoutUnified(
			[
				{
					id: "plan-1",
					title: "Local work",
					kind: "todo",
					status: "completed",
				},
				{
					id: "check",
					title: "Run checks",
					kind: "subagent",
					async: true,
					status: "wip",
				},
			],
			[
				{
					name: "check",
					backend: "rex",
					shown: false,
					status: "needs input",
					detail: "Confirm?",
					taskId: "check",
				},
				{
					name: "ad-hoc",
					backend: "rex",
					shown: true,
					status: "running",
				},
			],
			plainTheme,
			80,
		)
		expect(lines[0]).toBe("Mini tasks  1/2 done")
		expect(lines[2]).toContain("● [>]  Run checks")
		expect(lines[2]).toContain("needs input: Confirm?")
		expect(lines[3]).toBe("subagents")
		expect(lines[4]).toContain("●  ad-hoc")
		expect(rowAt(hits, 4, 2)).toMatchObject({ kind: "agent", name: "check" })
		expect(rowAt(hits, 4, 4)).toMatchObject({ kind: "agent", name: "ad-hoc" })
		expect(rowAt(hits, 4, 0)).toBeUndefined()
	})

	test("ends the header with the fold marker and keeps it when the line is trimmed", () => {
		const task = { id: "a", title: "First", status: "pending" as const }
		const open = layoutUnified([task], [], plainTheme, 80, false, false)
		expect(open.lines).toEqual(["Mini tasks  0/1 done  ▾", "  ○ [=]  First"])
		expect(open.hits).toEqual([{ kind: "collapse", row: 0, end: 80 }])
		const folded = layoutUnified([task], [], plainTheme, 12, false, true)
		expect(folded.lines).toHaveLength(1)
		// truncateToWidth wraps its ellipsis in reset escapes.
		expect(stripTerminalSequences(folded.lines[0] ?? "")).toBe("Mini t...  ▸")
		expect(visibleWidth(folded.lines[0] ?? "")).toBe(12)
	})
})

function unifiedHarness(options: {
	inRex: boolean
	busy?: boolean
	spawnHeadless?: HeadlessSpawn
	sessionManager?: ReturnType<typeof SessionManager.inMemory>
}) {
	process.env.REX_TEAM_POLL_MS = "10"
	const sessionManager = options.sessionManager ?? SessionManager.inMemory()
	type Tool = {
		execute(
			id: string,
			params: Record<string, unknown>,
			signal: AbortSignal | undefined,
			update: undefined,
			ctx: unknown,
		): Promise<{ content: { type: "text"; text: string }[] }>
	}
	type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown
	const tools = new Map<string, Tool>()
	const handlers = new Map<string, Handler>()
	const messages: { content: string; options: unknown }[] = []
	const closedBlocks: string[] = []
	const apiCalls: { method: string; args: Record<string, unknown> }[] = []
	const blockStates = new Map<string, { state: string; msg?: string }>()
	const blockSessions = new Map<
		string,
		{ sessionDir: string; sessionId: string; sessionFile?: string }
	>()
	let nextLayer = 1
	let nextBlock = 1
	let widgetComponent:
		| {
				render(width: number): string[]
				handleMouse?(event: {
					type: string
					x: number
					y: number
					width: number
				}): { handled: boolean } | undefined
		  }
		| undefined

	const ctx = {
		isIdle: () => !options.busy,
		cwd: process.cwd(),
		hasUI: true,
		sessionManager,
		ui: {
			setWidget(
				_key: string,
				factory:
					| ((
							tui: { requestRender(): void },
							theme: Theme,
					  ) => typeof widgetComponent)
					| undefined,
			) {
				widgetComponent = factory?.({ requestRender() {} }, plainTheme)
			},
			notify() {},
		},
	}

	function recordBlockSession(
		blockId: string,
		payload: Record<string, unknown>,
	) {
		const layout = payload.layout as
			| { block?: { options?: { command?: string[] } } }
			| undefined
		const cmd = layout?.block?.options?.command ?? []
		const dirIdx = cmd.indexOf("--session-dir")
		const idIdx = cmd.indexOf("--session-id")
		const fileIdx = cmd.indexOf("--session")
		const sessionFile = fileIdx >= 0 ? cmd[fileIdx + 1] : undefined
		const sessionDir = dirIdx >= 0 ? cmd[dirIdx + 1] : undefined
		const sessionId = idIdx >= 0 ? cmd[idIdx + 1] : undefined
		if (sessionFile) {
			blockSessions.set(blockId, {
				sessionDir: "",
				sessionId: "",
				sessionFile,
			})
		} else if (sessionDir && sessionId) {
			blockSessions.set(blockId, { sessionDir, sessionId })
		}
	}

	const exec = async (bin: string, args: string[]) => {
		if (bin === "rex" || bin.endsWith("/rex")) {
			if (args[0] === "whoami") {
				if (!options.inRex) return { code: 1, stdout: "", stderr: "not in rex" }
				return {
					code: 0,
					stdout: JSON.stringify({ session_id: "sess-1", window_id: "win-1" }),
					stderr: "",
				}
			}
			if (args[0] === "api" && args[1] === "call") {
				const method = args[4] ?? ""
				const payload = JSON.parse(args[5] ?? "{}") as Record<string, unknown>
				apiCalls.push({ method, args: payload })
				if (method === "session.new_layer") {
					const layer_id = `layer-${nextLayer++}`
					const block_id = `block-${nextBlock++}`
					recordBlockSession(block_id, payload)
					blockStates.set(block_id, { state: "working" })
					return {
						code: 0,
						stdout: JSON.stringify({ layer_id, block_ids: [block_id] }),
						stderr: "",
					}
				}
				if (method === "session.new_split") {
					const block_id = `block-${nextBlock++}`
					recordBlockSession(block_id, payload)
					blockStates.set(block_id, { state: "working" })
					return {
						code: 0,
						stdout: JSON.stringify({ block_ids: [block_id] }),
						stderr: "",
					}
				}
				if (method === "block.close") {
					closedBlocks.push(String(payload.block_id))
					return { code: 0, stdout: "{}", stderr: "" }
				}
				return { code: 0, stdout: "{}", stderr: "" }
			}
			if (args[0] === "block" && args[1] === "call") {
				const blockId = args[5] ?? ""
				const st = blockStates.get(blockId)
				return {
					code: 0,
					stdout: JSON.stringify({ records: st ? [st] : [] }),
					stderr: "",
				}
			}
		}
		return { code: 1, stdout: "", stderr: `unexpected exec: ${bin}` }
	}

	function finishBlock(blockId: string, text: string, state = "done") {
		const info = blockSessions.get(blockId)
		if (info && state === "done") {
			const target =
				info.sessionFile ?? join(info.sessionDir, `0_${info.sessionId}.jsonl`)
			const line = `${JSON.stringify({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text }] },
			})}\n`
			writeFileSync(target, line, { flag: "a" })
		}
		blockStates.set(blockId, { state })
	}

	const ext = createMiniTaskExtension({ spawnHeadless: options.spawnHeadless })
	ext({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerTool: (tool: Tool & { name: string }) => tools.set(tool.name, tool),
		registerCommand: () => {},
		appendEntry: (name: string, data: unknown) =>
			sessionManager.appendCustomEntry(name, data),
		sendUserMessage: () => {},
		sendMessage: ({ content }: { content: string }, options: unknown) =>
			messages.push({ content, options }),
		exec,
		events: { on: () => () => {}, emit: () => {} },
	} as unknown as Parameters<typeof ext>[0])

	const emit = (name: string, event: Record<string, unknown> = {}) =>
		handlers.get(name)?.(event, ctx)
	emit("session_start")

	const call = (name: string, params: Record<string, unknown> = {}) => {
		const tool = tools.get(name)
		if (!tool) throw new Error(`Missing tool ${name}`)
		return tool.execute(name, params, undefined, undefined, ctx)
	}

	return {
		call,
		emit,
		messages,
		closedBlocks,
		apiCalls,
		finishBlock,
		sessionManager,
		widget: () => widgetComponent,
	}
}

describe("unified subagent + mini-task integration", () => {
	test("runs a Rex team, toggles pane on click, and auto-clears on next user turn", async () => {
		const h = unifiedHarness({ inRex: true })
		try {
			await h.call("subagent", {
				agents: [
					{ name: "alpha", task: "do alpha", agent: "scout" },
					{ name: "beta", task: "do beta", model: "openai/gpt-5" },
				],
				worktree: false,
				wait: false,
			})
			expect(
				h.apiCalls.filter((c) => c.method === "session.new_layer"),
			).toHaveLength(1)
			expect(
				h.apiCalls.filter((c) => c.method === "session.new_split"),
			).toHaveLength(1)

			// Launches auto-register as subagent tasks in the SAME plan tree and header.
			// wait:false marks the batch async, so rows show the [>] async-agent icon.
			const lines = h.widget()?.render(80) ?? []
			expect(lines[0]).toBe("Mini tasks  0/2 done  ▾")
			expect(lines[1]).toContain("● [>]  alpha")
			expect(lines[2]).toContain("● [>]  beta")
			// Click row 1 ("alpha") to toggle its Rex layer.
			h.widget()?.handleMouse?.({ type: "click", x: 3, y: 1, width: 80 })
			await Bun.sleep(10)
			expect(
				h.apiCalls.some(
					(c) =>
						c.method === "session.set_layer_state" && c.args.state === "normal",
				),
			).toBe(true)

			// Still running -> new user turn does NOT clear.
			await h.emit("before_agent_start", { prompt: "status?" })
			expect(h.closedBlocks).toEqual([])

			h.finishBlock("block-1", "Alpha done")
			h.finishBlock("block-2", "Beta done")
			await Bun.sleep(60)
			expect(h.messages).toHaveLength(1)
			expect((h.widget()?.render(80) ?? [])[0]).toBe("Mini tasks  2/2 done  ▾")

			// Custom follow-up turn does NOT clear.
			await h.emit("before_agent_start", { messageType: "custom" })
			expect(h.closedBlocks).toEqual([])

			// Next real user turn clears all finished agents and their auto tasks.
			await h.emit("before_agent_start", { prompt: "next task" })
			expect(h.closedBlocks).toEqual(["block-1", "block-2"])
			expect((await h.call("subagent_status")).content[0]?.text).toBe(
				"No agents.",
			)
			expect((await h.call("mini_task_tree")).content[0]?.text).toContain(
				"0/0 done",
			)
		} finally {
			h.emit("session_shutdown")
		}
	})

	test("status consumes finished team results before a queued wake can start another turn", async () => {
		const h = unifiedHarness({ inRex: true, busy: true })
		try {
			await h.call("subagent", {
				agents: [
					{ name: "alpha", task: "do alpha" },
					{ name: "beta", task: "do beta" },
				],
				worktree: false,
			})
			h.finishBlock("block-1", "Alpha done")
			await Bun.sleep(60)
			expect((await h.call("subagent_status")).content[0]?.text).toContain(
				"Alpha done",
			)
			h.emit("turn_end", { toolResults: [{}] })
			h.finishBlock("block-2", "Beta done")
			await Bun.sleep(60)
			const status = (await h.call("subagent_status")).content[0]?.text
			expect(status).toContain("Alpha done")
			expect(status).toContain("Beta done")
			h.emit("turn_end", { toolResults: [{}] })
			h.emit("agent_settled")
			expect(h.messages).toEqual([])
		} finally {
			h.emit("session_shutdown")
		}
	})

	test("a tool turn gets only unread results, including failures", async () => {
		const h = unifiedHarness({ inRex: true, busy: true })
		try {
			await h.call("subagent", {
				agents: [
					{ name: "alpha", task: "do alpha" },
					{ name: "beta", task: "do beta" },
				],
				worktree: false,
			})
			h.finishBlock("block-1", "Alpha done")
			await Bun.sleep(60)
			await h.call("subagent_status")
			h.finishBlock("block-2", "", "error")
			await Bun.sleep(60)
			expect(h.messages).toEqual([])
			h.emit("turn_end", { toolResults: [{}] })
			expect(h.messages[0]?.options).toEqual({
				triggerTurn: true,
				deliverAs: "steer",
			})
			expect(h.messages[0]?.content).toContain("beta: failed")
			expect(h.messages[0]?.content).not.toContain("alpha")
			h.emit("agent_settled")
			expect(h.messages).toHaveLength(1)
		} finally {
			h.emit("session_shutdown")
		}
	})

	test.each([false, true])(
		"late results share one follow-up (aborted=%s)",
		async (aborted) => {
			const h = unifiedHarness({
				inRex: false,
				busy: true,
				spawnHeadless: () => ({
					done: Promise.resolve({ code: 0, stdout: "done", stderr: "" }),
					kill: () => {},
				}),
			})
			await h.call("subagent", { name: "alpha", task: "do alpha" })
			await h.call("subagent", { name: "beta", task: "do beta" })
			h.emit("turn_end", { toolResults: [] })
			expect(h.messages).toEqual([])
			h.emit("agent_settled", { aborted })
			expect(h.messages).toHaveLength(1)
			expect(h.messages[0]?.content).toContain("alpha: done")
			expect(h.messages[0]?.content).toContain("beta: done")
			expect(h.messages[0]?.options).toEqual({
				deliverAs: "followUp",
				triggerTurn: !aborted,
			})
		},
	)

	test("falls back to headless pi -p outside Rex with profile, model, and context fork", async () => {
		const commands: string[][] = []
		const h = unifiedHarness({
			inRex: false,
			spawnHeadless: (command) => {
				commands.push(command)
				return {
					done: Promise.resolve({
						code: 0,
						stdout: "Scout findings",
						stderr: "",
					}),
					kill: () => {},
				}
			},
		})
		h.sessionManager.appendMessage({
			role: "user",
			content: "secret context",
			timestamp: 1,
		})
		const res = await h.call("subagent", {
			task: "inspect repo",
			agent: "scout",
			model: "openai/gpt-5",
			context: "fork",
			wait: true,
		})
		expect(res.content[0]?.text).toContain("Scout findings")
		const cmd = commands[0] ?? []
		expect(cmd).toContain("-p")
		expect(cmd).toContain("--model")
		expect(cmd).toContain("openai/gpt-5")
		expect(cmd).toContain("--tools")
		expect(cmd).toContain("read,grep,find,ls,bash")
		const sessionIdx = cmd.indexOf("--session")
		expect(sessionIdx).toBeGreaterThan(-1)
		const forkedPath = cmd[sessionIdx + 1] ?? ""
		expect(readFileSync(forkedPath, "utf8")).toContain("secret context")

		// subagent_agents lists built-in profiles
		const listed = (await h.call("subagent_agents")).content[0]?.text ?? ""
		expect(listed).toContain("- scout")
		expect(listed).toContain("- worker")
		expect(listed).toContain("- reviewer")

		// The sync launch auto-completes its ephemeral task in the shared header.
		expect((h.widget()?.render(80) ?? [])[0]).toBe("Mini tasks  1/1 done  ▾")
	})

	test("folds the list to its header on a header click and unfolds on the next one", async () => {
		const h = unifiedHarness({ inRex: true })
		try {
			await h.call("subagent", {
				agents: [{ name: "alpha", task: "do alpha" }],
				worktree: false,
			})
			const mouse = (type: string, y: number) =>
				h.widget()?.handleMouse?.({ type, x: 2, y, width: 80 })
			// Launching minimizes the layer once, so only a "normal" state marks a pane toggle.
			const paneToggles = () =>
				h.apiCalls.filter(
					(c) =>
						c.method === "session.set_layer_state" && c.args.state === "normal",
				)
			expect(h.widget()?.render(80) ?? []).toHaveLength(2)

			// The press is claimed too, so pi routes the release and its click back to the header.
			expect(mouse("press", 0)).toEqual({ handled: true })
			expect(mouse("click", 0)).toEqual({ handled: true })
			expect(h.widget()?.render(80)).toEqual(["Mini tasks  0/1 done  ▸"])

			// A folded list exposes no pane rows, even where the row used to be.
			expect(mouse("click", 1)).toBeUndefined()
			expect(paneToggles()).toEqual([])

			// The fold survives the widget rebuilds that track agent progress.
			h.finishBlock("block-1", "Alpha done")
			await Bun.sleep(60)
			expect(h.widget()?.render(80)).toEqual(["Mini tasks  1/1 done  ▸"])

			expect(mouse("click", 0)).toEqual({ handled: true })
			expect(h.widget()?.render(80)).toHaveLength(2)
			expect(mouse("click", 1)).toEqual({ handled: true })
			await Bun.sleep(10)
			expect(paneToggles()).toHaveLength(1)
		} finally {
			h.emit("session_shutdown")
		}
	})

	test("restores the agent registry across reload so rows stay clickable and cleanup still closes panes", async () => {
		const sm = SessionManager.inMemory()
		const first = unifiedHarness({ inRex: true, sessionManager: sm })
		await first.call("subagent", {
			agents: [{ name: "alpha", task: "do alpha" }],
			worktree: false,
		})
		first.emit("session_shutdown")

		// Simulate /reload: a fresh extension instance over the SAME session.
		const second = unifiedHarness({ inRex: true, sessionManager: sm })
		try {
			// The restored agent row is linked and clickable.
			const lines = second.widget()?.render(80) ?? []
			expect(lines[0]).toBe("Mini tasks  0/1 done  ▾")
			expect(lines[1]).toContain("● [>]  alpha")
			second.widget()?.handleMouse?.({ type: "click", x: 3, y: 1, width: 80 })
			await Bun.sleep(10)
			expect(
				second.apiCalls.some(
					(c) =>
						c.method === "session.set_layer_state" && c.args.state === "normal",
				),
			).toBe(true)

			// Polling resumes on the restored pane and finishes it (result-load retries can add ~450ms).
			second.finishBlock("block-1", "Alpha done")
			await Bun.sleep(800)
			expect((second.widget()?.render(80) ?? [])[0]).toBe(
				"Mini tasks  1/1 done  ▾",
			)

			// The next user turn closes the re-attached pane and clears the plan.
			await second.emit("before_agent_start", { prompt: "next" })
			expect(second.closedBlocks).toContain("block-1")
			expect((await second.call("subagent_status")).content[0]?.text).toBe(
				"No agents.",
			)
		} finally {
			second.emit("session_shutdown")
		}
	})

	test("mini-task subagent runs in Rex, shows inline clickable toggle, and updates task status automatically", async () => {
		const h = unifiedHarness({ inRex: true })
		try {
			await h.call("mini_task_plan", {
				tasks: [
					{
						id: "check_code",
						title: "Check code",
						kind: "subagent",
						description: "Run checks",
						async: true,
					},
				],
			})
			await h.call("mini_task_start", { id: "check_code" })
			const lines = h.widget()?.render(80) ?? []
			expect(lines).toHaveLength(2) // Single unified widget: header + task row, no duplicate subagents section!
			expect(lines[1]).toContain("● [>]  Check code")

			h.finishBlock("block-1", "All green")
			await Bun.sleep(60)
			expect((await h.call("mini_task_tree")).content[0]?.text).toContain(
				"✓ check_code: Check code",
			)

			// Next user turn clears both the finished mini-task plan and the Rex pane.
			await h.emit("before_agent_start", { prompt: "next" })
			expect(h.closedBlocks).toEqual(["block-1"])
			expect(h.widget()).toBeUndefined()
		} finally {
			h.emit("session_shutdown")
		}
	})
})
