/**
 * DialogPrompt mask FT — secret inputs (`/login` API key / bearer token) must
 * obscure typed characters on screen as bullets (`•`) without altering the
 * confirmed plaintext value.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { onMount } from "solid-js"
import { testRender } from "@opentui/solid"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { createComponent } from "solid-js"
import { DialogPrompt } from "../src/ui/dialog-prompt"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { ToastProvider } from "../src/ui/toast"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ConfigProvider, resolve } from "../src/config"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { Keymap } from "../src/context/keymap"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages, "en")
})
afterAll(() => setLanguages(new Map()))

const clipboard: ClipboardService = {
	read: async () => undefined,
	write: async () => {},
}

function MaskedPromptProbe(props: { onConfirmed: (value: string) => void }) {
	const dialog = useDialog()
	onMount(() => {
		dialog.replace(
			() =>
				createComponent(DialogPrompt, {
					title: "API Key",
					placeholder: "sk-...",
					mask: true,
					onConfirm: props.onConfirmed,
					onCancel: () => {},
				}),
			() => {},
		)
	})
	return <text>base</text>
}

async function settle(setup: Awaited<ReturnType<typeof testRender>>, rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await new Promise((r) => setTimeout(r, 15))
		await setup.renderOnce()
	}
}

describe("DialogPrompt mask mode", () => {
	test("renders bullets instead of plaintext and confirms raw secret on Enter", async () => {
		let confirmed: string | undefined
		const setup = await testRender(
			() => (
				<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
					<ThemeProvider mode="dark" source={createThemeSource("")}>
						<Keymap.Provider>
							<ClipboardProvider value={clipboard}>
								<ToastProvider>
									<DialogProvider>
										<MaskedPromptProbe onConfirmed={(value) => { confirmed = value }} />
									</DialogProvider>
								</ToastProvider>
							</ClipboardProvider>
						</Keymap.Provider>
					</ThemeProvider>
				</ConfigProvider>
			),
			{ width: 90, height: 24 },
		)
		try {
			await settle(setup, 8)
			await setup.mockInput.typeText("sk-secret-123")
			await settle(setup, 6)
			const frame = setup.captureCharFrame()
			expect(frame).toContain("•••••••••••••")
			expect(frame).not.toContain("sk-secret")

			setup.mockInput.pressEnter()
			await settle(setup, 4)
			expect(confirmed).toBe("sk-secret-123")
		} finally {
			await setup.dispose()
		}
	})
})
