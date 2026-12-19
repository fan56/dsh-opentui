/**
 * ADR-0011 T5a — approval card on the REAL render chain.
 *
 * The state machine is covered in bridge-approval-card.test.ts; this file
 * pins the key layer against the page's turn-abort keys: Enter confirms,
 * Esc rejects the card WITHOUT interrupting the turn, and the escalation
 * actions (a/s) stay inside the dialog's modal layer. Also verifies the
 * read-only pendingAsks() poller closes a cancelled card (no ghost card).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createSignal, onMount, Show } from "solid-js"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { Keymap } from "../src/context/keymap"
import { InputOwnershipProvider, useIsPageOwner } from "../src/context/input-ownership"
import { ClipboardProvider, type ClipboardService } from "../src/context/clipboard"
import { ThemeProvider, createThemeSource } from "../src/context/theme"
import { ConfigProvider, resolve } from "../src/config"
import { ToastProvider } from "../src/ui/toast"
import { DialogProvider, useDialog } from "../src/ui/dialog"
import { DockProvider } from "../src/routes/session/dock-host"
import { TurnOverlayHost } from "../src/routes/session/turn-overlays"
import { TurnCancelKeys, resetNonArmingInterrupt } from "../src/routes/session/turn-cancel"
import {
	TurnOverlayController,
	type BridgeAskSnapshot,
} from "../src/routes/session/turn-overlay-controller"
import type { SeamRow } from "../src/routes/session/seam-rows"

beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})
afterAll(() => setLanguages(new Map()))
beforeEach(resetNonArmingInterrupt)

type Setup = Awaited<ReturnType<typeof testRender>>

const keymapConfig = { keybinds: { get: () => [] } } as unknown as Parameters<typeof Keymap.Provider>[0]["config"]
const clipboard: ClipboardService = { read: async () => undefined, write: async () => {} }

/** The page's real turn-abort layer plus a probe that logs page-level keys. */
function PageAndCancelKeys(props: { calls: string[] }) {
	const pageOwns = useIsPageOwner()
	Keymap.createLayer(() => ({
		mode: "global",
		enabled: pageOwns,
		commands: [{ bind: "f6", run: () => { props.calls.push("page:f6"); return true } }],
	}))
	return (
		<TurnCancelKeys
			busy={() => true}
			interrupt={() => props.calls.push("interrupt")}
			confirmStop={() => props.calls.push("confirmStop")}
			quit={() => props.calls.push("quit")}
			enabled={pageOwns}
		/>
	)
}

async function mount(
	snapshot: () => readonly BridgeAskSnapshot[] = () => [],
	options: {
		backgroundText?: string
		width?: number
		height?: number
		subagentLabel?: (childSessionId: string) => string | undefined
		rows?: () => readonly SeamRow[]
		opaqueDialog?: boolean
	} = {},
) {
	const controller = new TurnOverlayController()
	controller.attachPendingAsks(snapshot)
	const calls: string[] = []
	const setup = await testRender(
		() => (
			<ConfigProvider config={resolve({}, { terminalSuspend: true })}>
				<ThemeProvider mode="dark" source={createThemeSource("")}>
					<Keymap.Provider config={keymapConfig}>
						<ClipboardProvider value={clipboard}>
							<ToastProvider>
								<InputOwnershipProvider>
									<DialogProvider>
										<Show when={options.opaqueDialog}>
											<OpaqueDialogProbe />
										</Show>
										<DockProvider>
											<Show when={options.backgroundText !== undefined}>
												<box width="100%">
													<text wrapMode="none">{options.backgroundText}</text>
												</box>
											</Show>
											<TurnOverlayHost
												controller={controller}
												subagentLabel={options.subagentLabel}
												rows={options.rows}
											/>
											<PageAndCancelKeys calls={calls} />
										</DockProvider>
									</DialogProvider>
								</InputOwnershipProvider>
							</ToastProvider>
						</ClipboardProvider>
					</Keymap.Provider>
				</ThemeProvider>
			</ConfigProvider>
		),
		{ width: options.width ?? 80, height: options.height ?? 30, exitOnCtrlC: false },
	)
	await settle(setup)
	return { setup, controller, calls }
}

async function settle(setup: Setup, rounds = 6): Promise<void> {
	for (let index = 0; index < rounds; index += 1) {
		await new Promise((resolveTick) => setTimeout(resolveTick, 5))
		await setup.renderOnce()
	}
}

const frame = (setup: Setup): string => setup.captureCharFrame()

