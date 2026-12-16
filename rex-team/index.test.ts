import { describe, expect, test } from "bun:test"
import { visibleWidth } from "@earendil-works/pi-tui"
import {
	branchName,
	lastAssistantText,
	layoutRows,
	nextStatus,
	piArgs,
	reportedState,
	rowAt,
	STATUS_ICON,
	summarize,
	teamNote,
	validateName,
	worktreeDir,
} from "./team"

const COLORS: Record<string, number> = {
	accent: 1,
	dim: 2,
	warning: 3,
	success: 4,
	error: 5,
}
const fg = (color: string, text: string) =>
	`\x1b[${COLORS[color]}m${text}\x1b[0m`

describe("nextStatus", () => {
	test("maps what Pi reports to a list status", () => {
		expect(nextStatus("starting", "working")).toEqual({ status: "running" })
		expect(nextStatus("running", "blocked", "Allow tool call?")).toEqual({
			status: "needs input",
			detail: "Allow tool call?",
		})
		expect(nextStatus("running", "done")).toEqual({ status: "done" })
		expect(nextStatus("running", "error", "boom")).toEqual({
			status: "failed",
			detail: "boom",
		})
		expect(nextStatus("starting", "closed")).toEqual({ status: "closed" })
	})

	test("idle means nothing before a run and a cancelled run after one", () => {
		expect(nextStatus("starting", "idle")).toEqual({})
		expect(nextStatus("running", "idle")).toEqual({
			status: "done",
			detail: "cancelled",
		})
		expect(nextStatus("needs input", "idle")).toEqual({
			status: "done",
			detail: "cancelled",
		})
		expect(nextStatus("done", "idle")).toEqual({})
	})

	test("an unknown or missing report keeps the agent as it is", () => {
		expect(nextStatus("running", undefined)).toEqual({})
		expect(nextStatus("running", "someday")).toEqual({})
	})
})

describe("reportedState", () => {
	test("reads the first record of program_status output", () => {
		expect(
			reportedState(
				'{"records":[{"state":"working","app":"pi","msg":"team"}]}',
			),
		).toEqual({
			state: "working",
			msg: "team",
		})
	})
	test("an empty or broken report reads as nothing", () => {
		expect(reportedState('{"records":[]}')).toEqual({})
		expect(reportedState("Error: gone")).toEqual({})
	})
})

describe("lastAssistantText", () => {
	test("returns the last non-empty assistant text and nothing else", () => {
		const session = [
			'{"type":"session","version":3,"id":"s1"}',
			'{"type":"message","message":{"role":"user","content":[{"type":"text","text":"do it"}]}}',
			'{"type":"message","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"}]}}',
			'{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"first"}]}}',
			'{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","name":"bash"}]}}',
			'{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"second part"},{"type":"text","text":"more"}]}}',
		].join("\n")
		expect(lastAssistantText(session)).toBe("second part\nmore")
	})
	test("is undefined without an assistant text", () => {
		expect(lastAssistantText('{"type":"session"}')).toBeUndefined()
		expect(lastAssistantText("")).toBeUndefined()
	})
})

describe("layoutRows", () => {
	const agents = [
		{ name: "auth", shown: true, status: "running" as const },
		{
			name: "docs",
			shown: false,
			status: "needs input" as const,
			detail: "Allow rm?",
		},
		{ name: "api", shown: false, status: "done" as const },
	]

	test("puts a header on top and one line per agent under it", () => {
		const { lines, hits } = layoutRows(agents, fg, 80)
		expect(lines).toEqual([
			fg("dim", "rex team"),
			` [x] ${fg("accent", "●")}  auth`,
			` [ ] ${fg("warning", "⌛")}  docs  ${fg("warning", "needs input: Allow rm?")}`,
			` [ ] ${fg("success", "✔")}  api`,
		])
		expect(hits.map((hit) => hit.name)).toEqual(["auth", "docs", "api"])
	})

	test("finds the agent whose row covers a cell, and nothing on the header or past a row", () => {
		const { lines, hits } = layoutRows(agents, fg, 80)
		expect(rowAt(hits, 0, 1)?.name).toBe("auth")
		expect(rowAt(hits, 5, 3)?.name).toBe("api")
		expect(rowAt(hits, 0, 0)).toBeUndefined()
		expect(rowAt(hits, visibleWidth(lines[1] ?? ""), 1)).toBeUndefined()
	})

	test("is empty without agents and fits a narrow width", () => {
		expect(layoutRows([], fg, 80)).toEqual({ lines: [], hits: [] })
		const { lines, hits } = layoutRows(agents, fg, 12)
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(12)
		expect(hits.at(-1)?.end).toBe(visibleWidth(lines.at(-1) ?? ""))
	})
})

