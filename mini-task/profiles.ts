/**
 * Agent profile discovery and frontmatter parsing.
 *
 * Searches built-in defaults, user profiles (~/.pi/agent/agents/*.md),
 * and project profiles (<cwd>/.pi/agents/*.md). Later sources override earlier ones.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type AgentProfile = {
	name: string
	description?: string
	model?: string
	thinking?: string
	tools?: string[]
	systemPrompt?: string
	source: "builtin" | "user" | "project"
	sourcePath?: string
}

const BUILTIN_PROFILES: AgentProfile[] = [
	{
		name: "scout",
		description: "Read-only exploration and codebase research agent.",
		tools: ["read", "grep", "find", "ls", "bash"],
		systemPrompt:
			"You are a focused read-only scout agent. Inspect files and run read-only commands to answer the question concisely with file paths and evidence. Do not modify repository files.",
		source: "builtin",
	},
	{
		name: "worker",
		description: "General-purpose coding agent with full editing tools.",
		systemPrompt:
			"You are a focused coding agent. Complete the assigned task cleanly, verify your changes with relevant checks/tests, and report what you changed and verified.",
		source: "builtin",
	},
	{
		name: "reviewer",
		description: "Read-only code reviewer focusing on bugs, risks, and tests.",
		tools: ["read", "grep", "find", "ls", "bash"],
		systemPrompt:
			"You are a focused code review agent. Check correctness, edge cases, regressions, and test coverage. Report concrete findings with file paths and line numbers.",
		source: "builtin",
	},
]

function parseToolList(value: string): string[] {
	const trimmed = value.trim()
	const inner =
		trimmed.startsWith("[") && trimmed.endsWith("]")
			? trimmed.slice(1, -1)
			: trimmed
	return inner
		.split(",")
		.map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
		.filter(Boolean)
}

export function parseProfileMarkdown(
	markdown: string,
	fallbackName: string,
): Omit<AgentProfile, "source" | "sourcePath"> {
	const normalized = markdown.replace(/\r\n/g, "\n")
	if (!normalized.startsWith("---\n")) {
		return {
			name: fallbackName,
			systemPrompt: normalized.trim() || undefined,
		}
	}
	const endIndex = normalized.indexOf("\n---\n", 4)
	if (endIndex === -1) {
		return {
			name: fallbackName,
			systemPrompt: normalized.trim() || undefined,
		}
	}
	const raw = normalized.slice(4, endIndex)
	const body = normalized.slice(endIndex + 5).trim()
	const lines = raw.split("\n")
	const fields: Record<string, string | string[]> = {}

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? ""
		const colon = line.indexOf(":")
		if (colon === -1) continue
		const key = line.slice(0, colon).trim()
		const value = line.slice(colon + 1).trim()
		if (key === "tools" || key === "allowed_tools") {
			if (!value) {
				const items: string[] = []
				let j = i + 1
				for (; j < lines.length; j++) {
					const next = (lines[j] ?? "").trim()
					if (!next.startsWith("- ")) break
					items.push(
						next
							.slice(2)
							.trim()
							.replace(/^['"]|['"]$/g, ""),
					)
				}
				fields[key] = items
				i = j - 1
			} else {
				fields[key] = parseToolList(value)
			}
			continue
		}
		fields[key] = value.replace(/^['"]|['"]$/g, "")
	}

	const rawTools = fields.tools ?? fields.allowed_tools
	const tools = Array.isArray(rawTools)
		? rawTools.map((item) => item.trim()).filter(Boolean)
		: undefined

	const str = (key: string) => {
		const value = fields[key]
		return typeof value === "string" && value.trim() ? value.trim() : undefined
	}

	return {
		name: str("name") ?? fallbackName,
		description: str("description"),
		model: str("model"),
		thinking: str("thinking"),
		tools: tools?.length ? tools : undefined,
		systemPrompt: body || undefined,
	}
}

function readProfilesDir(
	dir: string,
	source: "user" | "project",
): AgentProfile[] {
	if (!existsSync(dir)) return []
	let files: string[]
	try {
		files = readdirSync(dir)
			.filter((file) => file.endsWith(".md"))
			.sort((a, b) => a.localeCompare(b))
	} catch {
		return []
	}
	const loaded: AgentProfile[] = []
	for (const file of files) {
		const sourcePath = join(dir, file)
		try {
			const parsed = parseProfileMarkdown(
				readFileSync(sourcePath, "utf8"),
				file.replace(/\.md$/, ""),
			)
			loaded.push({ ...parsed, source, sourcePath })
		} catch {
			// Skip unreadable profile files.
		}
	}
	return loaded
}

export function discoverProfiles(
	cwd: string,
	options?: { userDir?: string; projectDir?: string },
): AgentProfile[] {
	const userDir =
		options?.userDir ??
		join(
			process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
			"agents",
		)
	const projectDir = options?.projectDir ?? join(cwd, ".pi", "agents")
	const byName = new Map<string, AgentProfile>()
	for (const profile of BUILTIN_PROFILES) byName.set(profile.name, profile)
	for (const profile of readProfilesDir(userDir, "user"))
		byName.set(profile.name, profile)
	for (const profile of readProfilesDir(projectDir, "project"))
		byName.set(profile.name, profile)
	return [...byName.values()]
}

export function resolveProfile(
	name: string | undefined,
	cwd: string,
	options?: { userDir?: string; projectDir?: string },
): AgentProfile | undefined {
	if (!name?.trim()) return undefined
	const target = name.trim()
	return discoverProfiles(cwd, options).find(
		(profile) => profile.name === target,
	)
}
