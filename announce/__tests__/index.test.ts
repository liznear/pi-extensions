import { describe, expect, test } from "bun:test"
import {
	appendReminder,
	buildReminder,
	type ChatMessageLike,
	createTracker,
	resolveNagAfterToolCalls,
} from "../index"

describe("createTracker", () => {
	test("counts tool calls since the last announce", () => {
		const tracker = createTracker()
		tracker.countToolCall()
		tracker.countToolCall()
		expect(tracker.toolCallsSinceCheckpoint).toBe(2)
		tracker.recordAnnounce("running tests")
		expect(tracker.toolCallsSinceCheckpoint).toBe(0)
		expect(tracker.lastIntention).toBe("running tests")
	})

	test("reset forgets the last announce", () => {
		const tracker = createTracker()
		tracker.recordAnnounce("editing foo.ts")
		tracker.countToolCall()
		tracker.reset()
		expect(tracker.toolCallsSinceCheckpoint).toBe(0)
		expect(tracker.lastIntention).toBeUndefined()
	})

	test("reminder is due once per interval, until it is delivered", () => {
		const tracker = createTracker()
		tracker.countToolCall()
		tracker.countToolCall()
		tracker.countToolCall()
		expect(tracker.reminderDue(4)).toBe(false)
		tracker.countToolCall()
		expect(tracker.reminderDue(4)).toBe(true)
		// Stays due until the reminder is actually attached to a request.
		expect(tracker.reminderDue(4)).toBe(true)
		tracker.markReminded()
		expect(tracker.reminderDue(4)).toBe(false)
	})

	test("interval of 0 disables reminders", () => {
		const tracker = createTracker()
		tracker.countToolCall()
		expect(tracker.reminderDue(0)).toBe(false)
	})
})

describe("resolveNagAfterToolCalls", () => {
	test("defaults to 10 and clamps to 1–50", () => {
		expect(resolveNagAfterToolCalls({})).toBe(10)
		expect(resolveNagAfterToolCalls({ nagAfterToolCalls: 0.4 })).toBe(1)
		expect(resolveNagAfterToolCalls({ nagAfterToolCalls: 999 })).toBe(50)
	})

	test("0 or a negative value disables reminders", () => {
		expect(resolveNagAfterToolCalls({ nagAfterToolCalls: 0 })).toBe(0)
		expect(resolveNagAfterToolCalls({ nagAfterToolCalls: -3 })).toBe(0)
	})
})

describe("buildReminder", () => {
	test("quotes the last announce and asks for a new one only on a task change", () => {
		const text = buildReminder("editing foo.ts")
		expect(text).toContain('your last announce was "editing foo.ts"')
		expect(text).toContain("Only if you have since moved on")
		expect(text).toContain("continue without announcing")
	})

	test("without a last announce, asks only if the work is not yet visible", () => {
		const text = buildReminder(undefined)
		expect(text).toContain("you have not called announce in this turn")
		expect(text).toContain("continue without announcing")
	})
})

describe("appendReminder", () => {
	const reminder = "[reminder] check"

	test("appends the reminder to the last toolResult message", () => {
		const messages: ChatMessageLike[] = [
			{ role: "user", content: "do it" },
			{ role: "toolResult", content: [{ type: "text", text: "out" }] },
		]
		expect(appendReminder(messages, reminder)).toBe(reminder)
		expect(messages[1].content).toEqual([
			{ type: "text", text: "out" },
			{ type: "text", text: reminder },
		])
	})

	test("converts string user content into text parts", () => {
		const messages: ChatMessageLike[] = [{ role: "user", content: "hello" }]
		expect(appendReminder(messages, reminder)).toBe(reminder)
		expect(messages[0].content).toEqual([
			{ type: "text", text: "hello" },
			{ type: "text", text: reminder },
		])
	})

	test("appends after existing user content parts", () => {
		const messages: ChatMessageLike[] = [
			{ role: "user", content: [{ type: "text", text: "a" }] },
		]
		expect(appendReminder(messages, reminder)).toBe(reminder)
		expect(messages[0].content).toEqual([
			{ type: "text", text: "a" },
			{ type: "text", text: reminder },
		])
	})

	test("returns undefined when the last message is an assistant message", () => {
		const messages: ChatMessageLike[] = [{ role: "assistant", content: [] }]
		expect(appendReminder(messages, reminder)).toBeUndefined()
		expect(messages[0].content).toEqual([])
	})

	test("returns undefined for an empty message list", () => {
		expect(appendReminder([], reminder)).toBeUndefined()
	})
})
