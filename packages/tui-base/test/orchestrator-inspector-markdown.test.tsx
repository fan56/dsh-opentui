/**
 * Inspector markdown rendering (fix: orchestrator inspector painted plan /
 * notes / replies as raw text lines).
 *
 * Frame-level counterexample (pre-change RED on a3d9e46): the captured
 * char frame contains the literal `## Steps` / `**Bold**` markers. After the
 * fix the same state must render through `<markdown>` — syntax markers
 * consumed, text present.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import {
	FALLBACK_THEME,
	PanelKitProvider,
	PanelStack,
	STATIC_MOTION,
	createHostKeyAdapter,
} from "@dsh-opentui/panel-kit"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { Keymap } from "../src/context/keymap"
import { createTuiPanelKeymapHost } from "../src/context/panel-kit-host"
import {
	ORCHESTRATOR_PHASE_RECORD,
	ORCHESTRATOR_ROLE_RECORD,
	OrchestratorStateFold,
	type OrchestratorState,
} from "../src/routes/session/orchestrator-state"
import {
	OrchestratorInspectorHost,
	buildInspectorTabLines,
	buildInspectorTabSegments,
	openOrchestratorInspector,
} from "../src/routes/session/orchestrator-inspector"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})

const keymapConfig = {
	keybinds: { get: () => [] },
} as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

const PLAN_MD = "## Steps\n1. Step A\n\n**Bold** word"
const REPLY_MD = "Reply with **bold** and `code`"

function foldWithMarkdown(): OrchestratorStateFold {
	const fold = new OrchestratorStateFold()
	fold.applyEvent({
		seq: 1,
		time: 1000,
		type: ORCHESTRATOR_ROLE_RECORD,
		data: {
			role: "planner",
			prev: null,
			reason: "new-turn",
			plan: PLAN_MD,
			notes: "Notes with `code` span",
			reviewRound: 1,
			selection: { provider: "a", model: "m" },
		},
	})
	fold.applyEvent({
		seq: 2,
		time: 2000,
		type: ORCHESTRATOR_PHASE_RECORD,
		data: {
			openSeq: 1,
			card: {
				openSeq: 1,
				role: "planner",
				startedAt: 1500,
				latestTool: null,
				asks: [],
				todos: [],
				replies: [{ seq: 1, text: REPLY_MD }],
			},
		},
	})
	return fold
}

function Harness(props: { state: () => OrchestratorState }) {
	const keymap = Keymap.use()
	const keys = createHostKeyAdapter(createTuiPanelKeymapHost(keymap))
	return (
		<PanelKitProvider theme={FALLBACK_THEME} motion={STATIC_MOTION} keys={keys}>
			<PanelStack>
				<OrchestratorInspectorHost state={props.state} />
			</PanelStack>
		</PanelKitProvider>
	)
}

describe("Orchestrator inspector markdown rendering", () => {
	test("inspector plan tab renders markdown (markers consumed), not raw text", async () => {
		const fold = foldWithMarkdown()
		const setup = await testRender(
			() => (
				<Keymap.Provider config={keymapConfig}>
					<Harness state={() => fold.getState()} />
				</Keymap.Provider>
			),
			{ width: 100, height: 30 },
		)
		try {
			openOrchestratorInspector()
			const settle = async (rounds: number) => {
				for (let i = 0; i < rounds; i += 1) {
					await new Promise((resolve) => setTimeout(resolve, 10))
					await setup.renderOnce()
				}
			}
			await settle(8)
			const frame = setup.captureCharFrame()
			// Panel is up and the plan content is visible…
			expect(frame).toContain("Steps")
			expect(frame).toContain("Step A")
			expect(frame).toContain("Bold")
			// …but the raw markdown markers must be consumed by the renderer.
			expect(frame).not.toContain("## Steps")
			expect(frame).not.toContain("**Bold**")
		} finally {
			setup.renderer.destroy()
		}
	})

	test("replies tab renders markdown reply bodies (markers consumed)", async () => {
		const fold = foldWithMarkdown()
		const setup = await testRender(
			() => (
				<Keymap.Provider config={keymapConfig}>
					<Harness state={() => fold.getState()} />
				</Keymap.Provider>
			),
			{ width: 100, height: 30 },
		)
		try {
			openOrchestratorInspector()
			const settle = async (rounds: number) => {
				for (let i = 0; i < rounds; i += 1) {
					await new Promise((resolve) => setTimeout(resolve, 10))
					await setup.renderOnce()
				}
			}
			await settle(8)
			// Switch to tab 2 (Phase Replies)
			setup.mockInput.pressKey("2")
			await settle(8)
			const frame = setup.captureCharFrame()
			expect(frame).toContain("Reply with")
			expect(frame).not.toContain("**bold**")
			expect(frame).not.toContain("`code`")
		} finally {
			setup.renderer.destroy()
		}
	})

	test("segments: markdown-bearing content is kind md, chrome stays line", () => {
		const state = foldWithMarkdown().getState()

		const plan = buildInspectorTabSegments("plan", state)
		expect(plan.some((s) => s.kind === "md" && s.text === PLAN_MD)).toBe(true)
		expect(plan.some((s) => s.kind === "md" && s.text.includes("`code` span"))).toBe(true)
		expect(plan.some((s) => s.kind === "line" && s.accent === true && s.text.startsWith("# "))).toBe(true)
		expect(plan.every((s) => s.kind !== "md" || !s.accent)).toBe(true)

		const replies = buildInspectorTabSegments("replies", state)
		expect(replies.some((s) => s.kind === "md" && s.text === REPLY_MD && s.padLeft === 2)).toBe(true)

		const activity = buildInspectorTabSegments("activity", state)
		expect(activity.every((s) => s.kind === "line")).toBe(true)
	})

	test("compat: buildInspectorTabLines keeps the pre-fix plain-text projection", () => {
		const state = foldWithMarkdown().getState()
		for (const tab of ["plan", "replies", "activity"] as const) {
			const lines = buildInspectorTabLines(tab, state)
			expect(lines.every((l) => !l.includes("\n"))).toBe(true)
		}
		const plan = buildInspectorTabLines("plan", state)
		expect(plan.join("\n")).toContain("## Steps")
		expect(plan.join("\n")).toContain("Notes with `code` span")
		const replies = buildInspectorTabLines("replies", state)
		expect(replies.some((l) => l === `  ${REPLY_MD}`)).toBe(true)
	})
})
