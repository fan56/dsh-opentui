/**
 * SubagentsViewer — the /subagents large-window transcript viewer (gap C3,
 * dsh-tui-pi subagent-viewer.ts parity).
 *
 * tui-pi's Ctrl+G surface, two levels, both on the panel-kit stack (the
 * /history browser law):
 *
 *   LIST LAYER (xlarge) — the bridge's child views, running first, then the
 *   most recent settled rows (the SETTLED_CAP slice). A row reads
 *   `⠋ label · rounds N · elapsed · model` with the F6 marker suffix
 *   (`⚡ injected` / `⏻ hard-stopped @N`, subagent-markers.ts shapes). Enter
 *   pushes the transcript layer for the selected child; `s` toggles the
 *   rounds-descending sort (tui-pi's `s`); `K` stop-all interrupts every
 *   RUNNING child (tui-pi's `K` — cancelAllChildren parity, one interrupt RPC
 *   per running child); esc closes. tui-pi's `r` (attention ranking) is
 *   deliberately absent — this stack carries no attention face, so there is
 *   nothing honest to sort by.
 *
 *   TRANSCRIPT LAYER (xlarge) — the child's buffered log (the client's child
 *   follow pump folds it live: tool ▶/⎿ rows, assistant text lines —
 *   remote-subagents.ts #foldChildEvent). Re-read per ~500ms tick while the
 *   layer is top, following the tail like tui-pi's follow:'end'; an explicit
 *   scroll-up detaches, reaching the bottom re-attaches. Enter opens the
 *   steer layer (a panel-kit layer above this transcript, so the transcript
 *   stays visible while typing; the text rides seam.steerChild — the
 *   registered steerChild face, NOT a re-implementation of the subagents/prompt
 *   wire). `x` twice within the double-press window
 *   interrupts a RUNNING child (seam.interruptChild — the
 *   subagents/interruptByParent RPC); a settled child reports that there is
 *   nothing left to stop. esc pops back to the list layer.
 *
 * Data faces are the EXISTING seam surface — subagentViews/onSubagentViews
 * (batch F6), steerChild (batch G2) plus the two new 1:1 forwards
 * subagentTranscript/interruptChild; nothing here re-implements the wire.
 * Missing optional faces degrade to honest notices (the /plugins contract).
 *
 * Open state rides the module bridge signal (the /plugins panel law); the
 * sidebar priority-10 Esc layer yields on subagentsViewerOpen.
 */
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { InputRenderable } from "@opentui/core"
import {
	PanelActions,
	PanelBody,
	useControlKeys,
	usePanelTheme,
	usePanels,
	type PanelHandle,
} from "@aiwayds/dsh-opentui-kit"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { useDialog } from "../../ui/dialog"
import { useThemeOptional } from "../../context/theme"
import { Locale } from "../../util/locale"
import { clipToWidth } from "./tool-summarize"
import { subagentHardStopGlyph, subagentMarkerSuffix } from "./subagent-markers"
import { subagentNamePrefix } from "./subagent-name"
import type { SeamSubagentView, SessionSeam } from "../../seams/session"

/** Rows of the list layer visible without scrolling (the history law). */
const LIST_ROWS = 12
/** How many settled children appear after the running ones (tui-pi parity). */
const SETTLED_CAP = 5
/** Live-refresh interval of the transcript layer while it is top. */
const TRANSCRIPT_TICK_MS = 500
/** The transcript tail window rendered under the header (xlarge body budget). */
const TRANSCRIPT_ROWS = 14
/** The `x ×2` stop gesture window (ms) — a deliberate double press only. */
const DOUBLE_PRESS_MS = 600
/** The minimum gap between the two `x` presses (ms) — a held key's
 * auto-repeat (~30-50ms apart) must never complete the double press and
 * interrupt a RUNNING child (tui-pi keymap MIN_DOUBLE_PRESS_GAP_MS parity). */
export const MIN_DOUBLE_PRESS_GAP_MS = 80

const [bridgeOpen, setBridgeOpen] = createSignal(false)
// Module-scope open state: the session sidebar Esc layer (priority 10)
// yields while the viewer owns the screen (the skills-panel law).
const [panelOpen, setPanelOpen] = createSignal(false)
/** Whether the /subagents viewer is on screen. */
export const subagentsViewerOpen = panelOpen

/** Open the subagents viewer (the /subagents command path). */
export function openSubagentsViewer(): void {
	setBridgeOpen(true)
}

