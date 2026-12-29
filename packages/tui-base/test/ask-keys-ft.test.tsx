/**
 * ask-keys-ft.test.tsx — the ask surface's keyboard layer on the REAL render
 * chain (`docs/ask-user-panel-spec.md` §5-§7, ADR-0008).
 *
 * Mounted here: Keymap.Provider → InputOwnershipProvider → DialogProvider →
 * DockProvider → TurnOverlayHost (which opens the ask panel in the dock) plus
 * the page's own cancel layer and a probe page layer. Driving real stdin
 * strokes pins:
 *
 *  - the Esc ladder: input → options, question n → question n-1, question 1 →
 *    decline, review → last question, with exactly ONE decline path and no
 *    cycle;
 *  - digit gating: 1-9 quick-pick while the option list is focused, digits
 *    type digits while the resident inline input is focused;
 *  - multi-select Space vs Enter (toggle stays in place, Enter confirms and
 *    advances to the review page);
 *  - page layers stay dead while the dock owns the ownership frame;
 *  - three consecutive Ctrl+C presses never quit the application, and the
 *    batch settlement opens the next queued ask automatically in id order.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { InputRenderable, type BoxRenderable } from "@opentui/core"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { Keymap } from "../src/context/keymap"
import { InputOwnershipProvider, useIsPageOwner } from "../src/context/input-ownership"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { ConfigProvider, resolve } from "../src/config"
import { ToastProvider } from "../src/ui/toast"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { DockProvider, DockSeat, useDock, type DockApi } from "../src/routes/session/dock-host"
import { TurnOverlayHost } from "../src/routes/session/turn-overlays"
import {
	armNonArmingInterrupt,
	createTurnCancel,
	resetNonArmingInterrupt,
	TurnCancelKeys,
} from "../src/routes/session/turn-cancel"
import { TurnOverlayController } from "../src/routes/session/turn-overlay-controller"
import { waitForCondition, waitForFrameText } from "./support/wait"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})
afterAll(() => setLanguages(new Map()))
beforeEach(resetNonArmingInterrupt)

type Setup = Awaited<ReturnType<typeof testRender>>

const keymapConfig = {
	keybinds: { get: () => [] },
} as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

const clipboard: ClipboardService = {
	read: async () => undefined,
	write: async () => {},
}

function CaptureDock(props: { done: (api: DockApi) => void }) {
	props.done(useDock())
	return <box height={0} />
}

/** The page's own dialog stack (a /settings-like page dialog). */
function CaptureDialog(props: { done: (api: ReturnType<typeof useDialog>) => void }) {
	props.done(useDialog())
	return <box height={0} />
}

/** A page-level layer in the shape every page layer has after ADR-0008: it
 * answers only while the page frame is on top. */
function PageKeys(props: { calls: string[] }) {
	const pageOwns = useIsPageOwner()
	Keymap.createLayer(() => ({
		mode: "global",
		enabled: pageOwns,
		commands: [
			{
				bind: "f6",
				run: () => {
					props.calls.push("page:f6")
					return true
				},
			},
			{
				bind: "escape",
				run: () => {
					props.calls.push("page:escape")
					return true
				},
			},
		],
	}))
	return <box height={0} />
}

function CancelKeys(props: { busy: () => boolean; calls: string[] }) {
	const pageOwns = useIsPageOwner()
	return (
		<TurnCancelKeys
			busy={props.busy}
			interrupt={() => props.calls.push("interrupt")}
			confirmStop={() => props.calls.push("confirmStop")}
			quit={() => props.calls.push("quit")}
			enabled={pageOwns}
		/>
	)
}

async function mount(options: { busy?: () => boolean } = {}) {
	const controller = new TurnOverlayController()
	const calls: string[] = []
	/** The page's composer refocus spy (P2-6 combined-path assertion). */
	const composerFoci: string[] = []
	let api: DockApi | undefined
	let composerEl: BoxRenderable | undefined
	let dialog: ReturnType<typeof useDialog> | undefined
	const setup = await testRender(
		() => (
			<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
				<ThemeProvider mode="dark" source={createThemeSource("")}>
					<Keymap.Provider config={keymapConfig}>
						<ClipboardProvider value={clipboard}>
							<ToastProvider>
								<InputOwnershipProvider>
									<DialogProvider>
										<DockProvider>
											<CaptureDock
												done={(value) => {
													api = value
													value.bindComposerFocus(() => {
														composerFoci.push("composer")
														composerEl?.focus()
													})
												}}
											/>
											<CaptureDialog done={(value) => (dialog = value)} />
											<DockSeat
												composer={() => (
													<box
														ref={(value: BoxRenderable) => {
															composerEl = value
														}}
														width="100%"
														height={1}
														focusable={true}
													>
														<text wrapMode="none">composer seat</text>
													</box>
												)}
											/>
											<TurnOverlayHost controller={controller} />
											<CancelKeys busy={options.busy ?? (() => false)} calls={calls} />
											<PageKeys calls={calls} />
										</DockProvider>
									</DialogProvider>
								</InputOwnershipProvider>
							</ToastProvider>
						</ClipboardProvider>
					</Keymap.Provider>
				</ThemeProvider>
			</ConfigProvider>
		),
		{ width: 80, height: 30, exitOnCtrlC: false },
	)
	await waitForCondition(setup, "dock api capture (dock api missing if absent)", () => api !== undefined)
	if (api === undefined) throw new Error("dock api missing")
	await waitForCondition(setup, "dialog api capture (dialog api missing if absent)", () => dialog !== undefined)
	if (dialog === undefined) throw new Error("dialog api missing")
	return { setup, api, controller, calls, dialog, composerFoci, composerEl: () => composerEl }
}

