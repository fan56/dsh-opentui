/**
 * BridgeSessionSeam host-initiated turn tests:
 *   - Unsolicited `turn.start{source:'host'}` -> `turn.token` -> `turn.tool` ->
 *     `turn.end` emits `bridge.hostTurn.{start,token,tool,end}`, updates
 *     `usageSummary()`, routes `seam.interrupt()` to `turn.abort`, and leaves
 *     subsequent client `seam.turn()` working cleanly.
 *   - Client `seam.turn()` never emits `bridge.hostTurn.*` (no double-paint).
 *   - `bridge.dead` during a host turn emits `bridge.hostTurn.end` (aborted).
 */
import { describe, expect, test } from "bun:test"
import { BridgeSessionSeam, type BridgeEventFrame, type BridgeTransport } from "../src/client/bridge-session-seam.ts"
import type { SeamSessionEvent } from "../../tui-base/src/seams/session.ts"

function makeHarness() {
	const requests: { method: string; params?: Record<string, unknown> }[] = []
	const eventListeners: ((frame: BridgeEventFrame) => void)[] = []
	let onSend: (() => void) | undefined

	const transport: BridgeTransport = {
		async request(method, params) {
			requests.push({ method, params })
			if (method === "session.open") return { sessionId: "s-host" }
			if (method === "session.send") {
				onSend?.()
				return { turnId: "t-client-1" }
			}
			if (method === "turn.abort") return { turnId: params?.turnId, aborted: true }
			return {}
		},
		onEvent(listener) {
			eventListeners.push(listener)
			return () => {
				const i = eventListeners.indexOf(listener)
				if (i >= 0) eventListeners.splice(i, 1)
			}
		},
	}

	const seam = new BridgeSessionSeam({
		transport,
		ctx: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
	})
	const seen: SeamSessionEvent[] = []
	seam.onSessionEvent((event) => seen.push(event))

	return {
		seam,
		requests,
		seen,
		setOnSend(fn: () => void) {
			onSend = fn
		},
		emit(frame: BridgeEventFrame) {
			for (const fn of [...eventListeners]) fn(frame)
		},
	}
}

describe("BridgeSessionSeam host-initiated turns", () => {
	test("projects unsolicited host turn events, records usage, supports interrupt, and allows next client turn", async () => {
		const h = makeHarness()
		h.seam.resumeSession("s-host")

		h.emit({ type: "turn.start", payload: { turnId: "t-host-1", sessionId: "s-host", source: "host" } })
		h.emit({ type: "turn.token", payload: { turnId: "t-host-1", kind: "reasoning", text: "thinking" } })
		h.emit({
			type: "turn.tool",
			payload: { turnId: "t-host-1", callId: "c1", name: "bash", input: { cmd: "ls" } },
		})
		h.emit({
			type: "turn.tool",
			payload: { turnId: "t-host-1", callId: "c1", name: "bash", output: "ok", isError: false },
		})
		h.emit({ type: "turn.token", payload: { turnId: "t-host-1", kind: "text", text: "Host reply" } })

		// interrupt() targets the active host turnId
		h.seam.interrupt()
		expect(h.requests.some((r) => r.method === "turn.abort" && r.params?.turnId === "t-host-1")).toBe(true)

		h.emit({
			type: "turn.end",
			payload: {
				turnId: "t-host-1",
				source: "host",
				text: "Host reply",
				usage: { promptTokens: 20, completionTokens: 8 },
			},
		})

		const hostEvents = h.seen.filter((e) => e.type.startsWith("bridge.hostTurn."))
		expect(hostEvents.map((e) => e.type)).toEqual([
			"bridge.hostTurn.start",
			"bridge.hostTurn.token",
			"bridge.hostTurn.tool",
			"bridge.hostTurn.tool",
			"bridge.hostTurn.token",
			"bridge.hostTurn.end",
		])
		expect(hostEvents[0].details).toMatchObject({ turnId: "t-host-1" })
		expect(hostEvents[1].details).toMatchObject({ kind: "reasoning", text: "thinking" })
		expect(hostEvents[2].details).toMatchObject({ callId: "c1", name: "bash", input: '{"cmd":"ls"}' })
		expect(hostEvents[3].details).toMatchObject({ callId: "c1", name: "bash", output: "ok", isError: false })
		expect(hostEvents[4].details).toMatchObject({ kind: "text", text: "Host reply" })
		expect(hostEvents[5].details).toMatchObject({ turnId: "t-host-1", errored: false, text: "Host reply" })

		// session.updated carries source: "host"
		const updatedStart = h.seen.find((e) => e.type === "session.updated" && (e.details as any).turn === "starting")
		expect((updatedStart?.details as any)?.source).toBe("host")

		// Usage accumulated for the host turn
		expect(h.seam.usageSummary()).toEqual(["turns 1", "prompt 20 tok", "completion 8 tok"])

		// Subsequent client turn works cleanly and emits ZERO bridge.hostTurn.* events
		h.seen.length = 0
		const deltas: string[] = []
		h.setOnSend(() => {
			queueMicrotask(() => {
				h.emit({ type: "turn.start", payload: { turnId: "t-client-1", sessionId: "s-host" } })
				h.emit({ type: "turn.token", payload: { turnId: "t-client-1", kind: "text", text: "Client reply" } })
				h.emit({ type: "turn.end", payload: { turnId: "t-client-1", text: "Client reply" } })
			})
		})
		await h.seam.turn("hello", {
			onThinkingDelta() {},
			onContentDelta: (t) => deltas.push(t),
			onError() {},
		})
		expect(deltas.join("")).toBe("Client reply")
		expect(h.seen.some((e) => e.type.startsWith("bridge.hostTurn."))).toBe(false)
	})

	test("bridge.dead during a host turn emits bridge.hostTurn.end with code INTERRUPTED", () => {
		const h = makeHarness()
		h.emit({ type: "turn.start", payload: { turnId: "t-host-dead", sessionId: "s-host", source: "host" } })
		h.emit({ type: "bridge.dead", payload: { reason: "eof" } })

		const end = h.seen.find((e) => e.type === "bridge.hostTurn.end")
		expect(end).toBeDefined()
		expect(end!.details).toMatchObject({ turnId: "t-host-dead", errored: true, code: "INTERRUPTED" })
	})
})
