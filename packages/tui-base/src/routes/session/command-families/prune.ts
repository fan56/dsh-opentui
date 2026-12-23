import { t } from "../../../i18n"
import type { SessionPrunePlan, SessionPruneRestoreList, SessionPurgePrepareResult } from "../../../seams/session"
import { graphemes, truncateWidth } from "../../../util/locale"
import { stringWidth } from "../../../util/string-width"
import { dialogPaddingTop } from "../../../ui/dialog-metrics"
import type { DialogPromptDetails, DialogPromptDetailsItem } from "../../../ui/dialog-prompt"

// --------------------------------------------------------- retention UI helpers --
// Pure + table-testable. No absolute path is ever formatted here: the plan's
// `location` is deliberately ignored and only session ids / ages / counts /
// sizes are shown. `stagedIds` is NOT used as a safety gate — apply safety is
// the host's fresh-plan fingerprints and purge safety is its signed token.

/** Machine skip reason → locale key (the backend's closed PruneReason set). */
const PRUNE_REASON_KEYS: Readonly<Record<string, string>> = {
	"retention-disabled": "command.prune.reason.retentionDisabled",
	"field-anomaly": "command.prune.reason.fieldAnomaly",
	current: "command.prune.reason.current",
	staged: "command.prune.reason.staged",
	"agent-available": "command.prune.reason.agentAvailable",
	running: "command.prune.reason.running",
	"missing-time": "command.prune.reason.missingTime",
	"future-time": "command.prune.reason.futureTime",
	"subtree-running": "command.prune.reason.subtreeRunning",
	unknown: "command.prune.reason.unknown",
	"no-location": "command.prune.reason.noLocation",
	"header-mismatch": "command.prune.reason.headerMismatch",
	"basename-mismatch": "command.prune.reason.basenameMismatch",
	"not-directory": "command.prune.reason.notDirectory",
	"escaped-root": "command.prune.reason.escapedRoot",
	"lock-fresh": "command.prune.reason.lockFresh",
	"lock-held": "command.prune.reason.lockHeld",
	"fresh-mtime": "command.prune.reason.freshMtime",
	"blank-grace": "command.prune.reason.blankGrace",
	"within-retention": "command.prune.reason.withinRetention",
}

export function pruneReasonLabel(reason: string): string {
	const key = PRUNE_REASON_KEYS[reason]
	return key === undefined ? t("command.prune.reason.other", { reason }) : t(key)
}

/** Short byte count for the plan summary (no locale grouping, no path). */
export function formatPruneBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B"
	const units = ["B", "KB", "MB", "GB", "TB"]
	let value = bytes
	let unit = 0
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024
		unit++
	}
	const shown = unit === 0 || value >= 10 ? String(Math.round(value)) : value.toFixed(1)
	return `${shown} ${units[unit]}`
}

/** Sum the prune candidates' on-disk sizes from the already-wired session list. */
export function pruneBytes(
	plan: SessionPrunePlan,
	sizeById: ReadonlyMap<string, number>,
): number {
	let total = 0
	for (const entry of plan.entries) {
		if (entry.decision !== "prune") continue
		const size = sizeById.get(entry.sessionId)
		if (typeof size === "number" && Number.isFinite(size) && size > 0) total += size
	}
	return total
}

