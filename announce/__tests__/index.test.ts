import { describe, expect, test } from "bun:test"
import { appendReminder, type ChatMessageLike, createTracker } from "../index"

describe("createTracker", () => {
	test("counts tool calls until reset", () => {
		const tracker = createTracker()
		tracker.countToolCall()
		tracker.countToolCall()
		expect(tracker.toolCallsSinceAnnounce).toBe(2)
		tracker.reset()
		expect(tracker.toolCallsSinceAnnounce).toBe(0)
	})
})

describe("appendReminder", () => {
	test("appends a reminder part to the last toolResult message", () => {
		const messages: ChatMessageLike[] = [
			{ role: "user", content: "do it" },
			{ role: "toolResult", content: [{ type: "text", text: "out" }] },
		]
		const text = appendReminder(messages, 4)
		expect(text).toContain("4 tool calls")
		const last = messages[1]
		expect(last.content).toHaveLength(2)
		expect(last.content).toEqual([
			{ type: "text", text: "out" },
			{ type: "text", text },
		])
	})

	test("converts string user content into text parts", () => {
		const messages: ChatMessageLike[] = [{ role: "user", content: "hello" }]
		const text = appendReminder(messages, 3)
		expect(messages[0].content).toEqual([
			{ type: "text", text: "hello" },
			{ type: "text", text },
		])
	})

	test("appends after existing user content parts", () => {
		const messages: ChatMessageLike[] = [
			{ role: "user", content: [{ type: "text", text: "a" }] },
		]
		const text = appendReminder(messages, 2)
		expect(messages[0].content).toEqual([
			{ type: "text", text: "a" },
			{ type: "text", text },
		])
	})

	test("returns undefined when the last message is an assistant message", () => {
		const messages: ChatMessageLike[] = [{ role: "assistant", content: [] }]
		expect(appendReminder(messages, 3)).toBeUndefined()
		expect(messages[0].content).toEqual([])
	})

	test("returns undefined for an empty message list", () => {
		expect(appendReminder([], 3)).toBeUndefined()
	})
})
