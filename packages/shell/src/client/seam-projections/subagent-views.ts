import type { SeamSubagentView } from "../../../../tui-base/src/seams/session"
import { asRecord } from "../record.ts"
import type { BridgeReplayRow } from "./model-route.ts"
import { bridgeReplayRowsToSeamTranscript } from "./replay-transcript.ts"

export const BRIDGE_AGENT_START = "tool-workflow/agent-start"
export const BRIDGE_AGENT_END = "tool-workflow/agent-end"
export const BRIDGE_SUBAGENT_CATALOG = "subagent/catalog"
export const BRIDGE_SUBAGENT_SETTLED = "subagent-settled"
export const BRIDGE_CATALOG_RUN_PREFIX = "catalog:"

/** External rows without a settle frame become unknown fifteen minutes after
 * live discovery (or durable `createdAt` on replay). */
export const EXTERNAL_UNKNOWN_MS = 15 * 60 * 1000
export const EXTERNAL_SETTLED_CAP = 20

export function bridgeAgentRunKey(runId: string, seq: number): string {
	return `${runId}:${seq}`
}

function bridgeSettledStatus(outcome: unknown): SeamSubagentView["status"] {
	if (outcome === "failed" || outcome === "cancelled") return outcome
	if (outcome === "aborted") return "interrupted"
	return "completed"
}

/** Frozen ACP/agy terminal mapping. */
export function bridgeExternalSettledStatus(stopReason: unknown): SeamSubagentView["status"] {
	if (stopReason === "completed") return "completed"
	if (stopReason === "aborted") return "interrupted"
	if (stopReason === "error" || stopReason === "max-tokens" || stopReason === "refusal") return "failed"
	return "unknown"
}

export function bridgeSettleChild(
	existing: SeamSubagentView,
	outcome: unknown,
	startedAt: number,
	now: number,
): SeamSubagentView {
	return {
		id: existing.id,
		label: existing.label,
		...(existing.name !== undefined ? { name: existing.name } : {}),
		...(existing.model !== undefined ? { model: existing.model } : {}),
		status: bridgeSettledStatus(outcome),
		rounds: existing.rounds,
		elapsedSec: Number(((now - startedAt) / 1000).toFixed(1)),
		endedAt: now,
		...(existing.injectedRound !== undefined ? { injectedRound: existing.injectedRound } : {}),
		...(existing.hardStopRound !== undefined ? { hardStopRound: existing.hardStopRound } : {}),
		...(existing.spinStopRound !== undefined ? { spinStopRound: existing.spinStopRound } : {}),
		...(existing.lastLine !== undefined ? { lastLine: existing.lastLine } : {}),
	}
}

export function bridgeFoldAgentRecord(
	children: Map<string, SeamSubagentView>,
	runSeq: Map<string, string>,
	liveStarts: Set<string>,
	type: string,
	data: Record<string, unknown>,
	now: number,
	live: boolean,
): boolean {
	const name = typeof data.name === "string" && data.name !== "" ? data.name : undefined
	if (type === "user/message") {
		const source = asRecord(data.source)
		if (source.kind !== BRIDGE_SUBAGENT_SETTLED) return false
		const childId = typeof source.senderSessionId === "string" ? source.senderSessionId : ""
		if (!childId) return false
		const existing = children.get(childId)
		if (!existing || existing.status !== "running") return false
		children.set(childId, bridgeSettleChild(existing, source.stopReason, existing.startedAt ?? now, now))
		return true
	}

	if (type === BRIDGE_SUBAGENT_CATALOG) {
		if (data.mode === "external") return false
		const childId = typeof data.childId === "string" ? data.childId : ""
		if (!childId) return false
		const label =
			typeof data.label === "string" && data.label
				? data.label
				: typeof data.name === "string"
					? data.name
					: ""
		const childCreatedAt =
			typeof data.childCreatedAt === "number" && Number.isFinite(data.childCreatedAt)
				? data.childCreatedAt
				: undefined
		const existing = children.get(childId)
		if (existing !== undefined && existing.status !== "running") {
			runSeq.set(bridgeAgentRunKey(`${BRIDGE_CATALOG_RUN_PREFIX}${childId}`, 0), childId)
			const revivedName = name ?? existing.name
			children.set(childId, {
				id: existing.id,
				label: label || existing.label,
				...(revivedName !== undefined ? { name: revivedName } : {}),
				status: "running",
				rounds: 0,
				startedAt: childCreatedAt ?? now,
				...(existing.model !== undefined ? { model: existing.model } : {}),
			})
			if (live) liveStarts.add(childId)
			return true
		}
		return bridgeFoldAgentRecord(
			children,
			runSeq,
			liveStarts,
			BRIDGE_AGENT_START,
			{
				childId,
				label,
				runId: `${BRIDGE_CATALOG_RUN_PREFIX}${childId}`,
				seq: 0,
				...(name !== undefined ? { name } : {}),
				...(childCreatedAt !== undefined ? { childCreatedAt } : {}),
				viaCatalog: true,
			},
			now,
			live,
		)
	}
	if (type === BRIDGE_AGENT_START) {
		const childId = typeof data.childId === "string" ? data.childId : ""
		if (!childId) return false
		const runId = data.runId === undefined ? "" : String(data.runId)
		if (data.viaCatalog !== true && runId.startsWith(BRIDGE_CATALOG_RUN_PREFIX)) return false
		const seq = typeof data.seq === "number" ? data.seq : -1
		runSeq.set(bridgeAgentRunKey(runId, seq), childId)
		const childCreatedAt =
			typeof data.childCreatedAt === "number" && Number.isFinite(data.childCreatedAt)
				? data.childCreatedAt
				: undefined
		const existing = children.get(childId)
		if (existing !== undefined) {
			const newLabel = typeof data.label === "string" ? data.label : ""
			const labelChanged = newLabel !== "" && newLabel !== existing.label
			const nameChanged = name !== undefined && name !== existing.name
			const upgradeStart = live && existing.status === "running" && !liveStarts.has(childId)
			if (!labelChanged && !nameChanged && !upgradeStart) return false
			children.set(childId, {
				...existing,
				...(labelChanged ? { label: newLabel } : {}),
				...(nameChanged ? { name } : {}),
				...(upgradeStart ? { startedAt: childCreatedAt ?? now } : {}),
			})
			if (upgradeStart) liveStarts.add(childId)
			return true
		}
		const label =
			typeof data.label === "string" && data.label ? data.label : `subagent ${childId.slice(0, 8)}`
		children.set(childId, {
			id: childId,
			label,
			status: "running",
			rounds: 0,
			startedAt: childCreatedAt ?? now,
			...(name !== undefined ? { name } : {}),
		})
		if (live) liveStarts.add(childId)
		return true
	}
	if (type === BRIDGE_AGENT_END) {
		const runId = data.runId === undefined ? "" : String(data.runId)
		const seq = typeof data.seq === "number" ? data.seq : -1
		const key = bridgeAgentRunKey(runId, seq)
		const childId = runSeq.get(key)
		if (!childId) return false
		const existing = children.get(childId)
		if (!existing || existing.status !== "running") return false
		children.set(childId, bridgeSettleChild(existing, data.outcome, existing.startedAt ?? now, now))
		runSeq.delete(key)
		return true
	}
	return false
}

