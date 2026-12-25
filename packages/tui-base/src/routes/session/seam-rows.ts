/**
 * Seam-driven transcript row projection (batch 3). The rebuilt replacement
 * for the `useData`/`useClient` halves of `rows.ts`: same shape — a Solid
 * store of transcript rows keyed by a stable `key` and reconciled by that
 * key — fed by `SessionSeam` instead of the vendored data/client contexts.
 *
 * Event contract (structural slice of the opencode server events the
 * vendored view consumed via context/event.ts; the shell adapter projects
 * its follow stream onto these):
 *
 *   message.updated     { id, role: "user", text }            → user row upsert
 *   message.part.updated { messageID, part }                  → assistant /
 *   reasoning / tool row upsert, part-shaped:
 *     { type: "text"|"reasoning", text }                      → markdown row
 *     { type: "tool", id, name, status?, output? }            → tool row
 *   session.error        { message }                          → assistant error row
 *
 * `details.sessionID`, when present, must match the active session or the
 * event is dropped (the vendored code filtered on `event.data.sessionID`).
 * Live turn rows (`send()` → `seam.turn` callbacks) reuse the same keys
 * with a `live` scope, so the viewport's `<For>` keeps one reconciliation
 * story across stored history and streaming.
 *
 * SETTLE SUPERSEDE (batch V4): a streamed turn paints `user:local-N` /
 * `reasoning:live-N` / `assistant:live-N` rows whose assistant text is the
 * RAW stream — which can differ from the durable body. Verified live
 * (fv-07 follow-up): a model can stream a first rendition, leaked
 * self-talk, then a rewritten list — all into ONE turn (one live row,
 * one turn/end bracket). The durable journal body is the CLEAN single
 * rendition. The vendored view finalizes against the server's message
 * state, so scrolled history shows the durable text; keeping the raw
 * stream instead is the fv-07 defect (scrolled `42. hail - let me
 * write: Hailstorms…` vs settled `42. Hailstorms occasionally pelt…`).
 * Two mechanisms, one law — after a turn settles the store holds the
 * DURABLE body, once:
 *
 *   1. CONVERGE (healthy path): on settle, `send()` pulls
 *      `storedTranscript` and patches the live assistant row's text to
 *      the durable body in place (same key — no remount), and drops the
 *      streamed reasoning row — the stored transcript carries neither a
 *      reasoning kind nor the streamed wording, so the settled view
 *      equals the reload view. Error turns keep their `error: …` row (a
 *      failed turn persists no body).
 *   2. JOURNAL SETTLE (replay path): post-turn wire events — gap replay
 *      after a mid-turn stream death, reattach, resume — arrive under
 *      real message-id keys; a plain upsert would APPEND a second body.
 *      So a wire-journal assistant text event landing while no send() is
 *      in flight supersedes the oldest streamed group atomically (one
 *      `produce`): the live rows are removed and the settled row takes
 *      the streamed body's position. Wire provenance is the presence of
 *      `details.sessionID`: both adapters stamp every projected journal
 *      event with it (the session filter reads it), while page-injected
 *      feedback (the slash hosts' `say`) does not — command feedback must
 *      never rewrite a settled turn.
 */
import { createSignal, onCleanup, type Accessor } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import type {
	SeamApprovalVerdict,
	SeamAskEntry,
	SeamSessionEvent,
	SeamSubagentView,
	SeamTranscriptRow,
	SeamTurnCallbacks,
	SessionSeam,
} from "../../seams/session"
import { dockRemovalMs } from "./dock-visibility"
import { motionDecorationsEnabled } from "../../skin/motion"
import { sessionLockedErrorText } from "../../util/error"
import {
	OrchestratorStateFold,
	cloneFinalCardEntry,
	clonePhaseCardEntry,
	type FinalCardEntry,
	type OrchestratorCardEntry,
	type OrchestratorSessionEvent,
	type OrchestratorState,
	type PhaseCardEntry,
} from "./orchestrator-state"

/** One projected transcript row (the rebuilt `SessionRow` slice). */
export type SeamRow =
	| {
			key: string
			kind: "user"
			text: string
			final: true
			/** A7 scenario 3: optimistic submit not yet ACKed by the bridge.
			 *  Cleared on `bridge.input.acked`; a replayed journal prompt always
			 *  replaces it (content dedup, since the wire carries no inputId). */
			unconfirmed?: boolean
			/** A7: null marks a client-inferred row (never from the journal). */
			seq?: number | null
	  }
	| { key: string; kind: "assistant"; text: string; final: boolean }
	| {
			/** R6: slash-command output (the host's `say()` feedback, projected
			 * under messageID "cmd"). Plain text, painted by transcript.tsx as a
			 * non-markdown info-colored line — never a streamed delta. */
			key: string
			kind: "system"
			text: string
			final: true
	  }
	| {
			/** A7 scenario 2: a LOCAL "interrupted by disconnection" marker for
			 *  a turn the journal stayed silent about. `seq:null` makes its
			 *  provenance unmistakable — it is NOT a journal event. */
			key: string
			kind: "interrupted"
			text: string
			final: true
			seq: null
			turnId: string
	  }
	| {
			key: string
			kind: "reasoning"
			text: string
			final: boolean
			/** Batch V2a think panel phase machine (tui-pi ThinkPanel semantics,
			 * transcript-row shape): `streaming` = the live bordered panel (first
			 * reasoning delta opened it; spinner + tail refresh per tick);
			 * `elapsedSec` present without `streaming` = collapsed to the
			 * one-line `💭 thought · Xs · <first line>` summary. Neither set =
			 * a replayed/durable reasoning row — renders as the plain pre-V2a
			 * gray block, no fabricated chrome. */
			streaming?: boolean
			startedAt?: number
			elapsedSec?: number
	  }
	| {
			key: string
			kind: "tool"
			name: string
			args: string
			status: "running" | "done" | "failed"
			output?: string
			/** Batch V1 (gap 2): live rows stamp the start; settle freezes the
			 * elapsed seconds (tui-pi ToolPanel semantics). Stored rows carry
			 * neither — no fabricated elapsed on replayed history. */
			startedAt?: number
			elapsedSec?: number
			/** Batch D5 (widget fade): a settled live tool row hides from the
			 * widgets dock after its 2s linger (2026-11-10 directive; the view
			 * owns the 300ms sweep). The row STAYS in the store (the
			 * todos panel still reads the latest todowrite brief off it). */
			faded?: boolean
	  }
		| {
				/** Batch V2b (tui-pi subagent tree, transcript-row shape): ONE live
				 * row rendering the child roster as a `├─/└─` tree — label
				 * (agent/model), live status (braille spinner → ✔/✘/⊘) and the
				 * duration (ticking off `startedAt` while running, frozen
				 * `elapsedSec` on settle). Fed by the seam's subagent marker face
				 * (seam.onSubagentViews); an empty roster drops the row. Never
				 * stored: replayed history carries no subagent tree. */
				key: string
				kind: "subagents"
				children: {
					id: string
					label: string
					name?: string
					model?: string
					status: "running" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown"
					rounds: number
					createdAt?: number
					mode?: "external"
					noTranscript?: true
					summary?: string
					startedAt?: number
					elapsedSec?: number
					injectedRound?: number
					hardStopRound?: number
					spinStopRound?: number
					/** Batch D2: the child's latest content tail (lastRequest dock). */
					lastLine?: string
				}[]
		  }
	| {
			/** One settled `ask_user_question` block: the questions with their
			 * answers (the transcript's structured replay, spec §9). */
			key: string
			kind: "ask"
			entries: SeamAskEntry[]
	  }
	| {
			/** append-toggle-system-rows: a host-injected user/message row
			 * (`<system-reminder>` / `<skill_content>`). Folded by default to
			 * one info line; `collapsed` is CLIENT-ONLY state (never journaled,
			 * never persisted) toggled in place so the renderable is not
			 * remounted. The label is `name` (skill) else `source` (kind). */
			key: string
			kind: "injected"
			source: string
			name?: string
			text: string
			final: true
			collapsed: boolean
	  }
	| {
			/** Durable or live `@aiwayds/dsh-orchestrator` Planner / Executor phase card. */
			key: string
			kind: "orchestrator-phase"
			entry: PhaseCardEntry
	  }
	| {
			/** Durable or live `@aiwayds/dsh-orchestrator` final summary card. */
			key: string
			kind: "orchestrator-final"
			entry: FinalCardEntry
	  }

