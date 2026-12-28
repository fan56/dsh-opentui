/**
 * turn-cancel-ft.test.tsx — the cancel/quit contract on the REAL renderer
 * through the production Keymap layer chain + DialogProvider stack:
 *
 *   - busy + confirmStop: the 1st Esc paints the arm hint ("Press Esc again
 *     to stop") and fires NOTHING; the 2nd Esc inside the window calls
 *     confirmStop exactly once (the dialog is the caller's seam — this file
 *     pins the gesture, the dialog itself is covered by the page wiring
 *     guard and dialog-confirm's own tests);
 *   - a late 2nd Esc (window expired) re-arms instead of confirming;
 *   - idle Esc falls through (no arm, no call — the composer keeps its esc);
 *   - a disabled layer (dialog open) never arms;
 *   - Ctrl+C no longer paints a timing hint: idle opens the quit dialog,
 *     busy interrupts first and opens the dialog on the second press; the
 *     dialog's confirm runs props.quit and Esc cancels without quitting.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test"
import { testRender } from "@opentui/solid"
import type { JSX } from "solid-js"
import { bundledLocalesDir, loadLocales, setLanguage, setLanguages } from "@dsh-opentui/i18n"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ToastProvider } from "../src/ui/toast"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { TurnCancelKeys } from "../src/routes/session/turn-cancel"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})
afterAll(() => setLanguages(new Map()))

const keymapConfig = {
	keybinds: { get: () => [] },
} as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

const ESC_HINT = "Press Esc again to stop"
const QUIT_HINT = "Press Ctrl+C again to quit" // must be gone from the rendered frame
const QUIT_TITLE = "Quit dsh-opentui?"
const QUIT_YES = "Yes" // titlecased from t("turn.quit.confirmLabel") = "yes"
const QUIT_NO = "No" // titlecased from t("turn.quit.cancelLabel") = "no"

/**
 * The legacy footer paints cancel and confirm on ONE row. Compare inside that
 * row only: a whole-frame `indexOf("No")` can hit an unrelated line, and the
 * two-character substring is too weak by itself. A swapped label pair (or a
 * wrong locale table) fails here instead of passing on two loose contains().
 */
function expectAnswerButtons(frameText: string, yes: string, no: string): void {
	const row = frameText.split("\n").find((line) => line.includes(yes))
	if (row === undefined) throw new Error(`no footer row with "${yes}" in frame:\n${frameText}`)
	expect(row).toContain(no)
	expect(row.indexOf(no)).toBeLessThan(row.indexOf(yes))
}

const clipboard: ClipboardService = { read: async () => undefined, write: async () => {} }

type Setup = Awaited<ReturnType<typeof testRender>>

const WAIT_TIMEOUT_MS = 4000
const POLL_MS = 10

/**
 * Poll a condition against a wall-clock deadline instead of a fixed sleep.
 * Each pass renders a frame and checks the predicate, then yields through a
 * short poll tick so the renderer can parse mock stdin (parsed a tick after
 * the emit); a ready condition returns on the first pass, and a timeout
 * throws with the condition it waited for plus the last frame — never a
 * silent continue.
 */
async function waitFor(
	setup: Setup,
	described: string,
	predicate: () => boolean,
	options: { timeoutMs?: number } = {},
): Promise<void> {
	const timeoutMs = options.timeoutMs ?? WAIT_TIMEOUT_MS
	const deadline = Date.now() + timeoutMs
	for (;;) {
		await setup.renderOnce()
		if (predicate()) return
		if (Date.now() > deadline) {
			throw new Error(
				`waitFor: timed out after ${timeoutMs}ms waiting for ${described}\nlast frame:\n${setup.captureCharFrame()}`,
			)
		}
		await new Promise((resolveTick) => setTimeout(resolveTick, POLL_MS))
	}
}

function waitForFrame(
	setup: Setup,
	described: string,
	predicate: (frameText: string) => boolean,
	options: { timeoutMs?: number } = {},
): Promise<void> {
	return waitFor(setup, described, () => predicate(setup.captureCharFrame()), options)
}

