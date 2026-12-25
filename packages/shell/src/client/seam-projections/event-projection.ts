import type { SeamSessionEvent } from "../../../../tui-base/src/seams/session"
import { asRecord } from "../record.ts"
import type { BridgeReplayRow } from "./model-route.ts"

/** One `event{type,payload}` frame from the bridge. */
export interface BridgeEventFrame {
	type: string
	payload: unknown
}

function journalTurnId(row: BridgeReplayRow): number | string | undefined {
	const payload = asRecord(row.payload)
	if (typeof payload.turn === "number" && Number.isFinite(payload.turn)) return payload.turn
	if (typeof payload.turnId === "string" && payload.turnId !== "") return payload.turnId
	return undefined
}

/** Does the drained journal carry a terminal for the in-flight turn? */
export function journalHasTurnTerminal(rows: readonly BridgeReplayRow[]): boolean {
	let lastStart = -Infinity
	let hasStart = false
	for (const row of rows) {
		if (row.type === "turn/start") {
			lastStart = row.seq
			hasStart = true
		}
	}
	return rows.some(
		(row) =>
			(row.type === "turn/end" || row.type === "turn/error") && (!hasStart || row.seq > lastStart),
	)
}

/** Highest-seq `turn/end` / `turn/error` terminating the in-flight turn. */
export function lastJournalTurnTerminal(
	rows: readonly BridgeReplayRow[],
	startOutsideWindow = false,
): BridgeReplayRow | undefined {
	if (startOutsideWindow) {
		let nextStart = Infinity
		const startIds = new Set<unknown>()
		for (const row of rows) {
			if (row.type === "turn/start") {
				nextStart = Math.min(nextStart, row.seq)
				const id = journalTurnId(row)
				if (id !== undefined) startIds.add(id)
			}
		}
		let latest: BridgeReplayRow | undefined
		for (const row of rows) {
			if (row.type !== "turn/end" && row.type !== "turn/error") continue
			if (row.seq >= nextStart) continue
			const id = journalTurnId(row)
			if (id !== undefined && startIds.has(id)) continue
			if (latest === undefined || row.seq > latest.seq) latest = row
		}
		return latest
	}
	let lastStart = -Infinity
	let hasStart = false
	for (const row of rows) {
		if (row.type === "turn/start") {
			lastStart = row.seq
			hasStart = true
		}
	}
	let latest: BridgeReplayRow | undefined
	for (const row of rows) {
		if (
			(row.type === "turn/end" || row.type === "turn/error") &&
			(!hasStart || row.seq > lastStart)
		) {
			if (latest === undefined || row.seq > latest.seq) latest = row
		}
	}
	return latest
}

/** Bridge turn events → the seam-event shapes seam-rows.ts consumes. */
export function projectBridgeEvent(
	frame: BridgeEventFrame,
	sessionId: string,
): SeamSessionEvent[] {
	const payload = asRecord(frame.payload)
	const turnId = typeof payload.turnId === "string" ? payload.turnId : ""
	const hostSource = payload.source === "host" ? { source: "host" as const } : {}
	if (frame.type === "turn.start") {
		return [{ type: "session.updated", details: { sessionID: sessionId, turnId, turn: "starting", ...hostSource } }]
	}
	if (frame.type === "turn.end") {
		return [{ type: "session.updated", details: { sessionID: sessionId, turnId, turn: "idle", ...hostSource } }]
	}
	if (frame.type === "turn.error") {
		return [
			{
				type: "session.error",
				details: {
					sessionID: sessionId,
					turnId,
					code: typeof payload.code === "string" ? payload.code : "INTERNAL",
					message: typeof payload.message === "string" ? payload.message : "turn failed",
					...hostSource,
				},
			},
		]
	}
	return []
}

/** Accumulated `turn.end.usage`. */
export interface UsageAccumulator {
	turns: number
	prompt: number
	completion: number
	cacheRead: number
	cacheWrite: number
}

export function parseUsage(value: unknown): Partial<UsageAccumulator> {
	const u = asRecord(value)
	const num = (...aliases: string[]): number | undefined => {
		let present = false
		let best = 0
		for (const alias of aliases) {
			const v = u[alias]
			if (typeof v === "number" && Number.isFinite(v)) {
				present = true
				best = Math.max(best, v)
			}
		}
		return present ? best : undefined
	}
	const out: Partial<UsageAccumulator> = {}
	const prompt = num("prompt", "promptTokens", "inputTokens", "prompt_tokens")
	if (prompt !== undefined) out.prompt = prompt
	const completion = num("completion", "completionTokens", "outputTokens", "completion_tokens")
	if (completion !== undefined) out.completion = completion
	const cacheRead = num("cacheRead", "cacheReadTokens", "cache_read_tokens")
	if (cacheRead !== undefined) out.cacheRead = cacheRead
	const cacheWrite = num("cacheWrite", "cacheWriteTokens", "cache_write_tokens")
	if (cacheWrite !== undefined) out.cacheWrite = cacheWrite
	return out
}

export function journalUsage(
	payload: unknown,
): (Partial<UsageAccumulator> & { total: number }) | undefined {
	const usage = asRecord(asRecord(payload).usage)
	const parsed = parseUsage(usage)
	if (Object.keys(parsed).length === 0) return undefined
	const billed = (parsed.prompt ?? 0) + (parsed.cacheRead ?? 0) + (parsed.cacheWrite ?? 0)
	const rawTotal = usage.totalTokens
	const total =
		typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal > 0
			? rawTotal
			: billed + (parsed.completion ?? 0)
	return { ...parsed, total }
}
