/**
 * PluginsPanel — the /plugins manager panel (panel-kit split modal).
 *
 * The panel drives the host's pluginManager face through the seam — the
 * SAME service the web profile's plugin-management page drives
 * (`ctx.remote.pluginManager` in dsh-client-ui-plugin-manager):
 * `pluginBundles()` lists the bundles with real enablement, Enter/space
 * toggles `setPluginBundleEnabled` (the host persists the selection AND
 * tries a live apply — the notice says which), `d` uninstalls
 * `removePluginBundle` behind a confirm, `i` installs a spec (inspect
 * preview → confirm → install). The state column reflects the real
 * enabled flag (on / off / available + error / read-only badges).
 *
 * Layout (4 explicit regions inside a panel-kit xlarge modal):
 *   1. Toolbar        — `/` filter bar or `i` install input + enabled/shown stats
 *                       (+ honest degrade banner when manager is unavailable)
 *   2. List pane      — column header (`BUNDLE` / `STATE` + `cursor/total`) +
 *                       scrollable `<scrollbox>` rendering ALL visible rows
 *                       (synced to cursor via `syncPluginScrollBox`)
 *   3. Inspector pane — selected plugin metadata (version/status/scope),
 *                       scrollable Description/README, and context Actions
 *   4. Footer         — status/progress banner + `PanelActions` key legend
 *
 * NOTICE SEMANTICS (the reference's pluginChangeNotice parity): a change
 * whose `application` is `restart-required` was PERSISTED but takes effect
 * only at the next host start — the status line states that explicitly;
 * `applied` is live on the running host.
 */
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor, type JSX } from "solid-js"
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import { SyntaxStyle, TextAttributes } from "@opentui/core"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import {
	PanelActions,
	PanelBody,
	resolvePanelChrome,
	resolvePanelWidth,
	useControlKeys,
	usePanelTheme,
	usePanels,
	type PanelHandle,
} from "@aiwayds/dsh-opentui-kit"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { useDialog } from "../../ui/dialog"
import { createSyntaxStyleMemo, useThemeOptional, useThemesOptional } from "../../context/theme"
import { successColor, warningColor } from "../../skin/semantic"
import { createPluginWriteConfirm } from "../../seams/session"
import type {
	PluginWriteConfirm,
	SeamInstallProgress,
	SeamPluginBundleRow,
	SeamPluginChange,
	SeamPluginDetail,
	SeamPluginInspection,
	SessionSeam,
} from "../../seams/session"

const [bridgeOpen, setBridgeOpen] = createSignal(false)
// Module-scope open state: the session sidebar Esc layer (priority 10)
// yields while the panel owns the screen.
const [panelOpen, setPanelOpen] = createSignal(false)
/** Whether the /plugins manager is on screen. */
export const pluginsPanelOpen = panelOpen

/** Open the plugins manager panel (the /plugins command path). */
export function openPluginsPanel(): void {
	setBridgeOpen(true)
}

/**
 * The panel's module-scope open state. Unmount resets it: the sidebar's
 * priority-10 Esc layer yields on this signal, so a stale `true` would leave
 * Esc dead for the rest of the session.
 */
export function usePluginsPanelOpenState() {
	onCleanup(() => setPanelOpen(false))
	return [pluginsPanelOpen, setPanelOpen] as const
}

/** Legacy listing row (batch F7a): the bare name@version pair. */
export type PluginRow = { name: string; version: string }

/** The bundle face the panel renders (the seam row + derived flags). */
export type PluginBundleView = {
	name: string
	version: string
	/** Name + @version when a version is known (the BUNDLE column). */
	label: string
	enabled: boolean
	installed: boolean
	optional: boolean
	removable: boolean
	/** Enter/space may toggle (no read-only reason, no load error). */
	toggleable: boolean
	readOnlyReason?: string
	error?: string
	/** 025-w2-2 honest degrade: enabled is unknowable (phase-1 local fallback). */
	stateUnknown?: boolean
}

/** The mutations the panel drives (structurally the seam's optional faces). */
export type PluginChange = SeamPluginChange
export type PluginInspection = SeamPluginInspection

/** One rendered table line: the name@version bundle id, then the state. */
export function formatPluginLine(row: PluginRow): string {
	return `${row.name}@${row.version}`
}

/** A rejection's short message for the status line (Error.message or the
 * stringified value, clipped to a row width). */
function errorMessage(error: unknown): string {
	return String(error instanceof Error ? error.message : error).slice(0, 90)
}

/** Clip a single-line string cleanly with an ellipsis when exceeding `width`. */
function clipText(text: string, width: number): string {
	if (width <= 0) return ""
	if (text.length <= width) return text
	if (width === 1) return "…"
	return `${text.slice(0, width - 1)}…`
}

/** Clamp a cursor index into `[0, total - 1]`. */
export function clampPluginCursor(index: number, total: number): number {
	if (total <= 0) return 0
	return Math.max(0, Math.min(index, total - 1))
}

/** Pure scroll-window projection for tests & scrollbar-free summaries. */
export function computePluginScrollWindow(
	total: number,
	cursor: number,
	viewportRows: number,
): { start: number; end: number; hasAbove: boolean; hasBelow: boolean } {
	if (total <= 0) return { start: 0, end: 0, hasAbove: false, hasBelow: false }
	const rows = Math.max(1, viewportRows)
	const clamped = clampPluginCursor(cursor, total)
	if (total <= rows) return { start: 0, end: total, hasAbove: false, hasBelow: false }
	const half = Math.floor(rows / 2)
	const start = Math.max(0, Math.min(clamped - half, total - rows))
	const end = Math.min(total, start + rows)
	return { start, end, hasAbove: start > 0, hasBelow: end < total }
}

/** Keep the highlighted bundle row visible inside its `<scrollbox>` viewport. */
export function syncPluginScrollBox(box: ScrollBoxRenderable | undefined, index: number, total: number): void {
	if (box === undefined || box.isDestroyed || total <= 0) return
	const clamped = clampPluginCursor(index, total)
	const child = box.getChildren()[clamped]
	if (child !== undefined) {
		box.scrollChildIntoView(child, { align: "nearest" })
		return
	}
	const vpHeight = Math.max(1, box.viewport.height || box.height || 1)
	const top = box.scrollTop
	if (clamped < top) {
		box.scrollTo(clamped)
	} else if (clamped >= top + vpHeight) {
		box.scrollTo(clamped - vpHeight + 1)
	}
}

/** The rows surviving the filter: a case-insensitive substring over the
 * rendered `name@version` line (the reference's own `/` filter shape). */
