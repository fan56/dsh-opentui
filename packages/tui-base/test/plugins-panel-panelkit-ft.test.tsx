import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { InputOwnershipProvider } from "../src/context/input-ownership"
import { ToastProvider } from "../src/ui/toast"
import { DialogProvider } from "../src/ui/dialog"
import { PanelKitHost } from "../src/context/panel-kit-host"
import {
	PluginsPanel,
	clampPluginCursor,
	computePluginScrollWindow,
	openPluginsPanel,
	pluginDetailLines,
	pluginsPanelOpen,
} from "../src/routes/session/plugins-panel"
import type { SeamPluginBundleRow, SessionSeam } from "../src/seams/session"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})
afterAll(() => setLanguages(new Map()))

type Setup = Awaited<ReturnType<typeof testRender>>
const keymapConfig = { keybinds: { get: () => [] } } as unknown as Parameters<typeof Keymap.Provider>[0]["config"]
const clipboard: ClipboardService = { read: async () => undefined, write: async () => {} }

function buildBundles(count: number): SeamPluginBundleRow[] {
	return Array.from({ length: count }, (_, idx) => {
		const n = String(idx + 1).padStart(2, "0")
		return {
			name: `plugin-${n}`,
			version: "1.0.0",
			enabled: idx % 2 === 0,
			installed: true,
			optional: false,
			removable: idx > 0,
		}
	})
}

function makeFakeSeam(bundles: SeamPluginBundleRow[]) {
	const toggles: Array<{ name: string; enabled: boolean }> = []
	const seam = {
		pluginBundles: () => bundles,
		refreshPluginBundles: async () => {},
		setPluginBundleEnabled: async (name: string, enabled: boolean) => {
			toggles.push({ name, enabled })
			const target = bundles.find((b) => b.name === name)
			if (target) target.enabled = enabled
			return { target: name, application: "applied" as const }
		},
		pluginsManager: {
			available: () => true,
			readBundleDetail: async (name: string) => ({
				status: "found" as const,
				origin: "readme" as const,
				path: `/plugins/${name}/README.md`,
				markdown: `# ${name}\n\nREADME body for ${name}.\nLine two details for ${name}.`,
			}),
		},
	} as unknown as SessionSeam
	return { seam, toggles }
}

function Harness(props: { seam: SessionSeam; onClosed?: () => void }) {
	return (
		<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
			<ThemeProvider mode="dark" source={createThemeSource("")}>
				<Keymap.Provider config={keymapConfig}>
					<ClipboardProvider value={clipboard}>
						<ToastProvider>
							<InputOwnershipProvider>
								<DialogProvider>
									<PanelKitHost>
										<PluginsPanel seam={props.seam} onClosed={props.onClosed} />
									</PanelKitHost>
								</DialogProvider>
							</InputOwnershipProvider>
						</ToastProvider>
					</ClipboardProvider>
				</Keymap.Provider>
			</ThemeProvider>
		</ConfigProvider>
	)
}

async function settle(setup: Setup, rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await new Promise((resolveTick) => setTimeout(resolveTick, 10))
		await setup.renderOnce()
	}
}

/**
 * Markdown detail bodies paint asynchronously (async text measure) — poll the
 * frame for the expected body text instead of trusting a single capture, the
 * same bounded-wait pattern the orchestrator cards render tests use. Every
 * assertion keeps its exact expected string; only the wait changed.
 */
async function captureUntil(setup: Setup, text: string, tries = 30): Promise<string> {
	let frame = setup.captureCharFrame()
	for (let i = 0; i < tries && !frame.includes(text); i += 1) {
		await new Promise((resolveTick) => setTimeout(resolveTick, 10))
		await setup.renderOnce()
		frame = setup.captureCharFrame()
	}
	return frame
}

/** Text inside the confirm panel's own frame, with box-drawing chrome and
 *  whitespace stripped, so a wrapped message can be compared as one
 *  contiguous string across line breaks (the parent panel shows through
 *  outside the confirm box). */
function visibleText(text: string): string {
	return text.replace(/[│┃┏┓┗┛━─┌┐└┘]/g, " ").replace(/\s+/g, "")
}

function confirmBody(frame: string): string {
	const lines = frame.split("\n")
	const top = lines.findIndex((line) => /[┏┌][━─]{55,62}[┓┐]/.test(line))
	if (top < 0) return visibleText(frame)
	const left = lines[top].search(/[┏┌]/)
	let bottom = -1
	for (let index = lines.length - 1; index > top; index -= 1) {
		if (/[┗└][━─]{55,62}[┛┘]/.test(lines[index]) && lines[index].search(/[┗└]/) === left) {
			bottom = index
			break
		}
	}
	const rows = bottom > top ? lines.slice(top, bottom + 1) : lines.slice(top)
	return rows.map((line) => line.slice(left)).join("").replace(/[│┃┏┓┗┛━─┌┐└┘]/g, "").replace(/\s+/g, "")
}

