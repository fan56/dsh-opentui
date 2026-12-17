/**
 * DialogSelect height/description fixes (review round 2):
 * - item 1: /prune-restore rows show the complete UUID and put date/time + size
 *   on a stacked details row so the size is visible in a 60-col picker.
 * - item 2: height <= 12 keeps a visible row instead of collapsing to 0; when
 *   no row fits, a too-short hint is painted instead of a blank body.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { onMount } from "solid-js"
import { testRender } from "@opentui/solid"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ToastProvider } from "../src/ui/toast"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { DialogSelect, type DialogSelectOption } from "../src/ui/dialog-select"
import { buildRestoreConfirmPreview } from "../src/routes/session/command-families/prune"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})
afterAll(() => setLanguages(new Map()))

const clipboard: ClipboardService = { read: async () => undefined, write: async () => {} }
const keymapConfig = { keybinds: { get: () => [] } } as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

function Probe(props: { title: string; description?: string; options: DialogSelectOption<string>[] }) {
	const dialog = useDialog()
	onMount(() => {
		dialog.replace(
			() => (
				<DialogSelect<string>
					title={props.title}
					description={props.description}
					renderFilter={false}
					options={props.options}
					onSelect={() => {}}
					onCancel={() => {}}
				/>
			),
			() => {},
		)
	})
	return <text>base</text>
}

async function render(props: { title: string; description?: string; options: DialogSelectOption<string>[] }, width: number, height: number) {
	const setup = await testRender(
		() => (
			<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
				<ThemeProvider mode="dark" source={createThemeSource("")}>
					<Keymap.Provider config={keymapConfig}>
						<ClipboardProvider value={clipboard}>
							<ToastProvider>
								<DialogProvider>
									<Probe {...props} />
								</DialogProvider>
							</ToastProvider>
						</ClipboardProvider>
					</Keymap.Provider>
				</ThemeProvider>
			</ConfigProvider>
		),
		{ width, height, exitOnCtrlC: false },
	)
	for (let i = 0; i < 5; i += 1) {
		await new Promise((r) => setTimeout(r, 5))
		await setup.renderOnce()
	}
	return setup
}

describe("DialogSelect height budget (ft)", () => {
	test("height 12 keeps the first row visible instead of an empty list", async () => {
		const setup = await render(
			{
				title: "Pick",
				options: [
					{ title: "alpha", value: "a" },
					{ title: "beta", value: "b" },
				],
			},
			60,
			12,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain("alpha")
			expect(frame).toContain("Pick")
		} finally {
			await setup.dispose()
		}
	})

	test("height 10 with a description paints the too-short hint, not a blank body", async () => {
		const setup = await render(
			{
				title: "Pick",
				description: "SESSION ID",
				options: [{ title: "alpha", value: "a" }],
			},
			60,
			10,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame.toLowerCase()).toContain("too short")
		} finally {
			await setup.dispose()
		}
	})

	test("60-col /prune-restore picker keeps the 36-col UUID and shows date/time + size on the detail row", async () => {
		const id = "12345678-1234-4234-8234-123456789012"
		const preview = buildRestoreConfirmPreview({
			entries: [{ id, movedAt: Date.UTC(2026, 10, 20, 1, 2, 3), size: 2048 }],
			rejected: [],
		})
		const setup = await render(
			{
				title: "Pick a trashed session to restore",
				description: preview.headerLine,
				options: preview.options.map((o) => ({ title: o.title, value: o.value, details: o.details })),
			},
			60,
			24,
		)
		try {
			const frame = setup.captureCharFrame()
			expect(frame).toContain(id)
			expect(frame).toContain("2026-11-20 01:02")
			expect(frame).toContain("2.0 KB")
		} finally {
			await setup.dispose()
		}
	})
})