/** The transcript rows /prune prints before asking for the typed confirm. */
export function formatPrunePlanRows(
	plan: SessionPrunePlan,
	sizeById: ReadonlyMap<string, number> = new Map(),
): string[] {
	const rows = [
		t("command.prune.summary", {
			count: String(plan.counts.prune),
			skipped: String(plan.counts.skip),
			bytes: formatPruneBytes(pruneBytes(plan, sizeById)),
			days: String(plan.retentionDays),
		}),
	]
	const candidates = plan.entries.filter(
		(entry): entry is typeof entry & { ageDays: number } =>
			entry.decision === "prune" && typeof entry.ageDays === "number" && Number.isFinite(entry.ageDays),
	)
	if (candidates.length > 0) {
		const oldest = candidates.reduce((a, b) => (b.ageDays > a.ageDays ? b : a))
		const newest = candidates.reduce((a, b) => (b.ageDays < a.ageDays ? b : a))
		rows.push(t("command.prune.oldest", { id: oldest.sessionId, days: oldest.ageDays.toFixed(1) }))
		rows.push(t("command.prune.newest", { id: newest.sessionId, days: newest.ageDays.toFixed(1) }))
	}
	const reasons = Object.entries(plan.counts.byReason).sort((a, b) => b[1] - a[1]).slice(0, 5)
	if (reasons.length > 0) {
		rows.push(t("command.prune.skipSummary", {
			list: reasons.map(([reason, count]) => `${pruneReasonLabel(reason)}:${count}`).join(", "),
		}))
	}
	return rows
}

/** The transcript rows /prune-purge prints before asking for the typed confirm. */
export function formatPurgePrepareRows(result: SessionPurgePrepareResult): string[] {
	const rows = [t("command.prunePurge.count", { count: String(result.candidates.length) })]
	for (const candidate of result.candidates) {
		rows.push(t("command.prunePurge.entry", {
			id: candidate.id,
			days: candidate.ageDays.toFixed(1),
		}))
	}
	if (result.rejected.length > 0) {
		rows.push(t("command.prunePurge.rejected", {
			count: String(result.rejected.length),
			codes: [...new Set(result.rejected.map((row) => row.code))].join(", "),
		}))
	}
	return rows
}

// ------------------------------------------------- confirmation dialog previews --
// Pure view-model builders for the typed-confirm dialogs (A-1). They exist
// because the opaque Dialog backdrop covers the transcript, so the dialog
// itself must carry the candidate list. Same invariants as the rows above:
// never formats a host path / `location`, and the preview is display-only —
// apply/purge safety still rests on the host's fingerprints and signed token.

/** Width of the `size: "large"` dialog (dialogWidth("large") in ui/dialog). */
const CONFIRM_DIALOG_WIDTH = 88
/** Left + right dialog border columns. */
const DIALOG_BORDER_COLS = 2
/** DialogLayout inset (DIALOG_INSET = 3) on both sides. */
const DIALOG_INSET_COLS = 6
/** A title is only shown when this many columns remain after id + meta. */
const TITLE_MIN_COLS = 6
/** DialogHeader's right-hand close label ("esc"). */
const DIALOG_CLOSE_LABEL_COLS = 3
const DEFAULT_TERM_ROWS = 40
const DEFAULT_TERM_COLS = 120

/** Per-dialog candidate row cap, shrinking with terminal height. */
export function confirmMaxItems(termRows: number): number {
	const rows = Number.isFinite(termRows) ? Math.floor(termRows) : DEFAULT_TERM_ROWS
	return Math.max(3, Math.min(8, rows - 14))
}

/** Usable text columns inside the large confirm dialog for a terminal width. */
export function confirmInnerWidth(termCols: number = DEFAULT_TERM_COLS): number {
	const cols = Number.isFinite(termCols) && termCols > 0 ? Math.floor(termCols) : DEFAULT_TERM_COLS
	return Math.max(1, Math.min(CONFIRM_DIALOG_WIDTH, cols - DIALOG_BORDER_COLS) - DIALOG_BORDER_COLS - DIALOG_INSET_COLS)
}

/**
 * Rows available to the dialog's description block: Dialog's top padding is
 * shared through `dialogPaddingTop` (the same function Dialog paints with),
 * the frame (borders, header row, gaps, input, footer, bottom padding) costs
 * 10 more rows (verified by the 80x24/120x34 ft frames), plus any extra
 * header rows beyond the single default row (DialogHeader's title wraps at
 * innerWidth - "esc").
 */
function descriptionLineBudget(termRows: number, headerLines: number): number {
	const rows = Number.isFinite(termRows) ? Math.floor(termRows) : DEFAULT_TERM_ROWS
	return Math.max(1, rows - dialogPaddingTop(rows) - 10 - Math.max(0, headerLines - 1))
}