type ActiveKey = { key: string; title?: string; description?: string }

/** Filled by KeymapProbe; `active` is absent until the probe component mounts. */
type ActiveProbe = { active?: () => readonly ActiveKey[]; keypresses: number }

/** Always-enabled probe layer key never pressed by these tests. Its presence
 * in the active-key view proves the Solid effect chain that registers keymap
 * layers has flushed, even when TurnCancelKeys is gated off (dialog open). */
const PROBE_KEY = "f12"

function KeymapProbe(props: { probe: ActiveProbe }) {
	const keymap = Keymap.use()
	// The keymap "key" intercept fires for EVERY parsed key before dispatch,
	// including keys a layer consumes and stops propagating — the renderer's
	// keypress listeners after the keymap's prepended one never see those.
	keymap.intercept("key", () => {
		props.probe.keypresses += 1
	})
	Keymap.createLayer(() => ({
		mode: "global",
		capture: "main",
		enabled: true,
		commands: [{ bind: PROBE_KEY, title: "keymap ready probe", run: () => false }],
	}))
	const state = Keymap.useState()
	props.probe.active = () => state.active()
	return null
}

/**
 * Wait until the keymap reports the bindings as active — the same active-key
 * view dispatch reads when a key arrives. Until then a press can be dropped
 * on the floor (the layer effect has not registered), which is the flake.
 */
async function waitForInputReady(
	setup: Setup,
	probe: ActiveProbe,
	expectedKeys: readonly string[],
): Promise<void> {
	await waitFor(setup, `keymap bindings [${[...expectedKeys, PROBE_KEY].join(", ")}] to be active`, () => {
		const active = probe.active
		if (active === undefined) return false
		const keys = active().map((key) => key.key)
		return keys.includes(PROBE_KEY) && expectedKeys.every((key) => keys.includes(key))
	})
}

type PressKey = "escape" | "enter" | "ctrl+c"

async function sendKey(setup: Setup, probe: ActiveProbe, key: PressKey): Promise<void> {
	const before = probe.keypresses
	if (key === "escape") setup.mockInput.pressEscape()
	else if (key === "enter") setup.mockInput.pressEnter()
	else setup.mockInput.pressCtrlC()
	await waitFor(setup, `${key} keypress to reach the keymap`, () => probe.keypresses > before)
	await setup.renderOnce()
}

function tree(child: () => JSX.Element, probe: ActiveProbe) {
	return (
		<ConfigProvider config={resolve({}, {})}>
			<ThemeProvider mode="dark" source={createThemeSource("")}>
				<Keymap.Provider config={keymapConfig}>
					<ClipboardProvider value={clipboard}>
						<ToastProvider>
							<DialogProvider>
								{child()}
								<KeymapProbe probe={probe} />
							</DialogProvider>
						</ToastProvider>
					</ClipboardProvider>
				</Keymap.Provider>
			</ThemeProvider>
		</ConfigProvider>
	)
}

/** The esc-gesture harness: page layer always enabled (no dialog in play). */
async function mount(props: {
	busy: () => boolean
	calls: string[]
	enabled?: () => boolean
	confirmStop?: () => void
}) {
	const probe: ActiveProbe = { keypresses: 0 }
	const setup = await testRender(
		() =>
			tree(
				() => (
					<TurnCancelKeys
						busy={props.busy}
						interrupt={() => props.calls.push("interrupt")}
						confirmStop={props.confirmStop ?? (() => props.calls.push("confirmStop"))}
						quit={() => props.calls.push("quit")}
						enabled={props.enabled ?? (() => true)}
					/>
				),
				probe,
			),
		{ width: 80, height: 12, exitOnCtrlC: false },
	)
	const enabledAtMount = (props.enabled ?? (() => true))()
	await waitForInputReady(setup, probe, enabledAtMount ? ["escape", "ctrl+c"] : [])
	return {
		setup,
		frame: () => setup.captureCharFrame(),
		press: (key: PressKey) => sendKey(setup, probe, key),
	}
}

