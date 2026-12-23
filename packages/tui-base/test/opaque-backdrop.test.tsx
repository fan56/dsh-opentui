/**
 * opaque-backdrop.test.tsx — regression: the full-screen Dialog backdrop and
 * the PanelKit host scrim are opaque (opentui #837 workaround).
 *
 * Engine defect (opentui 0.8.1, native scene): a background fill with
 * alpha < 255 rewrites the cells it covers and drops the trailing half of a
 * double-width glyph, so CJK/emoji under the backdrop disappear. Upstream fix
 * #2297 is merged but not yet released, so the backdrop and host scrim stay opaque.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { RGBA } from "@opentui/core"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { projectPanelTheme } from "../src/context/panel-kit-host"
import { createComponentTheme } from "../src/theme/component"
import { getDshBlueTheme } from "../src/theme/index"
import { resolveThemeDocument } from "../src/vendor/theme/src/tui/resolve"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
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

function OpenDialogProbe() {
	const dialog = useDialog()
	onMount(() => {
		dialog.replace(() => <text>Dialog body</text>, () => {})
	})
	return <text>page</text>
}

describe("opaque backdrop (opentui #837)", () => {
	test("full-screen Dialog backdrop is opaque (0,0,0,255)", async () => {
		const width = 90
		const height = 24
		const setup = await testRender(
			() => (
				<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
					<ThemeProvider mode="dark" source={createThemeSource("")}>
						<Keymap.Provider>
							<ClipboardProvider value={clipboard}>
								<ToastProvider>
									<DialogProvider>
										<OpenDialogProbe />
									</DialogProvider>
								</ToastProvider>
							</ClipboardProvider>
						</Keymap.Provider>
					</ThemeProvider>
				</ConfigProvider>
			),
			{ width, height },
		)
		try {
			// Providers settle on a tick (config/theme probes run async), matching
			// the other dialog render tests' settle loop.
			for (let i = 0; i < 6; i += 1) {
				await new Promise((r) => setTimeout(r, 15))
				await setup.renderOnce()
			}
			expect(setup.captureCharFrame()).toContain("Dialog body")
			const nodes = walk(setup.renderer.root as unknown as NodeLike)
			const backdrop = nodes.find((node) => {
				if (node.zIndex !== 3100) return false
				if (node.width !== width || node.height !== height) return false
				const ints = node.backgroundColor?.toInts()
				return ints !== undefined && ints[3]! > 0 && ints[0] === 0 && ints[1] === 0 && ints[2] === 0
			})
			expect(backdrop).toBeDefined()
			expect(backdrop!.backgroundColor!.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})
	test("PanelKit host projects an opaque page scrim", () => {
		const theme = createComponentTheme(() => resolveThemeDocument(getDshBlueTheme(), "dark"))
		const panel = projectPanelTheme(theme)
		expect(panel.background.scrim.toInts()).toEqual([0, 0, 0, 255])
	})
})
