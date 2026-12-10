import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { createReadStream, realpathSync } from "node:fs"
import { link, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import {
	type SessionInfo,
	SessionManager,
} from "@earendil-works/pi-coding-agent"

const exec = promisify(execFile)
type RecordData = Record<string, unknown>
type Turn = { role: "user" | "assistant"; text: string; timestamp: number }
export type ForeignSession = {
	agent: "Codex" | "Antigravity"
	id: string
	file: string
	title: string
	modified: number
}

const object = (value: unknown): RecordData =>
	value && typeof value === "object" && !Array.isArray(value)
		? (value as RecordData)
		: {}
const text = (value: unknown) => (typeof value === "string" ? value : "")
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const parseRecord = (value: string): RecordData => {
	try {
		return object(JSON.parse(value))
	} catch {
		return {}
	}
}
const parseArray = (value: string): unknown[] => {
	try {
		return array(JSON.parse(value))
	} catch {
		return []
	}
}

async function* records(file: string) {
	const input = createReadStream(file, { encoding: "utf8" })
	const lines = createInterface({ input, crlfDelay: Infinity })
	try {
		for await (const line of lines) yield parseRecord(line)
	} finally {
		lines.close()
		input.destroy()
	}
}

function sameFolder(value: unknown, cwd: string) {
	const path = text(value)
	if (!isAbsolute(path)) return false
	if (resolve(path) === resolve(cwd)) return true
	try {
		return realpathSync(path) === realpathSync(cwd)
	} catch {
		return false
	}
}

function codexTurn(record: RecordData, fallback: number): Turn | undefined {
	if (record.type !== "response_item") return
	const item = object(record.payload)
	const timestamp = Date.parse(text(record.timestamp)) || fallback
	if (
		item.type === "message" &&
		(item.role === "user" || item.role === "assistant")
	) {
		const content = array(item.content)
			.map(object)
			.filter(
				(block) => block.type === "input_text" || block.type === "output_text",
			)
			.map((block) => text(block.text))
			.filter(
				(block) =>
					!/^\s*(<environment_context>|<user_instructions>|# AGENTS\.md instructions for )/.test(
						block,
					),
			)
			.join("\n")
		if (content.trim()) return { role: item.role, text: content, timestamp }
	}
	if (item.type === "function_call" || item.type === "custom_tool_call") {
		return {
			role: "assistant",
			text: `[Tool call: ${text(item.name)}]\n${text(item.arguments ?? item.input)}`,
			timestamp,
		}
	}
	if (
		item.type === "function_call_output" ||
		item.type === "custom_tool_call_output"
	) {
		return {
			role: "assistant",
			text: `[Tool result]\n${text(item.output) || JSON.stringify(item.output ?? "")}`,
			timestamp,
		}
	}
}

async function codexSession(
	file: string,
	cwd: string,
): Promise<ForeignSession | undefined> {
	let id = ""
	for await (const record of records(file)) {
		if (record.type === "session_meta") {
			const meta = object(record.payload)
			if (!sameFolder(meta.cwd, cwd)) return
			id = text(meta.id)
			if (!id) return
		} else if (id) {
			const turn = codexTurn(record, 0)
			if (turn?.role === "user") {
				return {
					agent: "Codex",
					id,
					file,
					title: turn.text,
					modified: (await stat(file)).mtimeMs,
				}
			}
		}
	}
}

async function listCodex(cwd: string, home: string) {
	const sessions: ForeignSession[] = []
	for (const directory of ["sessions", "archived_sessions"]) {
		const files = await readdir(join(home, directory), {
			recursive: true,
			withFileTypes: true,
		}).catch(() => [])
		for (const entry of files) {
			if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue
			const session = await codexSession(
				join(entry.parentPath, entry.name),
				cwd,
			).catch(() => undefined)
			if (session) sessions.push(session)
		}
	}
	return sessions
}

function antigravityUserRequest(content: string) {
	const request = /^\s*<USER_REQUEST>(.*?)<\/USER_REQUEST>/s.exec(content)?.[1]
	return request?.trim() ?? content
}

function antigravityTurn(
	record: RecordData,
	fallback: number,
): Turn | undefined {
	const timestamp = Date.parse(text(record.created_at)) || fallback
	const content = text(record.content)
	if (record.type === "USER_INPUT") {
		const request = antigravityUserRequest(content)
		if (request.trim()) return { role: "user", text: request, timestamp }
	}
	if (record.type === "PLANNER_RESPONSE") {
		const calls = array(record.tool_calls).map((call) => {
			const { name, args } = object(call)
			return `[Tool call: ${text(name)}]\n${typeof args === "string" ? args : JSON.stringify(args ?? {})}`
		})
		const reply = [content, ...calls].filter(Boolean).join("\n\n")
		if (reply.trim()) return { role: "assistant", text: reply, timestamp }
	}
	if (
		(record.type === "GENERIC" || record.type === "CHECKPOINT") &&
		content.trim()
	) {
		const label =
			record.type === "CHECKPOINT" ? "Conversation summary" : "Tool result"
		return { role: "assistant", text: `[${label}]\n${content}`, timestamp }
	}
}

async function readAntigravityDatabase(file: string) {
	try {
		const { stdout } = await exec(
			"agy-reader",
			["export-offline", "--format=json", file],
			{ maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
		)
		return array(parseRecord(stdout).steps).map(object)
	} catch (error) {
		if (object(error).code === "ENOENT") {
			throw new Error(
				"Install agy-reader and put it on PATH to import this Antigravity database",
			)
		}
		throw new Error("agy-reader could not export this Antigravity database")
	}
}

function antigravityDatabaseTurn(
	step: RecordData,
	fallback: number,
): Turn | undefined {
	const timestamp =
		Date.parse(text(object(step.metadata).createdAt)) || fallback
	if (step.type === "CORTEX_STEP_TYPE_USER_INPUT") {
		const content = antigravityUserRequest(
			text(object(step.userInput).userResponse),
		)
		if (content.trim()) return { role: "user", text: content, timestamp }
	}
	if (step.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
		const reply = object(step.plannerResponse)
		const calls = array(reply.toolCalls).map((value) => {
			const call = object(value)
			return `[Tool call: ${text(call.name)}]\n${text(call.argumentsJson)}`
		})
		const content = [
			text(reply.modifiedResponse) || text(reply.response),
			...calls,
		]
			.filter(Boolean)
			.join("\n\n")
		if (content.trim()) return { role: "assistant", text: content, timestamp }
	}
}

async function listAntigravity(cwd: string, home: string) {
	const database = join(home, "conversation_summaries.db")
	if (!(await stat(database).catch(() => undefined))?.isFile()) return []
	const query = (file: string) =>
		exec(
			"sqlite3",
			[
				"-readonly",
				"-json",
				file,
				"SELECT conversation_id, title, last_modified_time, workspace_uris FROM conversation_summaries",
			],
			{ maxBuffer: 16 * 1024 * 1024, timeout: 5000 },
		)
	const { stdout } = await query(database).catch(async (error) => {
		if (!text(object(error).stderr).includes("unable to open database file"))
			throw error
		const wal = await stat(`${database}-wal`).catch((statError) => {
			if (object(statError).code !== "ENOENT") throw statError
			return undefined
		})
		if (wal?.size) throw error
		// A closed Antigravity database may be checkpointed but still marked as WAL mode.
		return query(`${pathToFileURL(database).href}?mode=ro&immutable=1`)
	})
	const sessions: ForeignSession[] = []
	for (const row of parseArray(stdout).map(object)) {
		const id = text(row.conversation_id)
		if (!/^[\w-]+$/.test(id)) continue
		const matches = parseArray(text(row.workspace_uris)).some((uri) => {
			try {
				return sameFolder(fileURLToPath(text(uri)), cwd)
			} catch {
				return false
			}
		})
		if (!matches) continue
		const logs = join(home, "brain", id, ".system_generated", "logs")
		const candidates = [
			join(logs, "transcript_full.jsonl"),
			join(logs, "transcript.jsonl"),
			join(home, "conversations", `${id}.db`),
		]
		for (const file of candidates) {
			const info = await stat(file).catch(() => undefined)
			if (info?.isFile() && info.size > 0) {
				sessions.push({
					agent: "Antigravity",
					id,
					file,
					title: text(row.title) || "Untitled conversation",
					modified: Date.parse(text(row.last_modified_time)) || info.mtimeMs,
				})
				break
			}
		}
	}
	return sessions
}

function importId(session: ForeignSession) {
	return `import-${createHash("sha256").update(`${session.agent}:${session.id}`).digest("hex").slice(0, 32)}`
}

export async function discoverForeign(
	cwd: string,
	piSessions: Pick<SessionInfo, "id">[],
	homes = {
		codex: process.env.CODEX_HOME || join(homedir(), ".codex"),
		antigravity: join(homedir(), ".gemini", "antigravity-cli"),
	},
) {
	const [codex, antigravity] = await Promise.allSettled([
		listCodex(cwd, homes.codex),
		listAntigravity(cwd, homes.antigravity),
	])
	const seen = new Set(piSessions.map((session) => session.id))
	const sessions = [codex, antigravity].flatMap((result) =>
		result.status === "fulfilled" ? result.value : [],
	)
	return {
		sessions: sessions.filter((session) => {
			const id = importId(session)
			if (seen.has(id)) return false
			seen.add(id)
			return true
		}),
		antigravityError:
			antigravity.status === "rejected"
				? String(antigravity.reason)
				: undefined,
	}
}

const emptyUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

export async function importSession(
	source: ForeignSession,
	cwd: string,
	sessionDir: string,
) {
	const id = importId(source)
	const file = join(sessionDir, `${id}.jsonl`)
	if ((await stat(file).catch(() => undefined))?.isFile()) return file

	const manager = SessionManager.inMemory(cwd, { id })
	const fromDatabase =
		source.agent === "Antigravity" && source.file.endsWith(".db")
	const readTurn =
		source.agent === "Codex"
			? codexTurn
			: fromDatabase
				? antigravityDatabaseTurn
				: antigravityTurn
	const sourceRecords = fromDatabase
		? await readAntigravityDatabase(source.file)
		: records(source.file)
	let firstTimestamp: number | undefined
	for await (const record of sourceRecords) {
		const turn = readTurn(record, source.modified)
		if (!turn) continue
		firstTimestamp ??= turn.timestamp
		if (turn.role === "user") {
			manager.appendMessage({
				role: "user",
				content: turn.text,
				timestamp: turn.timestamp,
			})
		} else {
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: turn.text }],
				api:
					source.agent === "Codex"
						? "openai-responses"
						: "google-generative-ai",
				provider: source.agent === "Codex" ? "openai" : "google",
				model: text(record.model) || source.agent,
				usage: emptyUsage,
				stopReason: "stop",
				timestamp: turn.timestamp,
			})
		}
	}
	if (firstTimestamp === undefined)
		throw new Error("No readable conversation messages found")
	const header = manager.getHeader()
	const entries = [
		{ ...header, timestamp: new Date(firstTimestamp).toISOString() },
		...manager.getEntries(),
	]
	await mkdir(sessionDir, { recursive: true })
	const temp = join(sessionDir, `.${id}-${randomUUID()}.tmp`)
	try {
		await writeFile(
			temp,
			`${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
			{ flag: "wx", mode: 0o600 },
		)
		// Publish a complete file without overwriting another import or an already resumed session.
		await link(temp, file).catch((error) => {
			if (error.code !== "EEXIST") throw error
		})
	} finally {
		await rm(temp, { force: true })
	}
	return file
}