/**
 * The quit-gesture harness: TurnCancelKeys is gated off once its DialogConfirm
 * is on the stack (pageOwns parity), so the dialog owns Esc / Enter / Ctrl+C.
 */
async function mountQuit(props: { busy: () => boolean; calls: string[] }) {
	const probe: ActiveProbe = { keypresses: 0 }
	const setup = await testRender(
		() =>
			tree(
				() => {
					const dialog = useDialog()
					return (
						<TurnCancelKeys
							busy={props.busy}
							interrupt={() => props.calls.push("interrupt")}
							quit={() => props.calls.push("quit")}
							enabled={() => dialog.stack.length === 0}
						/>
					)
				},
				probe,
			),
		{ width: 80, height: 12, exitOnCtrlC: false },
	)
	await waitForInputReady(setup, probe, ["escape", "ctrl+c"])
	return {
		setup,
		frame: () => setup.captureCharFrame(),
		press: (key: PressKey) => sendKey(setup, probe, key),
	}
}

describe("turn-cancel U6 stop-confirm (real renderer, Keymap layer)", () => {
	test("busy: 1st Esc arms with the hint and fires nothing; 2nd Esc calls confirmStop once", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mount({ busy: () => true, calls })
		try {
			expect(frame()).not.toContain(ESC_HINT)

			await press("escape")
			await waitForFrame(setup, `esc arm hint "${ESC_HINT}"`, (text) => text.includes(ESC_HINT))
			expect(frame()).toContain(ESC_HINT)
			expect(calls).toEqual([])

			await press("escape")
			await waitFor(setup, "confirmStop call", () => calls.length > 0)
			await waitForFrame(setup, `esc arm hint "${ESC_HINT}" to clear`, (text) => !text.includes(ESC_HINT))
			expect(calls).toEqual(["confirmStop"])
			// The arm consumed itself: the hint row is gone (the dialog owns esc now).
			expect(frame()).not.toContain(ESC_HINT)
		} finally {
			await setup.dispose()
		}
	})

	test("late 2nd Esc (window expired) re-arms instead of confirming", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mount({ busy: () => true, calls })
		try {
			await press("escape")
			await waitForFrame(setup, `esc arm hint "${ESC_HINT}"`, (text) => text.includes(ESC_HINT))
			// Outlive the 500ms arm window before the second press: wait for the
			// expiry timer to disarm (the hint row disappears).
			await waitForFrame(setup, `esc arm hint "${ESC_HINT}" to expire`, (text) => !text.includes(ESC_HINT))
			expect(frame()).not.toContain(ESC_HINT)

			await press("escape")
			await waitForFrame(setup, `esc re-arm hint "${ESC_HINT}"`, (text) => text.includes(ESC_HINT))
			expect(calls).toEqual([]) // re-armed, never confirmed
			expect(frame()).toContain(ESC_HINT)
		} finally {
			await setup.dispose()
		}
	})

	test("idle Esc falls through: no arm hint, no call", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mount({ busy: () => false, calls })
		try {
			await press("escape")
			await press("escape")
			expect(calls).toEqual([])
			expect(frame()).not.toContain(ESC_HINT)
		} finally {
			await setup.dispose()
		}
	})

	test("a disabled layer (dialog open) never arms", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mount({ busy: () => true, calls, enabled: () => false })
		try {
			await press("escape")
			await press("escape")
			expect(calls).toEqual([])
			expect(frame()).not.toContain(ESC_HINT)
		} finally {
			await setup.dispose()
		}
	})

	test("ctrl+c on busy interrupts but paints NO timing hint", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mount({ busy: () => true, calls })
		try {
			await press("escape")
			await waitForFrame(setup, `esc arm hint "${ESC_HINT}"`, (text) => text.includes(ESC_HINT))
			await press("ctrl+c")
			await waitFor(setup, "interrupt call and esc hint cleared", () => {
				return calls.length > 0 && !frame().includes(ESC_HINT)
			})
			// ctrl+c interrupted the busy turn and cleared the esc arm — no quit hint.
			expect(calls).toEqual(["interrupt"])
			expect(frame()).not.toContain(QUIT_HINT)
			expect(frame()).not.toContain(ESC_HINT)
		} finally {
			await setup.dispose()
		}
	})
})