describe("plugins-panel pure scroll & detail helpers", () => {
	test("clampPluginCursor and computePluginScrollWindow bound cleanly", () => {
		expect(clampPluginCursor(-5, 20)).toBe(0)
		expect(clampPluginCursor(99, 20)).toBe(19)
		expect(clampPluginCursor(3, 0)).toBe(0)

		expect(computePluginScrollWindow(25, 0, 10)).toEqual({
			start: 0,
			end: 10,
			hasAbove: false,
			hasBelow: true,
		})
		expect(computePluginScrollWindow(25, 24, 10)).toEqual({
			start: 15,
			end: 25,
			hasAbove: true,
			hasBelow: false,
		})
	})

	test("pluginDetailLines strips markdown headings and collapses blank lines", () => {
		const lines = pluginDetailLines(
			{
				status: "found",
				origin: "readme",
				path: "/README.md",
				markdown: "# Title\n\n\nFirst paragraph.\n\n## Sub\nSecond line.",
			},
			false,
		)
		expect(lines).toEqual(["Title", "", "First paragraph.", "", "Sub", "Second line."])
	})
})

describe("PluginsPanel redesigned panel-kit split modal (ft)", () => {
	test("scrolls past row 12 to plugin-25, syncs inspector, filters with /, confirms safely, and closes on Esc", async () => {
		const bundles = buildBundles(25)
		const { seam, toggles } = makeFakeSeam(bundles)
		let closedCount = 0
		const setup = await testRender(() => <Harness seam={seam} onClosed={() => { closedCount += 1 }} />, {
			width: 110,
			height: 28,
			exitOnCtrlC: false,
		})
		try {
			openPluginsPanel()
			await settle(setup, 8)
			expect(pluginsPanelOpen()).toBe(true)

			const initial = await captureUntil(setup, "README body for plugin-01.")
			expect(initial).toContain("Plugins")
			expect(initial).toContain("13/25 enabled")
			expect(initial).toContain("25 shown")
			expect(initial).toContain("1/25")
			expect(initial).toContain("› plugin-01@1.0.0")
			expect(initial).not.toContain("plugin-25@1.0.0")
			expect(initial).toContain("README body for plugin-01.")
			expect(initial).toContain("Actions")

			// Scroll down past item 12 (14 steps -> plugin-15)
			for (let i = 0; i < 14; i += 1) {
				setup.mockInput.pressArrow("down")
			}
			await settle(setup, 6)
			const mid = await captureUntil(setup, "README body for plugin-15.")
			expect(mid).toContain("15/25")
			expect(mid).toContain("› plugin-15@1.0.0")
			expect(mid).toContain("README body for plugin-15.")

			// Jump to end -> plugin-25 visible + selected
			setup.mockInput.pressKey("\u001b[F")
			await settle(setup, 6)
			const bottom = await captureUntil(setup, "README body for plugin-25.")
			expect(bottom).toContain("25/25")
			expect(bottom).toContain("› plugin-25@1.0.0")
			expect(bottom).toContain("README body for plugin-25.")

			// Jump back to home -> plugin-01
			setup.mockInput.pressKey("\u001b[H")
			await settle(setup, 6)
			expect(setup.captureCharFrame()).toContain("› plugin-01@1.0.0")

			// `/` engages filter; type plugin-22; Return commits filter browse mode
			setup.mockInput.pressKey("/")
			await settle(setup, 3)
			await setup.mockInput.typeText("plugin-22")
			await settle(setup, 3)
			setup.mockInput.pressEnter()
			await settle(setup, 6)
			const filtered = await captureUntil(setup, "README body for plugin-22.")
			expect(filtered).toContain("1 shown")
			expect(filtered).toContain("1/1")
			expect(filtered).toContain("› plugin-22@1.0.0")
			expect(filtered).toContain("README body for plugin-22.")

			// First Esc clears the active filter (stays open)
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(pluginsPanelOpen()).toBe(true)
			expect(setup.captureCharFrame()).toContain("25 shown")

			// Enter opens DialogConfirm; Esc cancels without calling seam write
			setup.mockInput.pressEnter()
			await settle(setup, 4)
			expect(setup.captureCharFrame()).toContain("Confirm")
			setup.mockInput.pressEscape()
			await settle(setup, 4)
			expect(toggles).toHaveLength(0)

			// Enter -> Enter confirms toggle write cleanly
			setup.mockInput.pressEnter()
			await settle(setup, 4)
			setup.mockInput.pressEnter()
			await settle(setup, 6)
			expect(toggles).toEqual([{ name: "plugin-01", enabled: false }])

			// Esc closes the panel and triggers onClosed
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(pluginsPanelOpen()).toBe(false)
			expect(closedCount).toBe(1)
		} finally {
			await setup.dispose()
		}
	})

	test("compact viewport (< 70 body cols) stacks list and inspector cleanly and scrolls", async () => {
		const bundles = buildBundles(20)
		const { seam } = makeFakeSeam(bundles)
		const setup = await testRender(() => <Harness seam={seam} />, {
			width: 68,
			height: 24,
			exitOnCtrlC: false,
		})
		try {
			openPluginsPanel()
			await settle(setup, 6)
			expect(setup.captureCharFrame()).toContain("› plugin-01@1.0.0")

			setup.mockInput.pressKey("\u001b[F") // End
			await settle(setup, 6)
			// Same async markdown paint as the split test — poll for the body.
			const frame = await captureUntil(setup, "README body for plugin-20.")
			expect(frame).toContain("20/20")
			expect(frame).toContain("› plugin-20@1.0.0")
			expect(frame).toContain("README body for plugin-20.")
		} finally {
			await setup.dispose()
		}
	})
})