/** Break-after punctuation matching OpenTUI's word wrap break opportunities. */
const PREVIEW_WORD_BREAKS = new Set(["-", "/", ".", ",", ":"])

interface PreviewWrapToken {
	text: string
	width: number
}

function previewWrapTokens(paragraph: string): PreviewWrapToken[] {
	const tokens: PreviewWrapToken[] = []
	let buf = ""
	const flush = () => {
		if (buf === "") return
		tokens.push({ text: buf, width: stringWidth(buf) })
		buf = ""
	}
	for (const glyph of graphemes(paragraph)) {
		if (/\s/.test(glyph)) {
			flush()
			tokens.push({ text: glyph, width: Math.max(1, stringWidth(glyph)) })
			continue
		}
		const glyphWidth = stringWidth(glyph)
		if (glyphWidth >= 2) {
			// Wide (CJK/emoji) glyphs are individual break points.
			flush()
			tokens.push({ text: glyph, width: glyphWidth })
			continue
		}
		buf += glyph
		if (PREVIEW_WORD_BREAKS.has(glyph)) flush()
	}
	flush()
	return tokens
}

function previewWrapHard(
	token: PreviewWrapToken,
	limit: number,
	lines: string[],
): { text: string; width: number } {
	let chunk = ""
	let chunkWidth = 0
	for (const glyph of graphemes(token.text)) {
		const glyphWidth = Math.max(1, stringWidth(glyph))
		if (chunk !== "" && chunkWidth + glyphWidth > limit) {
			lines.push(chunk)
			chunk = glyph
			chunkWidth = glyphWidth
		} else {
			chunk += glyph
			chunkWidth += glyphWidth
		}
	}
	return { text: chunk, width: chunkWidth }
}

/**
 * Conservative greedy wrap mirroring `<text wrapMode="word">`. Kept in sync
 * with `wrapConfirmMessage` in packages/panel-kit/src/stack.tsx (panel-kit
 * cannot import tui-base, so the pure function is duplicated verbatim):
 *  - explicit `\n` paragraphs each cost at least one row;
 *  - every wide (CJK/emoji) grapheme is its own break point (mixed CJK+ASCII
 *    without spaces wraps instead of being hard-split as one word);
 *  - `- / . , :` are break-after points;
 *  - whitespace runs keep their measured width, including leading and
 *    consecutive spaces (never collapsed);
 *  - a single token wider than the row is hard-split by display cells.
 * Prefer over-counting a row to silently clipping text.
 */
function wrapPreviewLines(text: string, width: number): string[] {
	const limit = Math.max(1, Math.floor(width))
	const lines: string[] = []
	for (const paragraph of text.split("\n")) {
		if (paragraph === "") {
			lines.push("")
			continue
		}
		const tokens = previewWrapTokens(paragraph)
		if (tokens.length === 0) {
			lines.push("")
			continue
		}
		let current = ""
		let currentWidth = 0
		for (const token of tokens) {
			if (current === "" && currentWidth === 0) {
				if (token.width <= limit) {
					current = token.text
					currentWidth = token.width
				} else {
					const placed = previewWrapHard(token, limit, lines)
					current = placed.text
					currentWidth = placed.width
				}
				continue
			}
			if (currentWidth + token.width <= limit) {
				current += token.text
				currentWidth += token.width
				continue
			}
			lines.push(current)
			current = ""
			currentWidth = 0
			if (token.width <= limit) {
				current = token.text
				currentWidth = token.width
			} else {
				const placed = previewWrapHard(token, limit, lines)
				current = placed.text
				currentWidth = placed.width
			}
		}
		lines.push(current)
	}
	return lines
}

/** Rows that `text` occupies under `wrapMode="word"` at `width` cells. */
export function wrappedLineCount(text: string, width: number): number {
	if (text === "") return 0
	return wrapPreviewLines(text, width).length
}

function normalizeTitle(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined
	const cleaned = raw.replace(/\s+/g, " ").trim()
	return cleaned === "" ? undefined : cleaned
}

