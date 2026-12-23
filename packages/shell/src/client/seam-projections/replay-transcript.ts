import type { SeamSessionEvent, SeamTranscriptRow } from "../../../../tui-base/src/seams/session"
import { deriveAskOutcomeNotice, type AskOutcomeNotice } from "../ask-outcome.ts"
import { projectJournalRecord } from "../journal-projection.ts"
import { asRecord } from "../record.ts"
import {
	journalToTranscriptRows,
	journalToTranscriptRowsWithSeq,
	type RemoteJournalEntry,
} from "../remote-session-ops.ts"
import { askTurnId, optionalStringField } from "./ask-payload.ts"
import type { BridgeReplayRow } from "./model-route.ts"

function filterOrchestratorReplayEntries(
	entries: readonly RemoteJournalEntry[],
	skip: number,
): { full: RemoteJournalEntry[]; sliced: RemoteJournalEntry[] } {
	let orchActive = false
	const full: RemoteJournalEntry[] = []
	const sliced: RemoteJournalEntry[] = []
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!
		if (entry.type === "plugin:dsh-orchestrator/role") {
			const role = entry.data.role
			const reason = typeof entry.data.reason === "string" ? entry.data.reason : undefined
			orchActive =
				(role === "planner" || role === "executor") &&
				reason !== "done" &&
				reason !== "aborted" &&
				reason !== "error"
		} else if (entry.type === "plugin:dsh-orchestrator/phase") {
			if (entry.data.status === "start" || entry.data.status === "continue") orchActive = true
		} else if (entry.type === "plugin:dsh-orchestrator/completion") {
			orchActive = false
		}
		if (
			orchActive &&
			(entry.type === "assistant/message" ||
				entry.type === "tool/call" ||
				entry.type === "tool/result")
		) {
			continue
		}
		full.push(entry)
		if (i >= skip) sliced.push(entry)
	}
	return { full, sliced }
}

function askJournalKind(row: BridgeReplayRow, data: Record<string, unknown>): string | undefined {
	if (typeof data.kind === "string" && data.kind !== "") return data.kind
	const prefix = "plugin:opentui/ask/"
	if (row.type.startsWith(prefix)) return `ask.${row.type.slice(prefix.length)}`
	return undefined
}

interface AskOutcomeNoticeView {
	id: string
	text: string
	anchorSeq: number
	sessionId: string
	childSessionId?: string
}