export function filterPluginRows<T extends PluginRow>(rows: readonly T[], query: string): T[] {
	const needle = query.trim().toLowerCase()
	if (!needle) return [...rows]
	return rows.filter((row) => formatPluginLine(row).toLowerCase().includes(needle))
}

/** STATE column text of one bundle: on/off/available + error/readonly badges
 * (the reference's bundleStateText parity). */
export function bundleStateText(row: {
	installed: boolean
	optional: boolean
	enabled: boolean
	readOnlyReason?: string
	error?: string
	/** 025-w2-2 honest degrade — enabled is unknowable, never paint on/off. */
	stateUnknown?: boolean
}): string {
	// W2-2: a phase-1 local-manifest fallback row has NO real enablement. Say so
	// instead of fabricating "off" (plan §5.2 honest degrade, no fake enabled).
	if (row.stateUnknown === true) return t("panel.plugins.state.unknown")
	const base =
		!row.installed && row.optional ? t("panel.plugins.state.available") : row.enabled ? t("panel.plugins.state.on") : t("panel.plugins.state.off")
	if (row.error !== undefined && row.error !== "") return t("panel.plugins.state.error", { state: base })
	if (row.readOnlyReason !== undefined && row.readOnlyReason !== "") return t("panel.plugins.state.readOnly", { state: base })
	return base
}

function pluginStateGlyph(row: PluginBundleView): string {
	if (row.error !== undefined && row.error !== "") return "⚠"
	if (row.stateUnknown === true) return "?"
	if (!row.installed && row.optional) return "◌"
	return row.enabled ? "●" : "○"
}

/**
 * Bundle rows for the table: alphabetical by name (the reference's own
 * ordering), with the derived toggleable flag (the host's readOnlyReason or
 * a listing error forbids a toggle).
 */
export function pluginBundleViews(bundles: readonly SeamPluginBundleRow[]): PluginBundleView[] {
	return [...bundles]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((bundle) => ({
			name: bundle.name,
			version: bundle.version ?? "",
			label:
				bundle.version !== undefined && bundle.version !== "" ? `${bundle.name}@${bundle.version}` : bundle.name,
			enabled: bundle.enabled === true,
			installed: bundle.installed === true,
			optional: bundle.optional === true,
			removable: bundle.removable === true,
			// A stateUnknown (phase-1 fallback) row can never be toggled — its
			// real enablement is unknowable without the manager service.
			toggleable: bundle.stateUnknown !== true && bundle.readOnlyReason === undefined && (bundle.error === undefined || bundle.error === ""),
			readOnlyReason: bundle.readOnlyReason,
			error: bundle.error,
			stateUnknown: bundle.stateUnknown,
		}))
}

/** Legacy rows → views (a seam without the bundle face keeps the F7a
 * listing honest: loaded plugins render "on" and nothing is toggleable —
 * the enablement truth is unknowable without the bundle face, so the
 * derived toggleable flag is forced off). */
export function legacyPluginViews(rows: readonly PluginRow[]): PluginBundleView[] {
	return pluginBundleViews(
		[...rows].map((row) => ({
			name: row.name,
			version: row.version,
			enabled: true,
			installed: true,
			optional: false,
			removable: false,
		})),
	).map((view) => ({ ...view, toggleable: false }))
}

/**
 * Status-line wording of one ChangeResult — the reference's
 * pluginChangeNotice parity. `restart-required` states the host-restart
 * limitation explicitly (the change was saved, the running host keeps the
 * old set until it restarts).
 */
export function pluginChangeNotice(change: PluginChange): string {
	const target = change.target
	switch (change.application) {
		case "applied":
			return t("panel.plugins.notice.applied", { target })
		case "restart-required":
			return t("panel.plugins.notice.restartRequired", { target })
		case "overridden":
			return t("panel.plugins.notice.overridden", { target })
		case "failed":
			return change.error
				? t("panel.plugins.notice.failed", { target, error: change.error })
				: t("panel.plugins.notice.failedNoError", { target })
		case "cancelled":
			return t("panel.plugins.notice.cancelled", { target })
	}
}

/** The install confirm's body from an accepted inspection. */
export function installPreviewLine(inspection: Extract<PluginInspection, { status: "accepted" }>): string {
	const spec = `${inspection.name ?? "spec"}${inspection.version !== undefined && inspection.version !== "" ? `@${inspection.version}` : ""}`
	return inspection.bundle === false ? t("panel.plugins.preview.notBundle", { spec }) : spec
}

/**
 * 025-w2-3 — the three confirm-modal elements the write discipline requires
 * (plan §5.2 / review §4 item 4): the write OBJECT, its CONSEQUENCE, and an
 * explicit CANCEL item. These pure helpers make each element machine-assertable
 * in a unit test (no dialog/transport needed). Esc=cancel / enter=confirm is
 * the panel-kit confirm layer's keymap; the confirm layer shows these lines.
 */
export function writeConfirmObject(operation: string, target: string): string {
	return t("panel.plugins.confirm.object", { operation: t(`panel.plugins.confirm.op.${operation}`), target })
}
export function writeConfirmConsequence(operation: string): string {
	return t(`panel.plugins.confirm.consequence.${operation}`)
}

/**
 * 025-w2-3 — `setVersionExemption(acceptRisk=true)` risk text (host manifest:
 * "Required true for grants after the user accepts possible crashes and data
 * loss"). Pure so a test can assert the risk wording is present ONLY on a grant
 * with acceptRisk=true, never on a clear or a non-risk grant.
 */
export function versionExemptionRiskLine(enabled: boolean, acceptRisk: boolean): string | undefined {
	if (enabled && acceptRisk) return t("panel.plugins.confirm.risk.versionExemption")
	return undefined
}

/** 025-w2-3 — a remove/update dry-run line from an inspected spec (review §4). */
export function writeDryRunLine(operation: "remove" | "update", inspection: PluginInspection): string {
	if (inspection.status === "refused") {
		return t("panel.plugins.dryRun.refused", { problem: inspection.problem, reason: inspection.reason })
	}
	const label = installPreviewLine(inspection)
	return t("panel.plugins.dryRun.accepted", { operation: t(`panel.plugins.confirm.op.${operation}`), spec: label })
}

/** 025-w2-3c — one-line projection of an install progress state (pure, testable).
 *  The three-semantic states are running / cancelled / failed; `done` is the
 *  successful terminal, `unknown` is the honest non-success fallback. */
export function installProgressLine(progress: SeamInstallProgress): string {
	switch (progress.state) {
		case "running": return t("panel.plugins.progress.running")
		case "cancelled": return t("panel.plugins.progress.cancelled", { target: progress.target || progress.requestId })
		case "failed": return t("panel.plugins.progress.failed", { target: progress.target || progress.requestId, error: progress.error ?? "?" })
		case "done": return t("panel.plugins.progress.done", { target: progress.target || progress.requestId })
		case "unknown": return t("panel.plugins.progress.unknown")
	}
}