/**
 * The panel's module-scope open state. Unmount resets it: the sidebar's
 * priority-10 Esc layer yields on this signal, so a stale `true` would leave
 * Esc dead for the rest of the session.
 */
export function useSubagentsViewerOpenState() {
	onCleanup(() => setPanelOpen(false))
	return [subagentsViewerOpen, setPanelOpen] as const
}

// ------------------------------------------------------------- pure helpers --

/**
 * The list rows: running children first (the live items the viewer is for),
 * then the most recent settled slice (capped). Settled rows sort by `endedAt`
 * descending — the spawn-order Map behind `views()` keeps insertion order, so
 * a plain slice surfaced the OLDEST five ended children once the cap engaged
 * (tui-pi sorts by endedAt before slicing, subagent-viewer.ts:368-374).
 * Rows without `endedAt` (legacy producers) sort oldest — they lose to dated
 * rows. Pure and unit-tested.
 */
export function viewerRows(views: readonly SeamSubagentView[]): SeamSubagentView[] {
	const running = views.filter((view) => view.status === "running")
	const settled = views
		.filter((view) => view.status !== "running")
		.sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0))
		.slice(0, SETTLED_CAP)
	return [...running, ...settled]
}

/**
 * One list row: `⠋ Label · rounds N[/cap] · elapsed · model` with the F6
 * marker suffix. `elapsedText` arrives precomputed (the caller ticks it).
 */
export function viewerRowText(
	view: SeamSubagentView,
	roundCap: number | undefined,
	elapsedText: string | undefined,
): string {
	const external = view.mode === "external" || view.noTranscript === true
	const glyph =
		view.status === "running"
			? "⠋"
			: view.status === "completed"
				? "✓"
				: view.status === "failed"
					? "✗"
					: view.status === "interrupted"
						? "⊘"
						: view.status === "unknown"
							? "?"
							: "—"
	const stop = subagentHardStopGlyph(view)
	const namePrefix = subagentNamePrefix(view.name, view.label)
	const label = `${stop ? `${stop} ` : ""}${namePrefix}${Locale.titlecase(view.label)}`
	if (external) return `${glyph} ${t("panel.subagents.row.external")} ${label}`
	const suffix = subagentMarkerSuffix(view)
	const cap = roundCap !== undefined && roundCap > 0 ? `/${roundCap}` : ""
	const elapsed = elapsedText !== undefined && elapsedText !== "" ? ` · ${elapsedText}` : ""
	const model = view.model !== undefined ? ` · ${view.model}` : ""
	const rounds = t("panel.subagents.row.rounds", { count: String(view.rounds) })
	return `${glyph} ${label} · ${rounds}${cap}${elapsed}${model}${suffix ? ` ${suffix.trim()}` : ""}`
}

