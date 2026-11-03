import { describe, expect, it } from "bun:test"
import type {
	AgentToolResult,
	ExtensionAPI,
} from "@earendil-works/pi-coding-agent"
import commandRunExtension from "../index.ts"

interface CommandRunArgs {
	commands: Array<{
		command_type: string
		parameters: Record<string, unknown>
		step?: number
	}>
}

interface CommandRunTool {
	execute: (
		toolCallId: string,
		args: CommandRunArgs,
		signal: undefined,
		onUpdate: undefined,
		context: { cwd: string },
	) => Promise<AgentToolResult<unknown>>
	renderCall: (
		args: CommandRunArgs,
		theme: typeof plainTheme,
		context: { lastComponent: undefined },
	) => { render: (width: number) => string[] }
	renderResult: (
		result: AgentToolResult<unknown>,
		options: { expanded: boolean; isPartial: boolean },
		theme: typeof plainTheme,
		context: { args: CommandRunArgs; lastComponent: undefined },
	) => { render: (width: number) => string[] }
}

function registerCommandRunTool(): CommandRunTool {
	let tool: unknown
	commandRunExtension({
		registerTool(definition: unknown) {
			tool = definition
		},
	} as unknown as ExtensionAPI)
	return tool as CommandRunTool
}

const plainTheme = {
	bold: (text: string) => text,
	fg: (_color: string, text: string) => text,
}

describe("command_run rendering", () => {
	it("shows the complete command and output when expanded", async () => {
		const tool = registerCommandRunTool()
		const command = `printf '%s\\n' '${"command-".repeat(12)}'`
		const expectedOutput = "output-".repeat(700)
		const outputCommand =
			"i=0; while [ \"$i\" -lt 700 ]; do printf 'output-'; i=$((i + 1)); done"
		const args = {
			commands: [
				{
					command_type: "bash",
					parameters: {
						command: `${command}; ${outputCommand}`,
					},
				},
			],
		}

		const result = await tool.execute("test-call", args, undefined, undefined, {
			cwd: process.cwd(),
		})
		const component = tool.renderResult(
			result,
			{ expanded: true, isPartial: false },
			plainTheme,
			{ args, lastComponent: undefined },
		)
		const rendered = component.render(20_000).join("\n")

		expect(rendered).toContain(args.commands[0].parameters.command)
		expect(rendered).toContain(expectedOutput)
	})

	it("shows the full command parameters in renderCall without truncating", () => {
		const tool = registerCommandRunTool()
		const longBashCommand = `echo "${"very-long-argument-".repeat(6)}"`
		const longPath =
			"some/very/deeply/nested/directory/structure/that/exceeds/fifty/characters/index.ts"
		const args: CommandRunArgs = {
			commands: [
				{
					command_type: "bash",
					parameters: { command: longBashCommand, timeout: 5000 },
				},
				{
					command_type: "read",
					parameters: { path: longPath, offset: 10, limit: 50 },
				},
				{
					command_type: "grep",
					parameters: {
						pattern: "searchPattern",
						path: longPath,
						glob: "*.ts",
						ignoreCase: true,
					},
				},
			],
		}

		const component = tool.renderCall(args, plainTheme, {
			lastComponent: undefined,
		})
		const rendered = component.render(20_000).join("\n")

		expect(rendered).toContain(`${longBashCommand} (timeout=5000)`)
		expect(rendered).toContain(`${longPath} offset=10 limit=50`)
		expect(rendered).toContain(`searchPattern ${longPath} --glob *.ts -i`)
		expect(rendered).not.toContain("...")
	})
})
