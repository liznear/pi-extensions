import { describe, expect, test } from "bun:test"
import {
	buildScheduleTiming,
	formatDuration,
	nextCronFireMs,
	parseCronExpression,
	parseDurationMs,
	parseScheduleCommandArgs,
} from "../schedule-parser"

describe("parseDurationMs & formatDuration", () => {
	test("parses simple and compound durations", () => {
		expect(parseDurationMs("30s")).toBe(30_000)
		expect(parseDurationMs("5m")).toBe(300_000)
		expect(parseDurationMs("1h30m")).toBe(5_400_000)
		expect(parseDurationMs("2d")).toBe(172_800_000)
		expect(parseDurationMs("")).toBeNull()
		expect(parseDurationMs("abc")).toBeNull()
	})

	test("formats durations cleanly", () => {
		expect(formatDuration(9_500)).toBe("9s")
		expect(formatDuration(134_000)).toBe("2m14s")
		expect(formatDuration(3_661_000)).toBe("1h1m1s")
	})
})

describe("cron expressions", () => {
	test("parses standard 5-field cron and presets", () => {
		expect(parseCronExpression("*/5 * * * *")).not.toBeNull()
		expect(parseCronExpression("@hourly")).not.toBeNull()
		expect(parseCronExpression("0 9 * * 1-5")).not.toBeNull()
		expect(parseCronExpression("invalid cron")).toBeNull()
		expect(parseCronExpression("60 * * * *")).toBeNull()
	})

	test("computes next cron instant strictly after reference time", () => {
		const ref = new Date(2026, 3, 20, 10, 12, 34).getTime()
		const next = nextCronFireMs("*/5 * * * *", ref)
		expect(next).toBe(new Date(2026, 3, 20, 10, 15, 0).getTime())
	})
})

describe("buildScheduleTiming", () => {
	test("validates min interval and mutual exclusion", () => {
		const tooFast = buildScheduleTiming({ every: "2s" })
		expect("error" in tooFast).toBe(true)

		const conflict = buildScheduleTiming({ every: "10s", once: "1m" })
		expect("error" in conflict).toBe(true)

		const ok = buildScheduleTiming({ every: "30s" }, 1_000)
		expect(ok).toEqual({
			timing: { type: "every", intervalMs: 30_000, expr: "30s" },
		})
	})
})

describe("parseScheduleCommandArgs", () => {
	test("parses bare, watch, shorthand interval, once, cron, shell, and control commands", () => {
		expect(parseScheduleCommandArgs("")).toEqual({ action: "ui" })
		expect(parseScheduleCommandArgs("list")).toEqual({ action: "list" })

		expect(
			parseScheduleCommandArgs(
				"watch b1 30s Check if build stalled --wake-on activity",
			),
		).toEqual({
			action: "create_watch",
			targetJobId: "b1",
			every: "30s",
			prompt: "Check if build stalled",
			wakeOn: "activity",
		})

		expect(parseScheduleCommandArgs("2m Inspect background jobs")).toEqual({
			action: "create_prompt",
			every: "2m",
			prompt: "Inspect background jobs",
		})

		expect(parseScheduleCommandArgs("once 5m Check deploy")).toEqual({
			action: "create_prompt",
			once: "5m",
			prompt: "Check deploy",
		})

		expect(
			parseScheduleCommandArgs('cron "*/10 * * * *" Check metrics'),
		).toEqual({
			action: "create_prompt",
			cron: "*/10 * * * *",
			prompt: "Check metrics",
		})

		expect(
			parseScheduleCommandArgs(
				'shell 1m "curl -sf http://localhost:3000/health" --wake-on failure --prompt "Server down"',
			),
		).toEqual({
			action: "create_shell",
			every: "1m",
			command: "curl -sf http://localhost:3000/health",
			wakeOn: "failure",
			prompt: "Server down",
		})

		expect(parseScheduleCommandArgs("cancel all")).toEqual({
			action: "cancel",
			id: "all",
		})
	})
})
