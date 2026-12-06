/**
 * SearchOverlay — the seam-native transcript search (batch H1, tui-pi
 * 22-search parity).
 *
 * Reference semantics (dsh-tui-pi scenario 22 / pi-tui alt-screen search):
 * Ctrl+Shift+F opens the find bar ("Find in transcript" placeholder), the
 * query live-counts matches over the transcript, Enter / shift+Enter walk
 * the matches (n/N), escape closes, and reopening starts a FRESH query.
 * This port counts matches over the CURRENT seam transcript rows (the
 * `projection` the page already shares with its Transcript — both faces,
 * client remote and plugin host, feed the same SeamRows store, so the
 * search source is the same settled/live row list the viewport paints).
 *
 * Jump navigation rides the scrollbox's `scrollChildIntoView(id)` — the
 * rows carry stable `seam-row-<key>` ids (transcript.tsx) — so Enter
 * scrolls the matched row to the viewport top. Match highlighting inside
 * row text is NOT ported (the rebuilt rows are markdown/tool renderables;
 * the reference's span-level highlight needs a paint seam we don't have) —
 * the counter + scroll jump is the minimal parity surface.
 *
 * Keybind: `session.search` (config/keybind.ts Definitions, default
 * ctrl+shift+f) — the vendored Definitions table had no such binding, so
 * H1 adds it. Open state is internal; while open a priority-2 GLOBAL layer
 * owns escape/return/shift+return — the same layer law as the
 * SubagentsPicker (subagents-picker.tsx): the keymap runs layers
 * highest-priority first and an explicit handled key TERMINATES dispatch,
 * so TurnCancelKeys' esc and the composer's submit layer never also fire
 * while the overlay is open. NOT mode "modal": a modal-mode layer only
 * activates while a dialog is open (DialogProvider pushes the modal mode,
 * ui/dialog.tsx) — outside a dialog it is inert (C13 e2e: escape and the
 * n/N walk were dead). Typed query chars fall through to the focused find
 * input — nothing here binds them.
 *
 * Getter-prop law: `scroll` rides a getter on the callers' side (the
 * scrollbox ref is published by the page after mount); `projection` is a
 * stable handle the page re-uses with its Transcript, so a plain prop keeps
 * ONE reactive source.
 *
 * OpenTUI law: the find strip carries an explicit height (1 line), never
 * auto-height in a flex column.
 */
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import type { InputRenderable, ScrollBoxRenderable } from "@opentui/core"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { useThemeOptional } from "../../context/theme"
import { useIsPageOwner } from "../../context/input-ownership"
import { focusedBorderColor, skinCursor } from "../../skin/semantic"
import { useCursorStyle } from "../../config"
import type { SeamRow } from "./seam-rows"
import type { SeamRows } from "./seam-rows"

export type SearchOverlayProps = {
	/** The page's transcript row projection (the same handle its
	 * Transcript mounts with — both rebuilt faces feed one store). */
	projection: SeamRows
	/** The transcript scrollbox (Transcript's scrollRef product). A getter
	 * PROP (the callers write `get scroll()`): reading `props.scroll`
	 * yields the box itself — the ref arrives after mount and may be
	 * undefined on teardown. Not an accessor function. */
	scroll?: ScrollBoxRenderable
	/** Focus reclaim (TurnOverlayHost reclaimFocus law): called after the
	 * find strip tears down — the destroyed input leaves NOTHING focused,
	 * so the page hands focus back to its composer (C13 e2e 66-preset: the
	 * editor was dead after one search close). */
	onClosed?: () => void
}

/** The searchable text of one transcript row (lowercased by the matcher). */
export function rowSearchText(row: SeamRow): string {
	switch (row.kind) {
		case "user":
		case "assistant":
		case "reasoning":
		case "interrupted":
		// R6: slash-command output is plain text — search it as-is.
		case "system":
			return row.text
		// append-toggle-system-rows: injected rows search by their raw text.
		case "injected":
			return row.text
		case "tool":
			return `${row.name}${row.args ? `(${row.args})` : ""}${row.output ? ` ${row.output}` : ""}`
		// Ask replay blocks search by the question and the answered values
		// (the header eyebrow and the option menu are paint, not the record).
		case "ask":
			return row.entries
				.map(
					(entry) =>
						`${entry.question}${entry.header ? ` ${entry.header}` : ""} ${entry.selected.join(" ")}${entry.custom ? ` ${entry.custom}` : ""}`,
				)
				.join(" ")
		// Batch V2b: the live subagent tree row searches by child label —
		// the tree track/glyphs/status are paint, not searchable text.
		case "subagents":
			return row.children.map((child) => `${child.label}${child.model ? `(${child.model})` : ""}`).join(" ")
		case "orchestrator-phase":
			return [
				row.entry.role,
				row.entry.model?.model ?? "",
				row.entry.latestTool?.name ?? "",
				row.entry.latestTool?.content ?? "",
				...row.entry.replies.map((r) => r.text),
				...row.entry.todos.map((todo) => todo.text),
			]
				.filter(Boolean)
				.join(" ")
		case "orchestrator-final":
			return [row.entry.summary, row.entry.plan ?? "", row.entry.notes ?? ""].filter(Boolean).join(" ")
	}
}