function OpaqueDialogProbe() {
	const dialog = useDialog()
	onMount(() => {
		dialog.replace(() => <text>opaque probe body</text>, () => {})
	})
	return null
}

interface NodeLike {
	zIndex: number
	width: number
	height: number
	backgroundColor?: { toInts(): number[] }
	border?: boolean | string[]
	getChildren(): readonly NodeLike[]
}

function walk(node: NodeLike, out: NodeLike[] = []): NodeLike[] {
	out.push(node)
	for (const child of node.getChildren()) walk(child, out)
	return out
}

function outerFrameNode(setup: Setup, width: number, height: number): NodeLike | undefined {
	return walk(setup.renderer.root as unknown as NodeLike).find(
		(node) => node.zIndex === 3100 && node.width === width && node.height === height,
	)
}

describe("approval card keys (ADR-0011 T5a)", () => {
	test("card renders tool name + arg summary; Enter confirms, closes the card", async () => {
		const { setup, controller } = await mount()
		try {
			const verdict = controller.requestApproval("bash", { command: "git status" })
			await settle(setup)
			expect(frame(setup)).toContain("Approval: bash")
			expect(frame(setup)).toContain("git status")

			setup.mockInput.pressEnter()
			await settle(setup)
			expect(await verdict).toBe("allowed-once")
			expect(controller.pendingApproval).toBeUndefined()
			expect(frame(setup)).not.toContain("Approval: bash")
		} finally {
			await setup.dispose()
		}
	})

	test("Esc rejects the card but NEVER interrupts the busy turn", async () => {
		const { setup, controller, calls } = await mount()
		try {
			const verdict = controller.requestApproval("rm", { path: "/tmp/x" })
			await settle(setup)
			expect(frame(setup)).toContain("Approval: rm")

			setup.mockInput.pressEscape()
			await settle(setup)
			expect(await verdict).toBe("rejected")
			// Turn-abort semantics stay untouched: no interrupt / no arm / no quit.
			expect(calls).not.toContain("interrupt")
			expect(calls).not.toContain("confirmStop")
			expect(calls).not.toContain("quit")
			expect(controller.pendingApproval).toBeUndefined()
		} finally {
			await setup.dispose()
		}
	})

	test("escalation actions render and their keys resolve always/session", async () => {
		const snapshot: BridgeAskSnapshot[] = [
			{ eventId: "t1:ask-1", kind: "approval", toolName: "bash", callId: "c-1", escalation: true },
		]
		const { setup, controller, calls } = await mount(() => snapshot)
		try {
			const first = controller.requestApproval("bash", { callId: "c-1" })
			await settle(setup)
			expect(frame(setup)).toContain("always")
			expect(frame(setup)).toContain("session")

			setup.mockInput.pressKey("a")
			await settle(setup)
			expect(await first).toBe("always")

			const second = controller.requestApproval("bash", { callId: "c-1" })
			await settle(setup)
			setup.mockInput.pressKey("s")
			await settle(setup)
			expect(await second).toBe("session")
			expect(calls).not.toContain("interrupt")
		} finally {
			await setup.dispose()
		}
	})

	test("source line: main-session ask shows main session; subagent ask shows its label or short id", async () => {
		const snapshot: BridgeAskSnapshot[] = [
			{ eventId: "t1:ask-main", kind: "approval", toolName: "bash", callId: "c-main" },
			{
				eventId: "t1:ask-child",
				kind: "approval",
				toolName: "bash",
				callId: "c-child",
				childSessionId: "child-123456",
				parentSessionId: "s1",
			},
			{
				eventId: "t1:ask-orphan",
				kind: "approval",
				toolName: "bash",
				callId: "c-orphan",
				childSessionId: "orphan-session-123456",
				parentSessionId: "s1",
			},
		]
		const { setup, controller } = await mount(() => snapshot, {
			subagentLabel: (id) => (id === "child-123456" ? "helper-agent" : undefined),
		})
		try {
			const main = controller.requestApproval("bash", { callId: "c-main" })
			await settle(setup)
			expect(frame(setup)).toContain("source: main session")
			controller.confirmApproval()
			expect(await main).toBe("allowed-once")
			await settle(setup)

			const child = controller.requestApproval("bash", { callId: "c-child", eventId: "t1:ask-child" })
			await settle(setup)
			expect(frame(setup)).toContain("source: helper-agent")
			controller.rejectApproval()
			expect(await child).toBe("rejected")
			await settle(setup)

			// A child ask with no roster label falls back to a short id.
			const orphan = controller.requestApproval("bash", {
				callId: "c-orphan",
				eventId: "t1:ask-orphan",
			})
			await settle(setup)
			expect(frame(setup)).toContain("source: orphan-s")
			controller.rejectApproval()
			expect(await orphan).toBe("rejected")
		} finally {
			await setup.dispose()
		}
	})

	test("body is human-readable: reason preferred, machine ids hidden, main-session tool args reverse-looked from projection rows, child note shown", async () => {
		const rows: SeamRow[] = [
			{
				key: "tool:live:c-rows",
				kind: "tool",
				name: "bash",
				args: JSON.stringify({ command: "pnpm test" }),
				status: "running",
			},
		]
		const snapshot: BridgeAskSnapshot[] = [
			{
				eventId: "t1:ask-child",
				kind: "approval",
				toolName: "bash",
				callId: "c-child",
				childSessionId: "child-1",
				parentSessionId: "s1",
			},
		]
		const { setup, controller } = await mount(() => snapshot, {
			rows: () => rows,
			subagentLabel: () => "helper",
		})
		try {
			// Main-session ask: reason + readable args from the matching tool row;
			// callId/eventId are NOT painted.
			const main = controller.requestApproval("bash", {
				callId: "c-rows",
				eventId: "t1:ask-main",
				reason: "run the test suite",
			})
			await settle(setup)
			const mainFrame = frame(setup)
			expect(mainFrame).toContain("run the test suite")
			expect(mainFrame).toContain("pnpm test")
			expect(mainFrame).not.toContain("c-rows")
			expect(mainFrame).not.toContain("t1:ask-main")
			controller.confirmApproval()
			expect(await main).toBe("allowed-once")
			await settle(setup)

			// Child ask: reason + the i18n note; no subagent args summary.
			const child = controller.requestApproval("bash", {
				callId: "c-child",
				eventId: "t1:ask-child",
				reason: "write config",
			})
			await settle(setup)
			const childFrame = frame(setup)
			expect(childFrame).toContain("source: helper")
			expect(childFrame).toContain("write config")
			expect(childFrame).toContain("Subagent tool arguments are not included")
			expect(childFrame).not.toContain("c-child")
			controller.rejectApproval()
			expect(await child).toBe("rejected")
			await settle(setup)

			// Missing projection row: only the reason is shown, no machine id.
			const missing = controller.requestApproval("bash", {
				callId: "c-missing",
				eventId: "t1:ask-missing",
				reason: "fallback reason only",
			})
			await settle(setup)
			const missingFrame = frame(setup)
			expect(missingFrame).toContain("fallback reason only")
			expect(missingFrame).not.toContain("c-missing")
			expect(missingFrame).not.toContain("t1:ask-missing")
			controller.rejectApproval()
			expect(await missing).toBe("rejected")
		} finally {
			await setup.dispose()
		}
	})

	test("80x24: long body is line-capped with an overflow hint and the button row stays on screen", async () => {
		const snapshot: BridgeAskSnapshot[] = [
			{
				eventId: "t1:ask-1",
				kind: "approval",
				toolName: "bash",
				callId: "c-1",
				escalation: true,
			},
		]
		const { setup, controller } = await mount(() => snapshot, { width: 80, height: 24 })
		try {
			const verdict = controller.requestApproval("bash", {
				callId: "c-1",
				time: Date.now(),
				command: `echo ${"long-argument-".repeat(20)}`,
				reason: `please approve ${"details ".repeat(30)}`,
			})
			// Direct extra args route through readableArgsFrom; use a long reason to
			// force wrapping without relying on unknown fields.
			await settle(setup)
			const frameText = frame(setup)
			expect(frameText.toLowerCase()).toContain("allow")
			expect(frameText.toLowerCase()).toContain("reject")
			expect(frameText).toContain("more lines")
			controller.rejectApproval()
			expect(await verdict).toBe("rejected")
		} finally {
			await setup.dispose()
		}
	})

	test("80x24: a long reason keeps the command summary and the escalation hints on screen", async () => {
		const snapshot: BridgeAskSnapshot[] = [
			{
				eventId: "t1:ask-priority",
				kind: "approval",
				toolName: "bash",
				callId: "c-priority",
				escalation: true,
			},
		]
		const { setup, controller } = await mount(() => snapshot, { width: 80, height: 24 })
		try {
			const verdict = controller.requestApproval("bash", {
				callId: "c-priority",
				command: "echo SAFE-COMMAND",
				reason: `please approve ${"details ".repeat(40)}`,
			})
			await settle(setup)
			const text = frame(setup)
			// Priority cap: the summary and both escalation legends survive a long reason.
			expect(text).toContain("echo SAFE-COMMAND")
			expect(text).toContain("[a] this tool")
			expect(text).toContain("[s] all write tools")
			expect(text).toContain("more lines")
			expect(text.toLowerCase()).toContain("allow")
			expect(text.toLowerCase()).toContain("reject")
			controller.rejectApproval()
			expect(await verdict).toBe("rejected")
		} finally {
			await setup.dispose()
		}
	})

	test("subagent label is read reactively at render time: a late roster still names the source", async () => {
		const [lateLabel, setLateLabel] = createSignal<string | undefined>(undefined)
		const snapshot: BridgeAskSnapshot[] = [
			{
				eventId: "t1:ask-late",
				kind: "approval",
				toolName: "bash",
				callId: "c-late",
				childSessionId: "child-123456",
				parentSessionId: "s1",
			},
		]
		const { setup, controller } = await mount(() => snapshot, {
			subagentLabel: () => lateLabel(),
		})
		try {
			const verdict = controller.requestApproval("bash", { callId: "c-late", eventId: "t1:ask-late" })
			await settle(setup)
			expect(frame(setup)).toContain("source: child-12")
			setLateLabel("late-agent")
			await settle(setup)
			expect(frame(setup)).toContain("source: late-agent")
			controller.rejectApproval()
			expect(await verdict).toBe("rejected")
		} finally {
			await setup.dispose()
		}
	})

	test("approval card has no opaque backdrop: page CJK/emoji behind it stays visible; outer frame has no fill/border; click outside closes; buttons on screen", async () => {
		const { setup, controller } = await mount(() => [], {
			backgroundText: "背景中文🎉 BACKGROUND-CONVERSATION-TEXT",
		})
		try {
			const verdict = controller.requestApproval("bash", { command: "echo 弹窗中文🎉" })
			await settle(setup)
			const text = frame(setup)
			// Same frame: backdrop is transparent so the page text behind the
			// dialog remains visible, CJK/emoji included, and the card's own
			// CJK/emoji survive.
			expect(text).toContain("背景中文🎉")
			expect(text).toContain("BACKGROUND-CONVERSATION-TEXT")
			expect(text).toContain("弹窗中文🎉")
			// The outer full-screen box skips the fill and border.
			const outer = outerFrameNode(setup, 80, 30)
			expect(outer).toBeDefined()
			const bg = outer!.backgroundColor?.toInts()
			expect(bg === undefined || bg[3] === 0).toBe(true)
			expect(outer!.border ?? false).toBe(false)
			// The card's button row is still painted inside the screen.
			expect(text.toLowerCase()).toContain("allow")
			expect(text.toLowerCase()).toContain("reject")
			// Click outside the card dismisses it (reject, fail-closed).
			await setup.mockMouse.click(1, 1)
			await settle(setup)
			expect(await verdict).toBe("rejected")
			expect(frame(setup)).not.toContain("Approval: bash")
		} finally {
			await setup.dispose()
		}
	})

	test("default opaque dialog still paints the full-screen backgroundColor", async () => {
		const { setup } = await mount(() => [], { opaqueDialog: true })
		try {
			expect(frame(setup)).toContain("opaque probe body")
			const outer = outerFrameNode(setup, 80, 30)
			expect(outer).toBeDefined()
			expect(outer!.backgroundColor?.toInts()).toEqual([0, 0, 0, 255])
		} finally {
			await setup.dispose()
		}
	})

	test("a cancelled ask closes the card via the read-only snapshot poller", async () => {
		let snapshot: BridgeAskSnapshot[] = [
			{ eventId: "t1:ask-1", kind: "approval", toolName: "bash", callId: "c-1" },
		]
		const { setup, controller } = await mount(() => snapshot)
		try {
			const verdict = controller.requestApproval("bash", { callId: "c-1" })
			await settle(setup)
			expect(frame(setup)).toContain("Approval: bash")

			// Host cancels; the seam drops the entry from pendingAsks(). The
			// 200 ms poller must settle the card without any frame from the UI.
			snapshot = []
			await new Promise((resolveTick) => setTimeout(resolveTick, 350))
			await settle(setup)
			expect(await verdict).toBe("rejected")
			expect(controller.pendingApproval).toBeUndefined()
			expect(frame(setup)).not.toContain("Approval: bash")
		} finally {
			await setup.dispose()
		}
	})
})
