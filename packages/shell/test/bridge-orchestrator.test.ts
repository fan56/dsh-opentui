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
import { formatExitResumeHint } from "../src/client/boot-shared.ts"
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

	test("contextWindow survives when virtual dsh-orchestrator route wraps real request/context model", async () => {
		const replayRows: BridgeReplayRow[] = [
			{ seq: 1, type: "model/selection", payload: { provider: "dsh-orchestrator", model: "orchestrator" } },
			{ seq: 2, type: "request/context", payload: { provider: "zai-coding-cn", model: "glm-5.4", contextWindow: 1000000 } },
			{ seq: 3, type: "assistant/message", payload: { usage: { total: 4200, prompt: 4000, cacheRead: 0, cacheWrite: 0 } } },
		]
		let onEvent: ((frame: BridgeEventFrame) => void) | undefined
		const transport: BridgeTransport = {
			async request(method: string) {
				if (method === "journal.replay") return { rows: replayRows, cursor: replayRows.length + 1 }
				if (method === "session.open") return { sessionId: "sess-orch-1" }
				if (method === "session.send") return { turnId: "t-ctx-1" }
				if (method === "session.list") return { items: [] }
				if (method === "model.currentSelection") return { selected: { provider: "dsh-orchestrator", model: "orchestrator" } }
				return {}
			},
			onEvent(cb) {
				onEvent = cb
				return () => {
					onEvent = undefined
				}
			},
		}
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-ctx-"))
		const seam = new BridgeSessionSeam({
			transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		try {
			seam.resumeSession("sess-orch-1")
			const turnDone = seam.turn("hi", {})
			await Bun.sleep(5)
			onEvent?.({ type: "turn.end", payload: { turnId: "t-ctx-1", text: "" } })
			await turnDone
			const info = await seam.sessionInfo()
			expect(info?.model).toBe("dsh-orchestrator/orchestrator")
			expect(info?.contextWindow).toBe(1000000)
			expect(seam.contextWindow()).toBe(1000000)
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})

	test("formatExitResumeHint prints --session <id> command only when sessionId is present", () => {
		expect(formatExitResumeHint(undefined)).toBeUndefined()
		expect(formatExitResumeHint("   ")).toBeUndefined()
		expect(formatExitResumeHint("sess-abc-123")).toBe("\nResume this session:\n  dsh-opentui --session sess-abc-123\n")
	})

	test("thinking.currentEffort defaults to auto for dsh-orchestrator when reasoningEffort is omitted", async () => {
		const replayRows: BridgeReplayRow[] = [
			{ seq: 1, type: "model/selection", payload: { provider: "dsh-orchestrator", model: "orchestrator" } },
		]
		const mock = createMockTransport(replayRows)
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-effort-"))
		const seam = new BridgeSessionSeam({
			transport: mock.transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		try {
			seam.resumeSession("sess-orch-1")
			expect(await seam.thinking.currentEffort()).toBe("auto")
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})

	test("preserves BridgeReplayRow.time in orchestrator.replay and clears orchActive on aborted/error", async () => {
		const replayRows: BridgeReplayRow[] = [
			{
				seq: 1,
				time: 1700000001000,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: "planner",
					prev: null,
					reason: "user",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "zai", model: "glm-5.4" },
				},
			},
			{ seq: 2, time: 1700000002000, type: "assistant/message", payload: { message: { content: [{ type: "text", text: "muted" }] } } },
			{
				seq: 3,
				time: 1700000003000,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: "planner",
					prev: "planner",
					reason: "aborted",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "zai", model: "glm-5.4" },
				},
			},
			{ seq: 4, time: 1700000004000, type: "assistant/message", payload: { message: { content: [{ type: "text", text: "visible after abort" }] } } },
		]
		const projected = bridgeReplayRowsToSeamTranscript(replayRows, 0, "sess-orch-time")
		expect(projected).toEqual([{ kind: "assistant", text: "visible after abort", final: true, seq: 4 }])

		const mock = createMockTransport(replayRows)
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-time-"))
		const seam = new BridgeSessionSeam({
			transport: mock.transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		const events: SeamSessionEvent[] = []
		seam.onSessionEvent((e) => events.push(e))
		try {
			await seam.storedTranscript("sess-orch-time")
			const replayEv = events.find((e) => e.type === "orchestrator.replay")
			const rows = (replayEv?.details as { rows?: Array<{ time?: number }> } | undefined)?.rows
			expect(rows?.[0]?.time).toBe(1700000001000)
			expect(rows?.[2]?.time).toBe(1700000003000)
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})
})