export function bridgeReplayRowsToSubagentViews(
	rows: readonly BridgeReplayRow[],
	now: number = Date.now(),
): SeamSubagentView[] {
	const children = new Map<string, SeamSubagentView>()
	const runSeq = new Map<string, string>()
	const liveStarts = new Set<string>()
	for (const row of rows) {
		bridgeFoldAgentRecord(children, runSeq, liveStarts, row.type, asRecord(row.payload), now, false)
	}
	return [...children.values()]
}

export function bridgeSweepSettledChildIds(
	rows: readonly unknown[],
	parentId: string | undefined,
	locallyRunning: ReadonlySet<string>,
): string[] {
	if (parentId === undefined || parentId === "") return []
	const settled: string[] = []
	for (const raw of rows) {
		const row = asRecord(raw)
		if (row.origin !== "subagent") continue
		if (row.parentSessionId !== parentId) continue
		const id = row.sessionId
		if (typeof id !== "string" || id === "") continue
		if (row.running !== false) continue
		if (!locallyRunning.has(id) || settled.includes(id)) continue
		settled.push(id)
	}
	return settled
}

export interface BridgeChildJournalMeta {
	rounds: number
	lastLine?: string
	model?: string
}

function bridgeBlocksText(content: unknown): string {
	if (typeof content === "string") return content.trim()
	if (!Array.isArray(content)) return ""
	let text = ""
	for (const block of content) {
		const typed = block as { type?: unknown; text?: unknown } | null
		if (typed?.type === "text" && typeof typed.text === "string") {
			text += (text === "" ? "" : "\n") + typed.text
		}
	}
	return text.trim()
}

function bridgeLastContentLine(text: string | undefined): string | undefined {
	if (text === undefined) return undefined
	const lines = text.replace(/\r\n?/g, "\n").split("\n")
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!.trim()
		if (line !== "") return line.replace(/\s+/gu, " ").slice(0, 240)
	}
	return undefined
}

export function bridgeChildJournalMeta(rows: readonly BridgeReplayRow[]): BridgeChildJournalMeta {
	let rounds = 0
	let lastLine: string | undefined
	let contextModel: string | undefined
	let descriptorModel: string | undefined
	for (const row of rows) {
		const data = asRecord(row.payload)
		if (row.type === "assistant/message") {
			rounds += 1
			const message = asRecord(data.message)
			const tail = bridgeLastContentLine(bridgeBlocksText(message.content ?? data.content))
			if (tail !== undefined) lastLine = tail
		} else if (row.type === "tool/result") {
			if (data.isError !== true) {
				const message = asRecord(data.message)
				const tail = bridgeLastContentLine(bridgeBlocksText(message.content ?? data.content))
				if (tail !== undefined) lastLine = tail
			}
		} else if (row.type === "request/context") {
			if (contextModel === undefined && typeof data.model === "string" && data.model !== "") {
				contextModel = data.model
			}
		} else if (row.type === "subagent/descriptor") {
			if (descriptorModel === undefined && typeof data.agentModel === "string" && data.agentModel !== "") {
				descriptorModel = data.agentModel
			}
		}
	}
	const model = contextModel ?? descriptorModel
	return {
		rounds,
		...(lastLine !== undefined ? { lastLine } : {}),
		...(model !== undefined ? { model } : {}),
	}
}