export function toStoredRow(stored: SeamTranscriptRow, index: number): SeamRow {
	// ask-outcome hydrate notice: the STORED kind stays `"notice"` (it is never
	// carried by an assistant row), while the view renders it as a final
	// assistant text row under the fixed `notice:<id>` key. The id is the shared
	// `ask-outcome:<eventId>` from the single derivation function, so a hydrate
	// and a DEAD replay of the same event upsert ONE row (A21/A28).
	if (stored.kind === "notice") {
		return {
			key: `notice:${stored.id ?? "ask-outcome:unknown"}`,
			kind: "assistant",
			text: stored.text,
			final: true,
		}
	}
	const kind = stored.kind === "user" || stored.kind === "tool" || stored.kind === "ask" ? stored.kind : "assistant"
	const key = `stored:${kind}:${index}`
	if (kind === "tool") {
		// Batch V1 (gap 3): durable tool rows now carry the args brief, the
		// result JSON-brief and the isError mirror (journalToTranscriptRows
		// pairs call→result). Without them (older journals), degrade to a
		// bare settled name row — never a fabricated block.
		return {
			key,
			kind: "tool",
			name: stored.text,
			args: typeof stored.args === "string" ? stored.args : "",
			status: stored.ok === false ? "failed" : "done",
			...(typeof stored.output === "string" ? { output: stored.output } : {}),
		}
	}
	if (kind === "ask") {
		// Ask replay (spec §9): the entries carry the questions and answers, so
		// the view renders the structured block. A row WITHOUT entries is an
		// older projection (the pre-entries flattening) — degrade to the
		// assistant text row it always was, never an empty block.
		if (stored.entries?.length) return { key, kind: "ask", entries: stored.entries }
		return { key, kind: "assistant", text: stored.text, final: stored.final }
	}
	if (kind === "user") return { key, kind: "user", text: stored.text, final: true }
	// append-toggle-system-rows: injected rows keep their own view kind.
	// Collapsed starts TRUE (client-only) and is toggled in place by the view.
	if (stored.kind === "injected") {
		return {
			key,
			kind: "injected",
			source: stored.source ?? "system",
			...(stored.name !== undefined ? { name: stored.name } : {}),
			text: stored.text,
			final: true,
			collapsed: true,
		}
	}
	return { key, kind: "assistant", text: stored.text, final: stored.final }
}

/** One streamed turn's replaceable rows (see SETTLE SUPERSEDE in the header). */
interface LiveTurnGroup {
	userKey: string
	reasoningKey: string
	assistantKey: string
	/** A journal prompt row replaced the optimistic local one (replay). */
	userSuperseded: boolean
}

