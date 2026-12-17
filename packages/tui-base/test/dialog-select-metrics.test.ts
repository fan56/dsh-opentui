/**
 * DialogSelect height budgeting (item 2): the old floor(height/2)-6 limit
 * collapsed to 0 rows at height <= 12 and ignored wrapped description rows.
 */
import { describe, expect, test } from "bun:test"
import {
	dialogSelectDescriptionWidth,
	dialogSelectListRoom,
	wrappedLineCount,
} from "../src/ui/dialog-select-metrics"

describe("DialogSelect height budget", () => {
	test("height <= 12 keeps at least one row instead of collapsing to zero", () => {
		const room = dialogSelectListRoom({
			terminalHeight: 12,
			terminalWidth: 80,
			dialogWidth: 60,
			renderFilter: false,
		})
		expect(room).toBeGreaterThanOrEqual(1)
		expect(Math.max(1, room)).toBeGreaterThanOrEqual(1)
	})

	test("wrapped headerLine rows are deducted from the list room", () => {
		const short = dialogSelectListRoom({
			terminalHeight: 24,
			terminalWidth: 80,
			dialogWidth: 60,
			description: "SESSION ID",
			renderFilter: false,
		})
		const longDesc = "warning: ".repeat(30)
		const long = dialogSelectListRoom({
			terminalHeight: 24,
			terminalWidth: 80,
			dialogWidth: 60,
			description: longDesc,
			renderFilter: false,
		})
		expect(wrappedLineCount(longDesc, dialogSelectDescriptionWidth(60, 80))).toBeGreaterThan(1)
		expect(long).toBeLessThan(short)
		expect(short - long).toBe(
			wrappedLineCount(longDesc, dialogSelectDescriptionWidth(60, 80)) - 1,
		)
	})

	test("when no row fits the room is <= 0 (caller paints too-short hint, not blank)", () => {
		const room = dialogSelectListRoom({
			terminalHeight: 8,
			terminalWidth: 80,
			dialogWidth: 60,
			description: "a long wrapped header line ".repeat(8),
			renderFilter: false,
		})
		expect(room).toBeLessThanOrEqual(0)
	})

	test("footer row and filter block reduce the list room", () => {
		const base = dialogSelectListRoom({
			terminalHeight: 24,
			terminalWidth: 80,
			dialogWidth: 60,
			renderFilter: false,
		})
		expect(
			dialogSelectListRoom({
				terminalHeight: 24,
				terminalWidth: 80,
				dialogWidth: 60,
				renderFilter: false,
				footerRows: 1,
			}),
		).toBe(base - 1)
		expect(
			dialogSelectListRoom({
				terminalHeight: 24,
				terminalWidth: 80,
				dialogWidth: 60,
				renderFilter: true,
			}),
		).toBe(base - 2)
	})
})
