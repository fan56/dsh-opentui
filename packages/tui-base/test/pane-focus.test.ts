/**
 * Pane focus (focus batch): the focus truth source, the key-layer gates, the
 * transcript frame form, and the search-close sticky restore.
 *
 * The focus model is pinned twice:
 *   1. pure classification — `paneForFocused` walks the renderable parent
 *      chain (composer textarea / transcript scrollbox / neither);
 *   2. a REAL render pin — the Transcript on @opentui's test renderer paints
 *      the heavy accent frame while focused and the single frame otherwise,
 *      and at ≤30 rows keeps its left/right rules without spending a row on
 *      top/bottom.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { createSignal } from "solid-js"
import { createComponent, testRender } from "@opentui/solid"
import type { KeyEvent, Renderable } from "@opentui/core"
import {
	isTranscriptAutoFocusKey,
	paneForFocused,
	paneToggleEnabled,
	transcriptKeysEnabled,
} from "../src/routes/session/pane-focus"
import { transcriptBorderSides, transcriptFrame } from "../src/skin/semantic"
import { Transcript } from "../src/routes/session/transcript"
import { NullSessionSeam } from "../src/seams/session"
import { createStickyScrollGuard } from "../src/routes/session/search-overlay"
import { transcriptHintsText } from "../src/routes/session/hints-line"

describe("pane classification (renderer focus is the truth source)", () => {
	test("composer textarea → composer, transcript descendants → transcript, dialogs → neither", () => {
		const root = { parent: null } as unknown as Renderable
		const transcript = { parent: root } as unknown as Renderable
		const transcriptText = { parent: transcript } as unknown as Renderable
		const composer = { parent: root } as unknown as Renderable
		const dialogInput = { parent: { parent: null } } as unknown as Renderable
		const nodes = { transcript: () => transcript, composer: () => composer }

		expect(paneForFocused(composer, nodes)).toBe("composer")
		expect(paneForFocused(transcript, nodes)).toBe("transcript")
		expect(paneForFocused(transcriptText, nodes)).toBe("transcript")
		expect(paneForFocused(dialogInput, nodes)).toBeUndefined()
		expect(paneForFocused(null, nodes)).toBeUndefined()
	})

	test("unpublished pane nodes (pre-mount / teardown) classify as neither", () => {
		const node = { parent: null } as unknown as Renderable
		expect(paneForFocused(node, {})).toBeUndefined()
		expect(paneForFocused(node, { transcript: () => undefined, composer: () => undefined })).toBeUndefined()
	})
})

describe("key-layer gates (overlays never lose their keys)", () => {
	const base = { pane: "composer" as const, keysEnabled: true, slashOpen: false }

	test("F6 toggles only in a pane with no dialog/slash menu", () => {
		expect(paneToggleEnabled(base)).toBe(true)
		expect(paneToggleEnabled({ ...base, pane: "transcript" })).toBe(true)
		expect(paneToggleEnabled({ ...base, pane: undefined })).toBe(false)
		expect(paneToggleEnabled({ ...base, keysEnabled: false })).toBe(false)
		expect(paneToggleEnabled({ ...base, slashOpen: true })).toBe(false)
	})

	test("transcript scroll keys run only while the transcript is focused and no overlay is open", () => {
		expect(transcriptKeysEnabled({ pane: "transcript", keysEnabled: true })).toBe(true)
		expect(transcriptKeysEnabled({ pane: "composer", keysEnabled: true })).toBe(false)
		expect(transcriptKeysEnabled({ pane: undefined, keysEnabled: true })).toBe(false)
		expect(transcriptKeysEnabled({ pane: "transcript", keysEnabled: false })).toBe(false)
	})
})

describe("transcript frame vocabulary (skin/semantic)", () => {
	const theme = {
		border: { base: "#101010" },
		hue: { interactive: { 500: "#202020" } },
		text: { faint: "#303030" },
	} as never

	test("focus swaps weight + color; the title follows the border", () => {
		const focused = transcriptFrame({ focused: true, terminalRows: 40, theme })
		expect(focused.borderStyle).toBe("heavy")
		expect(focused.borderColor).toBe("#202020")
		expect(focused.title).toBe(" transcript ")
		expect(focused.titleColor).toBe("#202020")

		const unfocused = transcriptFrame({ focused: false, terminalRows: 40, theme })
		expect(unfocused.borderStyle).toBe("single")
		expect(unfocused.borderColor).toBe("#101010")
		expect(unfocused.title).toBe(" transcript ")
		expect(unfocused.titleColor).toBe("#303030")
	})

	test("≤30 rows draws left/right only and suppresses the title (no extra rows)", () => {
		expect(transcriptBorderSides(30)).toEqual(["left", "right"])
		expect(transcriptBorderSides(24)).toEqual(["left", "right"])
		expect(transcriptBorderSides(31)).toEqual(["top", "bottom", "left", "right"])
		const compact = transcriptFrame({ focused: true, terminalRows: 24, theme })
		expect(compact.border).toEqual(["left", "right"])
		expect(compact.title).toBeUndefined()
	})
})

describe("transcript frame on the real renderer", () => {
	test("focused transcript paints the heavy frame; unfocused paints the single frame", async () => {
		const [focused, setFocused] = createSignal(false)
		const setup = await testRender(
			() =>
				createComponent(Transcript, {
					seam: new NullSessionSeam(),
					focused: () => focused(),
				}),
			{ width: 100, height: 40, useMouse: true },
		)
		try {
			await setup.renderOnce()
			const off = setup.captureCharFrame()
			expect(off).toContain(" transcript ")
			expect(off).toMatch(/┌[─]+ transcript /)

			setFocused(true)
			await setup.renderOnce()
			const on = setup.captureCharFrame()
			expect(on).toMatch(/┏[━]+ transcript /)
			expect(on).not.toMatch(/┌[─]+ transcript /)
		} finally {
			await setup.dispose()
		}
	})

	test("≤30 rows: the focused frame adds no top row (left/right rules only)", async () => {
		const setup = await testRender(
			() =>
				createComponent(Transcript, {
					seam: new NullSessionSeam(),
					focused: () => true,
				}),
			{ width: 80, height: 24, useMouse: true },
		)
		try {
			await setup.renderOnce()
			const frame = setup.captureCharFrame()
			// No top/bottom border rows at this height...
			expect(frame).not.toContain("┏")
			expect(frame).not.toContain(" transcript ")
			// ...but the vertical rules still paint (heavy, because focused).
			expect(frame.split("\n").some((line) => line.startsWith("┃"))).toBe(true)
		} finally {
			await setup.dispose()
		}
	})
})

describe("search close restores sticky follow", () => {
	test("suspend records the pre-search value once; restore puts it back", () => {
		const box = { stickyScroll: true }
		const guard = createStickyScrollGuard(() => box)
		guard.suspend()
		expect(box.stickyScroll).toBe(false)
		guard.suspend() // a second jump must not record `false` as the saved value
		expect(box.stickyScroll).toBe(false)
		guard.restore()
		expect(box.stickyScroll).toBe(true)
	})

	test("a reader already scrolled away keeps follow off after close", () => {
		const box = { stickyScroll: false }
		const guard = createStickyScrollGuard(() => box)
		guard.suspend()
		guard.restore()
		expect(box.stickyScroll).toBe(false)
	})
})

describe("wiring source guards", () => {
	const src = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8")

	test("v2-entry mounts the pane layers, feeds the frame + hints, and enables mouse", () => {
		const entry = src("examples/v2-entry.tsx")
		expect(entry).toContain("createPaneFocus({")
		expect(entry).toContain("createComponent(PaneFocusKeys, {")
		expect(entry).toMatch(/focused: paneFocus\.transcriptFocused/)
		expect(entry).toMatch(/pane: paneFocus\.pane,/)
		expect(entry).toMatch(/slashOpen: \(\) => slash\.controller\.open/)
		expect(entry).toMatch(/\{ useMouse: true, exitOnCtrlC: false \}/)
	})

	// "session.tsx bench carries the same pane wiring" retired with
	// examples/session.tsx — it only asserted the demo mirrored the v2-entry
	// wiring that the case above already pins.

	test("search overlay restores sticky follow on close (not just on jump)", () => {
		const overlay = src("src/routes/session/search-overlay.tsx")
		expect(overlay).toContain("const sticky = createStickyScrollGuard")
		expect(overlay).toContain("sticky.suspend()")
		expect(overlay).toContain("sticky.restore()")
	})

	test("product entry enables mouse reporting", () => {
		// autoFocus is the renderer default, not a v2-entry option — asserting it
		// here only ever worked because the deleted runtime/engine.ts wrote it
		// out explicitly. The product entry pins mouse reporting on the render.
		const entry = src("examples/v2-entry.tsx")
		expect(entry).toMatch(/useMouse: true/)
	})
})

describe("transcript hint row (en/zh golden — the T8 fold)", () => {
	// T8: the wording rides the boot-fixed registry (t()); the language is
	// chosen by setLanguages' second arg, not a parameter any more.
	test("en golden wording; the master toggle zeroes the row", () => {
		const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
		setLanguages(languages)
		const text = transcriptHintsText(true)
		expect(text.startsWith("⌨ ")).toBe(true)
		expect(text).toContain("↑↓ scroll")
		expect(text).toContain("f6")
		expect(transcriptHintsText(false)).toBe("")
	})
	test("zh-CN golden wording matches the folded table verbatim", () => {
		const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
		setLanguages(languages, "zh-CN")
		const text = transcriptHintsText(true)
		expect(text).toBe("⌨ ↑↓ 滚动 · pgup/pgdn 翻页 · home/end 顶/底 · tab/f6 输入框")
		setLanguages(new Map())
	})
})

describe("transcript typing auto-focus (isTranscriptAutoFocusKey + real renderer)", () => {
	function keyEvent(overrides: Partial<KeyEvent>): KeyEvent {
		return {
			name: "",
			ctrl: false,
			meta: false,
			shift: false,
			option: false,
			sequence: "",
			number: false,
			raw: "",
			eventType: "press",
			source: "raw",
			defaultPrevented: false,
			propagationStopped: false,
			...overrides,
		} as KeyEvent
	}

	test("printable typing keys trigger auto-focus while modifiers/function/nav keys do not", () => {
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "/", sequence: "/" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "a", sequence: "a" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "a", sequence: "A", shift: true }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "@", sequence: "@", shift: true }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "5", sequence: "5", number: true }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "你", sequence: "你" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "", sequence: "你好" }))).toBe(true)

		// Modifiers & function / navigation keys stay on shortcuts / transcript
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "c", sequence: "\x03", ctrl: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "f", sequence: "F", ctrl: true, shift: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "a", sequence: "\x1ba", meta: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "x", sequence: "x", option: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "k", sequence: "k", super: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "a", sequence: "a", hyper: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "tab", sequence: "\x1b[Z", shift: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "up", sequence: "\x1b[1;2A", shift: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "f2", sequence: "\x1b[1;2Q", shift: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "return", sequence: "\n", shift: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "shift", sequence: "", shift: true }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "f6", sequence: "\x1b[17~" }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "up", sequence: "\x1b[A" }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "down", sequence: "\x1b[B" }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "pageup", sequence: "\x1b[5~" }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "space", sequence: " " }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "a", sequence: "a", eventType: "release" }))).toBe(false)
	})

	test("`i` is NOT typing intent — it is the transcript's injected-row fold shortcut", () => {
		// Regression guard for append-toggle-system-rows: the fold command is
		// gated on `currentFocusedEditor === null` while this intercept used to
		// retarget every printable key to the composer, so the shortcut could
		// never fire on the real client. `i` must therefore stay OUT of typing
		// intent; every other ordinary letter keeps the old behaviour.
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "i", sequence: "i" }))).toBe(false)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "I", sequence: "I", shift: true }))).toBe(false)

		// neighbours are untouched: typing still retargets the composer
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "x", sequence: "x" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "/", sequence: "/" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "h", sequence: "h" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "j", sequence: "j" }))).toBe(true)
		expect(isTranscriptAutoFocusKey(keyEvent({ name: "k", sequence: "k" }))).toBe(true)
	})
})