type ConfirmRowInput = {
	id: string
	days: string
	sizeLabel?: string
	title?: string
}

type PreparedConfirmItem = {
	item: DialogPromptDetailsItem
	lines: number
}

/**
 * Width-fit one candidate row. The id is NEVER truncated: drop the title
 * first, then the extra size column; if id + days still do not fit, put the
 * id on its own line (`stacked`), and only when the dialog inner width is
 * narrower than the id itself wrap the id across rows (`wrapId`).
 */
function buildConfirmItem(
	id: string,
	days: string,
	sizeLabel: string | undefined,
	rawTitle: string | undefined,
	innerWidth: number,
): PreparedConfirmItem {
	const width = Math.max(1, Math.floor(innerWidth))
	const idWidth = stringWidth(id)
	const daysWidth = stringWidth(days)
	if (idWidth > width) {
		return {
			item: { id, meta: days, stacked: true, wrapId: true },
			lines: Math.ceil(idWidth / width) + Math.max(1, Math.ceil(daysWidth / width)),
		}
	}
	const fullMeta = sizeLabel ? `${days}  ${sizeLabel}` : days
	const fullMetaWidth = stringWidth(fullMeta)
	if (idWidth + 2 + fullMetaWidth <= width) {
		const titleBudget = width - idWidth - 2 - fullMetaWidth - 2
		const title = normalizeTitle(rawTitle)
		if (title !== undefined && titleBudget >= TITLE_MIN_COLS) {
			return { item: { id, meta: fullMeta, title: truncateWidth(title, titleBudget) }, lines: 1 }
		}
		return { item: { id, meta: fullMeta }, lines: 1 }
	}
	if (idWidth + 2 + daysWidth <= width) {
		return { item: { id, meta: days }, lines: 1 }
	}
	// id fits, but id + days does not: id owns its line, days go below.
	return {
		item: { id, meta: days, stacked: true },
		lines: 1 + Math.max(1, Math.ceil(daysWidth / width)),
	}
}

/**
 * Plan the description block against the terminal height budget. Every
 * wrapped line (warning/summary/note/overflow/items) is accounted for with
 * `wrappedLineCount`; when no candidate fits, the block still keeps the
 * summary and states that the terminal is too short (never a silent blind
 * confirm).
 */