describe("STATUS_ICON", () => {
	test("gives every status its own symbol, one pi-tui knows as one or two columns", () => {
		const icons = Object.values(STATUS_ICON)
		expect(new Set(icons).size).toBe(6)
		for (const icon of icons) expect([1, 2]).toContain(visibleWidth(icon))
	})
})

describe("names, branches and worktrees", () => {
	test("accepts kebab-case names and rejects the rest", () => {
		for (const name of ["a", "auth-2", "x".repeat(32)])
			expect(() => validateName(name)).not.toThrow()
		for (const name of ["", "-a", "Agent", "a b", "a/b", "x".repeat(33)]) {
			expect(() => validateName(name)).toThrow("invalid agent name")
		}
	})
	test("derives the branch and the worktree directory from the name", () => {
		expect(branchName("auth")).toBe("rex-team/auth")
		expect(worktreeDir("/Users/me/code/app", "auth")).toBe(
			`${process.env.HOME}/.rex-team/worktrees/app/auth`,
		)
	})
})

describe("piArgs", () => {
	test("names the session, keeps it out of the user's list, and passes the task after --", () => {
		const base = {
			name: "auth",
			task: "do it",
			sessionDir: "/tmp/s",
			sessionId: "id-1",
		}
		expect(piArgs({ ...base, approve: false })).toEqual([
			"--session-dir",
			"/tmp/s",
			"--session-id",
			"id-1",
			"--name",
			"auth",
			"--",
			"do it",
		])
		expect(piArgs({ ...base, approve: true }).slice(0, 1)).toEqual([
			"--approve",
		])
	})
})

describe("teamNote", () => {
	test("tells an agent its own address, the lead's, and its teammates'", () => {
		const note = teamNote({ name: "a", id: "id-a" }, "lead-1", [
			{ name: "b", id: "id-b" },
		])
		expect(note).toContain('You are "a", one agent of a Rex team')
		expect(note).toContain("Your own intercom session ID is id-a.")
		expect(note).toContain("- The lead that started the team: lead-1")
		expect(note).toContain("- b: id-b")
	})
	test("leaves the lead out when the session has no ID", () => {
		const note = teamNote({ name: "a", id: "id-a" }, undefined, [])
		expect(note).not.toContain("lead that started")
		expect(note).toContain("Your own intercom session ID is id-a.")
	})
})

describe("summarize", () => {
	test("reports status, where the agent worked, how to reach it, and its answer", () => {
		expect(
			summarize([
				{
					name: "auth",
					shown: false,
					status: "done",
					result: "all good",
					worktree: { dir: "/w/auth", branch: "rex-team/auth" },
					intercom: "id-a",
				},
				{ name: "docs", shown: false, status: "failed", detail: "no key" },
			]),
		).toBe(
			[
				"## auth: done (branch rex-team/auth, /w/auth) (intercom id-a)",
				"all good",
				"",
				"## docs: failed (no key)",
			].join("\n"),
		)
	})
	test("cuts a long answer", () => {
		const text = summarize([
			{ name: "auth", shown: false, status: "done", result: "x".repeat(7000) },
		])
		expect(text).toContain("… (truncated)")
		expect(text.length).toBeLessThan(6100)
	})
})