/**
 * 025-w3-2 (W2-3 S-1) — bounded live-view poll over the `waitForInstall` seam
 * face.
 */
export const PROGRESS_POLL_INTERVAL_MS = 250
export const PROGRESS_POLL_MAX_TICKS = 120
/** Bounded grace for the face-driven projection to land after the primary RPC. */
export const PROGRESS_SETTLE_GRACE_MS = 80

export async function pollInstallFace(
	wait: (requestId: string, confirm: PluginWriteConfirm) => Promise<SeamInstallProgress>,
	requestId: string,
	confirm: PluginWriteConfirm,
	emit: (progress: SeamInstallProgress) => void,
	stop: () => boolean,
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
	for (let tick = 0; tick < PROGRESS_POLL_MAX_TICKS; tick++) {
		if (stop()) return
		let progress: SeamInstallProgress
		try {
			progress = await wait(requestId, confirm)
		} catch {
			return // seam/transport failure: the primary install reply owns the terminal state
		}
		if (stop()) return
		emit(progress)
		if (progress.state !== "running") return
		await sleep(PROGRESS_POLL_INTERVAL_MS)
	}
}

/**
 * 025-w2-2 — the detail view's one-line preview of a `readBundleDetail`
 * document. Pure (no seam/transport), so the answer-bearing `.ans` assertion
 * and a unit test can share the exact extraction rule. Strips markdown headers
 * (they are decoration, not the document's answer-bearing content).
 */
export function pluginDetailPreview(detail: SeamPluginDetail | undefined, loading: boolean): string {
	if (loading) return t("panel.plugins.detail.loading")
	if (detail === undefined) return t("panel.plugins.detail.unavailable")
	if (detail.status === "none") return t("panel.plugins.detail.none")
	const lines = detail.markdown
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))
	const preview = lines.slice(0, 2).join(" ").slice(0, 180)
	return preview === "" ? t("panel.plugins.detail.none") : preview
}