const frame = (setup: Setup): string => setup.captureCharFrame()

/** The inline input is the only InputRenderable mounted in this tree. */
const inputFocused = (setup: Setup): boolean =>
	setup.renderer.currentFocusedRenderable instanceof InputRenderable

/** Focus rests on a non-input dock element (the option/review list). */
function listFocused(setup: Setup): boolean {
	const focused = setup.renderer.currentFocusedRenderable
	return focused !== null && focused !== undefined && !(focused instanceof InputRenderable)
}

/** Wait until the dock's ask panel is painted and the option list has focus. */
async function waitForAskPanel(setup: Setup, described: string, needle: string): Promise<void> {
	await waitForCondition(setup, described, () => frame(setup).includes(needle) && listFocused(setup))
}

/** Wait until the inline input phase is painted and the input holds focus. */
async function waitForInlineInput(setup: Setup, described: string): Promise<void> {
	await waitForCondition(setup, described, () => frame(setup).includes("› ✎") && inputFocused(setup))
}

const TWO_SINGLE = [
	{ id: "q1", prompt: "first question", options: [{ label: "a" }, { label: "b" }] },
	{ id: "q2", prompt: "second question", options: [{ label: "x" }, { label: "y" }] },
]

describe("Esc / Ctrl+C ladder (spec §6)", () => {
	test("question 1 → decline: the one and only decline path", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "question 1 ask panel painted", "first question")
			expect(controller.pendingAsk?.index).toBe(0)

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "batch declined and dock closed", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
			expect(controller.pendingAsk).toBeUndefined()
			expect(await pending).toEqual([])
		} finally {
			await setup.dispose()
		}
	})

	test("question n>1 → previous question, then decline at question 1", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "question 1 ask panel painted", "first question")

			setup.mockInput.pressArrow("right")
			await waitForCondition(setup, "arrow right advances to question 2", () => controller.pendingAsk?.index === 1 && frame(setup).includes("second question"))
			expect(controller.pendingAsk?.index).toBe(1)

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc returns to question 1", () => controller.pendingAsk?.index === 0 && controller.pendingAsk?.phase === "questions" && frame(setup).includes("first question"))
			// One stage per press: back to question 1, batch still live.
			expect(controller.pendingAsk?.index).toBe(0)
			expect(controller.pendingAsk?.phase).toBe("questions")

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc at question 1 declines and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
			expect(controller.pendingAsk).toBeUndefined()
			expect(await pending).toEqual([])
		} finally {
			await setup.dispose()
		}
	})

	test("inline input → options (no commit), then the list ladder", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")
			controller.focusInput()
			await waitForInlineInput(setup, "inline input focused in input phase")
			expect(controller.pendingAsk?.phase).toBe("input")

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc leaves input and returns to options", () => controller.pendingAsk?.phase === "questions" && listFocused(setup) && frame(setup).includes("1. a"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.customs[0]).toBeUndefined()

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc at question 1 declines and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("1. a"))
			expect(controller.pendingAsk).toBeUndefined()
			expect(await pending).toEqual([])
		} finally {
			await setup.dispose()
		}
	})

	test("zero-option question: Esc skips the missing list stage and declines", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([{ id: "q1", prompt: "anything?", options: [] }])
			await waitForCondition(setup, "zero-option question paints focused inline input", () => controller.pendingAsk?.phase === "input" && frame(setup).includes("› ✎") && inputFocused(setup))
			expect(controller.pendingAsk?.phase).toBe("input")

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc declines the zero-option batch", () => controller.pendingAsk === undefined && !frame(setup).includes("anything?"))
			expect(controller.pendingAsk).toBeUndefined()
			expect(await pending).toEqual([])
		} finally {
			await setup.dispose()
		}
	})

	test("review → last question (never review again), then back to question 1 and decline", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "review-flow ask panel painted", "first question")
			controller.toggle("a") // answers q1, advances to q2
			controller.toggle("x") // answers q2 → review
			await waitForCondition(setup, "toggles land on the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc from review returns to question 2", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.index === 1 && frame(setup).includes("second question"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.index).toBe(1)

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc from question 2 returns to question 1", () => controller.pendingAsk?.index === 0 && frame(setup).includes("first question"))
			expect(controller.pendingAsk?.index).toBe(0)

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc at question 1 declines and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
			expect(controller.pendingAsk).toBeUndefined()
			expect(await pending).toEqual([])
		} finally {
			await setup.dispose()
		}
	})

	test("dock Ctrl+C declines without interrupting; the next page Ctrl+C interrupts without arming", async () => {
		const { setup, controller, calls } = await mount({ busy: () => true })
		try {
			controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "ask panel painted before Ctrl+C", "first question")

			setup.mockInput.pressCtrlC() // press 1: the dock owns the key
			await waitForCondition(setup, "dock Ctrl+C declines the batch", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
			expect(controller.pendingAsk).toBeUndefined()
			expect(calls).toEqual([])

			setup.mockInput.pressCtrlC() // press 2: page, one-shot non-arming interrupt
			await waitForCondition(setup, "page Ctrl+C records the interrupt", () => calls.includes("interrupt"))
			expect(calls).toEqual(["interrupt"])

			setup.mockInput.pressCtrlC() // press 3: must not quit
			await waitForFrameText(setup, "third Ctrl+C opens the quit dialog", (text) => text.includes("Quit dsh-opentui?"))
			expect(calls).not.toContain("quit")
		} finally {
			await setup.dispose()
		}
	})
})

