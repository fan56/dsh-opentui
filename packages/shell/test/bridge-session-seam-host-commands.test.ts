/**
 * BridgeSessionSeam.hostCommands face tests (027 — plugin-registered slash
 * commands over the generic commands.list / commands.execute arm).
 *
 * Mock pattern follows remote-session-ops.test.ts: a scripted BridgeTransport
 * records every request and replays canned replies, so the assertions pin
 * the ADAPTER behavior the ops layer cannot observe (its commandsList
 * swallows raw errors into []):
 *   - list() maps rows and the transport sees the DOTTED wire name
 *     (`commands.list`), never the raw slash name — the translation table
 *     is load-bearing (the generic arm indexes by exact dot-name);
 *   - the service-absent class (UNSUPPORTED / NOT_WIRED / UNAVAILABLE) flips
 *     `available()` false — durably, past the swallowed settle — while
 *     BAD_PARAMS (business code) never poisons availability;
 *   - execute() degrades to `undefined` (never rejects) with the raw line;
 *   - the row cache is keyed per agentId (15s TTL), a settle whose binding
 *     moved on discards its rows (never cached, never surfaced).
 */
import { describe, expect, test } from "bun:test"
import {
	BridgeProtocolError,
	BridgeSessionSeam,
	formatHostCommandError,
	type BridgeConfirmClock,
	type BridgeEventFrame,
	type BridgeTransport,
} from "../src/client/bridge-session-seam.ts"
import type { SeamHostCommandRow } from "../../tui-base/src/seams/session.ts"
// Test-only fixture (never ships): the parity contract both formatter copies
// are asserted against. Same cross-package reach as the type import above.
import { HOST_COMMAND_ERROR_CASES } from "../../tui-base/test/fixtures/host-command-error-cases.ts"

// ---------------------------------------------------------------------------
// Fakes (same shape as bridge-session-seam.test.ts makeHarness, trimmed to
// what this face touches)
// ---------------------------------------------------------------------------

type Reply =
	| { kind: "value"; value: unknown }
	| { kind: "error"; error: unknown }
	| { kind: "async"; fn: (params?: Record<string, unknown>) => Promise<Reply> }

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((r) => {
		resolve = r
	})
	return { promise, resolve }
}

interface LogCall {
	level: "info" | "warn" | "error" | "debug"
	args: unknown[]
}

function makeHarness(confirmClock?: BridgeConfirmClock) {
	const requests: { method: string; params?: Record<string, unknown> }[] = []
	const replies = new Map<string, Reply>()
	const logs: LogCall[] = []
	// Real listener fan-out (parity with bridge-session-seam.test.ts): the
	// turn() cases below need `turn.end` to reach the seam, or the done waiter
	// never resolves.
	const eventListeners: ((frame: BridgeEventFrame) => void)[] = []

	const transport: BridgeTransport = {
		async request(method, params) {
			requests.push({ method, params })
			const reply = replies.get(method)
			if (reply === undefined) return {}
			if (reply.kind === "async") {
				const resolved = await reply.fn(params)
				if (resolved.kind === "error") throw resolved.error
				if (resolved.kind === "value") return resolved.value
				return undefined
			}
			if (reply.kind === "error") throw reply.error
			return reply.value
		},
		onEvent(listener) {
			eventListeners.push(listener)
			return () => {
				const i = eventListeners.indexOf(listener)
				if (i >= 0) eventListeners.splice(i, 1)
			}
		},
	}

	const logger = {
		info(...args: unknown[]) {
			logs.push({ level: "info", args })
		},
		warn(...args: unknown[]) {
			logs.push({ level: "warn", args })
		},
		error(...args: unknown[]) {
			logs.push({ level: "error", args })
		},
		debug(...args: unknown[]) {
			logs.push({ level: "debug", args })
		},
	}

	const seam = new BridgeSessionSeam({ transport, ctx: { logger }, confirmClock })

	return {
		seam,
		requests,
		replies,
		logs,
		emit(frame: BridgeEventFrame) {
			for (const l of [...eventListeners]) l(frame)
		},
		warnFor(member: string) {
			return logs.filter((l) => l.level === "warn" && l.args.map(String).join(" ").includes(member))
		},
		lastRequest(method: string) {
			return [...requests].reverse().find((r) => r.method === method)
		},
	}
}

