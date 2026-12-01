import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import {
	BridgeSessionSeam,
	bridgeReplayRowsToSeamTranscript,
	type BridgeEventFrame,
	type BridgeReplayRow,
	type BridgeTransport,
} from "../src/client/bridge-session-seam.ts"
import type { SeamSessionEvent } from "../../tui-base/src/seams/session.ts"

function createMockTransport(replayRows: BridgeReplayRow[]) {
	let onEvent: ((frame: BridgeEventFrame) => void) | undefined
	const transport: BridgeTransport = {
		async request(method: string) {
			if (method === "journal.replay") return { rows: replayRows, cursor: replayRows.length + 1 }
			if (method === "session.open") return { sessionId: "sess-orch-1" }
			if (method === "session.list") return { items: [] }
			if (method === "model.currentSelection") return { selected: { provider: "deepseek", model: "deepseek-chat" } }
			return {}
		},
		onEvent(cb) {
			onEvent = cb
			return () => {
				onEvent = undefined
			}
		},
	}
	return {
		transport,
		push(frame: BridgeEventFrame) {
			onEvent?.(frame)
		},
	}
}

describe("BridgeSessionSeam orchestrator integration (E2)", () => {
	test("bridgeReplayRowsToSeamTranscript mutes intermediate noise inside active orchestrator phases", () => {
		const rows: BridgeReplayRow[] = [
			{ seq: 1, type: "user/message", payload: { content: [{ type: "text", text: "build feature" }] } },
			{
				seq: 2,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: "planner",
					prev: null,
					reason: "new-turn",
					plan: "## Steps\n1. Inspect",
					notes: null,
					reviewRound: 0,
					selection: { provider: "deepseek", model: "deepseek-reasoner" },
				},
			},
			{ seq: 3, type: "tool/call", payload: { callId: "c1", name: "read", arguments: "{\"path\":\"a.ts\"}" } },
			{ seq: 4, type: "tool/result", payload: { callId: "c1", message: { content: [{ type: "text", text: "ok" }] } } },
			{ seq: 5, type: "assistant/message", payload: { message: { content: [{ type: "text", text: "intermediate reply" }] } } },
			{
				seq: 6,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: null,
					prev: "planner",
					reason: "done",
					plan: "## Steps\n1. Inspect",
					notes: null,
					reviewRound: 0,
					selection: null,
					summary: "Final summary",
				},
			},
			{ seq: 7, type: "user/message", payload: { content: [{ type: "text", text: "follow up" }] } },
			{ seq: 8, type: "assistant/message", payload: { message: { content: [{ type: "text", text: "ordinary reply" }] } } },
		]

		const projected = bridgeReplayRowsToSeamTranscript(rows, 0, "sess-orch-1")
		expect(projected).toEqual([
			{ kind: "user", text: "build feature", final: true, seq: 1 },
			{ kind: "user", text: "follow up", final: true, seq: 7 },
			{ kind: "assistant", text: "ordinary reply", final: true, seq: 8 },
		])
	})

	test("storedTranscript emits orchestrator.replay and forwards live model.selection + orchestrator.event frames", async () => {
		const replayRows: BridgeReplayRow[] = [
			{ seq: 1, type: "user/message", payload: { content: [{ type: "text", text: "hello" }] } },
			{
				seq: 2,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: "planner",
					prev: null,
					reason: "new-turn",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "deepseek", model: "deepseek-reasoner" },
				},
			},
		]
		const mock = createMockTransport(replayRows)
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-seam-"))
		const seam = new BridgeSessionSeam({
			transport: mock.transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		const events: SeamSessionEvent[] = []
		seam.onSessionEvent((e) => events.push(e))

		try {
			const stored = await seam.storedTranscript("sess-orch-1")
			expect(stored).toEqual([{ kind: "user", text: "hello", final: true, seq: 1 }])
			expect(events.some((e) => e.type === "orchestrator.replay")).toBe(true)

			mock.push({
				type: "session.modelSelection",
				payload: {
					sessionId: "sess-orch-1",
					selection: {
						provider: "dsh-orchestrator",
						model: "orchestrator",
					},
				},
			})
			mock.push({
				type: "orchestrator.event",
				payload: {
					sessionId: "sess-orch-1",
					seq: 3,
					time: 1000,
					surfaceOp: "append",
					eventType: "step/start",
					data: {},
				},
			})

			const modelEv = events.find((e) => e.type === "model.selection")
			expect(modelEv?.details).toEqual({
				sessionID: "sess-orch-1",
				providerID: "dsh-orchestrator",
				modelID: "orchestrator",
			})
			const orchEv = events.find((e) => e.type === "orchestrator.event")
			expect(orchEv?.details).toMatchObject({
				sessionID: "sess-orch-1",
				seq: 3,
				eventType: "step/start",
			})
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})
})