describe("digit gating (spec §5 constraint 3)", () => {
	test("digits quick-pick the nth option and enter review, then Enter submits", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")

			setup.mockInput.pressKey("2")
			await waitForCondition(setup, "digit quick-pick mounts the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			expect(controller.pendingAsk?.reviewCursor).toBe(1)

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on review submits and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("Review answers"))
			expect(await pending).toEqual([{ questionId: "q1", selected: "b" }])
		} finally {
			await setup.dispose()
		}
	})

	test("digits type digits while the inline input holds focus", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")
			controller.focusInput()
			await waitForInlineInput(setup, "inline input focused in input phase")
			expect(controller.pendingAsk?.phase).toBe("input")

			setup.mockInput.pressKey("1")
			await waitForCondition(setup, "digit typed into the inline buffer", () => controller.inlineText === "1")
			// The digit reached the input, not the quick-pick.
			expect(controller.inlineText).toBe("1")
			expect(controller.pendingAsk?.picks[0]).toEqual([])
			expect(controller.pendingAsk).toBeDefined()
		} finally {
			await setup.dispose()
		}
	})

	test("Esc returns focus to the list, so digits quick-pick again", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")
			controller.focusInput()
			await waitForInlineInput(setup, "inline input focused in input phase")

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc returns focus to the option list", () => controller.pendingAsk?.phase === "questions" && listFocused(setup) && frame(setup).includes("1. a"))
			expect(controller.pendingAsk?.phase).toBe("questions")

			setup.mockInput.pressKey("2")
			await waitForCondition(setup, "digit quick-pick mounts the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on review submits and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("Review answers"))
			expect(await pending).toEqual([{ questionId: "q1", selected: "b" }])
		} finally {
			await setup.dispose()
		}
	})

	test("P1-2: a typed draft survives Esc and the digit still picks (draft cleared)", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "ask panel painted on question 1", "first question")

			// Type into the resident row, then Esc: the list owns the keys
			// again but the buffer is still live (Esc stage 1 never discards).
			setup.mockInput.pressKey("x")
			await waitForCondition(setup, "typed draft lands in the inline input", () => controller.pendingAsk?.phase === "input" && controller.inlineText === "x" && inputFocused(setup) && frame(setup).includes("› ✎"))
			expect(controller.pendingAsk?.phase).toBe("input")
			expect(controller.inlineText).toBe("x")
			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc returns to options and keeps the draft", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.customDraft === "x" && listFocused(setup) && frame(setup).includes("1. a"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.customDraft).toBe("x")

			// The quick-pick must land (it was silently inert behind the stale
			// draft guard) and the pick clears the draft.
			setup.mockInput.pressKey("2")
			await waitForCondition(setup, "digit quick-pick lands and clears the draft", () => controller.pendingAsk?.picks[0]?.join(",") === "b" && controller.pendingAsk?.customDraft === null && controller.pendingAsk?.index === 1)
			expect(controller.pendingAsk?.picks[0]).toEqual(["b"])
			expect(controller.pendingAsk?.customDraft).toBeNull()
			expect(controller.pendingAsk?.customs[0]).toBeUndefined()
			// Auto-advanced to the unanswered second tab.
			expect(controller.pendingAsk?.index).toBe(1)
			controller.decline()
			await waitForCondition(setup, "batch declined and dock closed", () => controller.pendingAsk === undefined && !frame(setup).includes("second question"))
		} finally {
			await setup.dispose()
		}
	})
})