describe("PluginsPanel A-2 panel-internal confirms (parent stays visible)", () => {
	function makeConfirmSeam(bundles: SeamPluginBundleRow[]) {
		const calls: string[] = []
		const seam = {
			pluginBundles: () => bundles,
			refreshPluginBundles: async () => {},
			setPluginBundleEnabled: async (name: string, enabled: boolean) => {
				calls.push(`toggle:${name}:${enabled}`)
				const target = bundles.find((b) => b.name === name)
				if (target) target.enabled = enabled
				return { target: name, application: "applied" as const }
			},
			removePluginBundle: async (name: string) => {
				calls.push(`remove:${name}`)
				return { target: name, application: "applied" as const }
			},
			inspectPluginSpec: async () => ({
				status: "accepted" as const,
				name: "demo-pkg",
				version: "1.2.3",
				bundle: true,
				description: "Demo advisory text",
			}),
			installPluginSpec: async (spec: string) => {
				calls.push(`install:${spec}`)
				return { target: "demo-pkg", application: "applied" as const }
			},
			pluginsManager: {
				available: () => true,
				readBundleDetail: async () => ({
					status: "found" as const,
					origin: "readme" as const,
					path: "/README.md",
					markdown: "# README\n\nbody",
				}),
			},
		} as unknown as SessionSeam
		return { seam, calls }
	}

	test("toggle confirm names enable/disable, keeps the plugin list visible, and Esc writes nothing", async () => {
		const bundles = buildBundles(5)
		const { seam, calls } = makeConfirmSeam(bundles)
		const setup = await testRender(() => <Harness seam={seam} />, {
			width: 110,
			height: 28,
			exitOnCtrlC: false,
		})
		try {
			openPluginsPanel()
			await settle(setup, 8)
			expect(setup.captureCharFrame()).toContain("› plugin-01@1.0.0")

			// plugin-01 is enabled -> the confirm copy says disable + names it
			setup.mockInput.pressEnter()
			await settle(setup, 6)
			const disableFrame = await captureUntil(setup, "Disable plugin-01?")
			expect(disableFrame).toContain("Disable plugin-01?")
			expect(disableFrame).not.toContain("Enable plugin-01?")
			// B-1: the full message (object, consequence) is visible, not clipped.
			const disableBody = confirmBody(disableFrame)
			expect(disableBody).toContain(visibleText("disable bundle: plugin-01"))
			expect(disableBody).not.toContain(visibleText("enable/disable bundle: plugin-01"))
			expect(disableBody).toContain(
				visibleText("Persists the choice and tries a live apply; a restart may still be required."),
			)
			// parent panel stays in the render tree behind the confirm layer
			expect(disableFrame).toContain("› plugin-01@1.0.0")
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(calls).toHaveLength(0)

			// plugin-02 is off -> the confirm copy says enable + names it
			setup.mockInput.pressArrow("down")
			await settle(setup, 6)
			setup.mockInput.pressEnter()
			await settle(setup, 6)
			const enableFrame = await captureUntil(setup, "Enable plugin-02?")
			expect(enableFrame).toContain("Enable plugin-02?")
			expect(enableFrame).not.toContain("Disable plugin-02?")
			const enableBody = confirmBody(enableFrame)
			expect(enableBody).toContain(visibleText("enable bundle: plugin-02"))
			expect(enableBody).not.toContain(visibleText("enable/disable bundle: plugin-02"))
			expect(enableBody).toContain(
				visibleText("Persists the choice and tries a live apply; a restart may still be required."),
			)
			expect(enableFrame).toContain("› plugin-02@1.0.0")
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(calls).toHaveLength(0)
		} finally {
			await setup.dispose()
		}
	})

	test("uninstall confirm stays on the panel stack with the list visible; Esc writes nothing", async () => {
		const bundles = buildBundles(5)
		const { seam, calls } = makeConfirmSeam(bundles)
		const setup = await testRender(() => <Harness seam={seam} />, {
			width: 110,
			height: 28,
			exitOnCtrlC: false,
		})
		try {
			openPluginsPanel()
			await settle(setup, 8)
			setup.mockInput.pressArrow("down") // plugin-02 (removable)
			await settle(setup, 6)
			setup.mockInput.pressKey("d")
			await settle(setup, 6)
			const frame = await captureUntil(setup, "Uninstall plugin-02?")
			expect(frame).toContain("Uninstall plugin-02?")
			const body = confirmBody(frame)
			expect(body).toContain(visibleText("uninstall bundle: plugin-02"))
			expect(body).toContain(
				visibleText("Removes the package from this profile. Its plugins stop at the change or the next host start."),
			)
			expect(body).toContain(visibleText("Preflight: remove plugin-02@1.0.0 from this profile"))
			expect(frame).toContain("› plugin-02@1.0.0")
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(calls).toHaveLength(0)
		} finally {
			await setup.dispose()
		}
	})

	test("install confirm stays on the panel stack with the list visible; Esc writes nothing", async () => {
		const bundles = buildBundles(5)
		const { seam, calls } = makeConfirmSeam(bundles)
		const setup = await testRender(() => <Harness seam={seam} />, {
			width: 110,
			height: 28,
			exitOnCtrlC: false,
		})
		try {
			openPluginsPanel()
			await settle(setup, 8)
			setup.mockInput.pressKey("i")
			await settle(setup, 4)
			await setup.mockInput.typeText("demo-pkg")
			await settle(setup, 4)
			setup.mockInput.pressEnter()
			const frame = await captureUntil(setup, "Install plugin?")
			expect(frame).toContain("Install plugin?")
			expect(frame).toContain("demo-pkg@1.2.3")
			const body = confirmBody(frame)
			expect(body).toContain(visibleText("install plugin: demo-pkg@1.2.3"))
			expect(body).toContain(
				visibleText("Installs the package into this profile and enables its bundle."),
			)
			expect(body).toContain(visibleText("Preflight: install demo-pkg@1.2.3"))
			expect(body).toContain(visibleText("Demo advisory text"))
			expect(frame).toContain("› plugin-01@1.0.0")
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(calls).toHaveLength(0)
		} finally {
			await setup.dispose()
		}
	})

	test("80x24 keeps the plugin confirm buttons on screen and the install message complete", async () => {
		const bundles = buildBundles(5)
		const { seam, calls } = makeConfirmSeam(bundles)
		const setup = await testRender(() => <Harness seam={seam} />, {
			width: 80,
			height: 24,
			exitOnCtrlC: false,
		})
		try {
			openPluginsPanel()
			await settle(setup, 8)
			setup.mockInput.pressKey("i")
			await settle(setup, 4)
			await setup.mockInput.typeText("demo-pkg")
			await settle(setup, 4)
			setup.mockInput.pressEnter()
			const frame = await captureUntil(setup, "Install plugin?")
			// message is complete (consequence, Preflight, description) at 80x24
			const body = confirmBody(frame)
			expect(body).toContain(
				visibleText("Installs the package into this profile and enables its bundle."),
			)
			expect(body).toContain(visibleText("Preflight: install demo-pkg@1.2.3"))
			expect(body).toContain(visibleText("Demo advisory text"))
			// the button row and its frame stay inside the 80x24 screen
			expect(frame).toContain("Cancel")
			expect(frame).toContain("Install")
			expect(frame.replace(/\n$/, "").split("\n").length).toBe(24)
			setup.mockInput.pressEscape()
			await settle(setup, 6)
			expect(calls).toHaveLength(0)
		} finally {
			await setup.dispose()
		}
	})
})