/** Multi-line detail lines for the scrollable inspector pane. */
export function pluginDetailLines(detail: SeamPluginDetail | undefined, loading: boolean): string[] {
	if (loading) return [t("panel.plugins.detail.loading")]
	if (detail === undefined) return [t("panel.plugins.detail.unavailable")]
	if (detail.status === "none") return [t("panel.plugins.detail.none")]
	const out: string[] = []
	let lastBlank = true
	for (const raw of detail.markdown.split("\n")) {
		const trimmed = raw.trimEnd()
		const clean = trimmed.replace(/^#{1,6}\s+/, "").trim()
		if (clean === "") {
			if (!lastBlank) {
				out.push("")
				lastBlank = true
			}
			continue
		}
		out.push(trimmed.replace(/^#{1,6}\s+/, ""))
		lastBlank = false
	}
	while (out.length > 0 && out[out.length - 1] === "") out.pop()
	return out.length === 0 ? [t("panel.plugins.detail.none")] : out
}

/**
 * Raw detail markdown when a document is actually present — the inspector pane
 * renders it through `<markdown>` (same face as the transcript) instead of the
 * header-stripped plain text. `undefined` for loading / unavailable / none
 * states, which stay plain state lines (`pluginDetailLines`).
 */
export function pluginDetailMarkdown(detail: SeamPluginDetail | undefined, loading: boolean): string | undefined {
	if (loading || detail === undefined || detail.status !== "found") return undefined
	return detail.markdown.trim() !== "" ? detail.markdown : undefined
}

/**
 * Reactive visibility of the honest-degrade banner (W2-2 C-1).
 */
export function createDegradedMemo(
	available: () => boolean | undefined,
	refreshTick: Accessor<number>,
): Accessor<boolean> {
	return createMemo(() => {
		void refreshTick()
		return available() === false
	})
}

// ---------------------------------------------------------------------------
// Modal body (rendered inside panel-kit stack)
// ---------------------------------------------------------------------------

type ToggleConfirm = { name: string; enabled: boolean }
type RemoveConfirm = { name: string; version: string }
type InstallConfirm = { spec: string; accepted: Extract<PluginInspection, { status: "accepted" }> }

/**
 * One panel-kit confirm layer for the panel's writes. panels.confirm opens a
 * stack layer above this panel; at depth >= 1 the stack paints no scrim on the
 * confirm layer and dims this panel instead of replacing it, so the plugin
 * rows stay visible while confirming (opentui #837 / A-2).
 */
function PanelConfirm(props: {
	title: string
	message: string
	confirmLabel: string
	cancelLabel: string
	onConfirm: () => void
	onDone: () => void
}): JSX.Element {
	const panels = usePanels()
	let requested = false
	onMount(() => {
		if (requested) return
		requested = true
		void panels
			.confirm({
				title: props.title,
				message: props.message,
				confirmLabel: props.confirmLabel,
				cancelLabel: props.cancelLabel,
				tone: "warning",
			})
			.then((confirmed) => {
				if (confirmed) props.onConfirm()
				props.onDone()
			})
	})
	return <box height={0} flexShrink={0} />
}

function PluginsPanelBody(props: {
	seam: SessionSeam
	open: Accessor<boolean>
	refreshTick: Accessor<number>
	bumpRefresh: () => void
	layerHandle: PanelHandle | undefined
	onRequestClose: () => void
}): JSX.Element {
	const theme = useThemeOptional()
	const themes = useThemesOptional()
	const renderer = useRenderer()
	const kitTheme = usePanelTheme()
	const dialog = useDialog()
	const dimensions = useTerminalDimensions()
	// Transcript's syntax-style fallback chain: host themes win, else a bare
	// native-scene style keeps markdown highlights working (memoized so native
	// SyntaxStyle handles aren't recreated & leaked across reactive reads).
	const fallbackDetailSyntax = themes
		? undefined
		: createSyntaxStyleMemo(() => SyntaxStyle.fromStyles({}, renderer.nativeScene))
	const detailSyntaxStyle = () => themes?.currentSyntax() ?? fallbackDetailSyntax!()

	const [filterOpen, setFilterOpen] = createSignal(false)
	const [filter, setFilter] = createSignal("")
	const [cursor, setCursor] = createSignal(0)
	const [busy, setBusy] = createSignal(false)
	const [status, setStatus] = createSignal<string | undefined>(undefined)
	const [installOpen, setInstallOpen] = createSignal(false)
	const [installText, setInstallText] = createSignal("")
	const [detail, setDetail] = createSignal<SeamPluginDetail | undefined>(undefined)
	const [detailLoading, setDetailLoading] = createSignal(false)
	const [installProgress, setInstallProgress] = createSignal<SeamInstallProgress | undefined>(undefined)
	const [cancelArmed, setCancelArmed] = createSignal(false)
	const [toggleConfirm, setToggleConfirm] = createSignal<ToggleConfirm | undefined>(undefined)
	const [removeConfirm, setRemoveConfirm] = createSignal<RemoveConfirm | undefined>(undefined)
	const [installConfirm, setInstallConfirm] = createSignal<InstallConfirm | undefined>(undefined)

	let listScroll: ScrollBoxRenderable | undefined
	let detailScroll: ScrollBoxRenderable | undefined
	let statusTimer: ReturnType<typeof setTimeout> | undefined
	let progressTimer: ReturnType<typeof setInterval> | undefined

	onCleanup(() => {
		clearTimeout(statusTimer)
		if (progressTimer !== undefined) clearInterval(progressTimer)
	})

	const ownsInput = () => props.layerHandle?.ownsInput() === true && dialog.stack.length === 0

	/** One status line; notices auto-clear (the reference's flash parity). */
	function flash(message: string, autoClearMs?: number) {
		clearTimeout(statusTimer)
		setStatus(message)
		if (autoClearMs !== undefined) {
			statusTimer = setTimeout(() => setStatus(undefined), autoClearMs)
		}
	}

	const bundles = createMemo<PluginBundleView[]>(() => {
		void props.open()
		void props.refreshTick()
		try {
			const seam = props.seam
			if (typeof seam.pluginBundles === "function") return pluginBundleViews(seam.pluginBundles())
			if (typeof seam.plugins === "function") return legacyPluginViews(seam.plugins())
			return []
		} catch {
			return []
		}
	})
	const visible = createMemo(() => filterPluginRows(bundles(), filter()))
	const enabledCount = createMemo(() => bundles().filter((row) => row.enabled).length)
	const current = createMemo(() => {
		const rows = visible()
		return rows[clampPluginCursor(cursor(), rows.length)]
	})

	createEffect(() => {
		const count = visible().length
		if (count === 0) {
			if (cursor() !== 0) setCursor(0)
		} else if (cursor() >= count) {
			setCursor(count - 1)
		}
	})

	// Keep the list scrollbox synced to the cursor whenever selection, filter, or
	// bundle count changes.
	createEffect(() => {
		const count = visible().length
		const idx = clampPluginCursor(cursor(), count)
		void props.open()
		syncPluginScrollBox(listScroll, idx, count)
	})

	// 025-w2-2 — the selected row's detail document via the real manager face.
	createEffect(() => {
		const row = current()
		const manager = props.seam.pluginsManager
		if (row === undefined || typeof manager?.readBundleDetail !== "function" || manager.available?.() !== true) {
			setDetail(undefined)
			setDetailLoading(false)
			return
		}
		const name = row.name
		let stale = false
		onCleanup(() => { stale = true })
		setDetailLoading(true)
		void manager.readBundleDetail(name, "en")
			.then((d) => {
				if (!stale) {
					setDetail(d)
					detailScroll?.scrollTo(0)
				}
			})
			.catch(() => { if (!stale) setDetail(undefined) })
			.finally(() => { if (!stale) setDetailLoading(false) })
	})

	const degraded = createDegradedMemo(
		() => props.seam.pluginsManager?.available?.(),
		props.refreshTick,
	)

	function moveCursor(delta: number) {
		const count = visible().length
		if (count === 0) return
		setCursor(clampPluginCursor(cursor() + delta, count))
	}

	function jumpCursor(target: number) {
		const count = visible().length
		if (count === 0) return
		setCursor(clampPluginCursor(target, count))
	}

	function refreshAfterWrite() {
		if (typeof props.seam.refreshPluginBundles === "function") {
			void props.seam.refreshPluginBundles()
				.then(() => props.bumpRefresh())
				.catch(() => props.bumpRefresh())
		} else {
			props.bumpRefresh()
		}
	}

	/** Enter/space: toggle the selected bundle on/off — ALWAYS behind a confirm
	 *  modal (plan §5.2: setEnabled must not fire silently / R6). The confirm
	 *  token is minted ONLY in onConfirm, so Escape/cancel cannot fire a write. */
	function toggle(row: PluginBundleView | undefined) {
		if (row === undefined || busy()) return
		if (typeof props.seam.setPluginBundleEnabled !== "function") {
			flash(t("panel.plugins.status.toggleUnavailable", { name: row.name }), 4000)
			return
		}
		if (!row.toggleable) {
			flash(
				row.readOnlyReason
					? t("panel.plugins.status.readOnlyReason", { name: row.name, reason: row.readOnlyReason })
					: t("panel.plugins.status.readOnly", { name: row.name }),
				4000,
			)
			return
		}
		setToggleConfirm({ name: row.name, enabled: !row.enabled })
	}

	async function toggleApply(name: string, enabled: boolean, operation: string) {
		if (busy()) return
		if (typeof props.seam.setPluginBundleEnabled !== "function") return
		setBusy(true)
		flash(t(enabled ? "panel.plugins.status.enabling" : "panel.plugins.status.disabling", { name }))
		try {
			const change = await props.seam.setPluginBundleEnabled(name, enabled, createPluginWriteConfirm(operation))
			flash(pluginChangeNotice(change), 6000)
			refreshAfterWrite()
		} catch (error) {
			flash(t("panel.plugins.status.changeFailed", { name, error: errorMessage(error) }), 8000)
		} finally {
			setBusy(false)
		}
	}

	/** `d`: uninstall behind a confirm. */
	function confirmRemove(row: PluginBundleView | undefined) {
		if (row === undefined || busy()) return
		if (!row.removable) {
			flash(t("panel.plugins.status.notRemovable", { name: row.name }), 4000)
			return
		}
		setRemoveConfirm({ name: row.name, version: row.version })
	}

	async function remove(name: string, operation: string) {
		if (busy()) return
		if (typeof props.seam.removePluginBundle !== "function") return
		setBusy(true)
		flash(t("panel.plugins.status.uninstalling", { name }))
		try {
			const change = await props.seam.removePluginBundle(name, createPluginWriteConfirm(operation))
			flash(pluginChangeNotice(change), 8000)
			refreshAfterWrite()
		} catch (error) {
			flash(t("panel.plugins.status.changeFailed", { name, error: errorMessage(error) }), 8000)
		} finally {
			setBusy(false)
		}
	}

	/** `i`: spec input → inspect preview → confirm → install. */
	function beginInstall() {
		if (busy()) return
		if (typeof props.seam.installPluginSpec !== "function") {
			flash(t("panel.plugins.status.installUnavailable"), 4000)
			return
		}
		setInstallText("")
		setInstallOpen(true)
	}

	/** The install input's commit: inspect, preview, then confirm-install. */
	async function commitInstall() {
		const spec = installText().trim()
		if (spec === "") {
			flash(t("panel.plugins.status.specRequired"), 4000)
			return
		}
		setInstallOpen(false)
		setInstallText("")
		if (busy()) return
		if (typeof props.seam.inspectPluginSpec !== "function") return
		setBusy(true)
		flash(t("panel.plugins.status.inspecting", { spec }))
		let inspection: PluginInspection
		try {
			inspection = await props.seam.inspectPluginSpec(spec)
		} catch (error) {
			flash(t("panel.plugins.status.cannotInstall", { spec, error: errorMessage(error) }), 8000)
			return
		} finally {
			setBusy(false)
		}
		if (inspection.status === "refused") {
			flash(t("panel.plugins.status.cannotInstallRefused", { spec, problem: inspection.problem, reason: inspection.reason }), 8000)
			return
		}
		setInstallConfirm({ spec, accepted: inspection })
	}

	async function install(spec: string, operation: string) {
		if (busy()) return
		if (typeof props.seam.installPluginSpec !== "function") return
		const requestId = `ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
		setBusy(true)
		setInstallProgress({ state: "running", requestId })
		setCancelArmed(true)
		flash(t("panel.plugins.status.installing", { spec }))

		const confirm = createPluginWriteConfirm(operation)
		let terminalLanded = false
		let pollStopped = false
		const land = (progress: SeamInstallProgress) => {
			if (terminalLanded) return
			setInstallProgress(progress)
			if (progress.state !== "running") terminalLanded = true
		}
		const pollDone = typeof props.seam.waitForInstall === "function"
			? pollInstallFace(
					(rid, cf) => props.seam.waitForInstall!(rid, cf),
					requestId,
					confirm,
					land,
					() => pollStopped,
				)
			: Promise.resolve()
		try {
			const change = await props.seam.installPluginSpec(spec, confirm, requestId)
			await Promise.race([
				pollDone,
				new Promise<void>((resolve) => setTimeout(resolve, PROGRESS_SETTLE_GRACE_MS)),
			])
			pollStopped = true
			land(terminalProgress(change, requestId))
			flash(pluginChangeNotice(change), 8000)
			refreshAfterWrite()
		} catch (error) {
			pollStopped = true
			land({ state: "failed", requestId, target: spec, error: errorMessage(error) })
			flash(t("panel.plugins.status.changeFailed", { name: spec, error: errorMessage(error) }), 8000)
		} finally {
			pollStopped = true
			void pollDone
			setCancelArmed(false)
			setBusy(false)
			if (progressTimer !== undefined) clearInterval(progressTimer)
			progressTimer = setInterval(() => {
				setInstallProgress(undefined)
				if (progressTimer !== undefined) clearInterval(progressTimer)
				progressTimer = undefined
			}, 6000)
		}
	}

	function terminalProgress(change: SeamPluginChange, requestId: string): SeamInstallProgress {
		if (change.application === "cancelled") return { state: "cancelled", requestId, target: change.target }
		if (change.application === "failed") return { state: "failed", requestId, target: change.target, error: change.error }
		return { state: "done", requestId, target: change.target }
	}

	function cancelActiveInstall() {
		const progress = installProgress()
		if (!cancelArmed() || progress === undefined || typeof props.seam.cancelInstall !== "function") return
		const requestId = progress.requestId
		void props.seam.cancelInstall(requestId, createPluginWriteConfirm("cancelInstall"))
			.then((result) => {
				flash(t("panel.plugins.progress.cancelResult", { status: result.status }), 6000)
				if (result.status === "cancelled") setInstallProgress({ state: "cancelled", requestId, target: requestId })
			})
			.catch((error) => flash(t("panel.plugins.status.changeFailed", { name: requestId, error: errorMessage(error) }), 8000))
	}

	function refocusList() {
		setTimeout(() => {
			if (listScroll !== undefined && !listScroll.isDestroyed) listScroll.focus()
		}, 1)
	}

	// Layout measurements derived from terminal dimensions & xlarge panel chrome.
	const frameWidth = createMemo(() => resolvePanelWidth("xlarge", undefined, dimensions().width))
	const bodyWidth = createMemo(() => {
		const inner = Math.max(1, frameWidth() - 2)
		const compactMetrics = inner < 64 || dimensions().height - 6 < 20
		return Math.max(24, inner - (compactMetrics ? 2 : 6))
	})
	const splitMode = createMemo(() => bodyWidth() >= 70 && dimensions().height >= 16)
	const leftPaneWidth = createMemo(() =>
		splitMode() ? Math.max(30, Math.floor(bodyWidth() * 0.5)) : bodyWidth(),
	)
	const rightPaneWidth = createMemo(() =>
		splitMode() ? Math.max(24, bodyWidth() - leftPaneWidth() - 1) : bodyWidth(),
	)
	// Panel outer maxHeight = dimensions().height - 4; Panel chrome (border 2 +
	// paddingTop/Bottom 2 + layered title/rule/subtitle 3) = 7 -> innerPanelRows = h - 11.
	const innerPanelRows = createMemo(() => Math.max(8, dimensions().height - 11))
	const toolbarRows = createMemo(() => 2 + (degraded() ? 1 : 0))
	const footerRows = createMemo(() => 1 + (installProgress() !== undefined ? 1 : 0) + (status() !== undefined ? 1 : 0))
	const contentRows = createMemo(() => Math.max(6, innerPanelRows() - toolbarRows() - footerRows()))
	const listViewportRows = createMemo(() =>
		splitMode()
			? Math.max(3, contentRows() - 1)
			: Math.max(3, Math.min(6, Math.floor((contentRows() - 4) * 0.6))),
	)
	const compactInspectorRows = createMemo(() => Math.max(4, contentRows() - listViewportRows() - 2))
	const detailViewportRows = createMemo(() => {
		if (splitMode()) {
			const errorRow = current()?.error ? 1 : 0
			return Math.max(2, contentRows() - 8 - errorRow)
		}
		return Math.max(2, compactInspectorRows() - 2)
	})

	// Modal navigation & primary actions via panel-kit router
	const registerKeys = useControlKeys()
	onMount(() => {
		const dispose = registerKeys({
			up: () => {
				if (!ownsInput() || filterOpen() || installOpen()) return false
				moveCursor(-1)
				return true
			},
			down: () => {
				if (!ownsInput() || filterOpen() || installOpen()) return false
				moveCursor(1)
				return true
			},
			enter: () => {
				if (!ownsInput()) return false
				if (installOpen()) {
					void commitInstall()
					return true
				}
				if (filterOpen()) {
					setFilterOpen(false)
					refocusList()
					return true
				}
				void toggle(current())
				return true
			},
			space: () => {
				if (!ownsInput() || filterOpen() || installOpen()) return false
				void toggle(current())
				return true
			},
			escape: () => {
				if (!ownsInput()) return false
				if (installOpen()) {
					setInstallOpen(false)
					setInstallText("")
					refocusList()
					return true
				}
				if (filterOpen() || filter() !== "") {
					setFilterOpen(false)
					setFilter("")
					setCursor(0)
					listScroll?.scrollTo(0)
					refocusList()
					return true
				}
				return false
			},
		})
		if (dispose !== undefined) onCleanup(dispose)
	})

	Keymap.createLayer(() => ({
		mode: "global",
		enabled: props.open() && ownsInput(),
		priority: 2,
		commands: [
			{
				bind: "/",
				title: t("panel.plugins.keymap.filter"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => {
					setFilterOpen(true)
					return true
				},
			},
			{
				bind: "d",
				title: t("panel.plugins.keymap.uninstall"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => confirmRemove(current()),
			},
			{
				bind: "i",
				title: t("panel.plugins.keymap.install"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: beginInstall,
			},
			{
				bind: "x",
				title: t("panel.plugins.keymap.cancelInstall"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen() && cancelArmed(),
				run: cancelActiveInstall,
			},
			{
				bind: "k",
				title: t("panel.plugins.keymap.previous"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => moveCursor(-1),
			},
			{
				bind: "j",
				title: t("panel.plugins.keymap.next"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => moveCursor(1),
			},
			{
				bind: "pageup",
				title: t("panel.plugins.keymap.pageUp"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => moveCursor(-Math.max(1, listViewportRows() - 1)),
			},
			{
				bind: "pagedown",
				title: t("panel.plugins.keymap.pageDown"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => moveCursor(Math.max(1, listViewportRows() - 1)),
			},
			{
				bind: "home,g",
				title: t("panel.plugins.keymap.first"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => jumpCursor(0),
			},
			{
				bind: "end,shift+g",
				title: t("panel.plugins.keymap.last"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => jumpCursor(Math.max(0, visible().length - 1)),
			},
			{
				bind: "[",
				title: t("panel.plugins.keymap.detailUp"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => {
					detailScroll?.scrollBy(-3)
					return true
				},
			},
			{
				bind: "]",
				title: t("panel.plugins.keymap.detailDown"),
				group: "Plugins",
				enabled: () => !filterOpen() && !installOpen(),
				run: () => {
					detailScroll?.scrollBy(3)
					return true
				},
			},
		],
	}))

	const dividerColor = () => resolvePanelChrome(kitTheme()).divider
	const mutedFg = () => theme?.text.muted ?? kitTheme().text.muted
	const baseFg = () => theme?.text.base ?? kitTheme().text.base
	const accentFg = () => kitTheme().text.accent

	const inspectorFlags = createMemo(() => {
		const row = current()
		if (row === undefined) return ""
		const parts: string[] = []
		if (row.installed) parts.push(t("panel.plugins.inspector.flags.installed"))
		if (row.optional) parts.push(t("panel.plugins.inspector.flags.optional"))
		parts.push(row.removable ? t("panel.plugins.inspector.flags.removable") : t("panel.plugins.inspector.flags.builtin"))
		if (row.readOnlyReason) {
			parts.push(t("panel.plugins.inspector.flags.readOnly", { reason: row.readOnlyReason }))
		}
		return parts.join(" · ")
	})

	const listSection = () => {
		const paneW = leftPaneWidth
		const stateColW = 14
		const nameColW = () => Math.max(10, paneW() - stateColW - 8)
		const posText = () =>
			visible().length === 0
				? "0/0"
				: t("panel.plugins.list.position", {
						current: String(clampPluginCursor(cursor(), visible().length) + 1),
						total: String(visible().length),
					})
		return (
			<box
				width={splitMode() ? paneW() : "100%"}
				height={splitMode() ? contentRows() : listViewportRows() + 2}
				flexShrink={0}
				flexDirection="column"
				border={splitMode() ? ["right"] : ["bottom"]}
				borderStyle="single"
				borderColor={dividerColor()}
				paddingRight={splitMode() ? 1 : 0}
			>
				<box height={1} flexShrink={0} flexDirection="row" justifyContent="space-between" gap={1}>
					<text fg={mutedFg()} attributes={TextAttributes.BOLD} wrapMode="none">
						{`${t("panel.plugins.header.bundleColumn").padEnd(nameColW() + 2)}${t("panel.plugins.header.stateColumn")}`}
					</text>
					<text fg={mutedFg()} wrapMode="none">
						{posText()}
					</text>
				</box>
				<Show
					when={visible().length > 0}
					fallback={
						<box height={listViewportRows()} flexShrink={0} paddingTop={1}>
							<text fg={mutedFg()} wrapMode="word">
								{bundles().length === 0 ? t("panel.plugins.empty.noPlugins") : t("panel.plugins.empty.noMatch")}
							</text>
						</box>
					}
				>
					<scrollbox
						ref={(el: ScrollBoxRenderable) => {
							listScroll = el
							queueMicrotask(() => syncPluginScrollBox(el, cursor(), visible().length))
						}}
						scrollX={false}
						scrollY={true}
						height={listViewportRows()}
						width={Math.max(12, paneW() - (splitMode() ? 2 : 0))}
					>
						<For each={visible()}>
							{(row, index) => {
								const selected = () => index() === clampPluginCursor(cursor(), visible().length)
								const stateFg = () => {
									if (row.error) return kitTheme().text.danger ?? warningColor(theme ?? undefined)
									if (row.enabled) return successColor(theme ?? undefined)
									return mutedFg()
								}
								return (
									<box
										height={1}
										flexShrink={0}
										width="100%"
										flexDirection="row"
										backgroundColor={selected() ? kitTheme().row.activeBg : undefined}
										onMouseUp={() => setCursor(index())}
									>
										<text
											fg={selected() ? kitTheme().row.activeFg : baseFg()}
											attributes={selected() ? TextAttributes.BOLD : TextAttributes.NONE}
											wrapMode="none"
										>
											{`${selected() ? "› " : "  "}${clipText(formatPluginLine(row), nameColW()).padEnd(nameColW() + 1)}`}
										</text>
										<text fg={stateFg()} wrapMode="none">
											{`${pluginStateGlyph(row)} ${clipText(bundleStateText(row), stateColW - 2)}`}
										</text>
									</box>
								)
							}}
						</For>
					</scrollbox>
				</Show>
			</box>
		)
	}

	const inspectorSection = () => {
		const paneW = rightPaneWidth
		const row = current
		const toggleLabel = () => {
			const r = row()
			if (r === undefined) return ""
			if (!r.toggleable) return t("panel.plugins.inspector.actionToggleLocked")
			return r.enabled
				? t("panel.plugins.inspector.actionToggleDisable")
				: t("panel.plugins.inspector.actionToggleEnable")
		}
		const removeLabel = () => {
			const r = row()
			if (r === undefined) return ""
			return r.removable
				? t("panel.plugins.inspector.actionUninstall")
				: t("panel.plugins.inspector.actionBuiltin")
		}
		const actionsLine = () =>
			row() !== undefined
				? `${toggleLabel()}  ·  ${removeLabel()}  ·  ${t("panel.plugins.inspector.actionInstall")}${cancelArmed() ? `  ·  ${t("panel.plugins.inspector.actionCancelInstall")}` : ""}`
				: t("panel.plugins.inspector.actionInstall")

		const detailMarkdown = createMemo(() => pluginDetailMarkdown(detail(), detailLoading()))
		const renderDetailContent = () => (
			<Show
				when={detailMarkdown()}
				fallback={
					<text fg={mutedFg()} wrapMode="word">
						{detail() !== undefined || detailLoading() || row() !== undefined
							? pluginDetailLines(detail(), detailLoading()).join("\n")
							: ""}
					</text>
				}
			>
				{(md) => (
					<markdown
						content={md()}
						streaming={false}
						internalBlockMode="top-level"
						tableOptions={{ style: "grid", cellPaddingX: 1 }}
						syntaxStyle={detailSyntaxStyle()}
						// base, not muted: every other <markdown> face (transcript,
						// cards, inspector, btw) paints body text at the base tier and
						// generateSyntax's default token is text.base — muted would
						// split the foreground between body tokens and tables.
						fg={baseFg()}
					/>
				)}
			</Show>
		)

		return (
			<box
				flexGrow={1}
				width={splitMode() ? paneW() : "100%"}
				height={splitMode() ? contentRows() : compactInspectorRows()}
				paddingLeft={splitMode() ? 1 : 0}
				flexDirection="column"
			>
				<Show
					when={splitMode()}
					fallback={
						<>
							<box height={1} flexShrink={0}>
								<text fg={accentFg()} attributes={TextAttributes.BOLD} wrapMode="none">
									{row() !== undefined
										? clipText(`${row()!.name} · v${row()!.version || "—"} · ${bundleStateText(row()!)}`, paneW())
										: t("panel.plugins.inspector.empty")}
								</text>
							</box>
							<scrollbox
								ref={(el: ScrollBoxRenderable) => { detailScroll = el }}
								scrollX={false}
								scrollY={true}
								height={detailViewportRows()}
								width={Math.max(16, paneW() - 1)}
							>
								{renderDetailContent()}
							</scrollbox>
							<box height={1} flexShrink={0}>
								<text fg={baseFg()} wrapMode="none">
									{clipText(actionsLine(), paneW())}
								</text>
							</box>
						</>
					}
				>
					{/* Region 3a: Header + Metadata */}
					<box height={1} flexShrink={0}>
						<text fg={accentFg()} attributes={TextAttributes.BOLD} wrapMode="none">
							{row() !== undefined ? clipText(row()!.name, paneW()) : t("panel.plugins.inspector.empty")}
						</text>
					</box>
					<box
						flexShrink={0}
						flexDirection="column"
						border={["bottom"]}
						borderStyle="single"
						borderColor={dividerColor()}
					>
						<text fg={mutedFg()} wrapMode="none">
							{row() !== undefined
								? clipText(`${t("panel.plugins.inspector.version")}: ${row()!.version || "—"}   ${t("panel.plugins.inspector.status")}: ${bundleStateText(row()!)}`, paneW())
								: " "}
						</text>
						<text fg={mutedFg()} wrapMode="none">
							{row() !== undefined
								? clipText(`${t("panel.plugins.inspector.flags")}: ${inspectorFlags()}`, paneW())
								: " "}
						</text>
						<Show when={row()?.error !== undefined && row()!.error !== ""}>
							<text fg={kitTheme().text.danger ?? warningColor(theme ?? undefined)} wrapMode="none">
								{clipText(row()?.error ?? "", paneW())}
							</text>
						</Show>
					</box>

					{/* Region 3b: Description / README (scrollable) */}
					<box height={1} flexShrink={0}>
						<text fg={baseFg()} attributes={TextAttributes.BOLD} wrapMode="none">
							{row() !== undefined
								? clipText(t("panel.plugins.detail.title", { name: row()!.name }), paneW())
								: t("panel.plugins.inspector.descriptionHeading")}
						</text>
					</box>
					<scrollbox
						ref={(el: ScrollBoxRenderable) => { detailScroll = el }}
						scrollX={false}
						scrollY={true}
						height={detailViewportRows()}
						width={Math.max(16, paneW() - 1)}
					>
						{renderDetailContent()}
					</scrollbox>

					{/* Region 3c: Context Actions */}
					<box
						flexShrink={0}
						flexDirection="column"
						border={["top"]}
						borderStyle="single"
						borderColor={dividerColor()}
					>
						<text fg={mutedFg()} attributes={TextAttributes.BOLD} wrapMode="none">
							{t("panel.plugins.inspector.actionsHeading")}
						</text>
						<text fg={baseFg()} wrapMode="none">
							{clipText(actionsLine(), paneW())}
						</text>
					</box>
				</Show>
			</box>
		)
	}

	return (
		<box flexDirection="column" flexGrow={1}>
			<PanelBody inset={0}>
				{/* Region 1: Top Toolbar (Filter / Install input + Live stats) */}
				<box
					flexShrink={0}
					flexDirection="column"
					border={["bottom"]}
					borderStyle="single"
					borderColor={dividerColor()}
					paddingBottom={0}
				>
					<Show
						when={!installOpen()}
						fallback={
							<box height={1} flexShrink={0} flexDirection="row" gap={1}>
								<text fg={accentFg()} attributes={TextAttributes.BOLD} wrapMode="none">
									+
								</text>
								<input
									flexGrow={1}
									placeholder={t("panel.plugins.placeholder.install")}
									placeholderColor={mutedFg()}
									value={installText()}
									onInput={(value: string) => setInstallText(value)}
									ref={(renderable: InputRenderable) => {
										setTimeout(() => {
											if (!renderable.isDestroyed) renderable.focus()
										}, 1)
									}}
								/>
							</box>
						}
					>
						<Show
							when={filterOpen()}
							fallback={
								<box height={1} flexShrink={0} flexDirection="row" justifyContent="space-between">
									<text fg={filter() !== "" ? accentFg() : mutedFg()} wrapMode="none">
										{filter() !== ""
											? t("panel.plugins.toolbar.filterActive", { query: filter() })
											: t("panel.plugins.toolbar.filterHint")}
									</text>
									<text fg={mutedFg()} wrapMode="none">
										{t("panel.plugins.toolbar.stats", {
											enabled: String(enabledCount()),
											total: String(bundles().length),
											visible: String(visible().length),
										})}
									</text>
								</box>
							}
						>
							<box height={1} flexShrink={0} flexDirection="row" gap={1}>
								<text fg={accentFg()} attributes={TextAttributes.BOLD} wrapMode="none">
									/
								</text>
								<input
									flexGrow={1}
									placeholder={t("panel.plugins.placeholder.filter")}
									placeholderColor={mutedFg()}
									value={filter()}
									onInput={(value: string) => {
										setFilter(value)
										setCursor(0)
										listScroll?.scrollTo(0)
									}}
									ref={(renderable: InputRenderable) => {
										setTimeout(() => {
											if (!renderable.isDestroyed) renderable.focus()
										}, 1)
									}}
								/>
							</box>
						</Show>
					</Show>
					<Show when={degraded()}>
						<box height={1} flexShrink={0}>
							<text fg={warningColor(theme ?? undefined)} wrapMode="none">
								{t("panel.plugins.degrade.unavailable")}
							</text>
						</box>
					</Show>
				</box>

				{/* Region 2 & 3: Split (wide) or Stacked (compact) List + Inspector */}
				<box flexDirection={splitMode() ? "row" : "column"} flexGrow={1}>
					{listSection()}
					{inspectorSection()}
				</box>

				{/* Region 4: Status & Progress Strip */}
				<Show when={installProgress() !== undefined}>
					<box height={1} flexShrink={0}>
						<text fg={warningColor(theme ?? undefined)} wrapMode="none">
							{installProgress() !== undefined ? installProgressLine(installProgress()!) : ""}
						</text>
					</box>
				</Show>
				<Show when={status() !== undefined}>
					<box height={1} flexShrink={0}>
						<text fg={warningColor(theme ?? undefined)} wrapMode="none">
							{status()}
						</text>
					</box>
				</Show>
			</PanelBody>
			<PanelActions hint={t("panel.plugins.hint.footer")} />
			<Show when={toggleConfirm()}>
				{(pending) => (
					<PanelConfirm
						title={
							pending().enabled
								? t("panel.plugins.dialog.enableTitle", { name: pending().name })
								: t("panel.plugins.dialog.disableTitle", { name: pending().name })
						}
						message={`${writeConfirmObject(pending().enabled ? "enableBundle" : "disableBundle", pending().name)}\n${writeConfirmConsequence("setBundleEnabled")}`}
						confirmLabel={t("panel.plugins.dialog.actionConfirm")}
						cancelLabel={t("panel.plugins.dialog.cancel")}
						onConfirm={() => void toggleApply(pending().name, pending().enabled, "setBundleEnabled")}
						onDone={() => setToggleConfirm(undefined)}
					/>
				)}
			</Show>
			<Show when={removeConfirm()}>
				{(pending) => (
					<PanelConfirm
						title={t("panel.plugins.dialog.uninstallTitle", { name: pending().name })}
						message={`${writeConfirmObject("removeBundle", pending().name)}\n${writeConfirmConsequence("removeBundle")}\n${t("panel.plugins.dryRun.remove", { name: pending().name, version: pending().version || "?" })}`}
						confirmLabel={t("panel.plugins.dialog.uninstallConfirm")}
						cancelLabel={t("panel.plugins.dialog.keep")}
						onConfirm={() => void remove(pending().name, "removeBundle")}
						onDone={() => setRemoveConfirm(undefined)}
					/>
				)}
			</Show>
			<Show when={installConfirm()}>
				{(pending) => (
					<PanelConfirm
						title={t("panel.plugins.dialog.installTitle")}
						message={
							`${writeConfirmObject("installBundle", installPreviewLine(pending().accepted))}\n` +
							`${writeConfirmConsequence("installBundle")}\n` +
							`${t("panel.plugins.dryRun.install", { spec: installPreviewLine(pending().accepted) })}` +
							(pending().accepted.description ? `\n${pending().accepted.description}` : "")
						}
						confirmLabel={t("panel.plugins.dialog.installConfirm")}
						cancelLabel={t("panel.plugins.dialog.cancel")}
						onConfirm={() => void install(pending().spec, "installBundle")}
						onDone={() => setInstallConfirm(undefined)}
					/>
				)}
			</Show>
		</box>
	)
}

export function PluginsPanel(props: { seam: SessionSeam; onClosed?: () => void }): JSX.Element {
	const panels = usePanels()
	const [open, setOpen] = usePluginsPanelOpenState()
	const [refreshTick, setRefreshTick] = createSignal(0)
	const [layerHandle, setLayerHandle] = createSignal<PanelHandle | undefined>(undefined)
	let handle: PanelHandle | undefined
	let sequence = 0

	createEffect(() => {
		if (!bridgeOpen()) return
		setBridgeOpen(false)
		if (handle !== undefined) return
		setOpen(true)
		handle = panels.open(
			() => (
				<PluginsPanelBody
					seam={props.seam}
					open={open}
					refreshTick={refreshTick}
					bumpRefresh={() => setRefreshTick((n) => n + 1)}
					layerHandle={layerHandle()}
					onRequestClose={() => handle?.close()}
				/>
			),
			{
				id: `plugins-${++sequence}`,
				title: t("panel.plugins.header.title"),
				subtitle: t("panel.plugins.subtitle"),
				size: "xlarge",
				layered: true,
				onClose: () => {
					handle = undefined
					setLayerHandle(undefined)
					setOpen(false)
					setTimeout(() => props.onClosed?.(), 3)
				},
			},
		)
		setLayerHandle(handle)
		const seam = props.seam
		if (typeof seam.refreshPluginBundles === "function") {
			void seam.refreshPluginBundles()
				.then(() => setRefreshTick((n) => n + 1))
				.catch(() => setRefreshTick((n) => n + 1))
		}
	})

	return <box height={0} flexShrink={0} />
}