describe("free-text capture on the options phase (spec §5 focus model)", () => {
	test("a printable character lands in the resident input and moves the phase there", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")
			expect(controller.pendingAsk?.phase).toBe("questions")

			setup.mockInput.pressKey("x")
			await waitForCondition(setup, "printable key captured by the inline input", () => controller.pendingAsk?.phase === "input" && controller.inlineText === "x" && frame(setup).includes("x"))

			expect(controller.pendingAsk?.phase).toBe("input")
			// The input itself received the key (its onInput wrote the buffer):
			// the character was neither swallowed nor duplicated.
			expect(controller.inlineText).toBe("x")
			expect(controller.pendingAsk?.picks[0]).toEqual([])
			expect(frame(setup)).toContain("x")
		} finally {
			await setup.dispose()
		}
	})

	test("after the capture, digits type instead of quick-picking", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")

			setup.mockInput.pressKey("x")
			await waitForCondition(setup, "printable key captured by the inline input", () => controller.pendingAsk?.phase === "input" && controller.inlineText === "x" && inputFocused(setup) && frame(setup).includes("› ✎"))
			expect(controller.pendingAsk?.phase).toBe("input")

			setup.mockInput.pressKey("2")
			await waitForCondition(setup, "digit appended to the inline buffer", () => controller.inlineText === "x2")
			expect(controller.inlineText).toBe("x2")
			expect(controller.pendingAsk?.picks[0]).toEqual([])
			expect(controller.pendingAsk).toBeDefined()
		} finally {
			await setup.dispose()
		}
	})
})

describe("space vs enter (spec §6)", () => {
	test("multi-select: Space toggles in place, Enter confirms and advances to review", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer([
				{ id: "q1", prompt: "checks?", options: [{ label: "lint" }, { label: "smoke" }], multiSelect: true },
			])
			await waitForAskPanel(setup, "multi-select ask panel painted", "1. lint")

			setup.mockInput.pressKey(" ")
			await waitForCondition(setup, "Space toggles the multi-select row in place", () => controller.pendingAsk?.picks[0]?.join(",") === "lint" && controller.pendingAsk?.phase === "questions" && frame(setup).includes("■ 1. lint"))
			expect(controller.pendingAsk?.picks[0]).toEqual(["lint"])
			expect(controller.pendingAsk?.phase).toBe("questions")

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter confirms and mounts the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			// Enter does not toggle: the picks survive and the batch moves on.
			expect(controller.pendingAsk?.picks[0]).toEqual(["lint"])
			expect(controller.pendingAsk?.phase).toBe("review")
		} finally {
			await setup.dispose()
		}
	})

	test("single-select: Space does nothing, Enter picks and enters review before submit", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "single-select ask panel painted", "1. a")

			setup.mockInput.pressKey(" ")
			await waitForCondition(setup, "Space leaves the single-select batch untouched", () => controller.pendingAsk !== undefined && controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.picks[0]?.length === 0 && listFocused(setup) && frame(setup).includes("› ○ 1. a"))
			expect(controller.pendingAsk).toBeDefined()
			expect(controller.pendingAsk?.picks[0]).toEqual([])

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter picks option 1 and mounts the review page", () => controller.pendingAsk?.phase === "review" && controller.pendingAsk?.reviewCursor === 1 && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			expect(controller.pendingAsk?.reviewCursor).toBe(1)

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on review submits and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("Review answers"))
			expect(await pending).toEqual([{ questionId: "q1", selected: "a" }])
		} finally {
			await setup.dispose()
		}
	})
})