describe("turn-cancel ctrl+c quit dialog (real renderer, DialogConfirm stack)", () => {
	test("idle: a single ctrl+c opens the quit dialog (no interrupt, no quit yet)", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mountQuit({ busy: () => false, calls })
		try {
			expect(frame()).not.toContain(QUIT_TITLE)
			await press("ctrl+c")
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}"`, (text) => text.includes(QUIT_TITLE))
			expect(frame()).toContain(QUIT_TITLE)
			expect(calls).toEqual([])
			expect(frame()).not.toContain(QUIT_HINT)
		} finally {
			await setup.dispose()
		}
	})

	test("the quit dialog buttons read Yes / No, not Quit / Cancel", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mountQuit({ busy: () => false, calls })
		try {
			await press("ctrl+c")
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}"`, (text) => text.includes(QUIT_TITLE))
			expect(frame()).toContain(QUIT_TITLE)
			// The ambiguous Cancel button is gone; the title still says Quit.
			expect(frame()).not.toContain("Cancel")
			// dialog-confirm.tsx maps ["cancel", "confirm"], so No precedes Yes.
			expectAnswerButtons(frame(), QUIT_YES, QUIT_NO)
		} finally {
			await setup.dispose()
		}
	})

	test("zh-CN: the quit dialog buttons read 是 / 否", async () => {
		setLanguage("zh-CN")
		try {
			const calls: string[] = []
			const { setup, frame, press } = await mountQuit({ busy: () => false, calls })
			try {
				await press("ctrl+c")
				await waitForFrame(setup, `quit dialog title "退出 dsh-opentui？"`, (text) => text.includes("退出 dsh-opentui？"))
				expect(frame()).toContain("退出 dsh-opentui？")
				expectAnswerButtons(frame(), "是", "否")
				expect(calls).toEqual([])
			} finally {
				await setup.dispose()
			}
		} finally {
			setLanguage("en")
		}
	})

	test("idle: confirming (Enter) runs the existing quit path", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mountQuit({ busy: () => false, calls })
		try {
			await press("ctrl+c")
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}"`, (text) => text.includes(QUIT_TITLE))
			expect(frame()).toContain(QUIT_TITLE)
			await press("enter")
			await waitFor(setup, "quit call", () => calls.length > 0)
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}" to close`, (text) => !text.includes(QUIT_TITLE))
			expect(calls).toEqual(["quit"])
			expect(frame()).not.toContain(QUIT_TITLE)
		} finally {
			await setup.dispose()
		}
	})

	test("busy: first ctrl+c interrupts with no dialog; second opens the dialog", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mountQuit({ busy: () => true, calls })
		try {
			await press("ctrl+c")
			await waitFor(setup, "interrupt call", () => calls.length > 0)
			expect(calls).toEqual(["interrupt"])
			expect(frame()).not.toContain(QUIT_TITLE)

			await press("ctrl+c")
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}"`, (text) => text.includes(QUIT_TITLE))
			expect(frame()).toContain(QUIT_TITLE)
			expect(calls).toEqual(["interrupt"]) // still no quit until confirmed
		} finally {
			await setup.dispose()
		}
	})

	test("Esc on the quit dialog cancels it without quitting", async () => {
		const calls: string[] = []
		const { setup, frame, press } = await mountQuit({ busy: () => false, calls })
		try {
			await press("ctrl+c")
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}"`, (text) => text.includes(QUIT_TITLE))
			expect(frame()).toContain(QUIT_TITLE)

			await press("escape")
			await waitForFrame(setup, `quit dialog title "${QUIT_TITLE}" to close`, (text) => !text.includes(QUIT_TITLE))
			expect(frame()).not.toContain(QUIT_TITLE)
			expect(calls).toEqual([]) // no quit, no interrupt
		} finally {
			await setup.dispose()
		}
	})
})