/** Indices (into `rows`) of the rows matching `query`, in order. The
 * matcher is a case-insensitive substring over the row's searchable text —
 * the reference's find bar counts line matches the same coarse way. */
export function findMatchRowIndices(rows: readonly SeamRow[], query: string): number[] {
	const needle = query.trim().toLowerCase()
	if (!needle) return []
	const hits: number[] = []
	for (let i = 0; i < rows.length; i++) {
		if (rowSearchText(rows[i]!).toLowerCase().includes(needle)) hits.push(i)
	}
	return hits
}

/** The find bar's status label: "" (no query), "N/M" (current/total — a
 * locale-neutral numeric counter), or the reference's "No matches" for a
 * live query with zero hits. */
export function formatMatchStatus(query: string, matchCount: number, matchIndex: number): string {
	if (!query.trim()) return ""
	if (matchCount === 0) return t("overlay.search.noMatches")
	const current = ((matchIndex % matchCount) + matchCount) % matchCount
	return `${current + 1}/${matchCount}`
}

/**
 * Sticky-follow suspension for match jumps (the close-restore fix).
 *
 * The jump effect must turn native `stickyScroll` OFF or the bottom follow
 * pulls the viewport straight back; the old code never turned it back ON, so
 * after closing search every NEW reply stopped following the bottom. This
 * guard remembers the pre-search value the first time a jump suspends follow
 * and restores it on close (and on unmount) — a reader who was already
 * scrolled away keeps their position, a bottom-following reader gets follow
 * back.
 */
export function createStickyScrollGuard(scroll: () => { stickyScroll: boolean } | undefined) {
	let saved: boolean | undefined
	return {
		suspend(): void {
			const box = scroll()
			if (!box) return
			if (saved === undefined) saved = box.stickyScroll
			box.stickyScroll = false
		},
		restore(): void {
			const box = scroll()
			if (saved !== undefined && box) box.stickyScroll = saved
			saved = undefined
		},
	}
}

const MATCH_ROW_ID_PREFIX = "seam-row-"

// Module-scope open state: the session sidebar's priority-10 Esc layer
// yields while this overlay owns the screen.
const [panelOpen, setPanelOpen] = createSignal(false)
/** Whether the transcript search overlay is on screen. */
export const searchOverlayOpen = panelOpen

/**
 * The overlay's module-scope open state. Unmount resets it: the sidebar's
 * priority-10 Esc layer yields on this signal, so a stale `true` would leave
 * Esc dead for the rest of the session.
 */
export function useSearchOverlayOpenState() {
	onCleanup(() => setPanelOpen(false))
	return [searchOverlayOpen, setPanelOpen] as const
}