describe("custom input escape / navigation bug fixes & sequential flow", () => {
	test("arrow down into custom input: up exits back to options and digits work again", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([
				{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] },
			])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")

			setup.mockInput.pressArrow("down") // -> option 2
			setup.mockInput.pressArrow("down") // -> inline custom input
			await waitForCondition(setup, "two arrow-downs land on the inline input", () => controller.pendingAsk?.phase === "input" && inputFocused(setup) && frame(setup).includes("› ✎"))
			expect(controller.pendingAsk?.phase).toBe("input")

			setup.mockInput.pressArrow("up") // exits back to option 2
			await waitForCondition(setup, "arrow up exits back to option 2", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.cursors[0] === 1 && listFocused(setup) && frame(setup).includes("2. b"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.cursors[0]).toBe(1)

			// Digits quick-pick again and enter review.
			setup.mockInput.pressKey("1")
			await waitForCondition(setup, "digit quick-pick mounts the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on review submits and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("Review answers"))
			expect(await pending).toEqual([{ questionId: "q1", selected: "a" }])
		} finally {
			await setup.dispose()
		}
	})

	test("arrow down from custom input wraps cleanly to option 1", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")

			setup.mockInput.pressArrow("down") // option 2
			setup.mockInput.pressArrow("down") // custom input
			await waitForCondition(setup, "two arrow-downs land on the inline input", () => controller.pendingAsk?.phase === "input" && inputFocused(setup) && frame(setup).includes("› ✎"))
			expect(controller.pendingAsk?.phase).toBe("input")

			setup.mockInput.pressArrow("down") // wraps to option 1
			await waitForCondition(setup, "arrow down wraps back to option 1", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.cursors[0] === 0 && listFocused(setup) && frame(setup).includes("› ○ 1. a"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.cursors[0]).toBe(0)
			controller.decline()
			await waitForCondition(setup, "batch declined and dock closed", () => controller.pendingAsk === undefined && !frame(setup).includes("1. a"))
		} finally {
			await setup.dispose()
		}
	})

	test("arrow down onto empty custom input + Enter exits cleanly back to options list", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForAskPanel(setup, "ask panel painted on question 1", "1. a")

			setup.mockInput.pressArrow("down")
			setup.mockInput.pressArrow("down")
			await waitForCondition(setup, "two arrow-downs land on the empty inline input", () => controller.pendingAsk?.phase === "input" && controller.pendingAsk?.customDraft === null && inputFocused(setup) && frame(setup).includes("› ✎"))
			expect(controller.pendingAsk?.phase).toBe("input")
			expect(controller.pendingAsk?.customDraft).toBeNull()

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on the empty inline input returns to option 2", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.cursors[0] === 1 && listFocused(setup) && frame(setup).includes("2. b"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.cursors[0]).toBe(1)
			controller.decline()
			await waitForCondition(setup, "batch declined and dock closed", () => controller.pendingAsk === undefined && !frame(setup).includes("1. a"))
		} finally {
			await setup.dispose()
		}
	})

	test("typing custom draft + Esc + tab switch never hijacks focus back to input", async () => {
		const { setup, controller } = await mount()
		try {
			controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "ask panel painted on question 1", "first question")

			setup.mockInput.pressKey("a")
			setup.mockInput.pressKey("b")
			setup.mockInput.pressKey("c")
			await waitForCondition(setup, "typed draft abc lands in the inline input", () => controller.pendingAsk?.phase === "input" && controller.inlineText === "abc" && inputFocused(setup) && frame(setup).includes("abc"))
			expect(controller.pendingAsk?.phase).toBe("input")
			expect(controller.inlineText).toBe("abc")

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc returns to the options list", () => controller.pendingAsk?.phase === "questions" && listFocused(setup) && frame(setup).includes("1. a"))
			expect(controller.pendingAsk?.phase).toBe("questions")

			setup.mockInput.pressArrow("right")
			await waitForCondition(setup, "arrow right switches to question 2", () => controller.pendingAsk?.index === 1 && controller.pendingAsk?.phase === "questions" && frame(setup).includes("second question"))
			expect(controller.pendingAsk?.index).toBe(1)
			expect(controller.pendingAsk?.phase).toBe("questions")

			setup.mockInput.pressArrow("left")
			await waitForCondition(setup, "arrow left switches back to question 1", () => controller.pendingAsk?.index === 0 && controller.pendingAsk?.phase === "questions" && frame(setup).includes("first question"))
			expect(controller.pendingAsk?.index).toBe(0)
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.inlineText).toBe("abc")
			controller.decline()
			await waitForCondition(setup, "batch declined and dock closed", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
		} finally {
			await setup.dispose()
		}
	})

	test("3-question batch with (Recommended) on every question runs Q1 -> Q2 -> Q3 -> Review -> Submit", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([
				{ id: "q1", prompt: "Q1", options: [{ label: "a1 (Recommended)" }, { label: "a2" }] },
				{ id: "q2", prompt: "Q2", options: [{ label: "b1" }, { label: "b2 (Recommended)" }] },
				{ id: "q3", prompt: "Q3", options: [{ label: "c1 (Recommended)" }, { label: "c2" }] },
			])
			await waitForAskPanel(setup, "Q1 ask panel painted", "1. a1")
			expect(controller.pendingAsk?.index).toBe(0)
			expect(controller.pendingAsk?.cursors[0]).toBe(0)

			// Enter picks recommended option on Q1 -> advances to Q2
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on Q1 advances to Q2", () => controller.pendingAsk?.index === 1 && controller.pendingAsk?.phase === "questions" && frame(setup).includes("Q2"))
			expect(controller.pendingAsk?.index).toBe(1)
			expect(controller.pendingAsk?.cursors[1]).toBe(1)

			// Enter picks recommended option on Q2 -> advances to Q3
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on Q2 advances to Q3", () => controller.pendingAsk?.index === 2 && controller.pendingAsk?.phase === "questions" && frame(setup).includes("Q3"))
			expect(controller.pendingAsk?.index).toBe(2)

			// Enter picks recommended option on Q3 -> enters Review with Submit focused
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on Q3 mounts the review page", () => controller.pendingAsk?.phase === "review" && controller.pendingAsk?.reviewCursor === 3 && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			expect(controller.pendingAsk?.reviewCursor).toBe(3)

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on review submits and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("Review answers"))
			expect(await pending).toEqual([
				{ questionId: "q1", selected: "a1 (Recommended)" },
				{ questionId: "q2", selected: "b2 (Recommended)" },
				{ questionId: "q3", selected: "c1 (Recommended)" },
			])
		} finally {
			await setup.dispose()
		}
	})

	test("left arrow goes back to change an answer; review edit jumps straight back to review and Esc returns safely", async () => {
		const { setup, controller } = await mount()
		try {
			const pending = controller.answer([
				{ id: "q1", prompt: "Q1", options: [{ label: "a" }, { label: "b" }] },
				{ id: "q2", prompt: "Q2", options: [{ label: "x" }, { label: "y" }] },
				{ id: "q3", prompt: "Q3", options: [{ label: "m" }, { label: "n" }] },
			])
			await waitForAskPanel(setup, "Q1 ask panel painted", "1. a")

			setup.mockInput.pressKey("1") // Q1 -> a, advance to Q2
			await waitForCondition(setup, "digit 1 advances to Q2", () => controller.pendingAsk?.index === 1 && frame(setup).includes("Q2"))
			expect(controller.pendingAsk?.index).toBe(1)

			// Go back with left arrow to change Q1
			setup.mockInput.pressArrow("left")
			await waitForCondition(setup, "left arrow returns to Q1", () => controller.pendingAsk?.index === 0 && frame(setup).includes("Q1"))
			expect(controller.pendingAsk?.index).toBe(0)
			setup.mockInput.pressKey("2") // Q1 -> b, advance to Q2
			await waitForCondition(setup, "digit 2 advances to Q2", () => controller.pendingAsk?.index === 1 && frame(setup).includes("Q2"))
			expect(controller.pendingAsk?.index).toBe(1)

			setup.mockInput.pressKey("1") // Q2 -> x, advance to Q3
			setup.mockInput.pressKey("2") // Q3 -> n, enter review (cursor=3 Submit)
			await waitForCondition(setup, "picks on Q2 and Q3 mount the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")

			// Move up from Submit (3) -> Q3 (2) -> Q2 (1) -> Q1 (0)
			setup.mockInput.pressArrow("up")
			setup.mockInput.pressArrow("up")
			setup.mockInput.pressArrow("up")
			await waitForCondition(setup, "review cursor moves up to question 1", () => controller.pendingAsk?.phase === "review" && controller.pendingAsk?.reviewCursor === 0)
			expect(controller.pendingAsk?.reviewCursor).toBe(0)

			// Edit Q1 from review; Esc returns to review without declining
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on the Q1 review row starts editing", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.index === 0 && controller.pendingAsk?.editingFromReview === true && listFocused(setup) && frame(setup).includes("Q1"))
			expect(controller.pendingAsk?.phase).toBe("questions")
			expect(controller.pendingAsk?.index).toBe(0)
			expect(controller.pendingAsk?.editingFromReview).toBe(true)

			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc from editing returns to review", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")

			// Edit Q1 again and pick option 1 -> returns straight to review with Submit focused
			setup.mockInput.pressArrow("up")
			setup.mockInput.pressArrow("up")
			setup.mockInput.pressArrow("up")
			await waitForCondition(setup, "review cursor sits on question 1", () => controller.pendingAsk?.phase === "review" && controller.pendingAsk?.reviewCursor === 0)
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on the Q1 review row starts editing", () => controller.pendingAsk?.phase === "questions" && controller.pendingAsk?.index === 0 && controller.pendingAsk?.editingFromReview === true && listFocused(setup))
			setup.mockInput.pressKey("1")
			await waitForCondition(setup, "picking option 1 returns straight to review with Submit focused", () => controller.pendingAsk?.phase === "review" && controller.pendingAsk?.reviewCursor === 3 && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			expect(controller.pendingAsk?.reviewCursor).toBe(3)

			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on review submits and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("Review answers"))
			expect(await pending).toEqual([
				{ questionId: "q1", selected: "a" },
				{ questionId: "q2", selected: "x" },
				{ questionId: "q3", selected: "n" },
			])
		} finally {
			await setup.dispose()
		}
	})
})

