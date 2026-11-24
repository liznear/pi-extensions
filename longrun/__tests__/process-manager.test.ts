import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProcessManager } from "../process-manager"
import type { WakeEvent } from "../types"

async function waitForCondition(
	predicate: () => boolean,
	timeoutMs = 5_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await new Promise((r) => setTimeout(r, 25))
	}
	throw new Error("Timed out waiting for condition")
}

describe("ProcessManager", () => {
	let testDir: string
	let pm: ProcessManager
	let wakes: WakeEvent[]

	beforeEach(() => {
		testDir = fs.mkdtempSync(join(tmpdir(), "pi-longrun-test-"))
		wakes = []
		pm = new ProcessManager({
			baseDir: testDir,
			matchDebounceMs: 60,
			killGraceMs: 200,
			wakePollMs: 40,
			onWake: (ev) => wakes.push(ev),
		})
	})

	afterEach(() => {
		pm.dispose()
		fs.rmSync(testDir, { recursive: true, force: true })
	})

	test("runs detached command, streams logs, supports incremental delta reads, and wakes on exit", async () => {
		const res = pm.start({
			command: 'echo "step 1"; echo "step 2"',
			name: "two-step",
			cwd: testDir,
			wakeOnExit: true,
			wakeNote: "verify exit code",
		})
		expect("job" in res).toBe(true)
		if (!("job" in res)) return

		await waitForCondition(() => pm.get(res.job.id)?.state === "exited")

		expect(wakes).toHaveLength(1)
		expect(wakes[0]?.reason).toBe("job_exit")
		expect(wakes[0]?.body).toContain("exited with code 0")
		expect(wakes[0]?.body).toContain("verify exit code")
		expect(wakes[0]?.body).toContain("step 2")

		const firstDelta = pm.readNewOutput(res.job.id, "consumer-a")
		expect(firstDelta.hasNewOutput).toBe(true)
		expect(firstDelta.text).toContain("step 1")

		const secondDelta = pm.readNewOutput(res.job.id, "consumer-a")
		expect(secondDelta.hasNewOutput).toBe(false)

		const grepRes = pm.grepLogs(res.job.id, "/step\\s+2/")
		expect(grepRes).toEqual({ matches: ["L2: step 2"] })
	})

	test("wakes agent proactively when output matches wakeOnMatch while process stays alive", async () => {
		const res = pm.start({
			command:
				'echo "booting..."; echo "READY on :4000"; echo "READY worker 2"; sleep 10',
			cwd: testDir,
			wakeOnMatch: "/READY/",
			wakeOnExit: false,
		})
		expect("job" in res).toBe(true)
		if (!("job" in res)) return

		await waitForCondition(() => wakes.length >= 1)

		expect(wakes).toHaveLength(1)
		expect(wakes[0]?.reason).toBe("output_match")
		expect(wakes[0]?.body).toContain("READY on :4000")
		expect(wakes[0]?.body).toContain("READY worker 2")
		expect(pm.get(res.job.id)?.state).toBe("running")

		pm.stop(res.job.id)
		await waitForCondition(() => pm.get(res.job.id)?.state === "killed")
		// Stopping explicitly does not emit an unwanted wake
		expect(wakes).toHaveLength(1)
	})

	test("allows long-running command to proactively wake agent via `pi_wake` helper", async () => {
		const res = pm.start({
			command: 'pi_wake "checkpoint epoch=3 loss=0.09"; sleep 10',
			name: "trainer",
			cwd: testDir,
			wakeOnExit: true,
		})
		expect("job" in res).toBe(true)
		if (!("job" in res)) return

		await waitForCondition(() =>
			wakes.some((w) => w.reason === "command_signal"),
		)

		const sigWake = wakes.find((w) => w.reason === "command_signal")
		expect(sigWake).toBeDefined()
		expect(sigWake?.body).toContain("checkpoint epoch=3 loss=0.09")
		expect(pm.get(res.job.id)?.state).toBe("running")

		pm.stop(res.job.id)
		await waitForCondition(() => pm.get(res.job.id)?.state === "killed")
	})

	test("terminates command on timeoutSeconds and emits job_timeout wake", async () => {
		const res = pm.start({
			command: "sleep 30",
			cwd: testDir,
			timeoutSeconds: 0.15,
			wakeOnExit: true,
		})
		expect("job" in res).toBe(true)
		if (!("job" in res)) return

		await waitForCondition(() => pm.get(res.job.id)?.state === "timed_out")
		expect(wakes.some((w) => w.reason === "job_timeout")).toBe(true)
	})

	test("tracks foreground commands alongside background jobs", () => {
		pm.trackForegroundStart({
			toolCallId: "tc-1",
			toolName: "bash",
			command: "bun run build",
			cwd: testDir,
			startedAt: Date.now() - 3_000,
		})
		expect(pm.listForeground()).toHaveLength(1)
		expect(pm.formatSnapshot()).toContain("[fg:bash]")
		expect(pm.formatSnapshot()).toContain("bun run build")

		pm.trackForegroundEnd("tc-1")
		expect(pm.listForeground()).toHaveLength(0)
	})
})
