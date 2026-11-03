import { describe, expect, it } from "bun:test"
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"
import askQuestionExtension from "../index.ts"

interface RegisteredTool {
	name: string
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: undefined,
		onUpdate: undefined,
		ctx: ExtensionContext,
	) => Promise<unknown>
	renderCall: (
		args: Record<string, unknown>,
		theme: typeof plainTheme,
		context: unknown,
	) => { render: (width: number) => string[] }
}

const plainTheme = {
	bold: (text: string) => text,
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
}

function registerTools(): Record<string, RegisteredTool> {
	const tools: Record<string, RegisteredTool> = {}
	askQuestionExtension({
		registerTool(definition: RegisteredTool) {
			tools[definition.name] = definition
		},
	} as unknown as ExtensionAPI)
	return tools
}

describe("ask-question wrapping", () => {
	it("wraps long questions and option labels in ask_user instead of truncating", async () => {
		const tools = registerTools()
		const askUser = tools.ask_user
		let renderedLines: string[] = []

		const longQuestion =
			"Which deployment strategy should we use for the upcoming multi-region database migration across all production clusters?"
		const longOptionLabel =
			"Blue-green deployment with automated read-replica promotion and zero-downtime traffic cutover"
		const longDescription =
			"Provisions a parallel database cluster, replicates changes asynchronously, and switches traffic once lag reaches zero."

		const ctx = {
			hasUI: true,
			ui: {
				custom: async (
					factory: (
						tui: { requestRender: () => void },
						theme: typeof plainTheme,
						kb: unknown,
						done: (res: null) => void,
					) => { render: (width: number) => string[] },
				) => {
					const component = factory(
						{ requestRender: () => {} },
						plainTheme,
						{},
						() => {},
					)
					renderedLines = component.render(50)
					return null
				},
			},
		} as unknown as ExtensionContext

		await askUser.execute(
			"call-1",
			{
				question: longQuestion,
				options: [{ label: longOptionLabel, description: longDescription }],
			},
			undefined,
			undefined,
			ctx,
		)

		const joined = renderedLines.join("\n")
		expect(joined).toContain("upcoming multi-region")
		expect(joined).toContain("production clusters?")
		expect(joined).toContain("Blue-green deployment")
		expect(joined).toContain("traffic cutover")
		expect(joined).toContain("lag reaches zero.")
		for (const line of renderedLines) {
			if (!line.includes("Type something...")) {
				expect(line.endsWith("...")).toBe(false)
			}
		}
	})

	it("wraps long questions and option labels in ask_questions tabbed UI", async () => {
		const tools = registerTools()
		const askQuestions = tools.ask_questions
		let renderedLines: string[] = []

		const longQuestion =
			"How should the background worker handle transient rate-limit errors from upstream providers during peak traffic?"
		const longOptionLabel =
			"Exponential backoff with full jitter and per-provider circuit breaker state tracking"

		const ctx = {
			hasUI: true,
			ui: {
				custom: async (
					factory: (
						tui: { requestRender: () => void },
						theme: typeof plainTheme,
						kb: unknown,
						done: (res: { answers: never[]; cancelled: boolean }) => void,
					) => { render: (width: number) => string[] },
				) => {
					const component = factory(
						{ requestRender: () => {} },
						plainTheme,
						{},
						() => {},
					)
					renderedLines = component.render(50)
					return { answers: [], cancelled: true }
				},
			},
		} as unknown as ExtensionContext

		await askQuestions.execute(
			"call-2",
			{
				questions: [
					{
						id: "retry-policy",
						question: longQuestion,
						options: [{ label: longOptionLabel }],
					},
					{
						id: "fallback",
						question: "Should we enable fallback?",
						options: [{ label: "Yes" }],
					},
				],
			},
			undefined,
			undefined,
			ctx,
		)

		const joined = renderedLines.join("\n")
		expect(joined).toContain("handle transient")
		expect(joined).toContain("rate-limit errors")
		expect(joined).toContain("peak traffic?")
		expect(joined).toContain("Exponential backoff")
		expect(joined).toContain("circuit breaker state tracking")
		for (const line of renderedLines) {
			if (!line.includes("Type something...")) {
				expect(line.endsWith("...")).toBe(false)
			}
		}
	})
})
