/**
 * prune-confirm-dialog-ft — A-1: under the opaque Dialog backdrop (opentui
 * #837 workaround) the /prune and /prune-purge typed-confirm dialogs carry
 * their own candidate list. Renders at 80x24 and 120x34; the same frame must
 * show candidate id, age days and the confirm prompt, the backdrop must stay
 * [0,0,0,255], and the input box must remain on screen.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createComponent, onMount } from "solid-js"
import { testRender } from "@opentui/solid"
import { RGBA } from "@opentui/core"
import { bundledLocalesDir, loadLocales, setLanguages, t } from "@dsh-opentui/i18n"
import { buildPruneConfirmPreview, buildPurgeConfirmPreview } from "../src/routes/session/command-families/prune"
import { DialogPrompt, type DialogPromptDetails } from "../src/ui/dialog-prompt"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { stringWidth } from "../src/util/string-width"

let languages: Map<string, any>

beforeAll(() => {
	const loaded = loadLocales({ bundledDir: bundledLocalesDir() })
	languages = loaded.languages
	setLanguages(languages, "en")
})
afterAll(() => setLanguages(new Map()))

const clipboard: ClipboardService = {
	read: async () => undefined,
	write: async () => {},
}

interface NodeLike {
	zIndex: number
	width: number
	height: number
	backgroundColor?: RGBA
	getChildren(): readonly NodeLike[]
}

function walk(node: NodeLike, out: NodeLike[] = []): NodeLike[] {
	out.push(node)
	for (const child of node.getChildren()) walk(child, out)
	return out
}

function ConfirmProbe(props: { title: string; placeholder: string; details: DialogPromptDetails }) {
	const dialog = useDialog()
	onMount(() => {
		dialog.replace(
			() =>
				createComponent(DialogPrompt, {
					title: props.title,
					placeholder: props.placeholder,
					size: "large",
					details: props.details,
					onConfirm: () => {},
					onCancel: () => {},
				}),
			() => {},
			{ tone: "warning", size: "large" },
		)
	})
	return <text>page</text>
}

async function settle(setup: Awaited<ReturnType<typeof testRender>>, rounds = 8): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await new Promise((r) => setTimeout(r, 15))
		await setup.renderOnce()
	}
}

async function renderConfirm(
	width: number,
	height: number,
	language: "en" | "zh-CN",
	title: string,
	placeholder: string,
	details: DialogPromptDetails,
) {
	setLanguages(languages, language)
	const setup = await testRender(
		() => (
			<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
				<ThemeProvider mode="dark" source={createThemeSource("")}>
					<Keymap.Provider>
						<ClipboardProvider value={clipboard}>
							<ToastProvider>
								<DialogProvider>
									<ConfirmProbe title={title} placeholder={placeholder} details={details} />
								</DialogProvider>
							</ToastProvider>
						</ClipboardProvider>
					</Keymap.Provider>
				</ThemeProvider>
			</ConfigProvider>
		),
		{ width, height },
	)
	await settle(setup)
	return setup
}

function backdropNode(setup: Awaited<ReturnType<typeof testRender>>, width: number, height: number) {
	const nodes = walk(setup.renderer.root as unknown as NodeLike)
	return nodes.find((node) => {
		if (node.zIndex !== 3100) return false
		if (node.width !== width || node.height !== height) return false
		const ints = node.backgroundColor?.toInts()
		return ints !== undefined && ints[3]! > 0 && ints[0] === 0 && ints[1] === 0 && ints[2] === 0
	})
}

function assertInsideDialog(frame: string, needle: string): string {
	const lines = frame.split("\n")
	const hit = lines.find((line) => line.includes(needle))
	expect(hit, `frame missing '${needle}'\n${frame}`).toBeDefined()
	const line = hit!
	const start = line.indexOf(needle)
	const end = start + needle.length
	// The row must be framed by the dialog's left/right border columns.
	const leftBorder = line.lastIndexOf("┃", start)
	const rightBorder = line.indexOf("┃", end)
	expect(leftBorder, `'${needle}' row has no left dialog border: ${JSON.stringify(line)}`).toBeGreaterThanOrEqual(0)
	expect(rightBorder, `'${needle}' row has no right dialog border: ${JSON.stringify(line)}`).toBeGreaterThan(end - 1)
	return line
}

function rowWidth(line: string): number {
	return stringWidth(line)
}

const TALL_PLAN = {
	generatedAt: 1,
	retentionDays: 90,
	fingerprint: "fp",
	configFingerprint: "cfp",
	entries: [
		{ sessionId: "e2e-prune-old-a", decision: "prune", ageDays: 365, location: "/host/sessions/a" },
		...Array.from({ length: 9 }, (_, i) => ({
			sessionId: `cand-${String(i + 1).padStart(2, "0")}`,
			decision: "prune" as const,
			ageDays: 100 - i,
			location: `/host/sessions/c${i}`,
		})),
		{ sessionId: "skip-me", decision: "skip", reason: "running" },
	],
	counts: { prune: 10, skip: 1, byReason: { running: 1 } },
}

const TALL_PREPARED = {
	opId: "op",
	token: "tok",
	candidates: [
		{ id: "e2e-purge-old-a", ageDays: 30, appliedAt: 1 },
		...Array.from({ length: 9 }, (_, i) => ({
			id: `trash-${String(i + 1).padStart(2, "0")}`,
			ageDays: 20 - i * 0.5,
			appliedAt: i,
		})),
	],
	rejected: [{ code: "FRESH", message: "too fresh" }],
}

describe("prune confirm dialog under opaque backdrop (A-1)", () => {
	test("/prune at 80x24 shows id, days and confirm prompt in one framed dialog", async () => {
		const plan = {
			...TALL_PLAN,
			entries: [
				{ sessionId: "e2e-prune-old-a", decision: "prune", ageDays: 365, location: "/host/sessions/a" },
				{ sessionId: "skip-me", decision: "skip", reason: "running" },
			],
			counts: { prune: 1, skip: 1, byReason: { running: 1 } },
		}
		const details = buildPruneConfirmPreview(
			plan as any,
			new Map([["e2e-prune-old-a", 2048]]),
			new Map([["e2e-prune-old-a", "Old project session"]]),
			24,
			80,
		)
		const setup = await renderConfirm(
			80,
			24,
			"en",
			t("command.prune.confirmTitle"),
			t("command.prune.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			const line = assertInsideDialog(frame, "e2e-prune-old-a")
			expect(line).toContain("365.0")
			expect(line).toContain("Old project session")
			expect(frame).toContain(t("command.prune.confirmSummary", {
				prune: "1", reclaim: "2.0 KB", skip: "1", retention: "90",
			}))
			expect(frame).toMatch(/type prune/i)
			expect(frame).toContain("e2e-prune-old-a")
			// Input box (placeholder) and the dialog's bottom border are on screen.
			expect(frame).toContain("type prune")
			expect(rowWidth(line)).toBeLessThanOrEqual(80)
			const backdrop = backdropNode(setup, 80, 24)
			expect(backdrop).toBeDefined()
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("80x24 stress: a full candidate list still keeps the input row on screen", async () => {
		const details = buildPruneConfirmPreview(TALL_PLAN as any, new Map(), new Map(), 24, 80)
		// 8 is the height formula cap, further trimmed by the fit budget so the
		// framed dialog (with its overflow row) still fits 24 rows exactly.
		expect(details.items).toHaveLength(6)
		expect(details.overflow).toBe(t("command.prune.confirmMore", { count: "4" }))
		const setup = await renderConfirm(
			80,
			24,
			"en",
			t("command.prune.confirmTitle"),
			t("command.prune.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain("e2e-prune-old-a")
			expect(frame).toContain("365.0")
			expect(frame).toContain("type prune")
			expect(frame).toContain("submit enter")
			expect(frame).toContain("┗")
			const backdrop = backdropNode(setup, 80, 24)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("/prune at 120x34 caps rows, shows overflow and keeps the input on screen", async () => {
		const details = buildPruneConfirmPreview(
			TALL_PLAN as any,
			new Map([["e2e-prune-old-a", 2048]]),
			new Map([["e2e-prune-old-a", "Old project session"]]),
			34,
			120,
		)
		expect(details.items).toHaveLength(8)
		const setup = await renderConfirm(
			120,
			34,
			"en",
			t("command.prune.confirmTitle"),
			t("command.prune.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			const line = assertInsideDialog(frame, "e2e-prune-old-a")
			expect(line).toContain("365.0")
			expect(frame).toContain(t("command.prune.confirmMore", { count: "2" }))
			expect(frame).toContain("type prune")
			// 8 rows + summary + overflow + prompt fit inside the 34-row frame.
			expect(frame).toContain("submit")
			const backdrop = backdropNode(setup, 120, 34)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("/prune-purge at 80x24 shows warning, id, days and confirm prompt in one framed dialog", async () => {
		const prepared = {
			...TALL_PREPARED,
			candidates: [{ id: "e2e-purge-old-a", ageDays: 30, appliedAt: 1 }],
			rejected: [{ code: "FRESH", message: "too fresh" }],
		}
		const details = buildPurgeConfirmPreview(prepared as any, 24, 80)
		const setup = await renderConfirm(
			80,
			24,
			"en",
			t("command.prunePurge.confirmTitle"),
			t("command.prunePurge.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			const line = assertInsideDialog(frame, "e2e-purge-old-a")
			expect(line).toContain("30.0")
			expect(frame).toContain(t("command.prunePurge.confirmWarning"))
			expect(frame).toContain(t("command.prunePurge.confirmSummary", { count: "1" }))
			expect(frame).toContain(t("command.prunePurge.rejected", { count: "1", codes: "FRESH" }))
			expect(frame).toMatch(/type purge/i)
			expect(frame).toContain("type purge")
			expect(rowWidth(line)).toBeLessThanOrEqual(80)
			const backdrop = backdropNode(setup, 80, 24)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("80x24 purge stress: warning + note + full list still fit inside the frame", async () => {
		const details = buildPurgeConfirmPreview(TALL_PREPARED as any, 24, 80)
		expect(details.items.length).toBeLessThan(8)
		expect(details.overflow).toBeDefined()
		const setup = await renderConfirm(
			80,
			24,
			"en",
			t("command.prunePurge.confirmTitle"),
			t("command.prunePurge.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain("e2e-purge-old-a")
			expect(frame).toContain("30.0")
			expect(frame).toContain(t("command.prunePurge.confirmWarning"))
			expect(frame).toContain("type purge")
			expect(frame).toContain("submit enter")
			expect(frame).toContain("┗")
			const backdrop = backdropNode(setup, 80, 24)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("/prune-purge at 120x34 caps rows, shows overflow and keeps the input on screen", async () => {
		const details = buildPurgeConfirmPreview(TALL_PREPARED as any, 34, 120)
		expect(details.items).toHaveLength(8)
		const setup = await renderConfirm(
			120,
			34,
			"en",
			t("command.prunePurge.confirmTitle"),
			t("command.prunePurge.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			const line = assertInsideDialog(frame, "e2e-purge-old-a")
			expect(line).toContain("30.0")
			expect(frame).toContain(t("command.prunePurge.confirmMore", { count: "2" }))
			expect(frame).toContain(t("command.prunePurge.confirmWarning"))
			expect(frame).toContain("type purge")
			expect(frame).toContain("submit")
			const backdrop = backdropNode(setup, 120, 34)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("zh-CN /prune at 120x34 truncates a long Chinese title by width, keeps UUID and days", async () => {
		const uuid = "12345678-1234-1234-1234-123456789abc"
		const plan = {
			...TALL_PLAN,
			entries: [
				{
					sessionId: uuid,
					decision: "prune",
					ageDays: 365,
					location: "/host/sessions/uuid",
				},
			],
			counts: { prune: 1, skip: 0, byReason: {} },
		}
		const longTitle = "中文长标题测试会话记录用于确认弹窗宽度截断行为🚀🚀继续加长内容直到超过剩余列宽为止"
		setLanguages(languages, "zh-CN")
		const details = buildPruneConfirmPreview(
			plan as any,
			new Map([[uuid, 4096]]),
			new Map([[uuid, longTitle]]),
			34,
			120,
		)
		expect(details.items[0]!.title!.endsWith("…")).toBe(true)
		const zhTitle = t("command.prune.confirmTitle")
		const zhPlaceholder = t("command.prune.confirmPlaceholder")
		const zhSummary = t("command.prune.confirmSummary", {
			prune: "1", reclaim: "4.0 KB", skip: "0", retention: "90",
		})
		const setup = await renderConfirm(120, 34, "zh-CN", zhTitle, zhPlaceholder, details)
		try {
			const frame = setup.captureCharFrame()
			const line = assertInsideDialog(frame, uuid)
			expect(line).toContain("365.0")
			expect(line).toContain("…")
			expect(frame).toContain("输入 prune")
			expect(frame).toContain(zhSummary)
			expect(frame).not.toContain(longTitle)
			// Wide-glyph rows keep their CJK characters (no #837 blanking).
			expect(line).toMatch(/[\u4e00-\u9fff]/)
			const backdrop = backdropNode(setup, 120, 34)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
			setLanguages(languages, "en")
		}
	})

	test("long rejected code list at 80x24 wraps inside the budget and keeps bottom border + input", async () => {
		const prepared = {
			...TALL_PREPARED,
			rejected: [
				{ code: "MANIFEST_CHECKSUM_MISMATCH", message: "x" },
				{ code: "SESSION_DIRECTORY_UNREADABLE", message: "x" },
				{ code: "STALE_LOCK_FILE", message: "x" },
				{ code: "HEADER_ROUNDTRIP_MISMATCH", message: "x" },
				{ code: "SIZE_LIMIT_EXCEEDED", message: "x" },
			],
		}
		const details = buildPurgeConfirmPreview(prepared as any, 24, 80)
		expect(details.note).toBeDefined()
		expect(details.items.length).toBeGreaterThanOrEqual(1)
		const setup = await renderConfirm(
			80,
			24,
			"en",
			t("command.prunePurge.confirmTitle"),
			t("command.prunePurge.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain("┗")
			expect(frame).toContain("type purge")
			expect(frame).toContain(t("command.prunePurge.confirmWarning"))
			// The wrapped rejected note is present in the frame.
			expect(frame).toContain("MANIFEST_CHECKSUM_MISMATCH")
			expect(frame).toContain("SESSION_DIRECTORY_UNREADABLE")
			expect(frame).toContain("SIZE_LIMIT_EXCEEDED")
			const backdrop = backdropNode(setup, 80, 24)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("/prune at 16 rows keeps summary + too-short notice on screen (not a silent blind confirm)", async () => {
		const details = buildPruneConfirmPreview(TALL_PLAN as any, new Map(), new Map(), 16, 80)
		expect(details.items).toEqual([])
		const summary = t("command.prune.confirmSummary", {
			prune: "10", reclaim: "0 B", skip: "1", retention: "90",
		})
		const notice = t("command.prune.confirmShort", { count: "10", days: "365.0" })
		const setup = await renderConfirm(
			80,
			16,
			"en",
			t("command.prune.confirmTitle"),
			t("command.prune.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain(summary)
			expect(frame).toContain(notice)
			expect(frame).toContain("365.0")
			expect(frame).toContain("type prune")
			expect(frame).toContain("┗")
			const backdrop = backdropNode(setup, 80, 16)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("/prune-purge at 18 rows keeps warning, summary + too-short notice on screen", async () => {
		const details = buildPurgeConfirmPreview(TALL_PREPARED as any, 18, 80)
		expect(details.items).toEqual([])
		const notice = t("command.prunePurge.confirmShort", { count: "10", days: "30.0" })
		const setup = await renderConfirm(
			80,
			18,
			"en",
			t("command.prunePurge.confirmTitle"),
			t("command.prunePurge.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain(t("command.prunePurge.confirmWarning"))
			expect(frame).toContain(t("command.prunePurge.confirmSummary", { count: "10" }))
			expect(frame).toContain(notice)
			expect(frame).toContain("type purge")
			expect(frame).toContain("┗")
			const backdrop = backdropNode(setup, 80, 18)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("full-list budget follows Dialog padding for 18, 22, 23 and 26 row terminals", async () => {
		for (const height of [18, 22, 23, 26]) {
			const details = buildPruneConfirmPreview(TALL_PLAN as any, new Map(), new Map(), height, 80)
			const setup = await renderConfirm(
				80,
				height,
				"en",
				t("command.prune.confirmTitle"),
				t("command.prune.confirmPlaceholder"),
				details,
			)
			try {
				const frame = setup.captureCharFrame()
				expect(frame, `height ${height}: bottom border`).toContain("┗")
				expect(frame, `height ${height}: input`).toContain("type prune")
				expect(frame, `height ${height}: oldest candidate`).toContain("e2e-prune-old-a")
			} finally {
				await setup.dispose()
			}
		}
	})

	test("60-column terminal keeps the complete 36-char id on one row", async () => {
		const uuid = "12345678-1234-1234-1234-123456789abc"
		const plan = {
			...TALL_PLAN,
			entries: [{ sessionId: uuid, decision: "prune", ageDays: 365, location: "/host/sessions/u" }],
			counts: { prune: 1, skip: 0, byReason: {} },
		}
		const details = buildPruneConfirmPreview(
			plan as any,
			new Map([[uuid, 2048]]),
			new Map([[uuid, "Long narrow-terminal session title"]]),
			34,
			60,
		)
		expect(details.items[0]!.id).toBe(uuid)
		const setup = await renderConfirm(
			60,
			34,
			"en",
			t("command.prune.confirmTitle"),
			t("command.prune.confirmPlaceholder"),
			details,
		)
		try {
			const frame = setup.captureCharFrame()
			const line = assertInsideDialog(frame, uuid)
			expect(line).toContain("365.0")
			expect(line).not.toContain("…")
			expect(frame).toContain("type prune")
			const backdrop = backdropNode(setup, 60, 34)
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("narrow terminals account for the wrapped dialog title and keep the bottom border on screen", async () => {
		const sizes: readonly [number, number][] = [
			[44, 19],
			[44, 23],
			[44, 24],
			[44, 27],
			[60, 24],
		]
		for (const [width, height] of sizes) {
			const details = buildPruneConfirmPreview(TALL_PLAN as any, new Map(), new Map(), height, width)
			const setup = await renderConfirm(
				width,
				height,
				"en",
				t("command.prune.confirmTitle"),
				t("command.prune.confirmPlaceholder"),
				details,
			)
			try {
				const frame = setup.captureCharFrame()
				expect(frame, `${width}x${height}: bottom border`).toContain("┗")
				expect(frame, `${width}x${height}: input`).toContain("type prune")
				const backdrop = backdropNode(setup, width, height)
				expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
			} finally {
				await setup.dispose()
			}
		}
	})
})