describe("admission and ownership (spec §7, ADR-0008)", () => {
	test("page keys are dead while the dock owns the frame and revive on close", async () => {
		const { setup, controller, calls } = await mount()
		try {
			controller.answer(TWO_SINGLE)
			await waitForAskPanel(setup, "ask panel painted before F6", "first question")

			setup.mockInput.pressKey("\u001B[17~") // F6
			await waitForCondition(setup, "F6 stays inside the dock frame", () => controller.pendingAsk?.phase === "questions" && frame(setup).includes("first question"))
			expect(calls).not.toContain("page:f6")

			// Esc reaches the dock's ladder, never the page cancel/keys layer.
			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc declines the batch and closes the dock", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
			expect(calls).not.toContain("page:escape")
			expect(controller.pendingAsk).toBeUndefined()

			setup.mockInput.pressKey("\u001B[17~")
			await waitForCondition(setup, "page F6 works again after the dock closes", () => calls.includes("page:f6"))
			expect(calls).toContain("page:f6")
		} finally {
			await setup.dispose()
		}
	})

	test("ask batches open in request-id order and settle into the next head", async () => {
		const { setup, controller, api } = await mount()
		try {
			const first = controller.answer([{ id: "q1", prompt: "first batch", options: [{ label: "a" }] }])
			await waitForAskPanel(setup, "first batch ask panel painted", "first batch")
			const firstId = controller.pendingAsk?.id
			expect(firstId).toBeDefined()

			controller.answer([{ id: "q2", prompt: "second batch", options: [{ label: "b" }] }])
			await waitForCondition(setup, "second batch queues behind the first", () => controller.pendingAsk?.id === firstId && frame(setup).includes("first batch") && !frame(setup).includes("second batch") && frame(setup).includes("1 more waiting"))
			// Still the first head; the second waits behind it.
			expect(controller.pendingAsk?.id).toBe(firstId)
			expect(frame(setup)).toContain("first batch")
			expect(frame(setup)).not.toContain("second batch")
			expect(frame(setup)).toContain("1 more waiting")

			// Settle the first: enter review, then submit so the next head opens automatically.
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "Enter on the first batch mounts review", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "first batch settles and the second batch opens", () => controller.pendingAsk !== undefined && controller.pendingAsk.id !== firstId && frame(setup).includes("second batch"))
			await first
			const secondId = controller.pendingAsk?.id
			expect(secondId).toBeGreaterThan(firstId)
			expect(frame(setup)).toContain("second batch")
			expect(api.isOpen()).toBe(true)
		} finally {
			await setup.dispose()
		}
	})

	test("an approval takes the slot and preempts a not-yet-open ask", async () => {
		const { setup, controller, api } = await mount()
		try {
			const verdict = controller.requestApproval("bash", { command: "git status" })
			await waitForFrameText(setup, "approval card painted", (text) => text.includes("Approval: bash"))
			expect(api.isOpen()).toBe(false)

			controller.answer([{ id: "q1", prompt: "queued ask", options: [{ label: "a" }] }])
			await waitForCondition(setup, "queued ask waits behind the approval card", () => controller.pendingAsk !== undefined && controller.pendingApproval !== undefined && !api.isOpen() && frame(setup).includes("Approval: bash"))
			expect(api.isOpen()).toBe(false)

			// Enter on the approval card clears the dialog stack and settles the
			// verdict; the queued ask then takes the dock slot.
			setup.mockInput.pressEnter()
			await waitForCondition(setup, "approval allows and the queued ask takes the dock", () => api.isOpen() && frame(setup).includes("queued ask"))
			expect(await verdict).toBe("allowed-once")
			expect(api.isOpen()).toBe(true)
			expect(frame(setup)).toContain("queued ask")
		} finally {
			await setup.dispose()
		}
	})

	test("P0-1: an ask arriving under a visible page dialog waits; Esc closes the dialog, then the dock opens", async () => {
		const { setup, api, controller, calls, dialog } = await mount()
		try {
			dialog.replace(
				() => (
					<box width="100%">
						<text wrapMode="none">page settings dialog</text>
					</box>
				),
				() => calls.push("dialog:closed"),
			)
			await waitForFrameText(setup, "page settings dialog painted", (text) => text.includes("page settings dialog"))
			expect(frame(setup)).toContain("page settings dialog")

			const pending = controller.answer(TWO_SINGLE)
			await waitForCondition(setup, "ask queued while the page dialog owns input", () => controller.pendingAsk !== undefined && !api.isOpen() && !frame(setup).includes("first question") && frame(setup).includes("page settings dialog"))
			// The dock is an IN-FLOW surface: it must never push its ownership
			// frame above the absolutely-positioned dialog.
			expect(api.isOpen()).toBe(false)
			expect(frame(setup)).not.toContain("first question")
			expect(controller.pendingAsk).toBeDefined()

			// Esc belongs to the VISIBLE dialog: it closes it. It must not walk
			// the invisible dock's ladder and silently decline the batch.
			setup.mockInput.pressEscape()
			await waitForCondition(setup, "Esc closes the page dialog and admits the dock", () => calls.includes("dialog:closed") && !frame(setup).includes("page settings dialog") && api.isOpen() && frame(setup).includes("first question"))
			expect(calls).toContain("dialog:closed")
			expect(frame(setup)).not.toContain("page settings dialog")
			expect(controller.pendingAsk).toBeDefined()

			// The page owns input again: the queued ask opens immediately.
			expect(api.isOpen()).toBe(true)
			expect(frame(setup)).toContain("first question")

			controller.decline()
			await waitForCondition(setup, "declined dock closes", () => controller.pendingAsk === undefined && !frame(setup).includes("first question"))
			expect(await pending).toEqual([])
		} finally {
			await setup.dispose()
		}
	})
})