/** Human elapsed display (tui-pi formatElapsed parity): `42.1s`, then `3m12s`. */
export function formatViewerElapsed(ms: number): string {
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
	const total = Math.floor(ms / 1000)
	return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`
}

/** One row's elapsed text: running rows tick live off startedAt, settled rows
 * read the frozen elapsedSec; absent facts render nothing (never a guess). */
export function rowElapsedText(view: SeamSubagentView, now: number): string | undefined {
	if (view.mode === "external" || view.noTranscript === true) return undefined
	if (view.status === "running" && view.startedAt !== undefined) {
		return formatViewerElapsed(Math.max(0, now - view.startedAt))
	}
	if (view.elapsedSec !== undefined) return `${view.elapsedSec.toFixed(1)}s`
	return undefined
}

/** External rows have no local transcript/steer surface. Running rows retain
 * the stop gesture; every terminal state (including unknown) hides it. */
export function transcriptHint(view: SeamSubagentView | undefined): string {
	if (view?.mode === "external" || view?.noTranscript === true) {
		return view.status === "running"
			? t("panel.subagents.hint.transcriptExternalRunning")
			: t("panel.subagents.hint.transcriptExternalEnded")
	}
	return t("panel.subagents.hint.transcript")
}

/** Detail body for an external row: the producer summary when present,
 * otherwise an explicit no-local-transcript empty state. */
export function externalDetailText(view: SeamSubagentView): string {
	return view.summary ?? t("panel.subagents.transcript.externalEmpty")
}

/** Enter/steer is meaningless for an external row. */
export function viewerCanSteer(view: SeamSubagentView | undefined): boolean {
	return view !== undefined && view.mode !== "external" && view.noTranscript !== true
}

/** Local rows keep the historical "nothing to stop" feedback path. External
 * rows expose the stop gesture only while running. */
export function viewerCanStop(view: SeamSubagentView | undefined): boolean {
	if (view === undefined) return false
	if (view.mode === "external" || view.noTranscript === true) return view.status === "running"
	return true
}

/**
 * The next scroll offset after one scroll step (P1-3, tui-pi followEnd
 * re-location parity, subagent-viewer.ts:744-750): a saturating follow
 * offset (MAX_SAFE_INTEGER pins the tail at open) first lands on the real
 * window's bottom, then steps — so ↑/k detaches instead of re-clamping to
 * the tail every press, and scrolling back to the bottom re-follows
 * (transcriptWindow's `follow` flips when the offset reaches maxScroll).
 * Pure and unit-tested.
 */
export function scrollTarget(delta: number, offset: number, lineCount: number, visible: number): number {
	const maxScroll = Math.max(0, lineCount - visible)
	const start = Math.min(offset, maxScroll) // rebase a saturating follow offset onto the real window
	return Math.max(0, Math.min(start + delta, maxScroll)) // the bottom edge re-follows
}

/**
 * The transcript scroll window: `offset` clamped into [0, maxScroll], and the
 * follow flag — pinned to the tail when the offset sits at maxScroll (tui-pi
 * follow:'end' + scroll-detach semantics). Pure and unit-tested.
 */
export function transcriptWindow(
	lineCount: number,
	offset: number,
	visible: number,
): { start: number; end: number; follow: boolean } {
	const maxScroll = Math.max(0, lineCount - visible)
	const start = Math.max(0, Math.min(offset, maxScroll))
	return { start, end: Math.min(lineCount, start + visible), follow: start === maxScroll }
}

/** The steer outcome echo (the picker's e2e-asserted shapes). */
export function steerEchoText(sent: boolean, label: string): string {
	const agent = Locale.titlecase(label)
	return sent
		? t("panel.subagents.echo.steered", { name: agent.toLowerCase() })
		: t("panel.subagents.echo.rejected", { name: agent })
}

/** The stop-all summary (tui-pi viewer.stopAllOne/Many parity). */
export function stopAllSummary(stopped: number): string {
	return stopped === 1 ? t("panel.subagents.stopAll.one") : t("panel.subagents.stopAll.many", { count: String(stopped) })
}

/** Whether a second `x` press within the window completes the double press.
 * The gap must be deliberate: fast enough to be a human double tap (≤600ms),
 * slow enough that a held key's auto-repeat never completes it (≥80ms). */
export function doublePressArmed(lastPress: number, now: number): boolean {
	const gap = now - lastPress
	return lastPress > 0 && gap >= MIN_DOUBLE_PRESS_GAP_MS && gap <= DOUBLE_PRESS_MS
}

// ---------------------------------------------------------------- component --

export function SubagentsViewer(props: {
	/** GETTER prop (reactive-prop law): the session seam (faces read live). */
	seam: SessionSeam
	onClosed?: () => void
}) {
	const panels = usePanels()
	const kitTheme = usePanelTheme()
	const theme = useThemeOptional()
	const dialog = useDialog()

	const [open, setOpen] = useSubagentsViewerOpenState()
	const [views, setViews] = createSignal<SeamSubagentView[]>([])
	const [cursor, setCursor] = createSignal(0)
	const [sortByRounds, setSortByRounds] = createSignal(false)
	const [browsingId, setBrowsingId] = createSignal<string | undefined>(undefined)
	const [tick, setTick] = createSignal(0)
	const [scrollOffset, setScrollOffset] = createSignal(0)
	const [status, setStatus] = createSignal<string | undefined>(undefined)
	const [steerHandle, setSteerHandle] = createSignal<PanelHandle | undefined>(undefined)
	const [steerText, setSteerText] = createSignal("")
	let handle: PanelHandle | undefined
	/**
	 * The transcript layer's handle. Reactive: the transcript key layer is
	 * registered before the layer opens and reads this inside its `enabled`
	 * callback (ADR-0008 `ownsInput`). A plain variable left `enabled` stuck
	 * false — the history-panel `sessionsHandle` law.
	 */
	const [transcriptHandle, setTranscriptHandle] = createSignal<PanelHandle | undefined>(undefined)
	let sequence = 0
	/** Timestamp of the last `x` press on the transcript layer (0 = none). */
	let lastXPress = 0
	let tickTimer: ReturnType<typeof setInterval> | undefined
	let statusTimer: ReturnType<typeof setTimeout> | undefined
	/** P2-4: shift+k latch — one stop-all sweep per keypress, no repeats. */
	let stopAllLatch = false
	onCleanup(() => {
		clearInterval(tickTimer)
		clearTimeout(statusTimer)
	})

	// Live rows: the snapshot now + a push listener for every fold (adoption,
	// round, marker, settle) — the same subscription the picker rides.
	function refreshViews() {
		setViews(props.seam.subagentViews?.() ?? [])
	}

	/** One transient status line (undefined clears); notices auto-clear. */
	function flash(message: string | undefined, autoClearMs?: number) {
		clearTimeout(statusTimer)
		setStatus(message)
		if (autoClearMs !== undefined) {
			statusTimer = setTimeout(() => setStatus(undefined), autoClearMs)
		}
	}

	// ---- list layer ----
	const rows = createMemo(() => {
		void tick() // elapsed re-render on the tick
		const list = [...viewerRows(views())]
		if (sortByRounds()) list.sort((a, b) => b.rounds - a.rounds)
		return list
	})

	function moveCursor(delta: number) {
		const count = rows().length
		if (count === 0) return
		setCursor((index) => (index + delta + count) % count)
	}

	/** K stop-all: one interrupt RPC per RUNNING child (best-effort each).
	 * Latched until the roster shows no more running children — a repeated
	 * shift+k must not re-fire the interrupts (P2-4). */
	function stopAll() {
		const seam = props.seam
		if (seam.interruptChild === undefined) {
			flash(t("panel.subagents.status.stopUnavailable"))
			return
		}
		const targets = views().filter((view) => view.status === "running")
		if (targets.length === 0) {
			stopAllLatch = false
			flash(t("panel.subagents.status.noneRunning"))
			return
		}
		if (stopAllLatch) {
			flash(stopAllSummary(targets.length))
			return
		}
		stopAllLatch = true
		for (const target of targets) {
			void seam.interruptChild(target.id).catch((error: unknown) => {
				flash(t("panel.subagents.status.stopFailed", { error: String(error instanceof Error ? error.message : error).slice(0, 120) }))
			})
		}
		flash(stopAllSummary(targets.length))
	}

	// ---- transcript layer ----
	const browsing = createMemo(() => views().find((view) => view.id === browsingId()))
	/** The child's buffered log, re-read per tick (the pump folds underneath). */
	const transcript = createMemo(() => {
		void tick()
		const id = browsingId()
		if (id === undefined) return []
		const seam = props.seam
		if (browsing()?.mode === "external" || browsing()?.noTranscript === true) return []
		// Keep the receiver: the seam's face is a class method reading a private
		// field. A bare `const face = seam.subagentTranscript; face(id)` loses
		// `this` and crashes the ctrl+g transcript view (F2).
		if (seam.subagentTranscript === undefined) return []
		return seam.subagentTranscript(id)
	})
	/**
	 * LIVE TRANSCRIPT — why the transcript is empty. Method call (not a bare
	 * function reference) keeps the seam's `this` receiver (F2 law).
	 */
	const transcriptStatus = createMemo(() => {
		void tick()
		const id = browsingId()
		if (id === undefined || props.seam.subagentTranscriptStatus === undefined) return undefined
		if (browsing()?.mode === "external" || browsing()?.noTranscript === true) return undefined
		return props.seam.subagentTranscriptStatus(id)
	})
	const emptyTranscriptKey = (): string => {
		const state = transcriptStatus()
		if (state === "read-failed") return "panel.subagents.transcript.readFailed"
		if (state === "not-running") return "panel.subagents.transcript.ended"
		return "panel.subagents.transcript.empty"
	}
	const window = createMemo(() => transcriptWindow(transcript().length, scrollOffset(), TRANSCRIPT_ROWS))

	function startTicking() {
		if (tickTimer !== undefined) return
		tickTimer = setInterval(() => {
			try {
				refreshViews()
				setTick((n) => n + 1)
			} catch {
				/* a throwing tick must never take the process down — skip the frame */
			}
		}, TRANSCRIPT_TICK_MS)
	}

	function stopTicking() {
		clearInterval(tickTimer)
		tickTimer = undefined
	}

	function scrollBy(delta: number) {
		// P1-3: rebase a saturating follow offset onto the real window before
		// stepping (scrollTarget) — a bare `offset + delta` from MAX_SAFE_INTEGER
		// re-clamped to the tail forever and made scroll-up a visual no-op.
		setScrollOffset((offset) => scrollTarget(delta, offset, transcript().length, TRANSCRIPT_ROWS))
	}

	function openTranscript(id: string) {
		setBrowsingId(id)
		setScrollOffset(Number.MAX_SAFE_INTEGER) // start pinned to the tail
		lastXPress = 0
		setStatus(undefined)
		// A direct call opens exactly one layer (the history-panel P0-2 law:
		// an effect watching a signal would re-trigger on the stack's layers).
		setTranscriptHandle(
			panels.open(() => renderTranscript(), {
				id: `subagents-transcript-${++sequence}`,
				title: t("panel.subagents.title.transcript"),
				size: "xlarge",
				onClose: () => {
					setTranscriptHandle(undefined)
					stopTicking()
				},
			}),
		)
		startTicking()
	}

	/** Enter on the transcript: the steer prompt, as a second panel-kit layer
	 *  so the transcript underneath stays visible (dimmed, not covered by the
	 *  opaque full-screen Dialog backdrop). */
	function openSteer() {
		const view = browsing()
		const id = browsingId()
		if (view === undefined || id === undefined) return
		if (steerHandle() !== undefined) return
		if (view.mode === "external" || view.noTranscript === true) {
			flash(t("panel.subagents.status.steerExternal"))
			return
		}
		if (view.status !== "running") {
			flash(t("panel.subagents.status.steerEnded"))
			return
		}
		if (props.seam.steerChild === undefined) {
			flash(t("panel.subagents.status.steerUnavailable"))
			return
		}
		const agent = Locale.titlecase(view.label)
		setSteerText("")
		setSteerHandle(
			panels.open(() => renderSteer(id, view), {
				id: `subagents-steer-${++sequence}`,
				title: t("panel.subagents.dialog.steerTitle", { name: agent }),
				size: "medium",
				onClose: () => setSteerHandle(undefined),
			}),
		)
	}

	/** Submit (or dismiss) the steer layer: trim, close it, then send if non-empty. */
	function submitSteer(id: string, view: SeamSubagentView) {
		const text = steerText().trim()
		steerHandle()?.close()
		if (!text) return
		const sent = props.seam.steerChild!(id, text)
		flash(steerEchoText(sent, view.label))
	}

	function renderSteer(id: string, view: SeamSubagentView) {
		const muted = theme?.text.muted ?? kitTheme().text.muted
		const accent = kitTheme().text.accent ?? muted
		const registerKeys = useControlKeys()
		onMount(() => {
			const dispose = registerKeys({
				enter: () => {
					submitSteer(id, view)
					return true
				},
			})
			if (typeof dispose === "function") onCleanup(dispose)
		})
		return (
			<box flexDirection="column" flexGrow={1}>
				<PanelBody>
					<box flexDirection="row" gap={1} height={1} flexShrink={0}>
						<text fg={accent} wrapMode="none">
							›
						</text>
						<input
							flexGrow={1}
							value={steerText()}
							placeholder={t("panel.subagents.dialog.steerPlaceholder")}
							onInput={(value: string) => setSteerText(value)}
							ref={(renderable: InputRenderable) => {
								setTimeout(() => {
									if (!renderable.isDestroyed) renderable.focus()
								}, 1)
							}}
						/>
					</box>
				</PanelBody>
				<PanelActions hint={t("panel.subagents.hint.steerPrompt")} />
			</box>
		)
	}

	/** `x` on the transcript: a deliberate double press stops the child. */
	function stopChild() {
		const view = browsing()
		const id = browsingId()
		if (view === undefined || id === undefined) return
		const now = Date.now()
		if (!doublePressArmed(lastXPress, now)) {
			lastXPress = now
			flash(t("panel.subagents.status.pressX"))
			return
		}
		lastXPress = 0
		if (view.status !== "running") {
			flash(t("panel.subagents.status.nothingToStop"))
			return
		}
		const seam = props.seam
		// Same receiver law as the transcript face: `interruptChild` is a class
		// method on the real seam, so call it through the object, never bare.
		if (seam.interruptChild === undefined) {
			flash(t("panel.subagents.status.stopUnavailable"))
			return
		}
		void seam.interruptChild(id)
			.then(() => flash(t("panel.subagents.status.stopRequested", { name: Locale.titlecase(view.label) })))
			.catch((error: unknown) => {
				flash(t("panel.subagents.status.stopFailed", { error: String(error instanceof Error ? error.message : error).slice(0, 120) }))
			})
	}

	// ---- open / close (the agents-panel bridge shape) ----
	function finish() {
		stopTicking()
		setOpen(false)
		setStatus(undefined)
		setTimeout(() => props.onClosed?.(), 3)
	}

	createEffect(() => {
		if (!bridgeOpen()) return
		setBridgeOpen(false)
		if (handle !== undefined) return
		refreshViews()
		setCursor(0)
		setSortByRounds(false)
		setBrowsingId(undefined)
		setStatus(undefined)
		stopAllLatch = false
		setOpen(true)
		handle = panels.open(() => renderList(), {
			id: `subagents-${++sequence}`,
			title: t("panel.subagents.title.list"),
			size: "xlarge",
			onClose: () => {
				handle = undefined
				// Closing the list layer from outside (esc pops the stack top —
				// which is the list only when no transcript is up) tears the
				// whole viewer down; the transcript layer pops first on its own.
				if (transcriptHandle() === undefined) finish()
			},
		})
	})

	// ---- hotkeys: the consumer's own Keymap layer (history-panel law) ----
	Keymap.createLayer(() => ({
		mode: "global",
		// ADR-0008: the list layer answers only while its own frame owns the
		// keyboard. `dialog.stack.length === 0` is kept for the no-ownership
		// fallback; under the provider `ownsInput` already covers the dialog.
		enabled: open() && transcriptHandle() === undefined && handle?.ownsInput() === true && dialog.stack.length === 0,
		priority: 2,
		commands: [
			{ bind: "up,k", title: t("panel.subagents.keymap.previous"), group: "Subagents", run: () => moveCursor(-1) },
			{ bind: "down,j", title: t("panel.subagents.keymap.next"), group: "Subagents", run: () => moveCursor(1) },
			{
				bind: "return",
				title: t("panel.subagents.keymap.openTranscript"),
				group: "Subagents",
				run: () => {
					const row = rows()[cursor()]
					if (row !== undefined) openTranscript(row.id)
					return true
				},
			},
			{
				bind: "s",
				title: t("panel.subagents.keymap.sort"),
				group: "Subagents",
				run: () => {
					setSortByRounds((value) => !value)
					return true
				},
			},
			{ bind: "shift+k", title: t("panel.subagents.keymap.stopAll"), group: "Subagents", run: stopAll },
		],
	}))

	Keymap.createLayer(() => ({
		mode: "global",
		enabled: open() && transcriptHandle()?.ownsInput() === true && dialog.stack.length === 0,
		priority: 2,
		commands: [
			{ bind: "up,k", title: t("panel.subagents.keymap.scrollUp"), group: "Subagents", run: () => scrollBy(-1) },
			{ bind: "down,j", title: t("panel.subagents.keymap.scrollDown"), group: "Subagents", run: () => scrollBy(1) },
			...(viewerCanSteer(browsing()) ? [{ bind: "return", title: t("panel.subagents.keymap.steer"), group: "Subagents", run: openSteer }] : []),
			...(viewerCanStop(browsing()) ? [{ bind: "x", title: t("panel.subagents.keymap.stopTwice"), group: "Subagents", run: stopChild }] : []),
		],
	}))

	// ---- rendering ----
	function clip(text: string, width: number): string {
		if (width <= 0) return ""
		return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`
	}

	const bodyWidth = 110

	function headerText(view: SeamSubagentView | undefined, now: number): string {
		if (view === undefined) return t("panel.subagents.header.fallback")
		const status =
			view.status === "running"
				? t("panel.subagents.status.running")
				: view.status === "completed"
					? t("panel.subagents.status.completed")
					: view.status === "failed"
						? t("panel.subagents.status.failed")
						: view.status === "interrupted"
							? t("panel.subagents.status.interrupted")
							: view.status === "unknown"
								? t("panel.subagents.status.unknown")
								: t("panel.subagents.status.cancelled")
		if (view.mode === "external" || view.noTranscript === true) {
			return clip(`${t("panel.subagents.row.external")} ${Locale.titlecase(view.label)} · ${status}`, bodyWidth)
		}
		const elapsed = rowElapsedText(view, now)
		const rounds = t("panel.subagents.row.rounds", { count: String(view.rounds) })
		const parts = [`${Locale.titlecase(view.label)} · ${status} · ${rounds}`]
		if (elapsed !== undefined) parts.push(elapsed)
		if (view.model !== undefined) parts.push(view.model)
		return clip(parts.join(" · "), bodyWidth)
	}

	function renderList() {
		const muted = theme?.text.muted ?? kitTheme().text.muted
		const accent = kitTheme().text.accent ?? muted
		const list = rows()
		const start = Math.max(0, Math.min(cursor() - LIST_ROWS + 1, Math.max(0, list.length - LIST_ROWS)))
		return (
			<box flexDirection="column" flexGrow={1}>
				<PanelBody>
					<Show
						when={list.length > 0}
						fallback={
							<text fg={muted} wrapMode="none">
								{t("panel.subagents.empty.none")}
							</text>
						}
					>
						<For each={list.slice(start, start + LIST_ROWS)}>
							{(row, index) => {
								const at = () => start + index()
								return (
									<box height={1} flexShrink={0}>
										<text fg={at() === cursor() ? accent : muted} wrapMode="none">
											{clipToWidth(
												`${at() === cursor() ? "› " : "  "}${viewerRowText(row, undefined, rowElapsedText(row, Date.now()))}`,
												bodyWidth,
											)}
										</text>
									</box>
								)
							}}
						</For>
					</Show>
					<Show when={status() !== undefined}>
						<text fg={kitTheme().text.warning} wrapMode="none">
							{clip(status()!, bodyWidth)}
						</text>
					</Show>
				</PanelBody>
				<PanelActions hint={sortByRounds() ? t("panel.subagents.hint.listSorted") : t("panel.subagents.hint.list")} />
			</box>
		)
	}

	function renderTranscript() {
		const muted = theme?.text.muted ?? kitTheme().text.muted
		const base = theme?.text.base ?? kitTheme().text.base
		const view = browsing()
		const external = view?.mode === "external" || view?.noTranscript === true
		const facePresent = props.seam.subagentTranscript !== undefined
		const lines = transcript()
		const win = window()
		return (
			<box flexDirection="column" flexGrow={1}>
				<PanelBody>
					<text fg={kitTheme().text.accent ?? base} wrapMode="none">
						{clipToWidth(headerText(view, Date.now()), bodyWidth)}
					</text>
					<Show
						when={!external}
						fallback={
							<text fg={muted} wrapMode="none">
								{view === undefined ? t("panel.subagents.transcript.externalEmpty") : clipToWidth(externalDetailText(view), bodyWidth)}
							</text>
						}
					>
						<Show
							when={facePresent}
						fallback={
							<text fg={muted} wrapMode="none">
								{t("panel.subagents.transcript.unavailable")}
							</text>
						}
					>
							<Show
								when={lines.length > 0}
								fallback={
									<text fg={muted} wrapMode="none">
										{t(emptyTranscriptKey())}
									</text>
								}
							>
							<For each={lines.slice(win.start, win.end)}>
								{(line) => (
									<box height={1} flexShrink={0}>
										<text fg={base} wrapMode="none">
											{clipToWidth(line === "" ? " " : line, bodyWidth)}
										</text>
									</box>
								)}
							</For>
							<Show when={lines.length > TRANSCRIPT_ROWS}>
								<box height={1} flexShrink={0}>
									<text fg={muted} wrapMode="none">
										{`${win.start + 1}-${win.end}/${lines.length}${win.follow ? t("panel.subagents.transcript.following") : t("panel.subagents.transcript.detached")}`}
									</text>
								</box>
								</Show>
								</Show>
						</Show>
					</Show>
				<Show when={status() !== undefined}>

						<text fg={kitTheme().text.warning} wrapMode="none">

							{clip(status()!, bodyWidth)}
						</text>
					</Show>
				</PanelBody>
				<PanelActions hint={transcriptHint(view)} />
			</box>
		)
	}

	// Mount-time subscription (the picker law): subscribing keeps THIS face's
	// adapter folding the live snapshot; the body also feeds the local rows.
	if (props.seam.onSubagentViews) {
		onCleanup(
			props.seam.onSubagentViews((next) => {
				setViews(next)
			}),
		)
	}

	// The component paints nothing itself — the layers ride the panel stack
	// (the history-panel shape; renderList/renderTranscript are the payloads).
}