function deriveAskOutcomeNoticeViews(
	rows: readonly BridgeReplayRow[],
	sessionId: string,
): AskOutcomeNoticeView[] {
	const out: AskOutcomeNoticeView[] = []

	const terminals = new Map<string, BridgeReplayRow[]>()
	for (const row of rows) {
		const data = asRecord(row.payload)
		const kind = askJournalKind(row, data)
		if (kind !== "ask.responded" && kind !== "ask.cancelled") continue
		const eventId = optionalStringField(data, "eventId")
		if (eventId === undefined || optionalStringField(data, "sessionId") !== sessionId) continue
		const group = terminals.get(eventId)
		if (group === undefined) terminals.set(eventId, [row])
		else group.push(row)
	}

	for (const [eventId, group] of terminals) {
		const ordered = [...group].sort((a, b) => a.seq - b.seq)
		const canonical = ordered[ordered.length - 1]!
		const noticeOf = (row: BridgeReplayRow): AskOutcomeNotice | undefined => {
			const data = asRecord(row.payload)
			return deriveAskOutcomeNotice({
				eventId,
				sessionId,
				anchorSeq: row.seq,
				settleReason: optionalStringField(data, "settleReason"),
				journalKind: askJournalKind(row, data),
				askKind: optionalStringField(data, "askKind"),
				outcome: optionalStringField(data, "outcome"),
				source: optionalStringField(data, "source"),
				cancelReason: optionalStringField(data, "reason"),
				childSessionId: optionalStringField(data, "childSessionId"),
			})
		}
		const canonicalNotice = noticeOf(canonical)
		if (canonicalNotice === undefined) continue
		const canonicalChild = optionalStringField(asRecord(canonical.payload), "childSessionId")
		out.push({
			id: canonicalNotice.id,
			text: canonicalNotice.text,
			anchorSeq: canonicalNotice.anchorSeq,
			sessionId,
			...(canonicalChild !== undefined ? { childSessionId: canonicalChild } : {}),
		})

		const seenText = new Set([canonicalNotice.text])
		for (const row of ordered) {
			if (row === canonical) continue
			const other = noticeOf(row)
			if (other === undefined || seenText.has(other.text)) continue
			seenText.add(other.text)
			const childSessionId = optionalStringField(asRecord(row.payload), "childSessionId")
			out.push({
				id: `${other.id}:seq-${row.seq}`,
				text: `【日志结局冲突】${other.text}`,
				anchorSeq: other.anchorSeq,
				sessionId,
				...(childSessionId !== undefined ? { childSessionId } : {}),
			})
		}
	}

	const terminalIds = new Set(terminals.keys())
	const turnEnds = new Map<string, BridgeReplayRow>()
	for (const row of rows) {
		if (row.type !== "turn/end") continue
		const data = asRecord(row.payload)
		const keys = [optionalStringField(data, "turnId")]
		if (typeof data.turn === "number" && Number.isFinite(data.turn)) keys.push(String(data.turn))
		for (const key of keys) {
			if (key === undefined) continue
			const prior = turnEnds.get(key)
			if (prior === undefined || row.seq > prior.seq) turnEnds.set(key, row)
		}
	}
	for (const row of rows) {
		const data = asRecord(row.payload)
		if (askJournalKind(row, data) !== "ask.requested") continue
		const eventId = optionalStringField(data, "eventId")
		if (eventId === undefined || terminalIds.has(eventId)) continue
		if (optionalStringField(data, "sessionId") !== sessionId) continue
		const turnKey = optionalStringField(data, "turnId") ?? askTurnId(eventId)
		if (turnKey === undefined || turnKey === "") continue
		const turnEnd = turnEnds.get(turnKey)
		if (turnEnd === undefined) continue
		const notice = deriveAskOutcomeNotice({
			eventId,
			sessionId,
			anchorSeq: turnEnd.seq,
			orphan: true,
			askKind: optionalStringField(data, "askKind"),
			childSessionId: optionalStringField(data, "childSessionId"),
		})
		if (notice !== undefined) {
			const childSessionId = optionalStringField(data, "childSessionId")
			out.push({
				id: notice.id,
				text: notice.text,
				anchorSeq: notice.anchorSeq,
				sessionId,
				...(childSessionId !== undefined ? { childSessionId } : {}),
			})
		}
	}

	return out
}

function askOutcomeEvent(view: AskOutcomeNoticeView): SeamSessionEvent {
	return {
		type: "message.updated",
		details: {
			id: view.id,
			role: "notice",
			text: view.text,
			sessionID: view.sessionId,
			...(view.childSessionId !== undefined ? { childSessionId: view.childSessionId } : {}),
		},
	}
}

export function bridgeReplayRowsToSeamTranscript(
	rows: readonly BridgeReplayRow[],
	skip = 0,
	sessionId?: string,
): SeamTranscriptRow[] {
	const entries: RemoteJournalEntry[] = rows.map((row) => ({
		type: row.type,
		seq: row.seq,
		time: typeof row.time === "number" && Number.isFinite(row.time) ? row.time : 0,
		data: asRecord(row.payload),
	}))
	const hasOrchestrator = rows.some((row) => row.type.startsWith("plugin:dsh-orchestrator/"))
	const filtered = hasOrchestrator ? filterOrchestratorReplayEntries(entries, skip) : undefined
	const durable =
		filtered !== undefined
			? journalToTranscriptRowsWithSeq(filtered.sliced, 0)
			: journalToTranscriptRows(entries, skip)
	const stored: SeamTranscriptRow[] = durable.map((row) => {
		const seqProp = "seq" in row && typeof row.seq === "number" ? { seq: row.seq } : {}
		if (row.kind === "ask") {
			return { kind: "ask", text: "", final: true, entries: row.entries, ...seqProp }
		}
		if (row.kind === "tool") {
			return {
				kind: "tool",
				text: row.name,
				final: true,
				args: row.args,
				output: row.brief,
				ok: row.ok,
				...seqProp,
			}
		}
		if (row.kind === "injected") {
			return {
				kind: "injected",
				source: row.source,
				...(row.name !== undefined ? { name: row.name } : {}),
				text: row.text,
				final: true,
				...seqProp,
			}
		}
		return { kind: row.kind, text: row.text, final: true, ...seqProp }
	})
	if (sessionId === undefined || sessionId === "" || sessionId === "unknown") return stored

	const notices = deriveAskOutcomeNoticeViews(rows, sessionId)
	if (notices.length === 0) return stored

	const noticeEntries = filtered !== undefined ? filtered.full : entries
	const prefixCounts = new Map<number, number>()
	const byInsert = new Map<number, AskOutcomeNoticeView[]>()
	for (const notice of notices) {
		let count = prefixCounts.get(notice.anchorSeq)
		if (count === undefined) {
			count = journalToTranscriptRows(
				noticeEntries.filter((e) => e.seq <= notice.anchorSeq),
				0,
			).length
			prefixCounts.set(notice.anchorSeq, count)
		}
		const insertAt = Math.max(0, Math.min(stored.length, count - skip))
		const bucket = byInsert.get(insertAt)
		if (bucket === undefined) byInsert.set(insertAt, [notice])
		else bucket.push(notice)
	}
	const merged: SeamTranscriptRow[] = []
	for (let i = 0; i <= stored.length; i++) {
		for (const notice of byInsert.get(i) ?? []) {
			merged.push({
				kind: "notice",
				id: notice.id,
				text: notice.text,
				final: true,
				...(hasOrchestrator ? { seq: notice.anchorSeq } : {}),
			})
		}
		if (i < stored.length) merged.push(stored[i]!)
	}
	return merged
}