const ROWS_A1: SeamHostCommandRow[] = [{ name: "compact", description: "Compact the context" }]
const ROWS_A2: SeamHostCommandRow[] = [{ name: "plugin-cmd", description: "plugin one" }]

// agy Q1: the staged-target tests below drive a real turn() to prove the
// palette's failed open cannot hijack the next binding.
const turnCb = () => ({
	onThinkingDelta() {},
	onContentDelta() {},
	onApprove: async () => "allowed-once" as const,
	onError() {},
})

describe("BridgeSessionSeam.hostCommands (027)", () => {
	test("list maps rows through the dedicated ops; the transport sees the dotted name, never the raw slash name", async () => {
		const h = makeHarness()
		h.replies.set("commands.list", {
			kind: "value",
			value: [
				{ name: "compact", description: "Compact the context" },
				{ name: "", description: "nameless row is dropped by the ops projection" },
			],
		})
		h.seam.resumeSession("a1") // staged id — the face's agentId

		expect(await h.seam.hostCommands.list()).toEqual([{ name: "compact", description: "Compact the context" }])
		expect(h.lastRequest("commands.list")?.params).toEqual({ agentId: "a1" })
		// fail-loud translation table: the raw slash wire name must never
		// reach the transport untranslated (the generic arm would 404 it into
		// a silent empty face). Only the 2 table entries may ever appear.
		const methods = h.requests.map((r) => r.method)
		expect(methods).toContain("commands.list")
		expect(methods.filter((m) => m === "commands/list")).toHaveLength(0)
		// every observed transport method is one of the table's 2 dotted entries
		expect(methods.every((m) => ["commands.list", "commands.execute"].includes(m))).toBe(true)
		expect(h.seam.hostCommands.available()).toBe(true)
	})

	test("list unwraps the generic-arm `{ value: [...] }` envelope — the real wire shape", async () => {
		const h = makeHarness()
		// The bridge's generic arm wraps the host's plain ARRAY as { value: T }
		// (projectGenericWireReply: a bare array never crosses the wire) — the
		// ops layer must unwrap that envelope before mapping rows.
		h.replies.set("commands.list", {
			kind: "value",
			value: { value: [{ name: "compact", description: "Compact the context" }] },
		})
		h.seam.resumeSession("a1")

		expect(await h.seam.hostCommands.list()).toEqual([{ name: "compact", description: "Compact the context" }])
		expect(h.seam.hostCommands.available()).toBe(true)
	})

	test("execute proxies the raw line and degrades to undefined (never rejects); echo text passes through", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		h.replies.set("commands.execute", {
			kind: "value",
			value: { commandId: "c1", result: { kind: "success", text: "compacted" } },
		})
		expect(await h.seam.hostCommands.execute("/compact with arg")).toEqual({ text: "compacted" })
		expect(h.lastRequest("commands.execute")?.params).toEqual({
			agentId: "a1",
			line: "/compact with arg",
			submittedAttachments: [],
		})

		// wire failure → undefined + a one-time degrade log, still no rejection
		h.replies.set("commands.execute", { kind: "error", error: new BridgeProtocolError("BAD_PARAMS", "no such command") })
		expect(await h.seam.hostCommands.execute("/nope")).toBeUndefined()
		expect(h.warnFor("hostCommands.execute").length).toBeGreaterThan(0)
		// a business (non service-absent) failure must NOT flip availability
		expect(h.seam.hostCommands.available()).toBe(true)
	})

	for (const code of ["UNSUPPORTED", "NOT_WIRED", "UNAVAILABLE"] as const) {
		test(`service-absent ${code} flips available() false — durably, past the swallowed ops settle`, async () => {
			const h = makeHarness()
			h.replies.set("commands.list", {
				kind: "error",
				error: new BridgeProtocolError(code, `commands.list: ${code.toLowerCase()} on this host`),
			})
			h.seam.resumeSession("a1")
			// ops.commandsList swallows the raw error into [] — the face's
			// observable is the availability flag, and the flip must survive
			// the settle (this is what the palette's unavailable status line reads)
			expect(await h.seam.hostCommands.list()).toEqual([])
			expect(h.seam.hostCommands.available()).toBe(false)
			expect(h.warnFor("hostCommands.service").length).toBeGreaterThan(0)
		})
	}

	test("a later successful wire round flips available() back true (honest re-probe after absence)", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		h.replies.set("commands.list", { kind: "error", error: new BridgeProtocolError("UNSUPPORTED", "absent") })
		await h.seam.hostCommands.list()
		expect(h.seam.hostCommands.available()).toBe(false)

		// service came back: refresh drops the cache, the probe round succeeds
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		h.seam.hostCommands.refresh()
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.seam.hostCommands.available()).toBe(true)
	})

	test("BAD_PARAMS (business code) does not flip available()", async () => {
		const h = makeHarness()
		h.replies.set("commands.list", {
			kind: "error",
			error: new BridgeProtocolError("BAD_PARAMS", "commands.list: bad agentId"),
		})
		h.seam.resumeSession("a1")
		expect(await h.seam.hostCommands.list()).toEqual([])
		expect(h.seam.hostCommands.available()).toBe(true)
	})

	test("the row cache is keyed per agentId (15s TTL): a second list inside the window never re-requests", async () => {
		const clock = { now: 1_000 }
		const h = makeHarness({
			sleep: async () => {},
			now: () => clock.now,
		})
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		h.seam.resumeSession("a1")
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		clock.now += 1_000 // inside the 15s TTL
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		clock.now += 20_000 // past the TTL → back to the wire
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(2)
	})

	test("a settle whose binding moved on is discarded: no rows, no cache — the new agent's round wins", async () => {
		const h = makeHarness()
		const gates = {
			a1: deferred<unknown>(),
			a2: deferred<unknown>(),
		}
		h.replies.set("commands.list", {
			kind: "async",
			fn: async (params) => {
				const agentId = String(params?.agentId)
				const gate = agentId === "a1" ? gates.a1 : gates.a2
				const value = agentId === "a1" ? ROWS_A1 : ROWS_A2
				await gate.promise
				return { kind: "value", value }
			},
		})

		h.seam.resumeSession("a1")
		const p1 = h.seam.hostCommands.list() // in-flight for a1
		h.seam.newSession() // binding dropped (epoch bump + in-flight clear)
		h.seam.resumeSession("a2")
		const p2 = h.seam.hostCommands.list() // in-flight for a2

		gates.a1.resolve(undefined) // a1 settles LAST, under a2's binding
		expect(await p1).toEqual([]) // discarded — nobody is on a1 anymore

		gates.a2.resolve(undefined)
		expect(await p2).toEqual(ROWS_A2)
		// a2's rows are cached: the next list rides the cache (no new request)
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A2)
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(2)

		// a1 was never cached: restaging a1 goes back to the wire and serves
		// a1's own rows (no a2 leakage across the per-agentId key)
		h.seam.resumeSession("a1")
		gates.a1.resolve(undefined) // second a1 round resolves immediately
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(3)
	})

	// ---- lazy-session ensure (#ensureSession): a fresh client (no binding)
	// must open ONE session before the agentId-addressed commands.list ----

	test("a fresh client (no binding) opens ONE session before commands.list — wire order pinned", async () => {
		const h = makeHarness()
		h.replies.set("session.open", { kind: "value", value: { sessionId: "s-new" } })
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })

		// No resumeSession()/newSession() staging: the face must ensure a
		// session on its own — exactly one open, then the list on that id.
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.requests.map((r) => r.method)).toEqual(["session.open", "commands.list"])
		expect(h.requests.filter((r) => r.method === "session.open")).toHaveLength(1)
		expect(h.lastRequest("commands.list")?.params).toEqual({ agentId: "s-new" })
	})

	test("two concurrent list() calls merge onto ONE session.open (in-flight ensure)", async () => {
		const h = makeHarness()
		const openGate = deferred<unknown>()
		h.replies.set("session.open", {
			kind: "async",
			fn: async () => {
				await openGate.promise
				return { kind: "value", value: { sessionId: "s-new" } }
			},
		})
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })

		// The palette open edge fires refresh() + list() together: both list()
		// calls must ride the SAME ensure promise — one open total.
		const p1 = h.seam.hostCommands.list()
		const p2 = h.seam.hostCommands.list()
		expect(h.requests.filter((r) => r.method === "session.open")).toHaveLength(1)
		openGate.resolve(undefined)
		expect(await p1).toEqual(ROWS_A1)
		expect(await p2).toEqual(ROWS_A1)
		expect(h.requests.map((r) => r.method)).toEqual(["session.open", "commands.list"])
	})

	test("a failed session.open degrades list() to [] (never rejects) and stays retryable", async () => {
		const h = makeHarness()
		h.replies.set("session.open", {
			kind: "error",
			error: new BridgeProtocolError("SESSION_LOCKED", "held by another client"),
		})
		expect(await h.seam.hostCommands.list()).toEqual([])
		expect(h.requests.map((r) => r.method)).toEqual(["session.open"])
		expect(h.warnFor("hostCommands.list").length).toBeGreaterThan(0)

		// The failed ensure cleared its merge slot: the next face call re-stages
		// {mode:"new"} and retries the open (self-heal, same as turn()).
		h.replies.set("session.open", { kind: "value", value: { sessionId: "s-new" } })
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.requests.filter((r) => r.method === "session.open")).toHaveLength(2)
	})

	test("execute on a fresh client ensures the session too, then proxies the line", async () => {
		const h = makeHarness()
		h.replies.set("session.open", { kind: "value", value: { sessionId: "s-new" } })
		h.replies.set("commands.execute", {
			kind: "value",
			value: { commandId: "c1", result: { kind: "success", text: "compacted" } },
		})
		expect(await h.seam.hostCommands.execute("/compact")).toEqual({ text: "compacted" })
		expect(h.requests.map((r) => r.method)).toEqual(["session.open", "commands.execute"])
		expect(h.lastRequest("commands.execute")?.params).toEqual({
			agentId: "s-new",
			line: "/compact",
			submittedAttachments: [],
		})
	})

	test("staged unopened session hitting scope BAD_PARAMS on execute ensures session and retries once", async () => {
		const h = makeHarness()
		expect(h.seam.resumeSession("s-staged")).toBe("ok")
		h.replies.set("session.open", { kind: "value", value: { sessionId: "s-staged" } })
		let calls = 0
		h.replies.set("commands.execute", {
			kind: "async",
			fn: async () => {
				calls += 1
				if (calls === 1) {
					return {
						kind: "error",
						error: new BridgeProtocolError("BAD_PARAMS", 'commands.execute agentId scope lookup failed for id "s-staged"'),
					}
				}
				return { kind: "value", value: { commandId: "c-2", result: { kind: "success", text: "compacted" } } }
			},
		})
		expect(await h.seam.hostCommands.execute("/compact")).toEqual({ text: "compacted" })
		expect(h.requests.map((r) => r.method)).toEqual(["commands.execute", "session.open", "commands.execute"])
		expect(h.lastRequest("session.open")?.params).toEqual({ mode: "resume", id: "s-staged" })
		expect(h.lastRequest("commands.execute")?.params).toEqual({
			agentId: "s-staged",
			line: "/compact",
			submittedAttachments: [],
		})
	})

	test("scope BAD_PARAMS keeps available() true but records lastError()", async () => {
		const h = makeHarness()
		h.replies.set("session.open", { kind: "value", value: { sessionId: "sess-1" } })
		h.replies.set("commands.list", {
			kind: "error",
			error: new BridgeProtocolError(
				"BAD_PARAMS",
				'commands.list agentId scope lookup agent failed for id "sess-1"',
			),
		})
		h.seam.resumeSession("sess-1")

		expect(await h.seam.hostCommands.list()).toEqual([])
		expect(h.seam.hostCommands.available()).toBe(true)
		const err = h.seam.hostCommands.lastError?.()
		expect(err).toBeTruthy()
		expect(err).not.toContain("sess-1")
		expect(h.warnFor("hostCommands.scope")).toHaveLength(1)

		// Subsequent success clears lastError() and returns the row
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.seam.hostCommands.lastError?.()).toBeUndefined()
		expect(h.requests.map((r) => r.method)).toEqual([
			"commands.list",
			"session.open",
			"commands.list",
			"commands.list",
		])
	})

	test("scope BAD_PARAMS runs one bounded ensureSession + retry and recovers in the same list() call", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		let listCalls = 0
		h.replies.set("commands.list", {
			kind: "async",
			fn: async () => {
				listCalls += 1
				if (listCalls === 1) {
					return {
						kind: "error",
						error: new BridgeProtocolError(
							"BAD_PARAMS",
							'commands.list agentId scope lookup agent failed for id "a1"',
						),
					}
				}
				return { kind: "value", value: ROWS_A1 }
			},
		})
		h.replies.set("session.open", { kind: "value", value: { sessionId: "a1" } })

		const rows = await h.seam.hostCommands.list()
		expect(rows).toEqual(ROWS_A1)
		expect(h.seam.hostCommands.available()).toBe(true)
		expect(h.seam.hostCommands.lastError?.()).toBeUndefined()
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(2)
		expect(h.requests.map((r) => r.method)).toEqual(["commands.list", "session.open", "commands.list"])
	})

	test("successful commands.execute does not clear lastError() from a failed commands.list", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		h.replies.set("session.open", { kind: "value", value: { sessionId: "a1" } })
		h.replies.set("commands.list", {
			kind: "error",
			error: new BridgeProtocolError(
				"BAD_PARAMS",
				'commands.list agentId scope lookup agent failed for id "a1"',
			),
		})
		h.replies.set("commands.execute", {
			kind: "value",
			value: { commandId: "c1", result: { kind: "success", text: "ok" } },
		})

		expect(await h.seam.hostCommands.list()).toEqual([])
		const listErr = h.seam.hostCommands.lastError?.()
		expect(listErr).toBeTruthy()

		// A successful execute must preserve the list failure trace
		expect(await h.seam.hostCommands.execute("/compact")).toEqual({ text: "ok" })
		expect(h.seam.hostCommands.lastError?.()).toBe(listErr)

		// Only a subsequent successful commands.list clears lastError()
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.seam.hostCommands.lastError?.()).toBeUndefined()
	})

	test("resume-staged session self-heals after session.open (no latch)", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		h.replies.set("commands.list", {
			kind: "error",
			error: new BridgeProtocolError(
				"BAD_PARAMS",
				'commands.list agentId scope lookup agent failed for id "a1"',
			),
		})
		h.replies.set("session.open", {
			kind: "error",
			error: new BridgeProtocolError("SESSION_LOCKED", "held by another client"),
		})

		expect(await h.seam.hostCommands.list()).toEqual([])
		// agy Q1 (PR #42): a failed resume open must NOT consume the staged
		// target. Before the restore fix this was undefined and the retry below
		// silently opened {mode:"new"} — this assertion is what catches that.
		expect(h.seam.stagedSessionId()).toBe("a1")

		// Once session.open succeeds, a subsequent list() self-heals (never latched)
		h.replies.set("session.open", { kind: "value", value: { sessionId: "a1" } })
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.seam.hostCommands.available()).toBe(true)
		expect(h.seam.hostCommands.lastError?.()).toBeUndefined()
		// The restore means the retry no longer needs an open at all: the staged
		// id is still addressable, so commands.list goes straight to a1. Before
		// the fix the staged id was gone, the retry re-entered ensureSession and
		// sent session.open({mode:"new"}) — a silent fallback create.
		const opens = h.requests.filter((r) => r.method === "session.open")
		expect(opens).toHaveLength(1)
		expect(opens[0]?.params).toEqual({ mode: "resume", id: "a1" })
		expect(h.requests.some((r) => r.method === "session.open" && r.params?.mode === "new")).toBe(false)
	})

	test("a failed open during a palette list() keeps the resume target for the next turn() (agy Q1)", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		let listCalls = 0
		// Keep every list failing on scope so the ensure() retry is the only path
		// that reaches session.open from a non-turn face.
		h.replies.set("commands.list", {
			kind: "async",
			fn: async () => {
				listCalls += 1
				return {
					kind: "error",
					error: new BridgeProtocolError(
						"BAD_PARAMS",
						`commands.list agentId scope lookup agent failed for id "a1" (call ${listCalls})`,
					),
				}
			},
		})
		h.replies.set("session.open", {
			kind: "error",
			error: new BridgeProtocolError("SESSION_LOCKED", "held by another client"),
		})

		expect(await h.seam.hostCommands.list()).toEqual([])
		expect(h.seam.hostCommands.available()).toBe(true)
		expect(h.seam.stagedSessionId()).toBe("a1")

		// The subsequent turn() must still target a1. Before the fix staged id was
		// gone, so ensure() re-staged {mode:"new"} and the user's resume was
		// silently swapped for a brand-new session.
		h.replies.set("session.open", { kind: "value", value: { sessionId: "a1" } })
		h.replies.set("session.send", { kind: "value", value: { turnId: "t1" } })
		const done = h.seam.turn("hi", {
			onThinkingDelta() {},
			onContentDelta() {},
			onApprove: async () => "allowed-once",
			onError() {},
		})
		await Bun.sleep(0)
		const lastOpen = h.lastRequest("session.open")
		expect(lastOpen?.params).toEqual({ mode: "resume", id: "a1" })
		expect(h.requests.some((r) => r.method === "session.open" && r.params?.mode === "new")).toBe(false)
		h.emit({ type: "turn.end", payload: { turnId: "t1", text: "ok" } })
		await done
	})

	test("a target re-staged while the open is in flight is NOT overwritten by the failed open's restore (agy Q1)", async () => {
		const h = makeHarness()
		h.seam.resumeSession("a1")
		const gate = deferred<Reply>()
		h.replies.set("session.open", { kind: "async", fn: () => gate.promise })
		h.replies.set("commands.list", {
			kind: "error",
			error: new BridgeProtocolError(
				"BAD_PARAMS",
				'commands.list agentId scope lookup agent failed for id "a1"',
			),
		})

		const listing = h.seam.hostCommands.list()
		await Bun.sleep(0)
		expect(h.lastRequest("session.open")?.params).toEqual({ mode: "resume", id: "a1" })

		// The user picks another target while a1's open is still pending.
		h.seam.resumeSession("b2")
		gate.resolve({
			kind: "error",
			error: new BridgeProtocolError("SESSION_LOCKED", "held by another client"),
		})

		expect(await listing).toEqual([])
		// The stale failure must not resurrect a1 over the newer b2 staging.
		expect(h.seam.stagedSessionId()).toBe("b2")
	})

	test("a failed /new open still falls back to a fresh session (the restore is resume-only)", async () => {
		const h = makeHarness()
		// Bind a session first so newSession() stages {mode:"new"} with an owed close.
		h.replies.set("session.open", { kind: "value", value: { sessionId: "old" } })
		h.seam.resumeSession("old")
		const first = h.seam.turn("1", turnCb())
		await Bun.sleep(0)
		h.emit({ type: "turn.end", payload: { turnId: "t1", text: "" } })
		await first
		expect(h.seam.currentSessionId()).toBe("old")

		h.seam.newSession()
		h.replies.set("session.close", { kind: "value", value: {} })
		h.replies.set("session.open", {
			kind: "error",
			error: new BridgeProtocolError("SESSION_LOCKED", "held by another client"),
		})
		await expect(h.seam.turn("2", turnCb())).rejects.toMatchObject({ code: "SESSION_LOCKED" })
		// new intentionally does NOT restore: nothing is staged and the next
		// open re-stages {mode:"new"} from the !sessionAttached branch.
		expect(h.seam.stagedSessionId()).toBeUndefined()

		h.replies.set("session.open", { kind: "value", value: { sessionId: "fresh" } })
		const second = h.seam.turn("3", turnCb())
		await Bun.sleep(0)
		expect(h.lastRequest("session.open")?.params).toEqual({ mode: "new" })
		h.emit({ type: "turn.end", payload: { turnId: "t2", text: "" } })
		await second
		expect(h.seam.currentSessionId()).toBe("fresh")
	})

	test("refresh() drops the SUCCESS cache so the next list() re-probes the wire", async () => {
		// The previous shape of this test could not fail: a failed list is never
		// cached, so the follow-up list() went to the wire with or without
		// refresh(). Only a SUCCESSFUL entry makes refresh() observable, so the
		// test now drives success first and pins the cached hit as its control.
		const clock = { now: 1_000 }
		const h = makeHarness({
			sleep: async () => {},
			now: () => clock.now,
		})
		try {
			h.seam.resumeSession("a1")
			h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })

			expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
			expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(1)

			// Control: still inside the 15s TTL and no refresh() — the cached rows
			// are served, so a wire call here would mean the cache is broken.
			clock.now += 1_000
			expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
			expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(1)

			// refresh() drops the successful entry: the next list() re-probes even
			// though the TTL has not expired.
			h.seam.hostCommands.refresh()
			expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
			expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(2)
		} finally {
			h.seam.dispose()
		}
	})

	test("failed empty array is never cached", async () => {
		const clock = { now: 1_000 }
		const h = makeHarness({
			sleep: async () => {},
			now: () => clock.now,
		})
		h.seam.resumeSession("a1")
		h.replies.set("commands.list", {
			kind: "error",
			error: new BridgeProtocolError("UNAVAILABLE", "commands service absent"),
		})

		expect(await h.seam.hostCommands.list()).toEqual([])
		expect(h.seam.hostCommands.available()).toBe(false)
		expect(h.seam.hostCommands.lastError?.()).toContain("UNAVAILABLE")
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(1)

		// Inside the 15s TTL, with NO refresh(): must hit the wire again rather
		// than returning a cached [] — this is what "failures are never cached"
		// means, and it is the half of the old test that was already real.
		clock.now += 1_000
		expect(await h.seam.hostCommands.list()).toEqual([])
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(2)

		// Recovery is observed by the next successful list, not by refresh().
		h.replies.set("commands.list", { kind: "value", value: ROWS_A1 })
		expect(await h.seam.hostCommands.list()).toEqual(ROWS_A1)
		expect(h.seam.hostCommands.available()).toBe(true)
		expect(h.seam.hostCommands.lastError?.()).toBeUndefined()
		expect(h.requests.filter((r) => r.method === "commands.list")).toHaveLength(3)
	})
})

/**
 * PR #42 review nit — the shell copy of `formatHostCommandError` is a
 * deliberate structural mirror of `tui-base/src/seams/session.ts` (no runtime
 * import across the bundle boundary, same as `writeConfirmed`). Running the
 * SAME fixture table the tui-base suite uses is what makes the mirror safe:
 * a one-sided edit to the sanitizer, the `CODE:` de-duplication, or the
 * 48-char bound now fails on exactly one of the two sides.
 */
describe("formatHostCommandError parity with tui-base (shared table)", () => {
	for (const c of HOST_COMMAND_ERROR_CASES) {
		test(c.name, () => {
			const { code, reason } = formatHostCommandError(c.input)
			expect({ code, reason }).toEqual({ code: c.code, reason: c.reason })
		})
	}

	test("the reason never exceeds 48 chars and never leaks an id", () => {
		for (const c of HOST_COMMAND_ERROR_CASES) {
			const { reason } = formatHostCommandError(c.input)
			expect(reason.length).toBeLessThanOrEqual(48)
			expect(reason).not.toMatch(/ for id "/)
		}
	})
})
