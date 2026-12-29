import { beforeAll, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import {
	FALLBACK_THEME,
	PanelKitProvider,
	PanelStack,
	STATIC_MOTION,
	createHostKeyAdapter,
} from "@aiwayds/dsh-opentui-kit"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { Keymap } from "../src/context/keymap"
import { createTuiPanelKeymapHost } from "../src/context/panel-kit-host"
import {
	OrchestratorConfigHost,
	openOrchestratorConfigPanel,
} from "../src/routes/session/orchestrator-config"
import type { SeamProviderModel, SeamSettingsDocument, SessionSeam } from "../src/seams/session"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})

const keymapConfig = {
	keybinds: { get: () => [] },
} as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

function buildModels(count: number): SeamProviderModel[] {
	return Array.from({ length: count }, (_, idx) => {
		const n = String(idx + 1).padStart(2, "0")
		return { providerID: "openai", modelID: `model-${n}` }
	})
}

function makeFakeSeam(models: SeamProviderModel[], initialValue: Record<string, unknown> = {}) {
	const doc: SeamSettingsDocument = {
		writable: true,
		hasDocument: true,
		namespaces: [
			{
				ns: "dsh-orchestrator",
				revision: 1,
				value: initialValue,
			},
		],
	}
	const seam = {
		modelCatalog: async () => models,
		settings: {
			describe: async () => doc,
			mutate: async () => ({ ok: true, revision: 2 }),
		},
		thinking: {
			effortsFor: async () => [],
		},
	} as unknown as SessionSeam
	return seam
}

function Harness(props: { seam: SessionSeam }) {
	const keymap = Keymap.use()
	const keys = createHostKeyAdapter(createTuiPanelKeymapHost(keymap))
	return (
		<PanelKitProvider theme={FALLBACK_THEME} motion={STATIC_MOTION} keys={keys}>
			<PanelStack>
				<OrchestratorConfigHost seam={props.seam} />
			</PanelStack>
		</PanelKitProvider>
	)
}

type Setup = Awaited<ReturnType<typeof testRender>>

async function settle(setup: Setup, rounds = 5): Promise<void> {
	for (let i = 0; i < rounds; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 10))
		await setup.renderOnce()
	}
}

describe("OrchestratorConfigHost scrolling & filtering (panel-kit)", () => {
	test("model picker scrolls with Down/Up/PageDown/End, pre-scrolls to current model, and filters", async () => {
		const models = buildModels(30)
		const seam = makeFakeSeam(models)
		const setup = await testRender(
			() => (
				<Keymap.Provider config={keymapConfig}>
					<Harness seam={seam} />
				</Keymap.Provider>
			),
			{ width: 90, height: 24 },
		)
		try {
			openOrchestratorConfigPanel()
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("Orchestrator Configuration")

			// main rows: 0=Scope, 1=Enabled, 2=Per-workspace overrides, 3=Planner model
			setup.mockInput.pressArrow("down")
			setup.mockInput.pressArrow("down")
			setup.mockInput.pressArrow("down")
			await settle(setup, 2)
			setup.mockInput.pressEnter()
			await settle(setup)

			const initialFrame = setup.captureCharFrame()
			expect(initialFrame).toContain("(1/30)")
			expect(initialFrame).toContain("› openai/model-01")
			expect(initialFrame).not.toContain("openai/model-25")

			// Walk down past the visible viewport to model-25
			for (let i = 0; i < 24; i += 1) {
				setup.mockInput.pressArrow("down")
			}
			await settle(setup)
			const scrolledFrame = setup.captureCharFrame()
			expect(scrolledFrame).toContain("(25/30)")
			expect(scrolledFrame).toContain("› openai/model-25")

			// Select model-25 -> returns to main (no efforts) with draft updated
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("openai/model-25")

			// Re-open Planner model picker -> must start pre-scrolled so model-25 is visible immediately
			setup.mockInput.pressEnter()
			await settle(setup)
			const reopenedFrame = setup.captureCharFrame()
			expect(reopenedFrame).toContain("(25/30)")
			expect(reopenedFrame).toContain("› openai/model-25")

			// End / Home / PageDown / PageUp jump and scroll smoothly
			setup.mockInput.pressKey("\u001b[F")
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("› openai/model-30")

			setup.mockInput.pressKey("\u001b[H")
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("› openai/model-01")

			setup.mockInput.pressKey("\u001b[6~")
			await settle(setup)
			const pagedFrame = setup.captureCharFrame()
			expect(pagedFrame).not.toContain("› openai/model-01")
			expect(pagedFrame).toContain("(8/30)")

			setup.mockInput.pressKey("\u001b[5~")
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("› openai/model-01")

			// Wrap from top with Up -> scrolls straight to model-30
			setup.mockInput.pressArrow("up")
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("› openai/model-30")

			// Type-to-filter narrows down to model-27; Esc clears filter first
			await setup.mockInput.typeText("model-27")
			await settle(setup)
			const filteredFrame = setup.captureCharFrame()
			expect(filteredFrame).toContain("(1/1)")
			expect(filteredFrame).toContain("› openai/model-27")

			setup.mockInput.pressEscape()
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("(1/30)")

			// Pick model-01 and verify `s` hotkey works as well
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(setup.captureCharFrame()).toContain("openai/model-01")
		} finally {
			setup.renderer.destroy()
		}
	})

	test("main field list scrolls into view on tight terminal height", async () => {
		const models = buildModels(10)
		const seam = makeFakeSeam(models)
		const setup = await testRender(
			() => (
				<Keymap.Provider config={keymapConfig}>
					<Harness seam={seam} />
				</Keymap.Provider>
			),
			{ width: 90, height: 17 },
		)
		try {
			openOrchestratorConfigPanel()
			await settle(setup)

			// 17 - 13 = 4 visible rows initially -> "Save changes" (row 10) is offscreen
			const topFrame = setup.captureCharFrame()
			expect(topFrame).toContain("› Scope")
			expect(topFrame).not.toContain("Save changes")

			// Move down to "Save changes" (row 10)
			for (let i = 0; i < 10; i += 1) {
				setup.mockInput.pressArrow("down")
			}
			await settle(setup)
			const bottomFrame = setup.captureCharFrame()
			expect(bottomFrame).toContain("› Save changes")
		} finally {
			setup.renderer.destroy()
		}
	})
})
