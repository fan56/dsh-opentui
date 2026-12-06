/**
 * append-toggle-system-rows — LIVE injection visibility (end-to-end).
 *
 * Why this file exists: the three-way test proves the PROJECTION is right and
 * the seam-rows tests prove the VIEW folds right, but both stop at a function
 * boundary. Neither drives the real live frame pump, so neither could catch the
 * defect this file pins down:
 *
 *   The host journals `<system-reminder>` / `<skill_content>` injections as
 *   `user/message` records with a non-"user" `source.kind`. Those only become
 *   `role:"injected"` events inside `projectJournalRecord`, whose callers were
 *   recovery-replay only (`#recover`, the DEAD re-drain). The live pump sees
 *   turn deltas / asks / cap pushes and NO journal rows, and the live user
 *   bubble is inserted optimistically by the client. Net effect: the injection
 *   stayed invisible for the whole live turn and only appeared after a resume.
 *
 * WHERE the live paint happens: `sessionInfo()`. The footer already polls it at
 * every turn boundary (`tui-base/.../footer-refresh.ts`), and it drains the
 * journal incrementally (P2-1). That read is therefore the free ride: the same
 * rows that produce the /session counts are the rows that must become injected
 * rows. Projecting them in `sessionInfo()` costs ZERO extra `journal.replay`
 * calls — a separate drain hooked on `turn.end` re-read the same window and
 * broke the "one incremental read" contract (four existing tests caught it:
 * `froms` became `[1, 1]` and `replayCalls` 2).
 *
 * These tests drive that real path end to end: a real `turn()` on the seam,
 * real `turn.start` / `turn.end` frames from the fake pump (exactly what the
 * bridge does), then the footer's real `sessionInfo()` poll, against a
 * `journal.replay` reply shaped like the real one — verified on a live scratch
 * session, where seq 9/10/11 (`runtime-context` / `skill-catalog` /
 * `skill-invocation`) sit between turn/start and the assistant message.
 *
 * Fixtures are hand-written and truncated — no real system prompt or skill body.
 */
import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	BridgeSessionSeam,
	type BridgeEventFrame,
	type BridgeTransport,
} from "../src/client/bridge-session-seam.ts"
import type { SeamSessionEvent, SeamTurnCallbacks } from "../../tui-base/src/seams/session.ts"

const SESSION = "sess-live-1"
const SKILL = "zzzz-verify-fixture"
const SKILL_TEXT = `<skill_content name="${SKILL}">\n<skill_resources>\nbody line\n</skill_resources>\n</skill_content>`
const CTX_TEXT = "<system-reminder>session context\nline two</system-reminder>"

type Row = { seq: number; type: string; payload: unknown }
const row = (seq: number, type: string, payload: unknown): Row => ({ seq, type, payload })

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} }

/**
 * Fake transport that answers `journal.replay` from an in-memory journal, runs
 * a REAL frame pump, and completes a turn the way the bridge does: it answers
 * `session.send`, then emits `turn.start` … `turn.end` through the pump.
 */
function makeHarness(journal: Row[], options: { endWith?: "turn.end" | "turn.error" } = {}) {
	const requests: { method: string; params?: Record<string, unknown> }[] = []
	let pushFrame: ((frame: BridgeEventFrame) => void) | undefined
	let turnSeq = 0
	const emit = (frame: BridgeEventFrame) => {
		if (pushFrame === undefined) throw new Error("pump not wired")
		pushFrame(frame)
	}
	const transport: BridgeTransport = {
		async request(method, params) {
			requests.push({ method, params })
			if (method === "journal.replay") {
				const from = typeof params?.from === "number" ? params.from : 1
				// Real bridge contract: `cursor` = maxSeq+1 of the FULL log,
				// independent of `from`; `rows` is the page at/after `from`.
				const cursor = journal.reduce((m, r) => Math.max(m, r.seq), 0) + 1
				return { rows: journal.filter((r) => r.seq >= from), cursor }
			}
			if (method === "session.open") return { sessionId: SESSION }
			if (method === "session.send") {
				const turnId = `t-${++turnSeq}`
				// The bridge emits turn.start AHEAD of the send ACK; a terminal
				// follows on a later macrotask. Mirror that ordering so the test
				// exercises the same race the production pump has.
				emit({ type: "turn.start", payload: { sessionId: SESSION, turnId } } as BridgeEventFrame)
				setTimeout(() => {
					emit({
						type: options.endWith ?? "turn.end",
						payload: {
							sessionId: SESSION,
							turnId,
							...(options.endWith === "turn.error" ? { message: "boom" } : { usage: {} }),
						},
					} as BridgeEventFrame)
				}, 5)
				return { turnId }
			}
			return {}
		},
		onEvent(listener) {
			pushFrame = listener
			return () => {
				pushFrame = undefined
			}
		},
	}
	const home = mkdtempSync(join(tmpdir(), "live-inj-drain-"))
	mkdirSync(join(home, "profiles", "opentui"), { recursive: true })
	const seam = new BridgeSessionSeam({
		transport,
		ctx: { logger: noopLogger },
		dshHome: home,
		profile: "opentui",
		workspaceDir: home,
	})
	const events: SeamSessionEvent[] = []
	seam.onSessionEvent((event) => events.push(event))
	const injected = () =>
		events.filter(
			(e) => e.type === "message.updated" && (e.details as Record<string, unknown>).role === "injected",
		)
	return {
		seam,
		requests,
		events,
		injected,
		emit,
		/** Run one real turn to completion (turn() resolves on the terminal frame). */
		runTurn: (text = "hello", cb: SeamTurnCallbacks = {}) => seam.turn(text, cb),
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	}
}

