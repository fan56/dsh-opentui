import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { NullSessionSeam, type SeamSessionEvent, type SeamTranscriptRow } from "../src/seams/session"
import { createSeamRows } from "../src/routes/session/seam-rows"
import { ComposerController, TurnOutcomeTracker, type ComposerPendingRow } from "../src/routes/session/composer-state"

class FakeHostSeam extends NullSessionSeam {
	stored: SeamTranscriptRow[] = []
	private listeners: Array<(e: SeamSessionEvent) => void> = []
	override async storedTranscript(): Promise<SeamTranscriptRow[]> {
		return this.stored
	}
	override onSessionEvent(listener: (e: SeamSessionEvent) => void): () => void {
		this.listeners.push(listener)
		return () => {
			const i = this.listeners.indexOf(listener)
			if (i >= 0) this.listeners.splice(i, 1)
		}
	}
	emit(event: SeamSessionEvent) {
		for (const fn of [...this.listeners]) fn(event)
	}
}

describe("seam-rows host-initiated turns", () => {
	test("paints reasoning, tool, and assistant rows across consecutive host turns", async () => {
		const seam = new FakeHostSeam()
		let dispose!: () => void
		const projection = createRoot((d) => {
			dispose = d
			return createSeamRows(seam, () => "s1", { thinkFadeMs: 60_000, toolFadeMs: 60_000 })
		})

		try {
			// Turn 1: streamed reasoning + tool + text
			seam.emit({ type: "bridge.hostTurn.start", details: { sessionID: "s1", turnId: "h1" } })
			seam.emit({ type: "bridge.hostTurn.token", details: { sessionID: "s1", turnId: "h1", kind: "reasoning", text: "hmm" } })
			seam.emit({
				type: "bridge.hostTurn.tool",
				details: { sessionID: "s1", turnId: "h1", callId: "c1", name: "bash", input: '{"cmd":"ls"}' },
			})
			seam.emit({
				type: "bridge.hostTurn.tool",
				details: { sessionID: "s1", turnId: "h1", callId: "c1", name: "bash", output: "ok", isError: false },
			})
			seam.emit({ type: "bridge.hostTurn.token", details: { sessionID: "s1", turnId: "h1", kind: "text", text: "First host reply" } })
			seam.emit({ type: "bridge.hostTurn.end", details: { sessionID: "s1", turnId: "h1", errored: false } })

			// Turn 2: non-streaming fallbackText only
			seam.emit({ type: "bridge.hostTurn.start", details: { sessionID: "s1", turnId: "h2" } })
			seam.emit({
				type: "bridge.hostTurn.end",
				details: { sessionID: "s1", turnId: "h2", errored: false, text: "Fallback host reply" },
			})

			await Bun.sleep(10)

			const assistants = projection.rows.filter((r) => r.kind === "assistant")
			expect(assistants.map((r) => r.kind === "assistant" && r.text)).toEqual([
				"First host reply",
				"Fallback host reply",
			])
			expect(assistants.every((r) => r.kind === "assistant" && r.final)).toBe(true)

			const tool = projection.rows.find((r) => r.kind === "tool")
			expect(tool).toMatchObject({ name: "bash", status: "done", output: "ok" })

			const reasoning = projection.rows.find((r) => r.kind === "reasoning")
			expect(reasoning).toMatchObject({ text: "hmm", final: true })
		} finally {
			dispose()
		}
	})
})

describe("TurnOutcomeTracker ignores host-initiated turns", () => {
	test("host session.updated starting does not clobber client turn tracking", () => {
		const tracker = new TurnOutcomeTracker()
		tracker.beginTurn()
		tracker.onEvent({ type: "session.updated", details: { turn: "starting", turnId: "client-1" } })
		tracker.onEvent({ type: "session.updated", details: { turn: "starting", turnId: "host-1", source: "host" } })
		tracker.onEvent({ type: "session.error", details: { turnId: "host-1", code: "INTERNAL", source: "host" } })
		expect(tracker.isFailed()).toBe(false)
		expect(tracker.isAborted()).toBe(false)
		tracker.onEvent({ type: "session.error", details: { turnId: "client-1", code: "INTERNAL" } })
		expect(tracker.isFailed()).toBe(true)
	})
})

describe("ComposerController external busy mirror", () => {
	test("completed host turn promotes steer receipts and pumps queued prompt", async () => {
		const sent: string[] = []
		const pendingSnapshots: Array<readonly ComposerPendingRow[]> = []
		const busyChanges: boolean[] = []
		const controller = new ComposerController({
			send: async (text) => {
				sent.push(text)
			},
			steer: async () => ({ accepted: true, turnId: "h1", messageId: "m1" }),
			chooseDelivery: async () => "queue",
			onPendingChange: (rows) => pendingSnapshots.push(rows),
			onBusyChange: (b) => busyChanges.push(b),
		})

		controller.setExternalBusy(true)
		expect(controller.busy).toBe(true)

		expect(await controller.submitWhileBusy("queued prompt")).toBe("queued")
		expect(sent).toEqual([])

		controller.setExternalBusy(false, "completed")
		await Bun.sleep(10)
		expect(sent).toEqual(["queued prompt"])
		expect(controller.busy).toBe(false)
		expect(busyChanges[0]).toBe(true)
		expect(busyChanges[busyChanges.length - 1]).toBe(false)
	})

	test("aborted host turn pauses queued prompt instead of pumping", async () => {
		const sent: string[] = []
		const paused: Array<{ remaining: number; reason: string }> = []
		const controller = new ComposerController({
			send: async (text) => {
				sent.push(text)
			},
			steer: async () => ({ accepted: true, turnId: "h1", messageId: "m1" }),
			chooseDelivery: async () => "queue",
			onQueuePaused: (info) => paused.push(info),
		})

		controller.setExternalBusy(true)
		expect(await controller.submitWhileBusy("wait for me")).toBe("queued")
		controller.setExternalBusy(false, "aborted")
		await Bun.sleep(10)
		expect(sent).toEqual([])
		expect(paused).toEqual([{ remaining: 1, reason: "aborted" }])
		expect(controller.busy).toBe(false)
	})
})
