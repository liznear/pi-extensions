import { complete } from "@earendil-works/pi-ai/compat"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"

const MAX_DESCRIPTION_LENGTH = 72
const DESCRIPTION_TIMEOUT_MS = 25_000
const DESCRIPTION_MAX_TOKENS = 512

type TextBlock = { type: "text"; text: string }

export function cleanGoalDescription(
	raw: string,
	maxLength = MAX_DESCRIPTION_LENGTH,
): string {
	let text = raw
		.split("\n")[0]
		?.replace(/^\s*(goal|objective|description|title|目标)\s*[:：-]\s*/i, "")
		.replace(/^["'`]|["'`]$/g, "")
		.replace(/[。.!！\s]+$/g, "")
		.replace(/\s+/g, " ")
		.trim()

	if (!text) return ""

	if (text.length > maxLength) {
		const cut = text.slice(0, maxLength)
		const lastSpace = cut.lastIndexOf(" ")
		text = (lastSpace > maxLength * 0.6 ? cut.slice(0, lastSpace) : cut)
			.replace(/[,;:，；：\s]+$/, "")
			.trim()
	}
	return text
}

function extractRecentContext(ctx: ExtensionContext): string {
	try {
		const branch = ctx.sessionManager.getBranch()
		const snippets: string[] = []
		for (let i = branch.length - 1; i >= 0 && snippets.length < 4; i--) {
			const entry = branch[i] as {
				type?: string
				message?: { role?: string; content?: unknown }
			}
			if (entry.type !== "message" || !entry.message) continue
			const role = entry.message.role
			if (role !== "user" && role !== "assistant") continue
			const content = entry.message.content
			let text = ""
			if (typeof content === "string") {
				text = content
			} else if (Array.isArray(content)) {
				text = content
					.filter(
						(b): b is TextBlock =>
							Boolean(b) &&
							typeof b === "object" &&
							(b as { type?: string }).type === "text" &&
							typeof (b as { text?: unknown }).text === "string",
					)
					.map((b) => b.text)
					.join(" ")
			}
			const clean = text.replace(/\s+/g, " ").trim().slice(0, 220)
			if (clean) {
				snippets.unshift(`${role}: ${clean}`)
			}
		}
		return snippets.join("\n")
	} catch {
		return ""
	}
}

/**
 * Synthesize a crisp, single-line goal description from the user's raw input
 * and recent session context using the session's active model in the background.
 */
export async function generateGoalDescription(
	ctx: ExtensionContext,
	objective: string,
): Promise<string | undefined> {
	const model = ctx.model
	if (!model || !ctx.modelRegistry) return undefined

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model)
	if (!auth.ok) return undefined

	const systemPrompt = [
		"You distill a user's raw goal request into one crisp, outcome-oriented goal description for a status header.",
		"Rules:",
		"- Use the same language as the user's request.",
		"- Keep it concise (under 60 characters / one short phrase).",
		"- Synthesize a clear technical goal summary using the conversation context when helpful; do not just echo conversational filler or environment notes.",
		"- Plain text only. No quotes, no markdown, no prefix like 'Goal:', no trailing period.",
	].join("\n")

	const recent = extractRecentContext(ctx)
	const userPrompt = recent
		? `Recent conversation context:\n${recent}\n\nUser's goal request:\n${objective}\n\nWrite one concise goal description:`
		: `User's goal request:\n${objective}\n\nWrite one concise goal description:`

	const runOnce = async (
		disableReasoning: boolean,
	): Promise<string | undefined> => {
		const controller = new AbortController()
		const timer = setTimeout(() => controller.abort(), DESCRIPTION_TIMEOUT_MS)
		try {
			const response = await complete(
				model,
				{
					systemPrompt,
					messages: [
						{
							role: "user",
							content: [{ type: "text", text: userPrompt }],
							timestamp: Date.now(),
						},
					],
				},
				{
					apiKey: auth.apiKey,
					headers: auth.headers,
					signal: controller.signal,
					cacheRetention: "none",
					temperature: 0.2,
					maxTokens: DESCRIPTION_MAX_TOKENS,
					...(disableReasoning ? { reasoning: "off" as const } : {}),
				},
			)

			const text = response.content
				.filter(
					(c): c is TextBlock =>
						c.type === "text" && typeof c.text === "string",
				)
				.map((c) => c.text)
				.join(" ")
				.trim()

			return cleanGoalDescription(text) || undefined
		} finally {
			clearTimeout(timer)
		}
	}

	try {
		const result = await runOnce(true)
		if (result) return result
		return await runOnce(false)
	} catch {
		try {
			return await runOnce(false)
		} catch {
			return undefined
		}
	}
}