/** Give the fire-and-forget drain's promise chain a macrotask to finish. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30))

describe("live injected drain — the live pump paints host injections", () => {
	test("a host injection is emitted DURING the live turn, carrying source and name", async () => {
		const h = makeHarness([
			row(1, "turn/start", { turnId: "t-1" }),
			row(9, "user/message", {
				messageID: "ctx-9",
				source: { kind: "runtime-context", form: "snapshot" },
				content: [{ type: "text", text: CTX_TEXT }],
			}),
			row(11, "user/message", {
				messageID: "skill-11",
				source: { kind: "skill-invocation", name: SKILL, form: "instructions" },
				content: [{ type: "text", text: SKILL_TEXT }],
			}),
			row(16, "assistant/message", { messageID: "a-16", content: [{ type: "text", text: "done" }] }),
			row(18, "turn/end", {}),
		])
		try {
			await h.seam.connect()
			await h.runTurn()
			// The footer's turn-boundary poll — this is what paints live rows.
			await h.seam.sessionInfo()
			await settle()

			const injected = h.injected()
			expect(injected).toHaveLength(2)
			const bySource = new Map(
				injected.map((e) => [
					String((e.details as Record<string, unknown>).source),
					e.details as Record<string, unknown>,
				]),
			)
			// runtime-context: source label, no name.
			expect(bySource.get("runtime-context")?.text).toBe(CTX_TEXT)
			expect(bySource.get("runtime-context")?.name).toBeUndefined()
			// skill-invocation: source AND name survive, so the folded line can
			// say `ⓘ zzzz-verify-fixture` instead of degrading to `ⓘ system`.
			expect(bySource.get("skill-invocation")?.name).toBe(SKILL)
			expect(bySource.get("skill-invocation")?.text).toBe(SKILL_TEXT)
		} finally {
			await h.seam.dispose()
			h.cleanup()
		}
	})

	test("user and assistant rows are NOT re-emitted by the live drain", async () => {
		const h = makeHarness([
			row(8, "user/message", {
				messageID: "human-8",
				source: { kind: "user" },
				content: [{ type: "text", text: "hello there" }],
			}),
			row(11, "user/message", {
				messageID: "skill-11",
				source: { kind: "skill-invocation", name: SKILL, form: "instructions" },
				content: [{ type: "text", text: SKILL_TEXT }],
			}),
			row(16, "assistant/message", { messageID: "a-16", content: [{ type: "text", text: "the answer" }] }),
		])
		try {
			await h.seam.connect()
			await h.runTurn()
			await h.seam.sessionInfo()
			await settle()

			const roles = h.events
				.filter((e) => e.type === "message.updated")
				.map((e) => String((e.details as Record<string, unknown>).role))
			// Only the injection lands here: the human prompt is the client's own
			// optimistic row and the answer is the live turn's stream.
			expect(roles).toEqual(["injected"])
			const texts = h.events.map((e) => String((e.details as Record<string, unknown>).text ?? ""))
			expect(texts.some((t) => t.includes("hello there"))).toBe(false)
			expect(texts.some((t) => t.includes("the answer"))).toBe(false)
		} finally {
			await h.seam.dispose()
			h.cleanup()
		}
	})

	test("a second turn with no new rows emits nothing (the cursor advanced)", async () => {
		const h = makeHarness([
			row(9, "user/message", {
				messageID: "ctx-9",
				source: { kind: "runtime-context" },
				content: [{ type: "text", text: CTX_TEXT }],
			}),
		])
		try {
			await h.seam.connect()
			await h.runTurn()
			await h.seam.sessionInfo()
			await settle()
			expect(h.injected()).toHaveLength(1)

			// Same journal, second turn: the tally already covers seq 9, so the
			// page comes back empty and nothing is painted twice.
			await h.runTurn("again")
			await h.seam.sessionInfo()
			await settle()
			expect(h.injected()).toHaveLength(1)
		} finally {
			await h.seam.dispose()
			h.cleanup()
		}
	})

	test("a later injection is painted on the next turn (no rows are lost)", async () => {
		const journal: Row[] = [
			row(9, "user/message", {
				messageID: "ctx-9",
				source: { kind: "runtime-context" },
				content: [{ type: "text", text: CTX_TEXT }],
			}),
		]
		const h = makeHarness(journal)
		try {
			await h.seam.connect()
			await h.runTurn()
			await h.seam.sessionInfo()
			await settle()
			expect(h.injected()).toHaveLength(1)

			// The host journals another injection for the NEXT turn.
			journal.push(
				row(24, "user/message", {
					messageID: "skill-24",
					source: { kind: "skill-invocation", name: SKILL, form: "instructions" },
					content: [{ type: "text", text: SKILL_TEXT }],
				}),
			)
			await h.runTurn("next")
			await h.seam.sessionInfo()
			await settle()
			const all = h.injected()
			expect(all).toHaveLength(2)
			expect(all.map((e) => String((e.details as Record<string, unknown>).source))).toEqual([
				"runtime-context",
				"skill-invocation",
			])
		} finally {
			await h.seam.dispose()
			h.cleanup()
		}
	})

	test("an errored turn still paints its injections (turn.error arm)", async () => {
		const h = makeHarness(
			[
				row(9, "user/message", {
					messageID: "ctx-9",
					source: { kind: "runtime-context" },
					content: [{ type: "text", text: CTX_TEXT }],
				}),
			],
			{ endWith: "turn.error" },
		)
		try {
			await h.seam.connect()
			await h.runTurn("hello", { onError() {} }).catch(() => {})
			await h.seam.sessionInfo()
			await settle()
			expect(h.injected()).toHaveLength(1)
		} finally {
			await h.seam.dispose()
			h.cleanup()
		}
	})

	test("a journal reset re-issues injections that reuse an old seq", async () => {
		// The reason `#appliedReplayKeys` must be cleared on a reset: injected
		// ids are `journal-<seq>`, so a NEW journal restarting at seq 1 can
		// produce a key the PREVIOUS journal already spent. Without the clear,
		// the new injection is treated as "already applied" and never paints.
		let cursor = 10
		let text = CTX_TEXT
		let reset = false
		let pushFrame: ((frame: BridgeEventFrame) => void) | undefined
		let turnSeq = 0
		const emit = (frame: BridgeEventFrame) => {
			if (pushFrame === undefined) throw new Error("pump not wired")
			pushFrame(frame)
		}
		const transport: BridgeTransport = {
			async request(method, params) {
				if (method === "journal.replay") {
					const from = typeof params?.from === "number" ? params.from : 1
					// SAME seq 2 in both journals — the collision the reset creates.
					// First journal: seq 1..9 so the tally's lastSeq lands at 9.
					// Second journal restarts at seq 2 — below that tally, which is
					// exactly what trips the clamp (`from > cursor`).
					// No `messageID` on these rows ON PURPOSE: `projectJournalRecord`
					// then derives the id as `journal-<seq>`, which is precisely the
					// key that collides across a journal reset. A record carrying its
					// own messageID would get a unique key and never exercise this.
					//
					// The injection sits at seq 2 in BOTH journals: the first also
					// carries seq 9 so the tally advances past the post-reset cursor
					// (that is what trips the clamp), and the second restarts low
					// enough that seq 2 is reused. Same seq => same `journal-2` key.
					const rows = reset
						? [row(2, "user/message", {
								source: { kind: "runtime-context" },
								content: [{ type: "text", text }],
							})]
						: [
								row(2, "user/message", {
									source: { kind: "runtime-context" },
									content: [{ type: "text", text }],
								}),
								row(9, "assistant/message", { content: [{ type: "text", text: "ok" }] }),
							]
					return { rows: rows.filter((r) => r.seq >= from), cursor }
				}
				if (method === "session.open") return { sessionId: SESSION }
				if (method === "session.send") {
					const turnId = `t-${++turnSeq}`
					emit({ type: "turn.start", payload: { sessionId: SESSION, turnId } } as BridgeEventFrame)
					setTimeout(() => {
						emit({ type: "turn.end", payload: { sessionId: SESSION, turnId, usage: {} } } as BridgeEventFrame)
					}, 5)
					return { turnId }
				}
				return {}
			},
			onEvent(listener) {
				pushFrame = listener
				return () => {
					pushFrame = undefined
				}
			},
		}
		const home = mkdtempSync(join(tmpdir(), "live-inj-reset-"))
		mkdirSync(join(home, "profiles", "opentui"), { recursive: true })
		const seam = new BridgeSessionSeam({
			transport,
			ctx: { logger: noopLogger },
			dshHome: home,
			profile: "opentui",
			workspaceDir: home,
		})
		const events: SeamSessionEvent[] = []
		seam.onSessionEvent((e) => events.push(e))
		const injectedTexts = () =>
			events
				.filter(
					(e) => e.type === "message.updated" && (e.details as Record<string, unknown>).role === "injected",
				)
				.map((e) => String((e.details as Record<string, unknown>).text))
		try {
			await seam.connect()
			await seam.turn("first", {})
			await seam.sessionInfo()
			await settle()
			expect(injectedTexts()).toHaveLength(1)
			expect(injectedTexts()[0]).toBe(CTX_TEXT)

			// The journal is replaced: it restarts at seq 1 (cursor now BELOW the
			// tally's lastSeq, which is what trips the clamp) and the row at the
			// same seq 2 now carries DIFFERENT content.
			reset = true
			cursor = 3
			text = "<system-reminder>a brand new journal\nsecond line</system-reminder>"
			await seam.turn("second", {})
			await seam.sessionInfo()
			await settle()

			// Both are painted: the old row stays, and the new journal's row at the
			// colliding seq is NOT swallowed as a duplicate.
			const texts = injectedTexts()
			expect(texts).toHaveLength(2)
			expect(texts[1]).toContain("a brand new journal")
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})

	test("a failing journal.replay does not throw into the pump and retries next turn", async () => {
		// Drives the REAL path: the transport rejects journal.replay on the
		// first turn and succeeds on the second. The turn must still terminate
		// (a throw escaping the drain would tear down the frame handler), and
		// the row must appear on the retry instead of being lost.
		let failReplay = true
		let replays = 0
		const journal: Row[] = [
			row(9, "user/message", {
				messageID: "ctx-9",
				source: { kind: "runtime-context" },
				content: [{ type: "text", text: CTX_TEXT }],
			}),
		]
		let pushFrame: ((frame: BridgeEventFrame) => void) | undefined
		let turnSeq = 0
		const emit = (frame: BridgeEventFrame) => {
			if (pushFrame === undefined) throw new Error("pump not wired")
			pushFrame(frame)
		}
		const transport: BridgeTransport = {
			async request(method, params) {
				if (method === "journal.replay") {
					replays += 1
					if (failReplay) throw new Error("TRANSPORT_DOWN")
					const from = typeof params?.from === "number" ? params.from : 1
					const cursor = journal.reduce((m, r) => Math.max(m, r.seq), 0) + 1
					return { rows: journal.filter((r) => r.seq >= from), cursor }
				}
				if (method === "session.open") return { sessionId: SESSION }
				if (method === "session.send") {
					const turnId = `t-${++turnSeq}`
					emit({ type: "turn.start", payload: { sessionId: SESSION, turnId } } as BridgeEventFrame)
					setTimeout(() => {
						emit({ type: "turn.end", payload: { sessionId: SESSION, turnId, usage: {} } } as BridgeEventFrame)
					}, 5)
					return { turnId }
				}
				return {}
			},
			onEvent(listener) {
				pushFrame = listener
				return () => {
					pushFrame = undefined
				}
			},
		}
		const home = mkdtempSync(join(tmpdir(), "live-inj-fail-"))
		mkdirSync(join(home, "profiles", "opentui"), { recursive: true })
		const seam = new BridgeSessionSeam({
			transport,
			ctx: { logger: noopLogger },
			dshHome: home,
			profile: "opentui",
			workspaceDir: home,
		})
		const events: SeamSessionEvent[] = []
		seam.onSessionEvent((e) => events.push(e))
		const injected = () =>
			events.filter(
				(e) => e.type === "message.updated" && (e.details as Record<string, unknown>).role === "injected",
			)
		try {
			await seam.connect()
			// Turn 1: the drain hits TRANSPORT_DOWN. turn() must still resolve —
			// a throw escaping the frame handler would fail this await.
			await seam.turn("first", {})
			await seam.sessionInfo()
			await settle()
			expect(injected()).toHaveLength(0)
			// The poll attempted the read; it threw, so the tally never advanced.
			expect(replays).toBeGreaterThanOrEqual(1)

			// Turn 2: the transport recovers; the cursor never advanced, so the
			// same window is re-read and the row finally lands. No row is lost.
			failReplay = false
			await seam.turn("second", {})
			await seam.sessionInfo()
			await settle()
			expect(injected()).toHaveLength(1)
		} finally {
			await seam.dispose()
			rmSync(home, { recursive: true, force: true })
		}
	})

})