describe("controller transitions behind the ladder", () => {
	test("confirmQuestion advances a multi-select question without touching the picks", () => {
		const controller = new TurnOverlayController()
		controller.answer([
			{ id: "q1", prompt: "one", options: [{ label: "a" }], multiSelect: true },
			{ id: "q2", prompt: "two", options: [{ label: "b" }] },
		])
		controller.toggle("a")
		expect(controller.pendingAsk?.picks[0]).toEqual(["a"])
		expect(controller.confirmQuestion()).toBe(true)
		expect(controller.currentQuestion?.id).toBe("q2")
		expect(controller.pendingAsk?.picks[0]).toEqual(["a"])
		// A lone batch also advances into review on confirmQuestion.
		const solo = new TurnOverlayController()
		solo.answer([{ id: "solo", prompt: "p", options: [{ label: "o" }] }])
		expect(solo.confirmQuestion()).toBe(true)
		expect(solo.pendingAsk?.phase).toBe("review")
	})

	test("switchFocus leaves a zero-option question (the ladder's stage 2)", () => {
		const controller = new TurnOverlayController()
		controller.answer([
			{ id: "q1", prompt: "one", options: [{ label: "a" }] },
			{ id: "q2", prompt: "two", options: [] },
		])
		controller.switchFocus(1)
		expect(controller.currentQuestion?.id).toBe("q2")
		expect(controller.pendingAsk?.phase).toBe("input")
		controller.switchFocus(-1)
		expect(controller.currentQuestion?.id).toBe("q1")
	})
})

