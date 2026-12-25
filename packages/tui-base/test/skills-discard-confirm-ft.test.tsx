/**
 * /skills discard confirm (A-3): behavior-level frames through the production
 * PanelKit host. The confirm is opened with panels.open(ConfirmDialog,
 * scrim:false) so the inline skills panel stays visible, its message carries
 * the pending skill names, the frame grows within the terminal height, and
 * the confirm keeps the panel-kit keyboard model (arrows/Enter/Space/Esc).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
import { SkillsPanel, openSkillsPanel } from "../src/routes/session/skills-panel"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})
afterAll(() => setLanguages(new Map()))

type Setup = Awaited<ReturnType<typeof testRender>>
const keymapConfig = { keybinds: { get: () => [] } } as unknown as Parameters<typeof Keymap.Provider>[0]["config"]
const clipboard: ClipboardService = { read: async () => undefined, write: async () => {} }

const tempDirs: string[] = []
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeSkill(root: string, name: string): void {
	const dir = join(root, name)
	mkdirSync(dir, { recursive: true })
	writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} description\n---\nbody\n`)
}

function makeRoots(names: string[], installed: string[] = []): { source: string; curated: string } {
	const base = mkdtempSync(join(tmpdir(), "dsh-skills-ft-"))
	tempDirs.push(base)
	const source = join(base, "source")
	const curated = join(base, "curated")
	mkdirSync(source, { recursive: true })
	mkdirSync(curated, { recursive: true })
	for (const name of names) writeSkill(source, name)
	for (const name of installed) symlinkSync(join(source, name), join(curated, name))
	return { source, curated }
}

function Harness(props: { source: string; curated: string; onClosed: () => void }) {
	return (
		<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
			<ThemeProvider mode="dark" source={createThemeSource("")}>
				<Keymap.Provider config={keymapConfig}>
					<ClipboardProvider value={clipboard}>
						<ToastProvider>
							<InputOwnershipProvider>
								<DialogProvider>
									<PanelKitHost>
										<SkillsPanel
											source={() => props.source}
											curated={() => props.curated}
											onClosed={props.onClosed}
										/>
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

function frameRows(frame: string): number {
	const lines = frame.split("\n")
	const top = lines.findIndex((line) => line.includes("┌"))
	const bottom = lines.findLastIndex((line) => line.includes("└"))
	if (top < 0 || bottom < top) return 0
	return bottom - top + 1
}

async function openPanel(source: string, curated: string, onClosed: () => void, width = 100, height = 28) {
	const setup = await testRender(() => <Harness source={source} curated={curated} onClosed={onClosed} />, {
		width,
		height,
		exitOnCtrlC: false,
	})
	openSkillsPanel()
	for (let attempt = 0; attempt < 50; attempt += 1) {
		await settle(setup, 2)
		const frame = setup.captureCharFrame()
		if (frame.includes("STATE") && !frame.includes("scanning…")) return setup
	}
	throw new Error("skills panel did not render scanned rows")
}

describe("/skills discard confirm (ft)", () => {
	test("parent panel stays visible with names, under-height frame and buttons", async () => {
		const { source, curated } = makeRoots(["alpha", "beta", "gamma"], ["alpha"])
		let closed = 0
		const setup = await openPanel(source, curated, () => { closed += 1 })
		try {
			expect(setup.captureCharFrame()).toContain("alpha")
			// Row 0 = alpha (installed) -> space marks uninstall; row 1 = beta -> space marks install.
			setup.mockInput.pressKey(" ")
			setup.mockInput.pressArrow("down")
			await settle(setup)
			setup.mockInput.pressKey(" ")
			await settle(setup)
			setup.mockInput.pressEscape()
			await settle(setup)

			const frame = setup.captureCharFrame()
			// Parent list visible in the same frame behind the scrimless confirm.
			expect(frame).toContain("gamma")
			expect(frame).toContain("Discard 2 pending changes?")
			expect(frame).toContain("uninstall: alpha")
			expect(frame).toContain("install: beta")
			expect(frame).toContain("Keep editing")
			expect(frame).toContain("Discard")
			expect(frameRows(frame)).toBeLessThanOrEqual(24)
		} finally {
			await setup.dispose()
		}
	})

	test("keyboard model: arrows move, Enter on default cancels, Enter after right discards, Esc cancels", async () => {
		const { source, curated } = makeRoots(["alpha", "beta"])
		let closed = 0
		const setup = await openPanel(source, curated, () => { closed += 1 })
		try {
			setup.mockInput.pressKey(" ")
			await settle(setup)
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("Discard 1 pending change?")

			// Destructive default focus = Keep editing: Enter cancels, panel + pending stay.
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(setup.captureCharFrame()).not.toContain("Discard 1 pending change?")
			expect(setup.captureCharFrame()).toContain("alpha")
			expect(closed).toBe(0)

			// Reopen; Esc also cancels.
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("Discard 1 pending change?")
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(setup.captureCharFrame()).not.toContain("Discard 1 pending change?")

			// Reopen; right arrow focuses Discard; Space activates it -> panel closes.
			setup.mockInput.pressEscape()
			await settle(setup)
			setup.mockInput.pressArrow("right")
			await settle(setup)
			setup.mockInput.pressKey(" ")
			await settle(setup, 10)
			expect(setup.captureCharFrame()).not.toContain("Discard 1 pending change?")
			expect(closed).toBe(1)
		} finally {
			await setup.dispose()
		}
	})

	test("80x24: caps rows by height, truncates long CJK names, keeps buttons and N more on screen", async () => {
		const longName = "a-" + "中文技能名称".repeat(10)
		const names = [longName, ...Array.from({ length: 9 }, (_, i) => `skill-${i}`)]
		const { source, curated } = makeRoots(names)
		let closed = 0
		const setup = await openPanel(source, curated, () => { closed += 1 }, 80, 24)
		try {
			// Mark 9 rows pending (rows 0..8).
			for (let i = 0; i < 9; i += 1) {
				setup.mockInput.pressKey(" ")
				if (i < 8) setup.mockInput.pressArrow("down")
				await settle(setup)
			}
			setup.mockInput.pressEscape()
			await settle(setup)
			const frame = setup.captureCharFrame()
			const rows = frameRows(frame)
			expect(rows).toBeGreaterThan(12)
			expect(rows).toBeLessThanOrEqual(20)
			expect(frame).toContain("Discard 9 pending changes?")
			expect(frame).toContain("install: ")
			expect(frame).toContain("…")
			expect(frame).toContain("1 more")
			expect(frame).toContain("Keep editing")
			expect(frame).toContain("Discard")
			// Bottom frame border still on screen (not clipped).
			expect(frame).toContain("└")
		} finally {
			await setup.dispose()
		}
	})
})
