/**
 * Dialog layout metrics shared by Dialog itself and the pure preview
 * builders that budget their row count against the terminal height.
 * Keep this file free of Solid/JSX so pure command-family modules can import it.
 */

/**
 * Rows Dialog reserves above its box. Dialog's `paddingTop = height / 4` is a
 * fractional value; the layout engine rounds it to the nearest row, so the
 * budget must use the same rounded value (e.g. 18 rows -> 5, 24 -> 6).
 */
export function dialogPaddingTop(termRows: number): number {
	if (!Number.isFinite(termRows) || termRows <= 0) return 0
	return Math.round(termRows / 4)
}
