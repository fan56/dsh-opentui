import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { Keymap } from "../src/context/keymap"
import { createPaneFocus, PaneFocusKeys } from "../src/routes/session/pane-focus"

const keymapConfig = {
	keybinds: { get: () => [] },
} as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

describe("pane-focus auto-focus on typing (real Keymap.Provider + renderer)", () => {
	test("typing / or letters while transcript focused moves focus to composer and delivers first char; shortcuts stay put", async () => {
		let transcriptBox: ScrollBoxRenderable | undefined
		let composerTa: TextareaRenderable | undefined
		let paneFocus!: ReturnType<typeof createPaneFocus>

		function App() {
			paneFocus = createPaneFocus({
				transcript: () => transcriptBox,
				composer: () => composerTa,
			})
			return (
				<Keymap.Provider config={keymapConfig}>
					<PaneFocusKeys
						pane={paneFocus.pane}
						keysEnabled={() => true}
						slashOpen={() => false}
						busy={() => false}
						scroll={() => transcriptBox}
						toggle={paneFocus.toggle}
						focusComposer={paneFocus.focusComposer}
					/>
					<scrollbox
						height={6}
						focusable={true}
						ref={(el: ScrollBoxRenderable) => {
							transcriptBox = el
						}}
					>
						<text>transcript line</text>
					</scrollbox>
					<textarea
						height={3}
						ref={(el: TextareaRenderable) => {
							composerTa = el
						}}
					/>
				</Keymap.Provider>
			)
		}

		const setup = await testRender(() => <App />, { width: 60, height: 12, useMouse: true, exitOnCtrlC: false })
		try {
			await setup.renderOnce()
			paneFocus.focusTranscript()
			await setup.renderOnce()
			expect(paneFocus.transcriptFocused()).toBe(true)

			// Shortcut / modifier / function keys keep focus on transcript and insert nothing.
			setup.mockInput.pressKey("c", { ctrl: true })
			setup.mockInput.pressKey("x", { meta: true })
			setup.mockInput.pressKey("\x1b[Z") // shift+tab
			setup.mockInput.pressKey("\x1b[1;2A") // shift+up
			setup.mockInput.pressKey("\x1bOQ") // f2
			setup.mockInput.pressArrow("down")
			await setup.renderOnce()
			expect(paneFocus.transcriptFocused()).toBe(true)
			expect(composerTa!.plainText).toBe("")

			// Typing `/` auto-focuses composer AND delivers `/` as the first character.
			setup.mockInput.pressKey("/")
			await setup.renderOnce()
			expect(paneFocus.composerFocused()).toBe(true)
			expect(composerTa!.plainText).toBe("/")

			// Focus transcript again and type a letter `h` → switches and delivers `h`.
			paneFocus.focusTranscript()
			await setup.renderOnce()
			expect(paneFocus.transcriptFocused()).toBe(true)
			setup.mockInput.pressKey("h")
			await setup.renderOnce()
			expect(paneFocus.composerFocused()).toBe(true)
			expect(composerTa!.plainText).toBe("/h")
		} finally {
			await setup.dispose()
		}
	})
})
