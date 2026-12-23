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

	test("orchestrator/ask replay rows are preserved in the replay frame but never become transcript text", async () => {
		const rows: BridgeReplayRow[] = [
			{ seq: 1, time: 1000, type: "user/message", payload: { content: [{ type: "text", text: "start" }] } },
			{
				seq: 2,
				time: 2000,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: "planner", prev: null, reason: "activate", plan: null, notes: null, reviewRound: 0,
					selection: { provider: "deepseek", model: "deepseek-reasoner" },
				},
			},
			{
				seq: 3,
				time: 3000,
				type: "plugin:dsh-orchestrator/ask",
				payload: { callId: "ask-1", status: "pending", questions: [{ id: "q1", question: "Pick a mode" }] },
			},
			{
				seq: 4,
				time: 4000,
				type: "plugin:dsh-orchestrator/role",
				payload: {
					role: null, prev: "planner", reason: "done", plan: null, notes: null, reviewRound: 0,
					selection: null, summary: "done",
				},
			},
			{ seq: 5, time: 5000, type: "assistant/message", payload: { message: { content: [{ type: "text", text: "final reply" }] } } },
		]
		// The new ask record must not surface as a transcript row or leak question text.
		const projected = bridgeReplayRowsToSeamTranscript(rows, 0, "sess-ask-replay")
		expect(projected.map((r) => r.text)).not.toContain("Pick a mode")
		expect(projected.filter((r) => r.kind === "assistant").map((r) => r.text)).toEqual(["final reply"])

		// ...but the raw row is still forwarded verbatim in orchestrator.replay.
		const mock = createMockTransport(rows)
		const home = mkdtempSync(join(tmpdir(), "dsh-ask-replay-"))
		const seam = new BridgeSessionSeam({
			transport: mock.transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		const events: SeamSessionEvent[] = []
		seam.onSessionEvent((e) => events.push(e))
		try {
			await seam.storedTranscript("sess-ask-replay")
			const replayEv = events.find((e) => e.type === "orchestrator.replay")
			const replayRows = (replayEv?.details as { rows?: Array<{ type?: string }> } | undefined)?.rows ?? []
			expect(replayRows.some((r) => r.type === "plugin:dsh-orchestrator/ask")).toBe(true)
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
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

	test("preserves live dsh-orchestrator session.modelSelection when journal.replay lags behind persistence flush", async () => {
		const replayRows: BridgeReplayRow[] = [
			{ seq: 1, type: "permission/preset", payload: {} },
			{ seq: 8, type: "command/done", payload: {} },
		]
		let onEvent: ((frame: BridgeEventFrame) => void) | undefined
		const transport: BridgeTransport = {
			async request(method: string, params?: Record<string, unknown>) {
				if (method === "session.open") return { sessionId: "sess-orch-live" }
				if (method === "commands.execute") return { text: "Orchestrator on (orchestrator)" }
				if (method === "journal.replay") {
					const from = typeof params?.from === "number" ? params.from : 1
					const rows = replayRows.filter((row) => row.seq >= from)
					const maxSeq = replayRows.reduce((max, row) => Math.max(max, row.seq), 0)
					return { rows, cursor: maxSeq + 1 }
				}
				if (method === "model.currentSelection") {
					return { selected: { provider: "zai-coding-cn", model: "glm-5.3-flash", reasoningEffort: "max" } }
				}
				return {}
			},
			onEvent(cb) {
				onEvent = cb
				return () => {
					onEvent = undefined
				}
			},
		}
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-live-"))
		const seam = new BridgeSessionSeam({
			transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		try {
			await seam.hostCommands.execute("/orchestrator on")
			onEvent?.({
				type: "session.modelSelection",
				payload: {
					sessionId: "sess-orch-live",
					seq: 11,
					selection: { provider: "dsh-orchestrator", model: "orchestrator" },
				},
			})

			expect(await seam.currentModelSelection()).toEqual({
				providerID: "dsh-orchestrator",
				modelID: "orchestrator",
			})
			expect(await seam.thinking.currentEffort()).toBe("auto")
			expect((await seam.sessionInfo())?.model).toBe("dsh-orchestrator/orchestrator")
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})

	test("keeps seq-ordered live selection ahead of older journal rows until incremental drain catches up", async () => {
		const replayRows: BridgeReplayRow[] = [
			{ seq: 2, type: "model/selection", payload: { provider: "zai-coding-cn", model: "glm-5.3-flash" } },
			{ seq: 8, type: "command/done", payload: {} },
		]
		let onEvent: ((frame: BridgeEventFrame) => void) | undefined
		let releaseReplay: (() => void) | undefined
		let gateFirstReplay = true
		const transport: BridgeTransport = {
			async request(method: string, params?: Record<string, unknown>) {
				if (method === "session.open") return { sessionId: "sess-orch-race" }
				if (method === "commands.execute") return { text: "Orchestrator is off." }
				if (method === "journal.replay") {
					const from = typeof params?.from === "number" ? params.from : 1
					if (from === 1 && gateFirstReplay) {
						gateFirstReplay = false
						await new Promise<void>((resolve) => {
							releaseReplay = resolve
						})
					}
					const rows = replayRows.filter((row) => row.seq >= from)
					const maxSeq = replayRows.reduce((max, row) => Math.max(max, row.seq), 0)
					return { rows, cursor: maxSeq + 1 }
				}
				if (method === "model.currentSelection") {
					return { selected: { provider: "zai-coding-cn", model: "glm-5.3-flash" } }
				}
				return {}
			},
			onEvent(cb) {
				onEvent = cb
				return () => {
					onEvent = undefined
				}
			},
		}
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-race-"))
		const seam = new BridgeSessionSeam({
			transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		try {
			await seam.hostCommands.execute("/orchestrator status")
			const initialSelection = seam.currentModelSelection()
			await Bun.sleep(0)
			// Live event arrives while the first full replay (containing only seq 2..8) is in flight.
			onEvent?.({
				type: "session.modelSelection",
				payload: {
					sessionId: "sess-orch-race",
					seq: 11,
					selection: { provider: "dsh-orchestrator", model: "orchestrator" },
				},
			})
			releaseReplay?.()
			expect(await initialSelection).toEqual({
				providerID: "dsh-orchestrator",
				modelID: "orchestrator",
			})

			// Journal flush catches up with seq 11 + seq 28 request/header.
			replayRows.push(
				{ seq: 11, type: "model/selection", payload: { provider: "dsh-orchestrator", model: "orchestrator" } },
				{ seq: 28, type: "request/header", payload: { header: { config: { provider: "dsh-orchestrator", model: "orchestrator", reasoningEffort: "auto" } } } },
			)
			expect((await seam.sessionInfo())?.model).toBe("dsh-orchestrator/orchestrator")

			// A subsequent journal switch away (seq > 11) cleanly takes over.
			replayRows.push({ seq: 30, type: "model/selection", payload: { provider: "oc-go", model: "glm-5.3", reasoningEffort: "high" } })
			expect((await seam.sessionInfo())?.model).toBe("oc-go/glm-5.3")
			expect(await seam.currentModelSelection()).toEqual({ providerID: "oc-go", modelID: "glm-5.3" })
			expect(await seam.thinking.currentEffort()).toBe("high")
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})

	test("preserves unsequenced live selection and selectModel reply across initial replay, and forwards selection.reasoningEffort", async () => {
		const replayRows: BridgeReplayRow[] = [
			{ seq: 2, type: "model/selection", payload: { provider: "zai-coding-cn", model: "glm-5.3-flash" } },
		]
		let onEvent: ((frame: BridgeEventFrame) => void) | undefined
		const transport: BridgeTransport = {
			async request(method: string, params?: Record<string, unknown>) {
				if (method === "journal.replay") {
					const from = typeof params?.from === "number" ? params.from : 1
					return { rows: replayRows.filter((row) => row.seq >= from), cursor: 3 }
				}
				if (method === "selectModel") {
					return { selected: { provider: "oc-go", model: "glm-5.3", reasoningEffort: "high" } }
				}
				if (method === "model.currentSelection") {
					return { selected: { provider: "zai-coding-cn", model: "glm-5.3-flash" } }
				}
				return {}
			},
			onEvent(cb) {
				onEvent = cb
				return () => {
					onEvent = undefined
				}
			},
		}
		const home = mkdtempSync(join(tmpdir(), "dsh-orch-unseq-"))
		const seam = new BridgeSessionSeam({
			transport,
			ctx: { logger: { info() {}, warn() {}, error() {} } },
			dshHome: home,
		})
		const events: SeamSessionEvent[] = []
		seam.onSessionEvent((e) => events.push(e))
		try {
			seam.resumeSession("sess-orch-unseq")
			onEvent?.({
				type: "session.modelSelection",
				payload: {
					sessionId: "sess-orch-unseq",
					selection: { provider: "dsh-orchestrator", model: "orchestrator", reasoningEffort: "auto" },
				},
			})
			expect(events.find((e) => e.type === "model.selection")?.details).toEqual({
				sessionID: "sess-orch-unseq",
				providerID: "dsh-orchestrator",
				modelID: "orchestrator",
				reasoningEffort: "auto",
			})
			expect(await seam.currentModelSelection()).toEqual({
				providerID: "dsh-orchestrator",
				modelID: "orchestrator",
			})

			// selectModel reply on a fresh incomplete session also survives the initial replay.
			seam.resumeSession("sess-orch-select-reply")
			await seam.selectModel("oc-go", "glm-5.3")
			expect(await seam.currentModelSelection()).toEqual({
				providerID: "oc-go",
				modelID: "glm-5.3",
			})
			expect(await seam.thinking.currentEffort()).toBe("high")
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})
})
