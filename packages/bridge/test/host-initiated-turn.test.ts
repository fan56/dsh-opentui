/**
 * Protocol-level unit tests for unsolicited host-initiated turns (e.g.,
 * background subagent `agent-message` / `subagent-settled` wake-ups, cron):
 *   - Adopted on `turn/start` when no client turn is active, emitting
 *     `turn.start{source:'host'}` and full token/tool/end/error stream.
 *   - Non-streaming `assistant/message` fallback emits `turn.token` + `turn.end.text`.
 *   - Consecutive host-initiated turns both complete cleanly.
 *   - `turn.abort` and `session.steer` work during a host-initiated turn.
 *   - Client `session.send` turns omit `source` on `turn.start`.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { apply } from "../src/index"

const STDIO_SWITCH = "DSH_OPENTUI_BRIDGE_STDIO"
type Frame = Record<string, any>

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const flushMicrotasks = async () => {
	for (let i = 0; i < 10; i++) await Promise.resolve()
}

interface Harness {
	frames: Frame[]
	steered: unknown[]
	cancelled: Array<{ reason: unknown; opts: unknown }>
	send(frame: unknown): void
	waitFor(id: number | string): Promise<Frame>
	emitSessionEvent(session: unknown, event: unknown): void
	emitAssistantStream(payload: unknown): void
	clearFrames(): void
}

const cleanups: Array<() => void> = []
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!()
})

function makeHarness(): Harness {
	const previousSwitch = process.env[STDIO_SWITCH]
	process.env[STDIO_SWITCH] = "1"

	const originalWrite = process.stdout.write.bind(process.stdout)
	const frames: Frame[] = []
	const patchedWrite = function (this: unknown, chunk: any, ...rest: any[]) {
		const text = String(chunk)
		let parsed: any
		try {
			parsed = JSON.parse(text.trim())
		} catch {
			/* non-JSON stdout */
		}
		const isBridgeFrame =
			parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed) &&
			("ok" in parsed || "type" in parsed) &&
			("id" in parsed || "payload" in parsed || "result" in parsed || "error" in parsed)
		if (isBridgeFrame) {
			frames.push(parsed)
			return true
		}
		return originalWrite(chunk, ...rest)
	} as typeof process.stdout.write
	process.stdout.write = patchedWrite

	const stdinListeners: Record<string, Array<(...args: any[]) => void>> = {}
	const fakeStdin = {
		setEncoding() {},
		on(name: string, fn: (...args: any[]) => void) {
			;(stdinListeners[name] ||= []).push(fn)
			return fakeStdin
		},
		off(name: string, fn: (...args: any[]) => void) {
			stdinListeners[name] = (stdinListeners[name] || []).filter((f) => f !== fn)
			return fakeStdin
		},
		once(name: string, fn: (...args: any[]) => void) {
			;(stdinListeners[name] ||= []).push(fn)
			return fakeStdin
		},
		pause() {
			return fakeStdin
		},
		resume() {
			return fakeStdin
		},
	}
	const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin")
	Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true })

	const eventListeners = new Map<string, Array<(...args: any[]) => void>>()
	const steered: unknown[] = []
	const cancelled: Array<{ reason: unknown; opts: unknown }> = []
	const idlePromise = new Promise<void>(() => {})
	let currentAgent: any

	const makeHandle = (sessionId: string) => {
		currentAgent = {
			id: sessionId,
			status: "running",
			session: { id: sessionId, seq: 0 },
			followup() {},
			steer(msg: unknown) {
				steered.push(msg)
			},
			cancel(reason: unknown, opts: unknown) {
				cancelled.push({ reason, opts })
			},
			whenIdle() {
				return idlePromise
			},
		}
		return {
			agent: currentAgent,
			async dispose() {},
		}
	}

	let disposeBridge: (() => void) | undefined
	const ctx: any = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		effect(execute: () => () => void) {
			disposeBridge = execute()
			return { dispose: () => disposeBridge?.() }
		},
		on(name: string, listener: (...args: any[]) => void) {
			const next = [...(eventListeners.get(name) || []), listener]
			eventListeners.set(name, next)
			return () => eventListeners.set(name, next.filter((l) => l !== listener))
		},
		agents: {
			async create(options: any) {
				return makeHandle(String(options.sessionId))
			},
			async resume(options: any) {
				return makeHandle(String(options.resumeSessionId))
			},
			get() {
				return undefined
			},
		},
	}
	apply(ctx, {})

	cleanups.push(() => {
		try {
			disposeBridge?.()
		} catch {
			/* already torn down */
		}
		process.stdout.write = originalWrite
		if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor)
		else delete (process as any).stdin
		if (previousSwitch === undefined) delete process.env[STDIO_SWITCH]
		else process.env[STDIO_SWITCH] = previousSwitch
	})

	const waitFor = async (id: number | string): Promise<Frame> => {
		const deadline = Date.now() + 2000
		for (;;) {
			const frame = [...frames].reverse().find((f) => f.id === id)
			if (frame !== undefined) return frame
			if (Date.now() > deadline) throw new Error(`no response frame for id=${id}`)
			await sleep(1)
		}
	}

	return {
		frames,
		steered,
		cancelled,
		send(frame: unknown) {
			const line = `${JSON.stringify(frame)}\n`
			for (const fn of stdinListeners["data"] || []) fn(line)
		},
		waitFor,
		emitSessionEvent(session: unknown, event: unknown) {
			for (const fn of eventListeners.get("session/event") || []) fn(session, event)
		},
		emitAssistantStream(payload: unknown) {
			for (const fn of eventListeners.get("agent/assistant-stream") || []) fn(payload)
		},
		clearFrames() {
			frames.length = 0
		},
	}
}