export function seamReplayEventKey(event: SeamSessionEvent): string {
	const details = asRecord(event.details)
	return `${event.type}:${String(details.id ?? details.messageID ?? "")}:${String(asRecord(details.part).id ?? "")}`
}

export function bridgeReplayRowsToSeamEvents(
	rows: readonly BridgeReplayRow[],
	sessionId: string,
): SeamSessionEvent[] {
	const events: SeamSessionEvent[] = []
	const seen = new Set<string>()
	const push = (event: SeamSessionEvent): void => {
		const key = seamReplayEventKey(event)
		if (seen.has(key)) return
		seen.add(key)
		events.push(event)
	}
	const noticeViews = [...deriveAskOutcomeNoticeViews(rows, sessionId)].sort(
		(a, b) => a.anchorSeq - b.anchorSeq,
	)
	let nextNotice = 0
	const flushNoticesThrough = (seq: number): void => {
		while (nextNotice < noticeViews.length && noticeViews[nextNotice]!.anchorSeq <= seq) {
			push(askOutcomeEvent(noticeViews[nextNotice]!))
			nextNotice++
		}
	}
	const toolCalls = new Map<string, { seq: number; name: string; args: string }>()
	for (const row of rows) {
		const entry: RemoteJournalEntry = {
			type: row.type,
			seq: row.seq,
			time: typeof row.time === "number" && Number.isFinite(row.time) ? row.time : 0,
			data: asRecord(row.payload),
		}
		for (const event of projectJournalRecord(entry, sessionId)) push(event)
		const data = entry.data
		if (row.type === "tool/call") {
			const callId = data.callId === undefined ? "" : String(data.callId)
			if (callId) {
				toolCalls.set(callId, {
					seq: row.seq,
					name: typeof data.name === "string" ? data.name : "tool",
					args: typeof data.arguments === "string" ? data.arguments : "",
				})
			}
		} else if (row.type === "tool/result") {
			const message = asRecord(data.message)
			const callId =
				data.callId !== undefined
					? String(data.callId)
					: message.toolCallId !== undefined
						? String(message.toolCallId)
						: ""
			const call = callId ? toolCalls.get(callId) : undefined
			if (call !== undefined) {
				toolCalls.delete(callId)
				const messageID = `journal-${call.seq}`
				const ok = data.isError !== true && message.isError !== true
				push({
					type: "message.part.updated",
					details: {
						messageID,
						sessionID: sessionId,
						part: {
							type: "tool",
							id: callId,
							name: call.name,
							input: call.args,
							status: ok ? "done" : "failed",
							output: JSON.stringify(data.output ?? data).slice(0, 300),
						},
					},
				})
			}
		}
		flushNoticesThrough(row.seq)
	}
	flushNoticesThrough(Number.POSITIVE_INFINITY)
	return events
}
