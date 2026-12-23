import type {
	SeamApprovalVerdict,
	SeamAskPick,
	SeamAskQuestion,
} from "../../../../tui-base/src/seams/session"
import { asRecord } from "../record.ts"

/** One `ask.request` payload, structurally mirrored from ADR-0011 §3.2. Kept
 *  local to the shell client so this file never imports the bridge package at
 *  runtime. */
export interface BridgeAskRequestPayload {
	eventId: string
	sessionId: string
	kind: "approval" | "questions"
	toolName?: string
	callId?: string
	reason?: string
	questions?: SeamAskQuestion[]
	deadlineAt?: number
	detachGraceMs?: number
	escalation?: boolean
	/** F1-A3: present only on a subagent ask — the requesting child session id. */
	childSessionId?: string
	/** F1-A3: present only on a subagent ask — the parent session whose ask
	 *  channel carries it (equals `sessionId`). */
	parentSessionId?: string
}

/** Derive the turn id from the ADR-0011 association key `${turnId}:ask-${seq}`. */
export function askTurnId(eventId: string): string {
	const i = eventId.lastIndexOf(":ask-")
	return i === -1 ? "" : eventId.slice(0, i)
}

export function optionalStringField(row: Record<string, unknown>, key: string): string | undefined {
	const value = row[key]
	return typeof value === "string" && value !== "" ? value : undefined
}

/** Parse an `ask.request` payload. Returns undefined for malformed frames. */
export function parseAskRequest(value: unknown): BridgeAskRequestPayload | undefined {
	const row = asRecord(value)
	const eventId = optionalStringField(row, "eventId")
	const sessionId = optionalStringField(row, "sessionId")
	const kind = row.kind
	if (eventId === undefined || sessionId === undefined || (kind !== "approval" && kind !== "questions")) {
		return undefined
	}
	const out: BridgeAskRequestPayload = { eventId, sessionId, kind }
	for (const key of ["toolName", "callId", "reason", "childSessionId", "parentSessionId"] as const) {
		const v = optionalStringField(row, key)
		if (v !== undefined) out[key] = v
	}
	for (const key of ["deadlineAt", "detachGraceMs"] as const) {
		const v = row[key]
		if (typeof v === "number" && Number.isFinite(v)) out[key] = v
	}
	if (row.escalation === true) out.escalation = true
	if (Array.isArray(row.questions)) {
		const questions: SeamAskQuestion[] = []
		for (const raw of row.questions) {
			const q = asRecord(raw)
			const id = optionalStringField(q, "id")
			const prompt = optionalStringField(q, "prompt")
			if (id === undefined || prompt === undefined || !Array.isArray(q.options)) continue
			const options: SeamAskQuestion["options"] = []
			for (const rawOpt of q.options) {
				const opt = asRecord(rawOpt)
				const label = optionalStringField(opt, "label")
				if (label === undefined) continue
				const description = optionalStringField(opt, "description")
				options.push({ label, ...(description !== undefined ? { description } : {}) })
			}
			if (options.length === 0) continue
			const question: SeamAskQuestion = { id, prompt, options }
			for (const key of ["header", "description", "detail"] as const) {
				const v = optionalStringField(q, key)
				if (v !== undefined) question[key] = v
			}
			if (q.multiSelect === true) question.multiSelect = true
			questions.push(question)
		}
		if (questions.length > 0) out.questions = questions
	}
	return out
}

/** `SeamApprovalVerdict` plus the two escalated behaviors the wire exposes. */
export type BridgeApproveVerdict = SeamApprovalVerdict | "always" | "session"

/** Args passed to `onApprove(name, args)`. */
export function approvalArgs(request: BridgeAskRequestPayload): Record<string, unknown> {
	return {
		...(request.callId !== undefined ? { callId: request.callId } : {}),
		...(request.reason !== undefined ? { reason: request.reason } : {}),
		...(request.parentSessionId !== undefined ? { eventId: request.eventId } : {}),
	}
}

/** Synthesized allow/deny question for approval asks on default-surface fallback. */
export function approvalQuestion(request: BridgeAskRequestPayload): SeamAskQuestion {
	const toolName = request.toolName ?? "tool"
	return {
		id: request.eventId,
		prompt: request.reason ?? `Allow ${toolName}?`,
		options: [{ label: "allow" }, { label: "deny" }],
		header: "Approval",
		...(request.callId !== undefined ? { detail: `callId: ${request.callId}` } : {}),
	}
}

export function approvalVerdictFromPicks(request: BridgeAskRequestPayload, picks: SeamAskPick[]): BridgeApproveVerdict {
	const pick = picks.find((p) => p.questionId === request.eventId)
	const choice = pick?.custom ?? pick?.selections?.[0] ?? pick?.selected ?? ""
	return /^(allow|allowed-once|yes|approve)$/i.test(choice) ? "allowed-once" : "rejected"
}

/** Map SeamAskPick[] → the wire `{id, selected[], custom?}` answers shape. */
export function answersFor(
	request: BridgeAskRequestPayload,
	picks: SeamAskPick[],
): { id: string; selected: string[]; custom?: string }[] {
	const questions = request.questions ?? []
	if (questions.length === 0) {
		return picks.map((pick) => ({
			id: pick.questionId,
			selected: pick.selections?.length ? [...pick.selections] : [pick.selected],
			...(pick.custom !== undefined && pick.custom !== "" ? { custom: pick.custom } : {}),
		}))
	}
	return questions.map((q) => {
		const pick = picks.find((p) => p.questionId === q.id)
		if (pick?.custom !== undefined && pick.custom !== "") return { id: q.id, selected: [], custom: pick.custom }
		if (pick === undefined || (pick.selected === "" && (pick.custom ?? "") === "")) {
			return { id: q.id, selected: [], custom: "declined" }
		}
		return {
			id: q.id,
			selected: pick.selections?.length ? [...pick.selections] : [pick.selected],
		}
	})
}

/** Fail-closed response for a provider-less ask: `verdict:"unavailable"`. */
export function unavailableResponse(request: BridgeAskRequestPayload): Record<string, unknown> {
	return request.kind === "questions"
		? { eventId: request.eventId, kind: "questions", verdict: "unavailable", answers: answersFor(request, []) }
		: { eventId: request.eventId, kind: "approval", verdict: "unavailable" }
}