function planConfirmDetails(input: {
	title: string
	rows: readonly ConfirmRowInput[]
	totalCount: number
	oldestDays: string | undefined
	summary: string
	warning?: string
	note?: string
	termRows: number
	termCols: number
	moreLabel: (hidden: number) => string
	shortLabel: (count: number, days: string) => string
}): DialogPromptDetails {
	const innerWidth = confirmInnerWidth(input.termCols)
	const headerTitleWidth = Math.max(1, innerWidth - DIALOG_CLOSE_LABEL_COLS)
	const headerLines = Math.max(1, wrappedLineCount(input.title, headerTitleWidth))
	const budget = descriptionLineBudget(input.termRows, headerLines)
	const maxItems = confirmMaxItems(input.termRows)
	const prepared = input.rows.map((row) =>
		buildConfirmItem(row.id, row.days, row.sizeLabel, row.title, innerWidth),
	)
	const summaryLines = wrappedLineCount(input.summary, innerWidth)
	const warningLines = input.warning ? wrappedLineCount(input.warning, innerWidth) : 0
	const noteLines = input.note ? wrappedLineCount(input.note, innerWidth) : 0
	const totalRows = prepared.length
	// Prefer keeping the rejected-entry note (context) over extra candidate
	// rows; only drop it when not even one candidate fits with it.
	const noteModes = input.note ? [true, false] : [false]
	for (const includeNote of noteModes) {
		for (let count = Math.min(maxItems, totalRows); count >= 1; count -= 1) {
			const hidden = totalRows - count
			const overflow = hidden > 0 ? input.moreLabel(hidden) : undefined
			const overflowLines = overflow ? wrappedLineCount(overflow, innerWidth) : 0
			let itemLines = 0
			for (let i = 0; i < count; i += 1) itemLines += prepared[i]!.lines
			const used = summaryLines + warningLines + overflowLines + itemLines + (includeNote ? noteLines : 0)
			if (used > budget) continue
			const items: DialogPromptDetailsItem[] = []
			for (let i = 0; i < count; i += 1) items.push(prepared[i]!.item)
			return {
				summary: input.summary,
				...(input.warning ? { warning: input.warning } : {}),
				items,
				...(overflow ? { overflow } : {}),
				...(includeNote && input.note ? { note: input.note } : {}),
			}
		}
	}
	if (totalRows === 0) {
		return {
			summary: input.summary,
			...(input.warning ? { warning: input.warning } : {}),
			items: [],
		}
	}
	const shortText =
		input.oldestDays !== undefined
			? input.shortLabel(input.totalCount, input.oldestDays)
			: input.moreLabel(input.totalCount)
	const shortLines = wrappedLineCount(shortText, innerWidth)
	if (summaryLines + warningLines + shortLines <= budget) {
		return {
			summary: input.summary,
			...(input.warning ? { warning: input.warning } : {}),
			items: [],
			overflow: shortText,
		}
	}
	if (warningLines + shortLines <= budget) {
		return {
			...(input.warning ? { warning: input.warning } : {}),
			items: [],
			overflow: shortText,
		}
	}
	if (summaryLines + shortLines <= budget) {
		return { summary: input.summary, items: [], overflow: shortText }
	}
	if (shortLines <= budget) return { items: [], overflow: shortText }
	return {
		summary: input.summary,
		...(input.warning ? { warning: input.warning } : {}),
		items: [],
		overflow: shortText,
	}
}

/** /prune typed-confirm preview: candidates oldest-first, id + days + size + title. */
export function buildPruneConfirmPreview(
	plan: SessionPrunePlan,
	sizeById: ReadonlyMap<string, number> = new Map(),
	titleById: ReadonlyMap<string, string> = new Map(),
	termRows: number = DEFAULT_TERM_ROWS,
	termCols: number = DEFAULT_TERM_COLS,
): DialogPromptDetails {
	const candidates = plan.entries
		.filter(
			(entry): entry is typeof entry & { ageDays: number } =>
				entry.decision === "prune" && typeof entry.ageDays === "number" && Number.isFinite(entry.ageDays),
		)
		.sort((a, b) => {
			if (b.ageDays !== a.ageDays) return b.ageDays - a.ageDays
			return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
		})
	const rows: ConfirmRowInput[] = []
	for (const entry of candidates) {
		const size = sizeById.get(entry.sessionId)
		rows.push({
			id: entry.sessionId,
			days: entry.ageDays.toFixed(1),
			sizeLabel:
				typeof size === "number" && Number.isFinite(size) && size > 0
					? formatPruneBytes(size)
					: undefined,
			title: titleById.get(entry.sessionId),
		})
	}
	const summary = t("command.prune.confirmSummary", {
		prune: String(plan.counts.prune),
		reclaim: formatPruneBytes(pruneBytes(plan, sizeById)),
		skip: String(plan.counts.skip),
		retention: String(plan.retentionDays),
	})
	return planConfirmDetails({
		title: t("command.prune.confirmTitle"),
		rows,
		totalCount: candidates.length > 0 ? candidates.length : plan.counts.prune,
		oldestDays: candidates.length > 0 ? candidates[0]!.ageDays.toFixed(1) : undefined,
		summary,
		termRows,
		termCols,
		moreLabel: (hidden) => t("command.prune.confirmMore", { count: String(hidden) }),
		shortLabel: (count, days) => t("command.prune.confirmShort", { count: String(count), days }),
	})
}

