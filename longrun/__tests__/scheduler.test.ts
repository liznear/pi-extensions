import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProcessManager } from "../process-manager"
import { TaskScheduler } from "../scheduler"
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

describe("TaskScheduler", () => {
	let testDir: string
	let nowMs: number
	let pm: ProcessManager
	let scheduler: TaskScheduler
	let wakes: WakeEvent[]
	let shellExitCode = 0
	let shellOutput = "ok"

	beforeEach(() => {
		testDir = fs.mkdtempSync(join(tmpdir(), "pi-sched-test-"))
		nowMs = 1_000_000
		wakes = []
		pm = new ProcessManager({ baseDir: testDir })
		scheduler = new TaskScheduler({
			processManager: pm,
			getCwd: () => testDir,
			now: () => nowMs,
			onWake: (ev) => wakes.push(ev),
			shellRunner: async () => ({
				code: shellExitCode,
				output: shellOutput,
				timedOut: false,
			}),
		})
	})

	afterEach(() => {
		scheduler.dispose()
		pm.dispose()
		fs.rmSync(testDir, { recursive: true, force: true })
	})

	test("job_check inspects incremental output and auto-stops once watched job finishes", async () => {
		const markerFile = join(testDir, "finish.flag")
		const started = pm.start({
			command: `echo "line-1"; while [ ! -f "${markerFile}" ]; do sleep 0.03; done; echo "line-2"`,
			name: "worker",
			cwd: testDir,
			wakeOnExit: false,
		})
		expect("job" in started).toBe(true)
		if (!("job" in started)) return

		await waitForCondition(() => pm.readTail(started.job.id).includes("line-1"))

		const schedRes = scheduler.create({
			kind: "job_check",
			targetJobId: started.job.id,
			every: "10s",
			jobWakeOn: "activity",
			prompt: "Check worker progress",
		})
		expect("task" in schedRes).toBe(true)
		if (!("task" in schedRes)) return

		// First tick: sees line-1 -> wakes agent
		nowMs += 10_000
		await scheduler.tick()
		expect(wakes).toHaveLength(1)
		expect(wakes[0]?.reason).toBe("schedule_job_check")
		expect(wakes[0]?.body).toContain("line-1")

		// Second tick while quiet: wakeOn='activity' skips waking!
		nowMs += 10_000
		await scheduler.tick()
		expect(wakes).toHaveLength(1)
		expect(scheduler.get(schedRes.task.id)?.lastOutcome).toContain("quiet")

		// Let job finish and emit line-2
		fs.writeFileSync(markerFile, "done")
		await waitForCondition(() => pm.get(started.job.id)?.state === "exited")

		// Third tick: delivers final check with line-2 and auto-disables schedule!
		nowMs += 10_000
		await scheduler.tick()
		expect(wakes).toHaveLength(2)
		expect(wakes[1]?.body).toContain("line-2")
		expect(wakes[1]?.body).toContain("auto-completed")

		const finalTask = scheduler.get(schedRes.task.id)
		expect(finalTask?.enabled).toBe(false)
		expect(finalTask?.terminatedReason).toBe("job_finished")
	})

	test("shell schedule stays silent on success when wakeOn=failure and wakes on non-zero exit", async () => {
		const res = scheduler.create({
			kind: "shell",
			every: "30s",
			shellCommand: "check-health",
			shellWakeOn: "failure",
			prompt: "Investigate unhealthy service",
		})
		expect("task" in res).toBe(true)

		shellExitCode = 0
		shellOutput = "healthy"
		nowMs += 30_000
		await scheduler.tick()
		expect(wakes).toHaveLength(0)

		shellExitCode = 1
		shellOutput = "502 Bad Gateway"
		nowMs += 30_000
		await scheduler.tick()
		expect(wakes).toHaveLength(1)
		expect(wakes[0]?.reason).toBe("schedule_shell")
		expect(wakes[0]?.body).toContain("502 Bad Gateway")
		expect(wakes[0]?.body).toContain("Investigate unhealthy service")
	})

	test("supports one-shot `once` and `maxRuns` termination, plus pause/resume", async () => {
		const onceRes = scheduler.create({
			kind: "prompt",
			once: "1m",
			prompt: "Check build artifact",
		})
		expect("task" in onceRes).toBe(true)
		if (!("task" in onceRes)) return

		nowMs += 60_000
		await scheduler.tick()
		expect(wakes).toHaveLength(1)
		expect(scheduler.get(onceRes.task.id)?.enabled).toBe(false)
		expect(scheduler.get(onceRes.task.id)?.terminatedReason).toBe("once")

		const capped = scheduler.create({
			kind: "prompt",
			every: "10s",
			maxRuns: 2,
			prompt: "Poll status",
		})
		expect("task" in capped).toBe(true)
		if (!("task" in capped)) return

		scheduler.pause(capped.task.id)
		nowMs += 10_000
		await scheduler.tick()
		expect(wakes).toHaveLength(1)

		scheduler.resume(capped.task.id)
		nowMs += 10_000
		await scheduler.tick()
		nowMs += 10_000
		await scheduler.tick()
		expect(wakes).toHaveLength(3)
		expect(scheduler.get(capped.task.id)?.enabled).toBe(false)
		expect(scheduler.get(capped.task.id)?.terminatedReason).toBe("max_runs")
	})
})