export function SearchOverlay(props: SearchOverlayProps) {
	const theme = useThemeOptional()
	// ADR-0008: the find bar is a page surface (it pushes no frame); both its
	// layers are off whenever a dialog, panel or dock owns the keyboard.
	const pageOwns = useIsPageOwner()
	// Skin focus face (contract §1): the strip has no list row, so the
	// focus lands on its input — accent cursor + the skin cursor shape
	// (semantic.skinCursor; undefined config = bare harness → the default).
	let configCursorStyle: (() => { style?: string; blinking?: boolean }) | undefined
	try {
		configCursorStyle = useCursorStyle()
	} catch {
		configCursorStyle = undefined
	}
	const cursor = () => skinCursor(configCursorStyle?.())

	const [open, setOpen] = useSearchOverlayOpenState()
	const [query, setQuery] = createSignal("")
	const [index, setIndex] = createSignal(0)
	const [, setInputTarget] = createSignal<InputRenderable>()
	let input: InputRenderable | undefined
	// Jump scroll suspends follow; close/unmount restores the pre-search value.
	const sticky = createStickyScrollGuard(() => props.scroll)
	onCleanup(() => sticky.restore())

	const matches = createMemo(() => findMatchRowIndices(props.projection.rows as readonly SeamRow[], query()))
	const count = createMemo(() => matches().length)
	const status = createMemo(() => formatMatchStatus(query(), count(), index()))

	// Reopening (and typing) starts the walk over: the reference reopens a
	// FRESH query, and a changed query invalidates the current ordinal.
	createEffect(() => {
		if (!open()) return
		void query()
		setIndex(0)
	})

	// Jump: scroll the current match's row to the viewport top. The rows
	// carry stable `seam-row-<key>` ids; sticky follow must yield first or
	// it pulls the viewport back to the bottom (transcript-scroll law).
	createEffect(() => {
		if (!open()) return
		const rowIndex = matches()[index()]
		if (rowIndex === undefined) return
		// `scroll` is a getter prop: `props.scroll` IS the scrollbox (the
		// callers write `get scroll() { return transcriptScroll }`) — never
		// call it (C13 e2e: `props.scroll is not a function` crashed the view
		// on the first match jump).
		const scroll = props.scroll
		if (!scroll) return
		const row = props.projection.rows[rowIndex]
		if (!row) return
		sticky.suspend()
		scroll.scrollChildIntoView(`${MATCH_ROW_ID_PREFIX}${row.key}`, { align: "start" })
	})

	function openBar() {
		setQuery("")
		setIndex(0)
		setOpen(true)
	}

	function close() {
		setOpen(false)
		// A match jump turned native sticky follow OFF; restore the value the
		// transcript had before the search opened, or new replies stop
		// following the bottom for the rest of the session.
		sticky.restore()
		// The Show teardown destroys the input renderable; drop the stale
		// target signal with it so nothing holds a destroyed renderable
		// across the closed state (the ref re-populates it on reopen).
		setInputTarget(undefined)
		// Refocus AFTER the strip unmounts (the DialogProvider schedules its
		// refocus at 1ms; the turn overlays check at 3ms — same law).
		setTimeout(() => props.onClosed?.(), 3)
	}

	function move(delta: number) {
		const total = count()
		if (total === 0) return
		setIndex((previous) => (((previous + delta) % total) + total) % total)
	}

	// Active layer (priority 2, above TurnCancelKeys' esc and the
	// composer's submit layer): the subagents-picker layer shape — mode
	// "global", NOT "modal". A "modal"-mode layer only activates while a
	// dialog is open (DialogProvider pushes the modal mode, ui/dialog.tsx);
	// outside a dialog it is inert (C13 e2e: escape and the n/N walk were
	// dead).
	Keymap.createLayer(() => ({
		mode: "global",
		enabled: open() && pageOwns(),
		priority: 2,
		commands: [
			{ bind: "escape", title: t("overlay.search.closeTitle"), group: "Search", run: close },
			{ bind: "return", title: t("overlay.search.nextMatch"), group: "Search", run: () => move(1) },
			{ bind: "shift+return", title: t("overlay.search.previousMatch"), group: "Search", run: () => move(-1) },
		],
	}))

	// Toggle layer (closed): the `session.search` command id resolves its
	// configured binding (ctrl+shift+f) from the shared keybind config.
	Keymap.createLayer(() => ({
		mode: "global",
		enabled: !open() && pageOwns(),
		commands: [
			{
				id: "session.search",
				title: t("overlay.search.commandTitle"),
				group: "Session",
				run: openBar,
			},
		],
	}))

	return (
		<Show when={open()}>
			<box
				flexShrink={0}
				width="100%"
				height={1}
				flexDirection="row"
				paddingLeft={1}
				paddingRight={1}
				backgroundColor={theme?.background.raised.base ?? "#1a1b26"}
			>
				<input
					flexGrow={1}
					placeholder={t("overlay.search.placeholder")}
					placeholderColor={theme?.text.muted ?? "#565f89"}
					focusedTextColor={theme?.text.base ?? "#e6e6e6"}
					textColor={theme?.text.base ?? "#e6e6e6"}
					cursorColor={focusedBorderColor(theme ?? undefined)}
					cursorStyle={cursor()}
					onInput={(value: string) => setQuery(value)}
					ref={(renderable: InputRenderable) => {
						input = renderable
						setInputTarget(renderable)
						setTimeout(() => {
							if (!input || input.isDestroyed) return
							input.focus()
						}, 1)
					}}
				/>
				<Show when={status()}>
					<text fg={theme?.text.muted ?? "#565f89"} wrapMode="none">
						{` ${status()}`}
					</text>
				</Show>
			</box>
		</Show>
	)
}