describe("one-shot non-arming interrupt (spec §6 hazard)", () => {
		test("the press after the dock's Ctrl+C interrupts without a dialog; a third opens the quit dialog", () => {
			const calls: string[] = []
			let busy = true
			const armed: boolean[] = []
			const cancel = createTurnCancel(
				{
					busy: () => busy,
					interrupt: () => {
						calls.push("interrupt")
						busy = false
					},
					confirmStop: () => calls.push("confirmStop"),
					quit: () => calls.push("quit"),
					enabled: () => true,
				},
				(value) => armed.push(value),
				() => calls.push("confirmQuit"),
			)
			armNonArmingInterrupt()
			expect(cancel.ctrlC()).toBe(true) // press 2: page, consume the one-shot
			expect(calls).toEqual(["interrupt"])
			expect(armed).toEqual([])
			expect(cancel.ctrlC()).toBe(true) // press 3: idle now → quit dialog, NOT a quit
			expect(calls).toEqual(["interrupt", "confirmQuit"])
			expect(calls).not.toContain("quit")
			expect(armed).toEqual([])
			cancel.dispose()
		})

		test("an idle page still takes the normal single-press quit dialog (the one-shot is spent)", () => {
			const calls: string[] = []
			const cancel = createTurnCancel(
				{
					busy: () => false,
					interrupt: () => calls.push("interrupt"),
					quit: () => calls.push("quit"),
					enabled: () => true,
				},
				() => {},
				() => calls.push("confirmQuit"),
			)
			armNonArmingInterrupt()
			cancel.ctrlC() // idle: the one-shot is spent, the quit dialog opens
			cancel.ctrlC() // a second idle press opens it again — no quit without confirm
			expect(calls).toEqual(["confirmQuit", "confirmQuit"])
			cancel.dispose()
		})
})

describe("combined settlement path (P2-6)", () => {
	test("dock + TurnOverlayHost settle an ask with exactly one composer focus", async () => {
		const { setup, api, controller, composerFoci, composerEl } = await mount()
		try {
			const pending = controller.answer([{ id: "q1", prompt: "pick", options: [{ label: "a" }, { label: "b" }] }])
			await waitForCondition(setup, "ask panel painted and dock open", () => api.isOpen() && frame(setup).includes("1. a") && listFocused(setup))
			expect(api.isOpen()).toBe(true)
			expect(composerFoci).toEqual([])

			controller.toggle("a") // enters review
			await waitForCondition(setup, "toggle enters the review page", () => controller.pendingAsk?.phase === "review" && frame(setup).includes("Review answers"))
			expect(controller.pendingAsk?.phase).toBe("review")
			controller.submit() // submits batch
			await waitForCondition(setup, "settlement refocuses the composer after layout", () => controller.pendingAsk === undefined && !api.isOpen() && composerFoci.length >= 1 && setup.renderer.currentFocusedRenderable === composerEl())
			expect(await pending).toEqual([{ questionId: "q1", selected: "a" }])
			expect(api.isOpen()).toBe(false)
			// Exactly one refocus for the settlement, from the dock's after-layout
			// hook — TurnOverlayHost's onIdle reclaim has no callback here, so
			// nothing double-focuses the composer.
			expect(composerFoci).toEqual(["composer"])
			expect(setup.renderer.currentFocusedRenderable).toBe(composerEl())
		} finally {
			await setup.dispose()
		}
	})
})
