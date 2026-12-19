/**
 * DialogSelect height budgeting (pure, Solid/JSX-free). The vendored
 * `limit = floor(height / 2) - 6` collapsed to 0 rows at height <= 12 and
 * ignored wrapped `description`/headerLine rows. This module computes the
 * rows the list can actually use from the terminal height, the dialog width,
 * the wrapped description and the fixed chrome.
 */
import { graphemes } from "../util/locale"
import { stringWidth } from "../util/string-width"
import { dialogPaddingTop } from "./dialog-metrics"

/** Content width available to the DialogSelect description/headerLine. */
export function dialogSelectDescriptionWidth(dialogWidth: number, terminalWidth: number): number {
	const frame = Math.max(1, Math.min(dialogWidth, terminalWidth))
	// Frame border (2) + DialogLayout inset (3*2) + header box inset (1*2).
	return Math.max(1, frame - 10)
}

/** Word/CJK-aware wrapped line count for a `<text wrapMode="word">` block. */
export function wrappedLineCount(text: string, width: number): number {
	if (text === "") return 0
	const limit = Math.max(1, Math.floor(width))
	let lines = 0
	for (const paragraph of text.split("\n")) {
		if (paragraph === "") {
			lines += 1
			continue
		}
		let used = 0
		let row = 1
		for (const glyph of graphemes(paragraph)) {
			const w = stringWidth(glyph)
			if (w <= 0) continue
			if (/\s/.test(glyph)) {
				if (used > 0 && used + w <= limit) used += w
				continue
			}
			if (used === 0) {
				if (w > limit) {
					const extra = Math.ceil(w / limit) - 1
					row += extra
					used = w - extra * limit
				} else {
					used = w
				}
				continue
			}
			if (used + w <= limit) {
				used += w
			} else {
				row += 1
				used = w
				if (w > limit) {
					const extra = Math.ceil(w / limit) - 1
					row += extra
					used = w - extra * limit
				}
			}
		}
		lines += row
	}
	return lines
}

export interface DialogSelectRoomInput {
	terminalHeight: number
	terminalWidth: number
	dialogWidth: number
	description?: string
	/** Default true; pickOne passes renderFilter:false. */
	renderFilter?: boolean
	/** 1 when a footer/action row is rendered. */
	footerRows?: number
	/** Under new designs, search-in-title replaces the title and hides description. */
	searchInTitle?: boolean
}

/**
 * Remaining rows for the option list. Negative/0 means even one row does not
 * fit (the caller clamps the list to 1 row or paints a too-short hint).
 * Fixed chrome: Dialog paddingTop + frame border (2) + frame paddingTop (1) +
 * DialogLayout paddingBottom (1) + two layout gaps (2), plus the header
 * (title 1 + wrapped description lines + optional filter block 2) and footer.
 */
export function dialogSelectListRoom(input: DialogSelectRoomInput): number {
	const height = Math.max(0, Math.floor(input.terminalHeight))
	const descWidth = dialogSelectDescriptionWidth(input.dialogWidth, input.terminalWidth)
	const descLines =
		input.searchInTitle === true ? 0 : wrappedLineCount(input.description ?? "", descWidth)
	const headerRows = 1 + descLines + (input.renderFilter === false ? 0 : 2)
	const overhead =
		dialogPaddingTop(height) + 2 + 1 + 1 + 2 + Math.max(0, Math.floor(input.footerRows ?? 0))
	return height - overhead - headerRows
}