export function bridgeReplayRowsToChildLog(rows: readonly BridgeReplayRow[]): string[] {
	return bridgeReplayRowsToSeamTranscript(rows)
		.filter((row) => row.kind !== "notice")
		.map((row) => {
			if (row.kind === "tool") {
				return row.output ? `▶ ${row.text}\n⎿ ${row.output}` : `▶ ${row.text}`
			}
			if (row.kind === "ask") return "[ask]"
			return row.text
		})
		.filter((line) => line !== "")
}

export const CHILD_TRANSCRIPT_MAX_LINES = 500
export const CHILD_TRANSCRIPT_MAX_BYTES = 64 * 1024

const childTextEncoder = new TextEncoder()
const childStrictTextDecoder = new TextDecoder("utf-8", { fatal: true })

function childTranscriptBytes(line: string): number {
	return childTextEncoder.encode(line).length
}

const CHILD_TRANSCRIPT_LINE_BUDGET = CHILD_TRANSCRIPT_MAX_BYTES - 1
const CHILD_TRANSCRIPT_TRUNCATION_MARKER = "…"
const CHILD_TRANSCRIPT_TRUNCATION_MARKER_BYTES = childTextEncoder.encode(
	CHILD_TRANSCRIPT_TRUNCATION_MARKER,
).length

function childTranscriptTruncate(line: string): string {
	const bytes = childTextEncoder.encode(line)
	if (bytes.length <= CHILD_TRANSCRIPT_LINE_BUDGET) return line
	const cutBudget = CHILD_TRANSCRIPT_LINE_BUDGET - CHILD_TRANSCRIPT_TRUNCATION_MARKER_BYTES
	for (let end = cutBudget; end > 0; end -= 1) {
		try {
			return childStrictTextDecoder.decode(bytes.slice(0, end)) + CHILD_TRANSCRIPT_TRUNCATION_MARKER
		} catch {
			// partial multibyte glyph at the cut — try one byte earlier
		}
	}
	return CHILD_TRANSCRIPT_TRUNCATION_MARKER
}

export function capChildLog(lines: readonly string[]): string[] {
	const out = lines.map((line) => childTranscriptTruncate(line))
	let bytes = out.reduce((total, line) => total + childTranscriptBytes(line) + 1, 0)
	while (
		out.length > CHILD_TRANSCRIPT_MAX_LINES ||
		(out.length > 0 && bytes > CHILD_TRANSCRIPT_MAX_BYTES)
	) {
		const dropped = out.shift()!
		bytes -= childTranscriptBytes(dropped) + 1
	}
	return out
}

export function childTranscriptRowToLine(row: unknown): string {
	const r = asRecord(row)
	if (r.kind !== "assistant" && r.kind !== "tool") return ""
	const text = typeof r.text === "string" ? r.text : ""
	const output = typeof r.output === "string" ? r.output : ""
	if (r.kind === "tool") return output !== "" ? `▶ ${text}\n⎿ ${output}` : `▶ ${text}`
	return text
}

export function splitChildLogLines(lines: readonly string[]): string[] {
	const out: string[] = []
	for (const line of lines) {
		for (const part of line.split("\n")) {
			if (part !== "") out.push(part)
		}
	}
	return out
}

export function bridgeChildStopReason(rows: readonly BridgeReplayRow[]): string | undefined {
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		const row = rows[i]
		if (row.type !== "user/message") continue
		const source = asRecord(asRecord(row.payload).source)
		if (source.kind !== BRIDGE_SUBAGENT_SETTLED) continue
		const reason = source.stopReason
		if (typeof reason === "string" && reason !== "") return reason
	}
	for (let i = rows.length - 1; i >= 0; i -= 1) {
		const row = rows[i]
		if (row.type !== "turn/end") continue
		const reason = asRecord(asRecord(row.payload).reason)
		const kind = reason.kind
		if (typeof kind === "string" && kind !== "") return kind
	}
	return undefined
}

export function bridgeChildJournalKey(view: SeamSubagentView): string {
	return `${view.id}@${view.startedAt ?? ""}`
}

export interface BridgeSettleSnapshot {
	status: SeamSubagentView["status"]
	elapsedSec: number
	endedAt: number
}

export function bridgeRestoreSettled(
	view: SeamSubagentView,
	snap: BridgeSettleSnapshot,
): SeamSubagentView {
	const { startedAt: _startedAt, ...rest } = view
	return { ...rest, status: snap.status, elapsedSec: snap.elapsedSec, endedAt: snap.endedAt }
}
