import { describe, expect, test } from "bun:test"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import customFooterExtension from "../index.ts"

type FooterComponent = { render(width: number): string[] }

function renderFooter(statuses: Record<string, string>, width = 160): string[] {
	let footer:
		| ((tui: unknown, theme: unknown, data: unknown) => FooterComponent)
		| undefined
	const ctx = {
		cwd: "/tmp/project",
		sessionManager: {
			getBranch: () => [],
			getLeafId: () => undefined,
			getSessionName: () => undefined,
		},
		getContextUsage: () => undefined,
		ui: {
			setFooter(factory: typeof footer) {
				footer = factory
			},
			notify() {},
		},
	} as unknown as ExtensionContext

	const pi = {
		on(name: string, handler: (event: unknown, ctx: ExtensionContext) => void) {
			if (name === "session_start") handler({}, ctx)
		},
		registerCommand() {},
	} as unknown as ExtensionAPI

	customFooterExtension(pi)
	expect(footer).toBeDefined()
	const component = footer!(
		{ requestRender() {} },
		{ fg: (_color: string, text: string) => text },
		{
			onBranchChange: () => () => {},
			getGitBranch: () => "main",
			getExtensionStatuses: () => new Map(Object.entries(statuses)),
			getAvailableProviderCount: () => 1,
		},
	)
	return component.render(width)
}

describe("custom-footer extension statuses", () => {
	// Regression: the footer only read "agent-profile", so the compact longrun
	// status (`● N cmd · ◇ N sched`) and the goal status were silently dropped.
	test("shows other extension statuses next to the agent name on the single line", () => {
		const lines = renderFooter({
			"agent-profile": "🤖 Build",
			longrun: "● 2 cmd (b19) · ◇ 1 sched",
		})
		expect(lines).toHaveLength(1)
		expect(lines[0]).toContain("Build")
		expect(lines[0]).toContain("● 2 cmd (b19) · ◇ 1 sched")
		expect(lines[0].indexOf("Build")).toBeLessThan(lines[0].indexOf("● 2 cmd"))
		expect(lines[0]).toContain("project @ main")
	})

	test("collapses multi-line statuses and sorts them by key", () => {
		const lines = renderFooter({
			"agent-profile": "🤖 Build",
			goal: "● Goal · 12 turns\nnext line",
			longrun: "◇ 1 sched",
		})
		expect(lines).toHaveLength(1)
		const line = lines[0]
		expect(line).toContain("● Goal · 12 turns next line")
		expect(line).toContain("◇ 1 sched")
		expect(line.indexOf("● Goal")).toBeLessThan(line.indexOf("◇ 1 sched"))
	})

	test("hides the always-on pi-lens and ponytail indicators", () => {
		const lines = renderFooter({
			"agent-profile": "🤖 Build",
			"pi-lens-lsp": "LSP Inactive",
			ponytail: "○ 🐴 ponytail: ⚡ FULL",
			longrun: "● 1 cmd",
		})
		expect(lines).toHaveLength(1)
		expect(lines[0]).toContain("Build")
		expect(lines[0]).toContain("● 1 cmd")
		expect(lines[0]).not.toContain("LSP Inactive")
		expect(lines[0]).not.toContain("ponytail")
	})

	test("renders normally when no other extension set a status", () => {
		const lines = renderFooter({ "agent-profile": "🤖 Build" })
		expect(lines).toHaveLength(1)
		expect(lines[0]).toContain("Build")
		expect(lines[0]).not.toContain("undefined")
	})
})
