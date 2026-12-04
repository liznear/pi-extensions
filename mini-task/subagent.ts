import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent"

export interface SubagentResult {
	content: { type: string; text?: string }[]
	isError?: boolean
	details?: {
		asyncId?: string
		results?: {
			success?: boolean
			exitCode?: number
			stopped?: boolean
			finalOutput?: string
		}[]
	}
}

// This is the request/response bridge used by pi-subagents' own /subagent command.
// Its model-facing tool is intentionally unavailable through nested tool calls.
export function launchSubagent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	params: { agent: string; task: string; async: boolean; worktree?: boolean },
	signal?: AbortSignal,
): Promise<SubagentResult> {
	const requestId = crypto.randomUUID()
	const prefix = "subagent:slash:"
	return new Promise((resolve, reject) => {
		let accepted = false
		const cancel = () => pi.events.emit(`${prefix}cancel`, { requestId })
		const cleanup = () => {
			offStarted()
			offResponse()
			signal?.removeEventListener("abort", cancel)
		}
		const offStarted = pi.events.on(`${prefix}started`, (payload) => {
			if ((payload as { requestId?: string }).requestId === requestId)
				accepted = true
		})
		const offResponse = pi.events.on(`${prefix}response`, (payload) => {
			const response = payload as {
				requestId: string
				result: SubagentResult
				isError?: boolean
				errorText?: string
			}
			if (response.requestId !== requestId) return
			accepted = true
			cleanup()
			if (response.isError || response.result.isError) {
				reject(new Error(response.errorText ?? subagentOutput(response.result)))
			} else {
				resolve(response.result)
			}
		})
		try {
			signal?.throwIfAborted()
			signal?.addEventListener("abort", cancel, { once: true })
			pi.events.emit(`${prefix}request`, {
				requestId,
				params: { ...params, context: "fresh" },
				ctx,
			})
			if (!accepted)
				throw new Error(
					"Load a compatible pi-subagents extension before starting this task.",
				)
		} catch (error) {
			cleanup()
			reject(error)
		}
	})
}

export function subagentOutput(result: SubagentResult): string {
	return (
		result.details?.results?.[0]?.finalOutput ||
		result.content
			.filter((item) => item.type === "text")
			.map((item) => item.text)
			.join("\n") ||
		"No output returned."
	)
}
