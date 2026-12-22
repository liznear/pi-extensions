import { spawn } from "node:child_process"
import { piCommand } from "../mini-task/team.ts"
import { buildVerificationPrompt } from "./prompts.ts"
import type {
	GoalState,
	GoalVerificationRecord,
	MiniTaskProgress,
} from "./types.ts"

const DEFAULT_VERIFY_TIMEOUT_MS = 120_000

export interface VerificationInput {
	goal: GoalState
	summary: string
	evidence?: string
	tasks?: MiniTaskProgress
	cwd: string
	provider?: string
	model?: string
	timeoutMs?: number
	signal?: AbortSignal
}

export function parseVerificationOutput(output: string): {
	passed: boolean
	summary: string
	feedback?: string
} {
	const text = output.trim()
	if (!text) {
		return {
			passed: false,
			summary: "Independent review returned empty output.",
			feedback:
				"Reviewer produced no verdict; refusing to mark complete automatically.",
		}
	}

	const verdictMatches = [...text.matchAll(/^VERDICT:\s*(PASS|FAIL)\b/gim)]
	const lastVerdict = verdictMatches.at(-1)?.[1]?.toUpperCase()

	const summaryMatch = /^SUMMARY:\s*(.+)$/im.exec(text)
	const feedbackMatch = /^FEEDBACK:\s*([\s\S]+?)$/im.exec(text)

	const summary =
		summaryMatch?.[1]?.trim() ||
		(lastVerdict === "PASS"
			? "Independent review confirmed completion."
			: "Independent review did not approve completion.")

	const rawFeedback = feedbackMatch?.[1]?.trim()
	const feedback =
		rawFeedback && rawFeedback.toLowerCase() !== "none"
			? rawFeedback
			: undefined

	if (lastVerdict === "PASS") {
		return { passed: true, summary }
	}
	if (lastVerdict === "FAIL") {
		return {
			passed: false,
			summary,
			feedback: feedback ?? text.slice(-800),
		}
	}

	return {
		passed: false,
		summary: "Independent review output did not include a valid VERDICT line.",
		feedback: text.slice(-800),
	}
}

/**
 * Run a fresh-context, read-only Pi verification subprocess against the workspace.
 * Reuses `piCommand()` from `mini-task/team.ts` so it works identically to subagents.
 */
export async function runIndependentVerification(
	input: VerificationInput,
): Promise<GoalVerificationRecord> {
	const startedAt = Date.now()
	const timeoutMs = input.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS
	const prompt = buildVerificationPrompt({
		goal: input.goal,
		summary: input.summary,
		evidence: input.evidence,
		tasks: input.tasks,
	})

	const [bin, ...prefix] = piCommand()
	if (!bin) {
		return {
			passed: false,
			summary: "Unable to resolve pi executable for independent review.",
			feedback: "No pi binary found.",
			checkedAt: Date.now(),
			durationMs: Date.now() - startedAt,
		}
	}

	const args = [
		...prefix,
		"-p",
		"--no-session",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-context-files",
		"--tools",
		"read,grep,find,ls",
	]
	if (input.provider && input.model) {
		args.push("--provider", input.provider, "--model", input.model)
	} else if (input.model) {
		args.push("--model", input.model)
	}
	args.push("--", prompt)

	return await new Promise<GoalVerificationRecord>((resolve) => {
		let stdout = ""
		let stderr = ""
		let settled = false

		const child = spawn(bin, args, {
			cwd: input.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env },
		})

		const finish = (
			record: Omit<GoalVerificationRecord, "checkedAt" | "durationMs">,
		) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			input.signal?.removeEventListener("abort", onAbort)
			resolve({
				...record,
				checkedAt: Date.now(),
				durationMs: Date.now() - startedAt,
			})
		}

		const killChild = () => {
			try {
				child.kill("SIGTERM")
			} catch {
				// ignore
			}
		}

		const onAbort = () => {
			killChild()
			finish({
				passed: false,
				summary: "Independent review was cancelled.",
				feedback: "Verification cancelled before completion.",
			})
		}

		if (input.signal?.aborted) {
			onAbort()
			return
		}
		input.signal?.addEventListener("abort", onAbort, { once: true })

		const timer = setTimeout(() => {
			killChild()
			finish({
				passed: false,
				summary: `Independent review timed out after ${Math.round(timeoutMs / 1000)}s.`,
				feedback:
					"Reviewer timed out; narrow the scope or verify manually before completing.",
			})
		}, timeoutMs)

		child.stdout?.on("data", (chunk: Buffer | string) => {
			stdout += chunk.toString()
		})
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderr += chunk.toString()
		})

		child.on("error", (err) => {
			finish({
				passed: false,
				summary: `Failed to launch independent reviewer: ${err.message}`,
				feedback: err.message,
			})
		})

		child.on("close", (code) => {
			if (code !== 0) {
				const detail = (stderr || stdout).trim().slice(-600)
				finish({
					passed: false,
					summary: `Independent reviewer exited with code ${code ?? "unknown"}.`,
					feedback: detail || "Reviewer exited unexpectedly.",
				})
				return
			}
			const parsed = parseVerificationOutput(stdout)
			finish(parsed)
		})
	})
}