async function openSession(h: Harness, id = 1): Promise<string> {
	h.send({ id, method: "session.open", params: { mode: "new" } })
	const opened = await h.waitFor(id)
	expect(opened.ok).toBe(true)
	return opened.result.sessionId as string
}

describe("host-initiated turn adoption", () => {
	test("adopts unsolicited turn/start and streams reasoning, text, tools, and turn.end with source=host", async () => {
		const h = makeHarness()
		const sessionId = await openSession(h)
		h.clearFrames()

		h.emitSessionEvent({ id: sessionId }, { type: "turn/start", data: { turn: 4 } })
		h.emitSessionEvent({ id: sessionId }, { type: "step/start", data: { turn: 4 } })
		h.emitAssistantStream({
			agent: { id: sessionId },
			frame: { type: "chunk", chunk: { type: "reasoning-delta", text: "checking..." } },
		})
		h.emitSessionEvent(
			{ id: sessionId },
			{ type: "tool/call", data: { turn: 4, callId: "c1", name: "list_agents", arguments: "{}" } },
		)
		h.emitSessionEvent(
			{ id: sessionId },
			{
				type: "tool/result",
				data: {
					turn: 4,
					message: { toolCallId: "c1", content: [{ type: "text", text: "agent-2 running" }] },
				},
			},
		)
		h.emitAssistantStream({
			agent: { id: sessionId },
			frame: { type: "chunk", chunk: { type: "text-delta", text: "Upgrade " } },
		})
		h.emitAssistantStream({
			agent: { id: sessionId },
			frame: { type: "chunk", chunk: { type: "text-delta", text: "done." } },
		})
		h.emitSessionEvent(
			{ id: sessionId },
			{
				type: "assistant/message",
				data: {
					turn: 4,
					content: [{ type: "text", text: "Upgrade done." }],
					usage: { promptTokens: 10, completionTokens: 5 },
				},
			},
		)
		h.emitSessionEvent({ id: sessionId }, { type: "turn/end", data: { turn: 4, reason: { kind: "completed" } } })
		await flushMicrotasks()

		const start = h.frames.find((f) => f.type === "turn.start")
		expect(start).toBeDefined()
		expect(start!.payload.sessionId).toBe(sessionId)
		expect(start!.payload.source).toBe("host")
		const turnId = start!.payload.turnId as string

		const tokens = h.frames.filter((f) => f.type === "turn.token")
		expect(tokens.some((f) => f.payload.kind === "reasoning" && f.payload.text === "checking...")).toBe(true)
		const textJoined = tokens
			.filter((f) => f.payload.kind === "text")
			.map((f) => f.payload.text)
			.join("")
		expect(textJoined).toBe("Upgrade done.")

		const tools = h.frames.filter((f) => f.type === "turn.tool")
		expect(tools).toHaveLength(2)
		expect(tools[0].payload).toMatchObject({ turnId, callId: "c1", name: "list_agents", input: {} })
		expect(tools[1].payload).toMatchObject({ turnId, callId: "c1", name: "list_agents", output: "agent-2 running" })

		const end = h.frames.find((f) => f.type === "turn.end")
		expect(end).toBeDefined()
		expect(end!.payload).toMatchObject({
			turnId,
			source: "host",
			text: "Upgrade done.",
			reasoning: "checking...",
			usage: { promptTokens: 10, completionTokens: 5 },
		})
	})

	test("non-streaming assistant/message fallback emits turn.token and turn.end.text", async () => {
		const h = makeHarness()
		const sessionId = await openSession(h)
		h.clearFrames()

		h.emitSessionEvent({ id: sessionId }, { type: "turn/start", data: { turn: 7 } })
		h.emitSessionEvent({ id: sessionId }, { type: "step/start", data: { turn: 7 } })
		h.emitSessionEvent(
			{ id: sessionId },
			{
				type: "assistant/message",
				data: {
					turn: 7,
					message: { content: [{ type: "text", text: "Fix is ready." }] },
				},
			},
		)
		h.emitSessionEvent({ id: sessionId }, { type: "turn/end", data: { turn: 7, reason: { kind: "completed" } } })
		await flushMicrotasks()

		const textTokens = h.frames.filter((f) => f.type === "turn.token" && f.payload.kind === "text")
		expect(textTokens.map((f) => f.payload.text).join("")).toBe("Fix is ready.")
		const end = h.frames.find((f) => f.type === "turn.end")
		expect(end!.payload.text).toBe("Fix is ready.")
		expect(end!.payload.source).toBe("host")
	})

	test("consecutive host-initiated turns both emit complete streams", async () => {
		const h = makeHarness()
		const sessionId = await openSession(h)
		h.clearFrames()

		for (const [turn, text] of [
			[8, "First reply"],
			[9, "Second reply"],
		] as const) {
			h.emitSessionEvent({ id: sessionId }, { type: "turn/start", data: { turn } })
			h.emitAssistantStream({
				agent: { id: sessionId },
				frame: { type: "chunk", chunk: { type: "text-delta", text } },
			})
			h.emitSessionEvent({ id: sessionId }, { type: "turn/end", data: { turn, reason: { kind: "completed" } } })
		}
		await flushMicrotasks()

		const starts = h.frames.filter((f) => f.type === "turn.start")
		const ends = h.frames.filter((f) => f.type === "turn.end")
		expect(starts).toHaveLength(2)
		expect(ends).toHaveLength(2)
		expect(starts[0].payload.turnId).not.toBe(starts[1].payload.turnId)
		expect(ends.map((e) => e.payload.text)).toEqual(["First reply", "Second reply"])
	})

	test("session.steer and turn.abort succeed during a host-initiated turn", async () => {
		const h = makeHarness()
		const sessionId = await openSession(h)
		h.clearFrames()

		h.emitSessionEvent({ id: sessionId }, { type: "turn/start", data: { turn: 5 } })
		const start = h.frames.find((f) => f.type === "turn.start")!
		const turnId = start.payload.turnId as string

		h.send({ id: 10, method: "session.steer", params: { text: "stop after this" } })
		const steerReply = await h.waitFor(10)
		expect(steerReply.ok).toBe(true)
		expect(steerReply.result.turnId).toBe(turnId)
		expect(h.steered).toHaveLength(1)

		h.send({ id: 11, method: "turn.abort", params: { turnId } })
		const abortReply = await h.waitFor(11)
		expect(abortReply.ok).toBe(true)
		expect(abortReply.result).toMatchObject({ turnId, aborted: true })
		expect(h.cancelled).toHaveLength(1)
	})

	test("client session.send turns omit source on turn.start", async () => {
		const h = makeHarness()
		await openSession(h)
		h.clearFrames()

		h.send({ id: 2, method: "session.send", params: { text: "hi" } })
		const sent = await h.waitFor(2)
		expect(sent.ok).toBe(true)
		const start = h.frames.find((f) => f.type === "turn.start")
		expect(start).toBeDefined()
		expect("source" in start!.payload).toBe(false)
	})
})
