import { t } from "../../../i18n"
import type { SessionPrunePlan, SessionPruneRestoreList, SessionPurgePrepareResult } from "../../../seams/session"
import { truncateMiddle, truncateWidth } from "../../../util/locale"
import { stringWidth } from "../../../util/string-width"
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
 * Rows available to the dialog's description block: Dialog uses
 * paddingTop = floor(rows / 4) and the frame (borders, header, gaps, input,
 * footer, bottom padding) costs 10 more rows (verified by the 80x24 ft frame).
 */
function descriptionLineBudget(termRows: number): number {
	const rows = Number.isFinite(termRows) ? Math.floor(termRows) : DEFAULT_TERM_ROWS
	return Math.max(1, rows - Math.floor(rows / 4) - 10)
}

/**
 * Pick the candidate rows that fit: capped by confirmMaxItems and by the
 * terminal-height line budget (which also accounts for the fixed
 * warning/summary/note lines and, when overflowing, the "more" row).
 */
function selectConfirmRows<T>(
	candidates: readonly T[],
	termRows: number,
	baseLines: number,
): { shown: T[]; hidden: number } {
	const budget = descriptionLineBudget(termRows)
	let count = Math.min(confirmMaxItems(termRows), Math.max(0, budget - baseLines))
	if (candidates.length > count && baseLines + count + 1 > budget) count = Math.max(0, count - 1)
	const shown: T[] = []
	for (const candidate of candidates) {
		if (shown.length >= count) break
		shown.push(candidate)
	}
	return { shown, hidden: candidates.length - shown.length }
}

function normalizeTitle(raw: string | undefined): string | undefined {
	if (typeof raw !== "string") return undefined
	const cleaned = raw.replace(/\s+/g, " ").trim()
	return cleaned === "" ? undefined : cleaned
}

/**
 * Fit one row inside the dialog: the id and meta (age/size) are never
 * truncated above the row budget; the title is width-truncated (display
 * columns, not UTF-16 length) and dropped below TITLE_MIN_COLS.
 */
function fitConfirmRow(
	id: string,
	meta: string,
	rawTitle: string | undefined,
	innerWidth: number,
): DialogPromptDetailsItem {
	const metaWidth = stringWidth(meta)
	let idText = id
	const maxIdWidth = Math.max(8, innerWidth - metaWidth - 2)
	if (stringWidth(idText) > maxIdWidth) idText = truncateMiddle(id, maxIdWidth)
	const titleBudget = innerWidth - stringWidth(idText) - 2 - metaWidth - 2
	const title = normalizeTitle(rawTitle)
	if (title === undefined || titleBudget < TITLE_MIN_COLS) return { id: idText, meta }
	return { id: idText, meta, title: truncateWidth(title, titleBudget) }
}

/** /prune typed-confirm preview: candidates oldest-first, id + days + size + title. */
export function buildPruneConfirmPreview(
	plan: SessionPrunePlan,
	sizeById: ReadonlyMap<string, number> = new Map(),
	titleById: ReadonlyMap<string, string> = new Map(),
	termRows: number = DEFAULT_TERM_ROWS,
	termCols: number = DEFAULT_TERM_COLS,
): DialogPromptDetails {
	const innerWidth = confirmInnerWidth(termCols)
	const candidates = plan.entries
		.filter(
			(entry): entry is typeof entry & { ageDays: number } =>
				entry.decision === "prune" && typeof entry.ageDays === "number" && Number.isFinite(entry.ageDays),
		)
		.sort((a, b) => {
			if (b.ageDays !== a.ageDays) return b.ageDays - a.ageDays
			return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
		})
	// Base description rows: the summary line (no warning/note for /prune).
	const { shown, hidden } = selectConfirmRows(candidates, termRows, 1)
	const items: DialogPromptDetailsItem[] = []
	for (const entry of shown) {
		const size = sizeById.get(entry.sessionId)
		const days = entry.ageDays.toFixed(1)
		const meta =
			typeof size === "number" && Number.isFinite(size) && size > 0
				? `${days}  ${formatPruneBytes(size)}`
				: days
		items.push(fitConfirmRow(entry.sessionId, meta, titleById.get(entry.sessionId), innerWidth))
	}
	return {
		summary: t("command.prune.confirmSummary", {
			prune: String(plan.counts.prune),
			reclaim: formatPruneBytes(pruneBytes(plan, sizeById)),
			skip: String(plan.counts.skip),
			retention: String(plan.retentionDays),
		}),
		items,
		...(hidden > 0 ? { overflow: t("command.prune.confirmMore", { count: String(hidden) }) } : {}),
	}
}

/** /prune-purge typed-confirm preview: irreversible warning + candidates oldest-first. */
export function buildPurgeConfirmPreview(
	result: SessionPurgePrepareResult,
	termRows: number = DEFAULT_TERM_ROWS,
	termCols: number = DEFAULT_TERM_COLS,
): DialogPromptDetails {
	const innerWidth = confirmInnerWidth(termCols)
	const candidates = [...result.candidates].sort((a, b) => {
		if (b.ageDays !== a.ageDays) return b.ageDays - a.ageDays
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
	})
	// Base description rows: warning + summary, plus the rejected note when present.
	const baseLines = 2 + (result.rejected.length > 0 ? 1 : 0)
	const { shown, hidden } = selectConfirmRows(candidates, termRows, baseLines)
	const items: DialogPromptDetailsItem[] = []
	for (const candidate of shown) {
		items.push(fitConfirmRow(candidate.id, candidate.ageDays.toFixed(1), undefined, innerWidth))
	}
	const codes = [...new Set(result.rejected.map((row) => row.code))].join(", ")
	return {
		warning: t("command.prunePurge.confirmWarning"),
		summary: t("command.prunePurge.confirmSummary", { count: String(result.candidates.length) }),
		items,
		...(hidden > 0 ? { overflow: t("command.prunePurge.confirmMore", { count: String(hidden) }) } : {}),
		...(result.rejected.length > 0
			? {
					note: t("command.prunePurge.rejected", {
						count: String(result.rejected.length),
						codes,
					}),
				}
			: {}),
	}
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
	/** Picker rows: id + movedAt + size (never a host path). */
	options: { title: string; value: string; description: string }[]
}

/**
 * /prune-restore picker preview (A-5): carries the rejected-entry alert (which
 * the transcript printed just before the picker opened) and each entry's size
 * into the dialog itself. Same data discipline as the transcript rows: only
 * id / movedAt / optional size, never a host path.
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
		options: list.entries.map((entry) => ({
			title: entry.id,
			value: entry.id,
			description: `${new Date(entry.movedAt).toISOString()}  ${
				entry.size === undefined ? t("command.pruneRestore.unknownSize") : formatPruneBytes(entry.size)
			}`,
		})),
	}
}