export function createSeamRows(
	seam: SessionSeam,
	sessionID: Accessor<string>,
	options?: {
		onApprove?: SeamTurnCallbacks["onApprove"]
		/** Error surface hook (skin wiring): every turn error (the stream
		 * callback AND the `session.error` host relay) also lands here with
		 * the bare message — the page shows it as a pulsing error notice. */
		onError?: (message: string) => void
		/** Tool-settle passthrough (footer-quickwins): the page counts live
		 * tool runs off this hook for the 🔧 footer segment (tui-pi parity —
		 * the store's own onToolRun folds the row, then re-emits here). */
		onToolRun?: SeamTurnCallbacks["onToolRun"]
		thinkFadeMs?: number
		toolFadeMs?: number
	},
) {
	const [rows, setRows] = createStore<SeamRow[]>([])
	const [hydrated, setHydrated] = createSignal(false)
	const orchestratorFold = new OrchestratorStateFold()
	const [orchestratorState, setOrchestratorState] = createSignal<OrchestratorState>(orchestratorFold.getState())
	let orchestratorSessionId = ""
	let loadingSessionId: string | undefined

	function publishOrchestratorState() {
		const s = orchestratorFold.getState()
		setOrchestratorState({
			...s,
			cards: [...s.cards],
			timeline: [...s.timeline],
			sessionTodos: [...s.sessionTodos],
		})
	}

	function toOrchestratorRow(card: OrchestratorCardEntry): SeamRow {
		return card.kind === "phase"
			? { key: card.key, kind: "orchestrator-phase", entry: clonePhaseCardEntry(card) }
			: { key: card.key, kind: "orchestrator-final", entry: cloneFinalCardEntry(card) }
	}

	function upsertOrchestratorCard(card: OrchestratorCardEntry) {
		upsert(toOrchestratorRow(card))
	}
	/** Batch V2a: the anti-flicker linger for collapsed think summaries (the
	 * old-stack dock law: turn end schedules the clear so a quick next think
	 * replaces in place instead of blinking). 0 = immediate drop (the
	 * settle-converge tests and any synchronous replay path).
	 *
	 * 2026-11-10 user directive: the widgets dock keeps a finished think/tool
	 * block fully visible for 2s, then fades 0.3s (dock-visibility.ts). The
	 * store's retention is exactly that window — the view derives the fade
	 * from the row's stop anchor on the shared clock, and the drop here is
	 * only the backstop (think) / hard clear (tool `faded` flag).
	 *
	 * C2 (review): the delay is resolved per schedule, not at construction.
	 * Decorated (full) tiers keep the row through the 300ms sweep; reduced/off
	 * paint no sweep, so the drop coincides with the 2s linger edge and the
	 * documented removal moment (off has a paused clock — this drop is the
	 * only thing that can remove the line). */
	const thinkFadeMs = (): number => options?.thinkFadeMs ?? dockRemovalMs(motionDecorationsEnabled())
	const toolFadeMs = (): number => options?.toolFadeMs ?? dockRemovalMs(motionDecorationsEnabled())
	let liveOrdinal = 0
	/** A send()'s turn is awaiting the seam (journal events during this
	 * window are the suppression contract's other half — the adapters). */
	let turnOpen = false
	/** An unsolicited host-initiated turn currently painting live rows. */
	let hostTurn: { turnId: string; painter: ReturnType<typeof createLiveTurnPainter> } | undefined
	/** Streamed turns awaiting their journal settle, oldest first. */
	const pendingTurns: LiveTurnGroup[] = []

	/** Full replace on a keyed reconcile: matching keys patch in place, so a
	 * re-hydrate (older page prepended) never remounts the whole transcript.
	 *
	 * Session-switch law (2026-11-10): a hydrate is a clear/reload boundary —
	 * every pending widget fade timer dies with the old session so a stale
	 * timer can never hide a same-key row of the next session (no ghost
	 * lines). The docks' visibility state is timestamp-derived, so dropping
	 * the timers plus the empty/hydrated row set is the whole cleanup. */
	function hydrate(stored: SeamTranscriptRow[], loadedSessionId?: string) {
		clearDockFadeTimers()
		hostTurn = undefined
		const currentId = loadedSessionId ?? sessionID()
		if (orchestratorSessionId !== "" && currentId !== orchestratorSessionId) {
			orchestratorFold.reset()
			orchestratorSessionId = ""
			publishOrchestratorState()
		}
		const orchCards = orchestratorFold.getState().cards
		if (orchCards.length === 0) {
			setRows(reconcile(stored.map(toStoredRow), { key: "key" }))
			setHydrated(true)
			return
		}
		const combined: Array<{ seq: number; order: number; row: SeamRow }> = []
		for (let i = 0; i < stored.length; i++) {
			const item = stored[i]!
			combined.push({
				seq: typeof item.seq === "number" ? item.seq : Number.MAX_SAFE_INTEGER,
				order: i,
				row: toStoredRow(item, i),
			})
		}
		for (let j = 0; j < orchCards.length; j++) {
			const card = orchCards[j]!
			combined.push({
				seq: card.kind === "phase" ? card.openSeq : card.seq,
				order: stored.length + j,
				row: toOrchestratorRow(card),
			})
		}
		combined.sort((a, b) => a.seq - b.seq || a.order - b.order)
		setRows(reconcile(combined.map((item) => item.row), { key: "key" }))
		setHydrated(true)
	}

	function load(sessionIdOverride?: string): Promise<void> {
		const id = sessionIdOverride ?? sessionID()
		if (id === "") {
			orchestratorFold.reset()
			orchestratorSessionId = ""
			publishOrchestratorState()
			hydrate([])
			return Promise.resolve()
		}
		loadingSessionId = id
		return seam
			.storedTranscript(id)
			.then((stored) => {
				if (sessionIdOverride !== undefined || sessionID() === id) hydrate(stored, id)
			})
			.catch((error: unknown) => {
				// A failed read never clears rows already on screen (the
				// transcript-loss rule). With NOTHING hydrated yet there is
				// nothing to lose: settle a view with ONE synthetic error row
				// (the same `error: …` assistant-row form the session.error /
				// turn-error paths paint) so an unknown journal (a bad
				// `--session` id, a transient first read) cannot pin the
				// "Loading session history…" placeholder forever — and is never
				// a SILENT blank. A later successful load() reconciles over it.
				console.warn(`[seam-rows] transcript read failed for ${id}`)
				if (!hydrated()) {
					const message = error instanceof Error ? error.message : String(error)
					hydrate([{ kind: "assistant", text: `error: transcript read failed (${message})`, final: true }], id)
				}
			})
			.finally(() => {
				if (loadingSessionId === id) loadingSessionId = undefined
			})
	}

	/** Upsert one row by key. Reconcile semantics per row would remount on
	 * every delta; instead patch the matching index in place via produce. */
	function upsert(row: SeamRow) {
		setRows(
			produce((draft) => {
				const index = draft.findIndex((existing) => existing.key === row.key)
				if (index === -1) {
					// Live rows append after stored history; a queued start position
					// is not modeled until compaction rows exist on the seam.
					draft.push(row)
					return
				}
				// Patch in place: replacing the object would remount the row's
				// renderable on every streaming delta (keyed-row law).
				Object.assign(draft[index], row)
			}),
		)
	}

	/** Remove rows by key, highest index first (one produce). */
	function dropRows(keys: ReadonlySet<string>) {
		setRows(
			produce((draft) => {
				for (let i = draft.length - 1; i >= 0; i--) {
					if (keys.has(draft[i]!.key)) draft.splice(i, 1)
				}
			}),
		)
	}

	// ---------------------------------------------------------------------
	// Batch V2a think panel fade timers (the old-stack dock anti-flicker
	// law, transcript-row shape): a collapsed `💭 thought · Xs · …` summary
	// lingers `thinkFadeMs` past its settle, then clears. A NEW think delta
	// inside the window clears the old summaries EARLY (clear old, show new
	// — the quick-round replacement, no stale summary beside the fresh
	// panel). Zero delay drops immediately (synchronous tests/replay).
	const thinkFades = new Map<string, ReturnType<typeof setTimeout>>()
	function cancelThinkFade(key: string) {
		const timer = thinkFades.get(key)
		if (timer !== undefined) {
			clearTimeout(timer)
			thinkFades.delete(key)
		}
	}
	function scheduleThinkFade(key: string) {
		const fadeMs = thinkFadeMs()
		if (fadeMs <= 0) {
			dropRows(new Set([key]))
			return
		}
		cancelThinkFade(key)
		thinkFades.set(
			key,
			setTimeout(() => {
				thinkFades.delete(key)
				dropRows(new Set([key]))
			}, fadeMs),
		)
	}
	/** Clear old, show new: every fade-pending summary drops the moment a
	 * fresh think opens (the old-stack `onThinkingDelta` replace-in-place). */
	function cancelPendingThinkFades() {
		const keys = [...thinkFades.keys()]
		for (const key of keys) cancelThinkFade(key)
		if (keys.length > 0) dropRows(new Set(keys))
	}
	// Batch D5 tool widget fade: each settled live tool row hides itself
	// `toolFadeMs` after ITS settle (concurrent tools = independent lines,
	// each fading on its own clock). Hide = flag flip, never a store drop.
	const toolFades = new Map<string, ReturnType<typeof setTimeout>>()
	function hideTool(key: string) {
		setRows(
			produce((draft) => {
				const row = draft.find((r) => r.key === key)
				if (row !== undefined && row.kind === "tool" && row.status !== "running") row.faded = true
			}),
		)
	}
	function scheduleToolFade(key: string) {
		const prior = toolFades.get(key)
		if (prior !== undefined) clearTimeout(prior)
		const fadeMs = toolFadeMs()
		if (fadeMs <= 0) {
			toolFades.delete(key)
			hideTool(key)
			return
		}
		toolFades.set(
			key,
			setTimeout(() => {
				toolFades.delete(key)
				hideTool(key)
			}, fadeMs),
		)
	}
	/** Clear old, show new (tool): a tool START ends the previous settled tool
	 * lines' linger immediately — within the 2s window the newest call
	 * replaces them instead of stacking beside the stale ones. Concurrent
	 * RUNNING calls are untouched (they are current activity, not old
	 * content); the dock still paints them. The new row is upserted after. */
	function clearSettledToolRows() {
		for (const key of [...toolFades.keys()]) {
			const timer = toolFades.get(key)
			if (timer !== undefined) clearTimeout(timer)
			toolFades.delete(key)
		}
		setRows(
			produce((draft) => {
				for (const row of draft) {
					if (row.kind === "tool" && row.key.startsWith("tool:live:") && row.status !== "running") row.faded = true
				}
			}),
		)
	}
	/** Session-switch / hydrate boundary: drop every pending widget fade
	 * timer so the old session's clock can never hide a new session's row. */
	function clearDockFadeTimers() {
		for (const timer of thinkFades.values()) clearTimeout(timer)
		thinkFades.clear()
		for (const timer of toolFades.values()) clearTimeout(timer)
		toolFades.clear()
	}
	onCleanup(clearDockFadeTimers)

	// ---------------------------------------------------------------------
	// Batch V2b subagent tree feed: the seam's subagent marker face drives
	// ONE live tree row (`subagents:live`) — the tui-pi transcript subtree
	// (├─/└─ track + label + spinner/✔✘⊘ + duration). A snapshot replaces
	// the children in place (one upsert — the keyed-row law); an empty
	// roster drops the row. Optional face: a seam without onSubagentViews
	// (older adapters, the null seam) renders no tree.
	function applySubagentViews(views: readonly SeamSubagentView[]) {
		const key = "subagents:live"
		if (views.length === 0) {
			dropRows(new Set([key]))
			return
		}
		upsert({ key, kind: "subagents", children: views.map((v) => ({ ...v })) })
	}
	const unsubSubagents = seam.onSubagentViews?.(applySubagentViews)
	if (unsubSubagents !== undefined) onCleanup(unsubSubagents)

	/** Journal settle for the oldest streamed turn: drop its live rows and
	 * take the settled body's place — one produce, so the store never
	 * renders two bodies for the turn. Tool blocks stay (the journal does
	 * not project them); reasoning drops like a reload (stored transcripts
	 * carry no reasoning rows). A journal prompt row that replayed BELOW the
	 * streamed body moves up so [prompt, body] order holds. */
	function supersedeSettledTurn(group: LiveTurnGroup, settled: SeamRow | undefined) {
		setRows(
			produce((draft) => {
				const assistantAt = draft.findIndex((row) => row.key === group.assistantKey)
				// The prompt row is owned by the user-event handler (a replayed
				// journal prompt removed `user:local` on arrival; with no journal
				// prompt the local one stays as the prompt). Never doomed here.
				const doomed = new Set([group.reasoningKey, group.assistantKey])
				let removedBefore = 0
				for (let i = draft.length - 1; i >= 0; i--) {
					if (!doomed.has(draft[i]!.key)) continue
					draft.splice(i, 1)
					if (i < assistantAt) removedBefore += 1
				}
				if (settled === undefined) return
				let insertAt = assistantAt === -1 ? draft.length : assistantAt - removedBefore
				// Replay order parked the journal prompt at the tail (below the
				// streamed body this produce just removed) — keep it above the body.
				// Journal user keys are `user:<id>`; stored history (`stored:user:N`)
				// and optimistic locals (`user:local-N`) are neither. Scanned from
				// the tail at/below the insert point: earlier turns' prompts sit
				// above and stay put.
				let journalUserAt = -1
				for (let i = draft.length - 1; i >= insertAt; i--) {
					const row = draft[i]!
					if (row.kind === "user" && row.key.startsWith("user:") && !row.key.startsWith("user:local")) {
						journalUserAt = i
						break
					}
				}
				if (journalUserAt !== -1) {
					const prompt = draft[journalUserAt]!
					draft.splice(journalUserAt, 1)
					draft.splice(insertAt, 0, prompt)
					insertAt += 1
				}
				draft.splice(insertAt, 0, settled)
			}),
		)
	}

	function apply(event: SeamSessionEvent) {
		const details = (event.details ?? {}) as Record<string, unknown>
		const eventSessionId = typeof details.sessionID === "string" ? details.sessionID : undefined
		const matchesActiveSession =
			eventSessionId === undefined
			|| eventSessionId === sessionID()
			|| (event.type === "orchestrator.replay" && loadingSessionId !== undefined && eventSessionId === loadingSessionId)
		if (!matchesActiveSession) return
		if (event.type === "orchestrator.replay") {
			const reset = details.reset !== false
			const replayRows = Array.isArray(details.rows) ? (details.rows as OrchestratorSessionEvent[]) : []
			orchestratorSessionId = eventSessionId ?? sessionID()
			const changed = orchestratorFold.replayRows(replayRows, reset)
			if (changed || reset) publishOrchestratorState()
			if (loadingSessionId === undefined) {
				const cards = orchestratorFold.getState().cards
				if (reset) {
					const nextKeys = new Set(cards.map((card) => card.key))
					const staleKeys = new Set<string>()
					for (const row of rows) {
						if ((row.kind === "orchestrator-phase" || row.kind === "orchestrator-final") && !nextKeys.has(row.key)) {
							staleKeys.add(row.key)
						}
					}
					if (staleKeys.size > 0) dropRows(staleKeys)
				}
				for (const card of cards) {
					upsertOrchestratorCard(card)
				}
			}
			return
		}
		if (event.type === "orchestrator.event") {
			orchestratorSessionId = typeof details.sessionID === "string" ? details.sessionID : sessionID()
			const foldEvent: OrchestratorSessionEvent = {
				seq: typeof details.seq === "number" ? details.seq : 0,
				time: typeof details.time === "number" ? details.time : Date.now(),
				type: typeof details.eventType === "string" ? details.eventType : "",
				...(typeof details.surfaceOp === "string" ? { surfaceOp: details.surfaceOp } : {}),
				data: (details.data ?? {}) as Record<string, unknown>,
			}
			const result = orchestratorFold.applyEvent(foldEvent)
			if (!result.changed) return
			if (result.droppedCardKeys !== undefined && result.droppedCardKeys.length > 0) {
				dropRows(new Set(result.droppedCardKeys))
			}
			if (result.openedCard !== undefined && turnOpen && pendingTurns.length > 0) {
				const activeTurn = pendingTurns[pendingTurns.length - 1]
				if (activeTurn !== undefined) {
					dropRows(new Set([activeTurn.assistantKey]))
				}
			}
			for (const card of result.updatedCards) upsertOrchestratorCard(card)
			if (result.openedCard !== undefined) upsertOrchestratorCard(result.openedCard)
			if (result.openedFinalCard !== undefined) upsertOrchestratorCard(result.openedFinalCard)
			publishOrchestratorState()
			return
		}
		if (event.type === "model.selection") {
			if (
				orchestratorFold.applyEvent({
					seq: 0,
					time: Date.now(),
					type: "model/selection",
					data: details,
				}).changed
			) {
				publishOrchestratorState()
			}
			return
		}
		// Batch D5: a host relay notice (subagent settled, agent message…) —
		// a markdown NOTICE row (assistant-kind so the transcript renders it
		// through <markdown>; `notice:` key so it never takes part in the
		// settle supersede of a streamed turn body).
		if (event.type === "message.updated" && details.role === "notice") {
			const id = typeof details.id === "string" ? details.id : `local-${++liveOrdinal}`
			const text = typeof details.text === "string" ? details.text : ""
			if (text.trim() !== "") upsert({ key: `notice:${id}`, kind: "assistant", text, final: true })
			return
		}
		// append-toggle-system-rows: host-injected user/message rows become
		// their own foldable view kind. `details` is structural (unknown on the
		// seam event) — read role/source/name defensively like the notice/user
		// branches above. A re-delivery upserts by the SAME id key so live and
		// journal replay converge on ONE row.
		if (event.type === "message.updated" && details.role === "injected") {
			const id = typeof details.id === "string" ? details.id : `local-${++liveOrdinal}`
			const text = typeof details.text === "string" ? details.text : ""
			if (text.trim() === "") return
			const source = typeof details.source === "string" ? details.source : "system"
			const name = typeof details.name === "string" ? details.name : undefined
			const key = `injected:${id}`
			// Preserve an existing collapsed toggle: a re-delivered row must not
			// snap back to folded while the reader has it open.
			const existing = rows.find((row) => row.key === key)
			upsert({
				key, kind: "injected", source,
				...(name !== undefined ? { name } : {}),
				text, final: true,
				collapsed: existing?.kind === "injected" ? existing.collapsed : true,
			})
			return
		}
		if (event.type === "message.updated" && details.role === "user") {
			const id = typeof details.id === "string" ? details.id : `local-${++liveOrdinal}`
			const text = typeof details.text === "string" ? details.text : ""
			const journalKey = `user:${id}`
			// Only wire/journal prompts (sessionID stamped by both adapters)
			// take part in dedup — a page-injected `say()` feedback has no
			// sessionID and must never retire a user row.
			const isWire = typeof details.sessionID === "string"
			// Journal prompt for a streamed turn (replay order: prompt record
			// first): retire the optimistic `user:local-N` copy so the store
			// holds one prompt; the keyed journal row becomes THE prompt row
			// (stable on re-delivery). Same text by construction — guard anyway.
			if (!turnOpen && pendingTurns.length > 0 && isWire) {
				const group = pendingTurns[0]!
				const local = rows.find((row) => row.key === group.userKey)
				if (!local || local.kind !== "user" || local.text.trim() === text.trim()) {
					group.userSuperseded = true
					dropRows(new Set([group.userKey]))
				}
			}
			// RM-4 (kill AFTER a turn completed): the pendingTurns-only dedup
			// above misses the common case — the optimistic `user:local-N` row
			// survives while replay delivers the same words under a journal key
			// (`user:<messageID>` / `user:journal-<seq>`), painting two ❯ lines.
			// Match against ALL existing user rows, not just pendingTurns[0]:
			//   1. exact journal key already present → re-delivery/second
			//      recovery; a plain upsert is idempotent, never add a row.
			//   2. otherwise match an OPTIMISTIC local row by content. `seq:null`
			//      is the provenance tag — only client-inferred rows carry it,
			//      so two genuinely different consecutive messages with the
			//      SAME text never merge: each replay consumes its own local
			//      row, and journal rows are matched by key, never by content.
			if (isWire && !rows.some((row) => row.key === journalKey)) {
				const optimistic = rows.find(
					(row) => row.kind === "user" && row.seq === null && row.text.trim() === text.trim(),
				)
				if (optimistic !== undefined) dropRows(new Set([optimistic.key]))
			}
			upsert({ key: journalKey, kind: "user", text, final: true })
			return
		}
		if (event.type === "message.part.updated") {
			const messageID = typeof details.messageID === "string" ? details.messageID : "live"
			const part = (details.part ?? {}) as Record<string, unknown>
			const partType = typeof part.type === "string" ? part.type : "text"
			const partID = typeof part.id === "string" ? part.id : `${partType}:${messageID}`
			if (partType === "tool") {
				upsert({
					key: `tool:${messageID}:${partID}`,
					kind: "tool",
					name: typeof part.name === "string" ? part.name : "generic",
					args: typeof part.input === "string" ? part.input : "",
					status: part.status === "done" || part.status === "failed" ? part.status : "running",
					output: typeof part.output === "string" ? part.output : undefined,
				})
				return
			}
			if (partType !== "text" && partType !== "reasoning") return
			const text = typeof part.text === "string" ? part.text : ""
			// R6: slash-command output. The slash hosts' `say()` injects these
			// text parts under messageID "cmd" with NO sessionID stamp, so the
			// settle-supersede path below never sees them (same law as the
			// page-injected-feedback note in the header). They are SYSTEM rows:
			// command feedback is final the moment it is printed, and the view
			// paints it as plain text (never markdown).
			if (messageID === "cmd") {
				const key = `system:${messageID}:${partID}`
				const existing = rows.find((row) => row.key === key)
				if (!existing && !text.trim()) return
				upsert({
					key,
					kind: "system",
					text: existing && existing.kind === "system" ? existing.text + text : text,
					final: true,
				})
				return
			}
			if (partType === "text" && orchestratorFold.isMutedStreamActive()) return
			// Empty deltas are dropped like the vendored `event.data.delta.trim()` guard.
			const kind = partType === "text" ? "assistant" : "reasoning"
			// SETTLE SUPERSEDE: a wire-journal assistant body arriving while no
			// send() is in flight is the durable body of the oldest streamed
			// turn — replace that turn's live rows instead of appending a
			// second body (header note; fv-07 double-body defect).
			if (partType === "text" && !turnOpen && pendingTurns.length > 0 && typeof details.sessionID === "string") {
				const group = pendingTurns.shift()!
				const settled: SeamRow | undefined = text.trim()
					? { key: `${kind}:${messageID}:${partID}`, kind: "assistant", text, final: true }
					: undefined
				supersedeSettledTurn(group, settled)
				return
			}
			const key = `${kind}:${messageID}:${partID}`
			const existing = rows.find((row) => row.key === key)
			if (!existing && !text.trim()) return
			upsert({
				key,
				kind,
				text: existing && existing.kind === kind ? existing.text + text : text,
				final: (part.time as { completed?: number } | undefined)?.completed !== undefined,
			})
			return
		}
		if (event.type === "bridge.input.acked") {
			if (typeof details.sessionID === "string" && details.sessionID !== sessionID()) return
			const text = typeof details.text === "string" ? details.text.trim() : ""
			// The submit path has no client inputId (session.send carries only
			// {text}), so the ACK is matched to the optimistic local user row by
			// content — the same key the journal prompt dedup uses below.
			setRows(produce((draft) => {
				for (const row of draft) {
					if (row.kind === "user" && row.unconfirmed === true && row.key.startsWith("user:local") && row.text.trim() === text) {
						row.unconfirmed = false
						break
					}
				}
			}))
			return
		}
		if (event.type === "bridge.turn.interrupted") {
			if (typeof details.sessionID === "string" && details.sessionID !== sessionID()) return
			const turnId = typeof details.turnId === "string" ? details.turnId : ""
			if (turnId === "") return
			const reason = typeof details.reason === "string" ? details.reason : "interrupted"
			// seq:null is the provenance tag: this row is a CLIENT inference,
			// never a journal event. It is appended below the partial output —
			// the streamed assistant/reasoning rows stay untouched (kept, not
			// silently dropped).
			upsert({
				key: `interrupted:local:${turnId}`,
				kind: "interrupted",
				text: reason,
				final: true,
				seq: null,
				turnId,
			})
			return
		}
		if (event.type === "bridge.hostTurn.start") {
			const turnId = typeof details.turnId === "string" ? details.turnId : `host-${++liveOrdinal}`
			if (hostTurn !== undefined) {
				const prev = hostTurn
				hostTurn = undefined
				void prev.painter.finish()
			}
			const assistantKey = `assistant:live-${++liveOrdinal}`
			const reasoningKey = `reasoning:live-${liveOrdinal}`
			hostTurn = { turnId, painter: createLiveTurnPainter(assistantKey, reasoningKey) }
			return
		}
		if (event.type === "bridge.hostTurn.token") {
			const active = ensureHostTurn(typeof details.turnId === "string" ? details.turnId : undefined)
			const text = typeof details.text === "string" ? details.text : ""
			if (text !== "") {
				if (details.kind === "reasoning") active.painter.onThinkingDelta(text)
				else active.painter.onContentDelta(text)
			}
			return
		}
		if (event.type === "bridge.hostTurn.tool") {
			const active = ensureHostTurn(typeof details.turnId === "string" ? details.turnId : undefined)
			const name = typeof details.name === "string" ? details.name : "tool"
			const callId = typeof details.callId === "string" ? details.callId : undefined
			if (details.input !== undefined) {
				active.painter.onToolStart({
					...(callId !== undefined ? { callId } : {}),
					name,
					args: typeof details.input === "string" ? details.input : JSON.stringify(details.input),
				})
			} else if (details.output !== undefined) {
				active.painter.onToolRun({
					...(callId !== undefined ? { callId } : {}),
					name,
					argsPretty: "",
					output: typeof details.output === "string" ? details.output : "",
					ok: details.isError !== true,
				})
			}
			return
		}
		if (event.type === "bridge.hostTurn.end") {
			if (hostTurn === undefined) return
			const active = hostTurn
			hostTurn = undefined
			void active.painter.finish({
				errored: details.errored === true,
				fallbackText: typeof details.text === "string" ? details.text : undefined,
			})
			return
		}
		if (event.type === "session.error") {
			const message = typeof details.message === "string" ? details.message : "unknown error"
			upsert({ key: `error:local-${++liveOrdinal}`, kind: "assistant", text: `error: ${message}`, final: true })
			options?.onError?.(message)
		}
	}

	const unsubscribe = seam.onSessionEvent(apply)
	onCleanup(unsubscribe)

	function ensureHostTurn(turnId?: string): { turnId: string; painter: ReturnType<typeof createLiveTurnPainter> } {
		if (hostTurn !== undefined) return hostTurn
		const assistantKey = `assistant:live-${++liveOrdinal}`
		const reasoningKey = `reasoning:live-${liveOrdinal}`
		hostTurn = {
			turnId: turnId && turnId !== "" ? turnId : `host-${++liveOrdinal}`,
			painter: createLiveTurnPainter(assistantKey, reasoningKey),
		}
		return hostTurn
	}

	function createLiveTurnPainter(
		assistantKey: string,
		reasoningKey: string,
		onErrorRow?: (message: string) => void,
	) {
		let assistantText = ""
		let reasoningText = ""
		/** Batch V2a think panel: the first reasoning delta's timestamp —
		 * undefined until the panel opens (no delta, no panel, no empty box). */
		let reasoningStartedAt: number | undefined
		let turnErrored = false
		const markErrored = (): void => {
			turnErrored = true
		}
		/** Collapse the live think row to the one-line summary (text first
		 * char / a tool call starting — the segment is done; elapsed freezes).
		 * No-op when no panel is open or already collapsed. */
		const collapseThinking = () => {
			if (reasoningStartedAt === undefined) return
			const existing = rows.find((row) => row.key === reasoningKey)
			if (existing === undefined || existing.kind !== "reasoning" || existing.streaming !== true) return
			upsert({
				...existing,
				streaming: false,
				elapsedSec: Number(((Date.now() - reasoningStartedAt) / 1000).toFixed(1)),
			})
			// 2026-11-10 directive: the think widget lingers 2s after its content
			// stops, then fades 0.3s (not at turn end — a long tool phase must
			// not leave a stale `💭 thought` line parked in the dock).
			scheduleThinkFade(reasoningKey)
		}
		const onThinkingDelta = (delta: string) => {
			reasoningText += delta
			if (!reasoningText.trim()) return
			// First delta of this turn: open the panel AND clear any previous
			// turn's summaries still inside the fade window (clear old, show
			// new — the old-stack anti-flicker replacement).
			if (reasoningStartedAt === undefined) {
				reasoningStartedAt = Date.now()
				cancelPendingThinkFades()
			}
			// Same-turn think resuming inside the fade window: keep the row
			// (replace in place, no blink) — cancel its pending drop.
			cancelThinkFade(reasoningKey)
			upsert({
				key: reasoningKey,
				kind: "reasoning",
				text: reasoningText,
				final: false,
				streaming: true,
				startedAt: reasoningStartedAt,
				// M2 (store side): a resumed burst must not keep the previous
				// segment's frozen elapsedSec — `upsert` patches in place
				// (Object.assign), so an omitted field would survive and the
				// view would derive a stale stop anchor → instant fade. Clear
				// it explicitly; the next collapse stamps a fresh value.
				elapsedSec: undefined,
			})
		}
		const onContentDelta = (delta: string) => {
			// The answer is streaming: the thought is done — collapse to the
			// one-line summary (text first char即收).
			collapseThinking()
			if (orchestratorFold.isMutedStreamActive()) {
				const updatedCard = orchestratorFold.applyStreamDelta({ type: "text-delta", text: delta })
				if (updatedCard !== null) {
					upsertOrchestratorCard(updatedCard)
					publishOrchestratorState()
				}
				return
			}
			assistantText += delta
			upsert({ key: assistantKey, kind: "assistant", text: assistantText, final: false })
		}
		const onToolStart = (start: { callId?: string; name: string; args: string }) => {
			collapseThinking()
			// Clear old, show new: the previous settled tool lines' linger
			// ends here (they were still inside their 2s window).
			clearSettledToolRows()
			upsert({
				key: `tool:live:${start.callId ?? start.name}`,
				kind: "tool",
				name: start.name,
				args: start.args,
				status: "running",
				startedAt: Date.now(),
				faded: false,
			})
		}
		const onToolRun = (run: Parameters<NonNullable<SeamTurnCallbacks["onToolRun"]>>[0]) => {
			const existing = rows.find((row) => row.key === `tool:live:${run.callId ?? run.name}`)
			const startedAt = existing?.kind === "tool" ? existing.startedAt : undefined
			// Preserve the call's args JSON when the settle carries no pretty
			// args. The inproc bridge's tool/result frame has no `input` (its
			// onToolRun passes argsPretty:""); without this the settled row
			// loses the `todos` array and latestTodos() finds no todo list.
			// The remote path already fills argsPretty from its call map, so
			// this is a no-op there.
			const args = run.argsPretty || (existing?.kind === "tool" ? existing.args : undefined) || ""
			upsert({
				key: `tool:live:${run.callId ?? run.name}`,
				kind: "tool",
				name: run.name,
				args,
				status: run.ok ? "done" : "failed",
				output: run.output,
				...(startedAt !== undefined ? { elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)) } : {}),
			})
			scheduleToolFade(`tool:live:${run.callId ?? run.name}`)
			options?.onToolRun?.(run)
		}
		const finish = async (opts?: { errored?: boolean; fallbackText?: string }) => {
			const errored = turnErrored || opts?.errored === true
			if (errored) turnErrored = true
			// Finalize: the vendored `<markdown streaming>` flips off when the
			// message completes, keeping the final tokens (M4 law: streaming
			// lightweight, markdown at finalize is unnecessary — 0.8.1 streams).
			const finalize = (key: string, kind: "assistant" | "reasoning", text: string) => {
				if (kind === "assistant" && errored) return // the error row IS the final body
				const existing = rows.find((row) => row.key === key)
				if (existing && existing.kind === kind) upsert({ ...existing, text, final: true })
			}
			// Batch V2a turn-end settle: a thinking-only turn (no text/tool
			// delta ever collapsed it) collapses here; then the summary
			// fades on the anti-flicker delay instead of the old immediate
			// converge splice (轮末渐隐清空 — linger, then clear).
			collapseThinking()
			finalize(reasoningKey, "reasoning", reasoningText)
			if (!errored && assistantText === "" && opts?.fallbackText?.trim() && !orchestratorFold.isMutedStreamActive()) {
				assistantText = opts.fallbackText
				upsert({ key: assistantKey, kind: "assistant", text: assistantText, final: true })
			} else {
				finalize(assistantKey, "assistant", assistantText)
			}
			if (reasoningStartedAt !== undefined) scheduleThinkFade(reasoningKey)
			const swept: string[] = []
			setRows(
				produce((draft) => {
					for (const row of draft) {
						if (row.kind === "tool" && row.status === "running" && row.key.startsWith("tool:live:")) {
							row.status = "done"
							swept.push(row.key)
							// Gap 2: stragglers swept at turn end freeze their elapsed too.
							if (row.startedAt !== undefined) {
								row.elapsedSec = Number(((Date.now() - row.startedAt) / 1000).toFixed(1))
							}
						}
					}
				}),
			)
			// 轮末全清: swept stragglers fade on the same 2s widget clock.
			for (const key of swept) scheduleToolFade(key)
			// SETTLE CONVERGE (batch V4, mechanism 1): the streamed text can
			// differ from the durable body (mid-stream revisions, leaked
			// self-talk — the fv-07 defect), and the streamed reasoning
			// block holds the model's DRAFTS with their own numbered
			// rewrites — the fv-07 "second body" (scrolled gray rows said
			// `44. … smog can briefly accumulate…` while the settled body
			// said `44. … haze can briefly accumulate…`). The stored
			// transcript carries neither (journalToTranscriptRows keeps
			// user/assistant/tool only), so post-settle the turn converges
			// to the durable shape: body text patched to the durable copy
			// IN PLACE (same key, no remount) and the streamed reasoning
			// row dropped — settled view == reload view. A failed turn
			// persists no assistant body — its `error: …` row stands.
			if (errored) return
			// The session id exists only AFTER the turn arms (the facade
			// attaches during seam.turn — at send() start it is still
			// undefined), so capture here, not at send() entry. The id
			// stays attached across a COMPLETED turn; abort detaches it.
			const id = sessionID()
			await seam
				.storedTranscript(id)
				.then((stored) => {
					// A session switch to ANOTHER session voids the patch; an
					// empty read (abort-detached facade) fails open below.
					const nowId = sessionID()
					if (turnOpen || hostTurn !== undefined || (nowId !== id && nowId !== "")) return
					const durable = [...stored].reverse().find((row) => row.kind === "assistant" && row.text.trim())
					// No durable body (empty/erroring store) — leave the rows as
					// streamed; the reasoning drop rides a successful converge
					// only, never a half-converge.
					if (!durable) return
					const live = rows.find((row) => row.key === assistantKey)
					setRows(
						produce((draft) => {
							// The streamed reasoning row is NOT spliced here anymore
							// (batch V2a): the fade timer scheduled at finalize owns
							// its removal — the summary lingers past the settle.
							if (durable && live && live.kind === "assistant" && live.text !== durable.text) {
								const index = draft.findIndex((row) => row.key === assistantKey)
								if (index !== -1) Object.assign(draft[index], { text: durable.text, final: true })
							}
						}),
					)
				})
				.catch(() => undefined)
		}
		return {
			onThinkingDelta,
			onContentDelta,
			onToolStart,
			onToolRun,
			markErrored,
			reportError: (message: string) => {
				markErrored()
				onErrorRow?.(message)
			},
			finish,
		}
	}

	/** Send a user prompt: optimistic user row, then stream via seam.turn. */
	async function send(text: string): Promise<void> {
		const prompt = text.trim()
		if (!prompt) return
		const userKey = `user:local-${++liveOrdinal}`
		// A7 scenario 3: paint the optimistic submit as UNCONFIRMED until the
		// bridge ACKs session.send (bridge.input.acked) or replay reveals the
		// journal prompt (content dedup in the message.updated handler).
		upsert({ key: userKey, kind: "user", text: prompt, final: true, unconfirmed: true, seq: null })
		const assistantKey = `assistant:live-${++liveOrdinal}`
		const reasoningKey = `reasoning:live-${liveOrdinal}`
		const group: LiveTurnGroup = { userKey, reasoningKey, assistantKey, userSuperseded: false }
		pendingTurns.push(group)
		turnOpen = true
		/** ADR-0010 I4: one error sink for both the seam's live `onError` callback
		 * and a REJECTED seam.turn (e.g. SESSION_LOCKED from session.open — that
		 * failure throws before any callback fires, so without this catch it
		 * would never reach the transcript row or the ⚠ notice). */
		const reportError = (message: string): void => {
			painter.markErrored()
			upsert({ key: assistantKey, kind: "assistant", text: `error: ${message}`, final: true })
			options?.onError?.(message)
		}
		const painter = createLiveTurnPainter(assistantKey, reasoningKey, reportError)
		return seam.turn(prompt, {
			onThinkingDelta: painter.onThinkingDelta,
			onContentDelta: painter.onContentDelta,
			onToolStart: painter.onToolStart,
			onToolRun: painter.onToolRun,
			onApprove: options?.onApprove ?? approveThrough,
			onError: reportError,
		})
			.catch((error: unknown) => {
				// Only SESSION_LOCKED gets the localised writer-held diagnostic;
				// every other rejection keeps the existing (silent) settle path.
				const diagnostic = sessionLockedErrorText(error)
				if (diagnostic !== undefined) reportError(diagnostic)
				throw error
			})
			.finally(() => {
				// The await is over: journal events from here on are post-turn
				// (the settle supersede in apply() arms against them). Flips
				// before the finalize pass so no event window opens between.
				turnOpen = false
				// P2-1: the whole finalize pass lives in .finally — a REJECTING
				// seam.turn implementation must still sweep the running tool rows
				// and finalize the streamed text (the old .then() success arm
				// let them spin forever on rejection).
				void painter.finish()
			})
	}

	/**
	 * append-toggle-system-rows: flip an injected row's client-only fold state
	 * IN PLACE (produce, never replace) so the row's renderable is not
	 * remounted. No-op for any other kind — the caller passes the exact row key.
	 */
	function toggleInjected(key: string): void {
		setRows(
			produce((draft) => {
				const row = draft.find((item) => item.key === key)
				if (row?.kind === "injected") row.collapsed = !row.collapsed
			}),
		)
	}

	return { rows, hydrated, load, hydrate, apply, send, applySubagentViews, orchestratorState, toggleInjected }
}

/** The projection handle a page shares between transcript and composer. */
export type SeamRows = ReturnType<typeof createSeamRows>

/** The approve callback the seam turn asks for when the page wires no
 * overlay surface (batch 5 default). Auto-approving would let tools run
 * silently, rejecting stalls real turns — the shell adapter's host already
 * gates approvals, and pages pass `options.onApprove` to route through the
 * approval card instead. */
async function approveThrough(_name: string, _args: Record<string, unknown>): Promise<SeamApprovalVerdict> {
	return "allowed-once"
}
