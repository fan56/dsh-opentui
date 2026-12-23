import { asRecord } from "../record.ts"
import { optionalStringField } from "./ask-payload.ts"

/** One `journal.replay` row (the bridge's read-only durable row shape). */
export interface BridgeReplayRow {
	seq: number
	type: string
	time?: number
	payload: unknown
}

/** One complete model route (the wire's `ModelSelection` shape). */
export interface ModelRouteSelection {
	providerID: string
	modelID: string
	reasoningEffort?: string
}

/** Mutable per-session fold state. */
export interface ModelRouteFold {
	pending?: ModelRouteSelection
	lastUsed?: ModelRouteSelection
}

/** Session cache adding sessionId, full-read completeness, and seq watermark. */
export type ModelRouteCache = ModelRouteFold & {
	sessionId: string
	complete: boolean
	lastSeq: number
	livePending?: { route: ModelRouteSelection; seq?: number }
}

/** The only journal row types that can change a live model route. */
export const ROUTE_ROW_TYPES = new Set(["model/selection", "request/header", "request/context"])

export function routeFromSelection(value: unknown): ModelRouteSelection | undefined {
	const row = asRecord(value)
	const providerID =
		typeof row.providerID === "string"
			? row.providerID
			: typeof row.provider === "string"
				? row.provider
				: ""
	const modelID =
		typeof row.modelID === "string"
			? row.modelID
			: typeof row.model === "string"
				? row.model
				: ""
	if (!providerID || !modelID) return undefined
	const reasoningEffort =
		typeof row.reasoningEffort === "string" && row.reasoningEffort !== ""
			? row.reasoningEffort
			: undefined
	return { providerID, modelID, ...(reasoningEffort !== undefined ? { reasoningEffort } : {}) }
}

export function routeFromSelectionEvent(payload: unknown): ModelRouteSelection | undefined {
	const data = asRecord(payload)
	const nested = asRecord(data.data)
	return (
		routeFromSelection(data.selection) ??
		routeFromSelection(data) ??
		routeFromSelection(nested.selection) ??
		routeFromSelection(nested)
	)
}

function routeFromHeader(payload: unknown): ModelRouteSelection | undefined {
	const data = asRecord(payload)
	const header = asRecord(data.header)
	const nested = asRecord(data.data)
	const nestedHeader = asRecord(nested.header)
	for (const candidate of [header.config, nestedHeader.config, data.config, header, nestedHeader]) {
		const route = routeFromSelection(candidate)
		if (route !== undefined) return route
	}
	return undefined
}

function routeFromContext(payload: unknown): ModelRouteSelection | undefined {
	const data = asRecord(payload)
	const providerID = optionalStringField(data, "provider")
	const modelID = optionalStringField(data, "model")
	if (providerID === undefined || modelID === undefined) return undefined
	return { providerID, modelID }
}

function applyUsedRoute(fold: ModelRouteFold, used: ModelRouteSelection): void {
	if (used.reasoningEffort === undefined) {
		const matches = (route: ModelRouteSelection | undefined) =>
			route !== undefined &&
			route.providerID === used.providerID &&
			route.modelID === used.modelID &&
			route.reasoningEffort !== undefined
		const known = matches(fold.pending)
			? fold.pending
			: matches(fold.lastUsed)
				? fold.lastUsed
				: undefined
		if (known !== undefined) used = { ...used, reasoningEffort: known.reasoningEffort }
	}
	fold.lastUsed = used
	if (
		fold.pending !== undefined &&
		fold.pending.providerID === used.providerID &&
		fold.pending.modelID === used.modelID
	) {
		fold.pending = undefined
	}
}

/** Fold replay rows into a session's live route. */
export function foldBridgeModelRoute(fold: ModelRouteFold, rows: readonly BridgeReplayRow[]): void {
	for (const row of rows) {
		if (row.type === "model/selection") {
			const staged = routeFromSelectionEvent(row.payload)
			if (staged !== undefined) fold.pending = staged
		} else if (row.type === "request/header") {
			const used = routeFromHeader(row.payload)
			if (used !== undefined) applyUsedRoute(fold, used)
		} else if (row.type === "request/context") {
			const used = routeFromContext(row.payload)
			if (used !== undefined) applyUsedRoute(fold, used)
		}
	}
}

/** Fold ONLY rows newer than the cache's seq watermark, then advance it. */
export function foldModelRouteCache(cache: ModelRouteCache, rows: readonly BridgeReplayRow[]): void {
	if (rows.length === 0) return
	const bySeq = new Map<number, BridgeReplayRow>()
	let maxSeq = cache.lastSeq
	for (const row of rows) {
		if (!Number.isFinite(row.seq) || row.seq <= cache.lastSeq) continue
		bySeq.set(row.seq, row)
		if (row.seq > maxSeq) maxSeq = row.seq
	}
	if (bySeq.size === 0) return
	const fresh = [...bySeq.values()].sort((a, b) => a.seq - b.seq)
	foldBridgeModelRoute(cache, fresh)
	cache.lastSeq = maxSeq
}

/** Reconcile a live selection against journal rows drained so far. */
export function reconcileLivePending(cache: ModelRouteCache, completingInitialFold: boolean): void {
	const live = cache.livePending
	if (live === undefined) return
	if (live.seq !== undefined) {
		if (cache.lastSeq >= live.seq) {
			cache.livePending = undefined
		} else {
			cache.pending = live.route
		}
		return
	}
	if (completingInitialFold) {
		cache.pending = live.route
		cache.livePending = undefined
	}
}

/** The route in force: a staged selection wins until a request consumes it. */
export function liveModelRoute(fold: ModelRouteFold): ModelRouteSelection | undefined {
	return fold.pending ?? fold.lastUsed
}
