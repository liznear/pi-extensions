import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { SessionManager } from "@earendil-works/pi-coding-agent"
import { discoverForeign, importSession } from "../sessions.ts"

let temp: string | undefined
const date = "2026-02-02T01:02:03.000Z"

afterEach(async () => {
	if (temp) await rm(temp, { recursive: true, force: true })
})

async function setup() {
	temp = await mkdtemp(join(tmpdir(), "resume-agents-"))
	return {
		cwd: join(temp, "workspace with spaces"),
		piDir: join(temp, "pi"),
		homes: {
			codex: join(temp, "codex"),
			antigravity: join(temp, "antigravity"),
		},
	}
}

async function writeJsonl(path: string, ...rows: object[]) {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n"))
}

function message(role: string, text: string) {
	return {
		type: "response_item",
		timestamp: date,
		payload: {
			type: "message",
			role,
			content: [{ type: role === "user" ? "input_text" : "output_text", text }],
		},
	}
}

test("imports a Codex rollout once and resumes its Pi copy", async () => {
	const { cwd, piDir, homes } = await setup()
	const file = join(homes.codex, "sessions", "2026", "rollout-original.jsonl")
	const meta = { type: "session_meta", payload: { id: "same-source-id", cwd } }
	await writeJsonl(
		file,
		meta,
		message("user", "<environment_context>hidden"),
		message("user", "Do the work"),
		message("assistant", "Work done"),
	)
	await writeJsonl(
		join(homes.codex, "archived_sessions", "rollout-copy.jsonl"),
		meta,
		message("user", "Duplicate"),
	)
	await writeJsonl(
		join(homes.codex, "sessions", "rollout-other.jsonl"),
		{ ...meta, payload: { id: "other", cwd: join(cwd, "child") } },
		message("user", "Other folder"),
	)
	const { sessions } = await discoverForeign(cwd, [], homes)
	expect(sessions.map((session) => session.title)).toEqual(["Do the work"])
	const source = sessions[0]!
	const [first, second] = await Promise.all([
		importSession(source, cwd, piDir),
		importSession(source, cwd, piDir),
	])
	expect(first).toBe(second)
	const manager = SessionManager.open(first)
	expect(
		manager.buildSessionContext().messages.map((message) => message.role),
	).toEqual(["user", "assistant"])
	manager.appendMessage({
		role: "user",
		content: "Continue in Pi",
		timestamp: Date.now(),
	})
	const snapshot = await readFile(first, "utf8")
	await importSession(source, cwd, piDir)
	expect(await readFile(first, "utf8")).toBe(snapshot)
	const native = await SessionManager.list(cwd, piDir)
	expect(native.map((session) => session.firstMessage)).toEqual(["Do the work"])
	expect((await discoverForeign(cwd, native, homes)).sessions).toEqual([])
})

test.skipIf(!Bun.which("sqlite3"))(
	"scopes Antigravity folders by URI and prefers the full transcript",
	async () => {
		const { cwd, piDir, homes } = await setup()
		const logs = join(
			homes.antigravity,
			"brain",
			"conversation-1",
			".system_generated",
			"logs",
		)
		const full = join(logs, "transcript_full.jsonl")
		await writeJsonl(
			full,
			{
				type: "USER_INPUT",
				created_at: date,
				content:
					"<USER_REQUEST>\nFull input\nSecond line\n</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>settings</USER_SETTINGS_CHANGE>",
			},
			{
				type: "PLANNER_RESPONSE",
				created_at: date,
				content: "Full reply",
				tool_calls: [{ name: "read", args: { path: "demo" } }],
			},
			{ type: "GENERIC", created_at: date, content: "Tool output" },
		)
		await writeJsonl(join(logs, "transcript.jsonl"), {
			type: "USER_INPUT",
			content: "Short input",
		})
		const db = join(homes.antigravity, "conversation_summaries.db")
		execFileSync("sqlite3", [
			db,
			"CREATE TABLE conversation_summaries(conversation_id, title, last_modified_time, workspace_uris);" +
				`INSERT INTO conversation_summaries VALUES ('conversation-1', 'Title', '${date}', '${JSON.stringify([pathToFileURL(cwd).href])}');`,
		])
		expect(
			(await discoverForeign(join(cwd, "child"), [], homes)).sessions,
		).toEqual([])
		const { sessions } = await discoverForeign(cwd, [], homes)
		expect(sessions).toMatchObject([
			{ agent: "Antigravity", file: full, title: "Title" },
		])
		const path = await importSession(sessions[0]!, cwd, piDir)
		const messages = SessionManager.open(path).buildSessionContext().messages
		expect(messages).toMatchObject([
			{ role: "user", content: "Full input\nSecond line" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: expect.stringContaining("Full reply") },
				],
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "[Tool result]\nTool output" }],
			},
		])
	},
)