/** /prune-purge typed-confirm preview: irreversible warning + candidates oldest-first. */
export function buildPurgeConfirmPreview(
	result: SessionPurgePrepareResult,
	termRows: number = DEFAULT_TERM_ROWS,
	termCols: number = DEFAULT_TERM_COLS,
): DialogPromptDetails {
	const candidates = [...result.candidates].sort((a, b) => {
		if (b.ageDays !== a.ageDays) return b.ageDays - a.ageDays
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
	})
	const rows: ConfirmRowInput[] = candidates.map((candidate) => ({
		id: candidate.id,
		days: candidate.ageDays.toFixed(1),
	}))
	const codes = [...new Set(result.rejected.map((row) => row.code))].join(", ")
	const note =
		result.rejected.length > 0
			? t("command.prunePurge.rejected", { count: String(result.rejected.length), codes })
			: undefined
	return planConfirmDetails({
		title: t("command.prunePurge.confirmTitle"),
		rows,
		totalCount: candidates.length,
		oldestDays: candidates.length > 0 ? candidates[0]!.ageDays.toFixed(1) : undefined,
		summary: t("command.prunePurge.confirmSummary", { count: String(result.candidates.length) }),
		warning: t("command.prunePurge.confirmWarning"),
		...(note !== undefined ? { note } : {}),
		termRows,
		termCols,
		moreLabel: (hidden) => t("command.prunePurge.confirmMore", { count: String(hidden) }),
		shortLabel: (count, days) => t("command.prunePurge.confirmShort", { count: String(count), days }),
	})
}

/** The transcript rows /prune-restore prints. NO path is formatted here: the
 *  seam projects only id / movedAt / optional size, never a host path. */
export function formatRestoreListRows(list: SessionPruneRestoreList): string[] {
	const rows = [t("command.pruneRestore.count", { count: String(list.entries.length) })]
	for (const entry of list.entries) {
		rows.push(t("command.pruneRestore.entry", {
			id: entry.id,
			movedAt: new Date(entry.movedAt).toISOString(),
			size: entry.size === undefined ? t("command.pruneRestore.unknownSize") : formatPruneBytes(entry.size),
		}))
	}
	if (list.rejected.length > 0) {
		rows.push(t("command.pruneRestore.rejected", {
			count: String(list.rejected.length),
			codes: [...new Set(list.rejected.map((row) => row.code))].join(", "),
		}))
	}
	return rows
}


export interface RestoreConfirmPreview {
	/** Description/header line under the picker title: rejected-entry alert + columns. */
	headerLine: string
	/** Picker rows: complete UUID as the title; short date/time + size stacked below. */
	options: { title: string; value: string; details: string[] }[]
}

/** Compact trashed time for the details line: `YYYY-MM-DD HH:mm` (24-col ISO would crowd the 60-col picker). */
function restoreMovedAtLabel(movedAt: number): string {
	const date = new Date(movedAt)
	if (!Number.isFinite(date.getTime())) return ""
	const iso = date.toISOString()
	return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

/**
 * /prune-restore picker preview (A-5): carries the rejected-entry alert (which
 * the transcript printed just before the picker opened) and each entry's size
 * + trashed time into the dialog itself. The id stays complete as the row
 * title; the meta line renders on its own row (`details`) so the size is
 * never clipped beside a 36-col UUID in the medium picker. Same data
 * discipline as the transcript rows: only id / movedAt / optional size, never
 * a host path.
 */
export function buildRestoreConfirmPreview(list: SessionPruneRestoreList): RestoreConfirmPreview {
	const header = t("command.pruneRestore.pickHeader")
	const rejected =
		list.rejected.length > 0
			? t("command.pruneRestore.rejected", {
					count: String(list.rejected.length),
					codes: [...new Set(list.rejected.map((row) => row.code))].join(", "),
				})
			: undefined
	return {
		headerLine: rejected === undefined ? header : `${rejected} · ${header}`,
		options: list.entries.map((entry) => {
			const size = entry.size === undefined ? t("command.pruneRestore.unknownSize") : formatPruneBytes(entry.size)
			const when = restoreMovedAtLabel(entry.movedAt)
			return {
				title: entry.id,
				value: entry.id,
				details: [when === "" ? size : `${when}  ${size}`],
			}
		}),
	}
}