test.skipIf(!Bun.which("sqlite3"))(
	"discovers checkpointed Antigravity summaries when SQLite cannot open WAL sidecars",
	async () => {
		const { cwd, piDir, homes } = await setup()
		const file = join(homes.antigravity, "conversations", "checkpointed.db")
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, "transcript fixture")
		const sqlite = Bun.which("sqlite3")!
		execFileSync(sqlite, [
			join(homes.antigravity, "conversation_summaries.db"),
			"PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id, title, last_modified_time, workspace_uris);" +
				`INSERT INTO conversation_summaries VALUES ('checkpointed', 'Checkpointed session', '${date}', '${JSON.stringify([pathToFileURL(cwd).href])}');`,
		])
		await mkdir(piDir)
		await writeFile(
			join(piDir, "sqlite3"),
			`#!/bin/sh
case "$3" in
	file:*immutable=1) exec "$RESUME_TEST_SQLITE" "$@" ;;
	*) echo 'unable to open database file (14)' >&2; exit 1 ;;
esac
`,
			{ mode: 0o700 },
		)
		const path = process.env.PATH
		process.env.PATH = piDir
		process.env.RESUME_TEST_SQLITE = sqlite
		try {
			const result = await discoverForeign(cwd, [], homes)
			expect(result.antigravityError).toBeUndefined()
			expect(result.sessions).toMatchObject([{ agent: "Antigravity", file }])
		} finally {
			delete process.env.RESUME_TEST_SQLITE
			if (path === undefined) delete process.env.PATH
			else process.env.PATH = path
		}
	},
)

test.skipIf(!Bun.which("sqlite3"))(
	"decodes a database-only session when selected",
	async () => {
		const { cwd, piDir, homes } = await setup()
		const file = join(homes.antigravity, "conversations", "only-db.db")
		await mkdir(dirname(file), { recursive: true })
		await writeFile(file, "database fixture")
		execFileSync("sqlite3", [
			join(homes.antigravity, "conversation_summaries.db"),
			"CREATE TABLE conversation_summaries(conversation_id, title, last_modified_time, workspace_uris);" +
				`INSERT INTO conversation_summaries VALUES ('only-db', 'Database only', '${date}', '${JSON.stringify([pathToFileURL(cwd).href])}');`,
		])
		const { sessions } = await discoverForeign(cwd, [], homes)
		expect(sessions).toMatchObject([
			{ agent: "Antigravity", file, title: "Database only" },
		])
		const decoder = join(piDir, "agy-reader")
		await mkdir(piDir)
		await writeFile(
			decoder,
			`#!/bin/sh
[ "$1" = export-offline ] && [ "$2" = --format=json ] && [ -f "$3" ] || exit 1
printf '%s' '${JSON.stringify({
				steps: [
					{
						type: "CORTEX_STEP_TYPE_USER_INPUT",
						userInput: {
							userResponse:
								"<USER_REQUEST>Database input</USER_REQUEST>\n<ADDITIONAL_METADATA>metadata</ADDITIONAL_METADATA>",
						},
					},
					{
						type: "CORTEX_STEP_TYPE_USER_INPUT",
						userInput: { userResponse: "Plain input" },
					},
					{
						type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
						plannerResponse: { response: "Database reply" },
					},
				],
			})}'
`,
			{ mode: 0o700 },
		)
		const path = process.env.PATH
		process.env.PATH = piDir
		try {
			const imported = await importSession(sessions[0]!, cwd, piDir)
			expect(
				SessionManager.open(imported).buildSessionContext().messages,
			).toMatchObject([
				{ role: "user", content: "Database input" },
				{ role: "user", content: "Plain input" },
				{
					role: "assistant",
					content: [{ type: "text", text: "Database reply" }],
				},
			])
		} finally {
			if (path === undefined) delete process.env.PATH
			else process.env.PATH = path
		}
	},
)
