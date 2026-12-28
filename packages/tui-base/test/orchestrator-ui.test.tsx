import { beforeAll, describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createComponent, testRender, useRenderer } from "@opentui/solid"
import { RGBA, SyntaxStyle, parseColor } from "@opentui/core"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { createSeamRows } from "../src/routes/session/seam-rows"
import { OrchestratorDock, buildOrchestratorDockLayout, formatOrchestratorDockPlain } from "../src/routes/session/orchestrator-dock"
import {
	OrchestratorFinalCard,
	OrchestratorPhaseCard,
	formatOrchestratorDuration,
	formatTodoProgressBar,
	formatTopToolsSummary,
	reasonLocaleKey,
	resolveCardPalette,
} from "../src/routes/session/orchestrator-cards"
import { contrastRatio } from "../src/theme/contrast"
import { buildInspectorTabLines } from "../src/routes/session/orchestrator-inspector"
import { ORCHESTRATOR_ROLE_RECORD, OrchestratorStateFold } from "../src/routes/session/orchestrator-state"
import { TuiKeybind } from "../src/config/keybind"
import { coreCommands, mergeHostCommands, runOrchestratorCommand, type SlashCommandContext } from "../src/routes/session/commands"
import type { SeamSessionEvent, SessionSeam } from "../src/seams/session"
import { WidgetsDock } from "../src/routes/session/widgets-dock"
import { stringWidth } from "../src/util/string-width"

beforeAll(() => {
	setLanguages(loadLocales({ bundledDir: bundledLocalesDir() }).languages)
})

function makeMockSeam() {
	let listener: ((event: SeamSessionEvent) => void) | undefined
	const calls: string[] = []
	const seam = {
		currentSessionId: () => "sess-1",
		storedTranscript: async () => [
			{ kind: "user", text: "first prompt", final: true, seq: 1 },
			{ kind: "user", text: "second prompt", final: true, seq: 10 },
		],
		turn: async (_text: string, cb: { onThinkingDelta: (d: string) => void; onContentDelta: (d: string) => void; onToolStart: (s: { name: string; args: string }) => void }) => {
			cb.onThinkingDelta("muted thinking")
			cb.onToolStart({ name: "bash", args: "{\"command\":\"ls\"}" })
			cb.onContentDelta("live answer chunk")
		},
		onSessionEvent(fn: (event: SeamSessionEvent) => void) {
			listener = fn
			return () => {
				listener = undefined
			}
		},
		hostCommands: {
			available: () => true,
			list: async () => [{ name: "orchestrator", description: "Control orchestrator" }],
			execute: async (line: string) => {
				calls.push(`host:${line}`)
				return { text: `executed ${line}` }
			},
			refresh: () => {},
		},
	} as unknown as SessionSeam

	return {
		seam,
		calls,
		emit(event: SeamSessionEvent) {
			listener?.(event)
		},
	}
}

describe("orchestrator UI, seam-rows & routing (E4, E5, E7, E9)", () => {
	test("seam-rows interleaves replay cards by seq and suppresses noisy live deltas while active", async () => {
		const mock = makeMockSeam()
		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(mock.seam, () => "sess-1")
			return d
		})

		mock.emit({
			type: "orchestrator.replay",
			details: {
				sessionID: "sess-1",
				reset: true,
				rows: [
					{
						seq: 2,
						time: 100,
						type: ORCHESTRATOR_ROLE_RECORD,
						data: {
							role: "planner",
							prev: null,
							reason: "new-turn",
							plan: null,
							notes: null,
							reviewRound: 0,
							selection: { provider: "anthropic", model: "claude-sonnet" },
						},
					},
					{
						seq: 5,
						time: 500,
						type: ORCHESTRATOR_ROLE_RECORD,
						data: {
							role: null,
							prev: "planner",
							reason: "done",
							plan: null,
							notes: null,
							reviewRound: 0,
							selection: null,
							summary: "Direct summary",
						},
					},
				],
			},
		})
		await rowsHandle.load("sess-1")
		expect(rowsHandle.rows.map((r) => r.kind)).toEqual([
			"user",
			"orchestrator-phase",
			"orchestrator-final",
			"user",
		])

		// Activate live phase then run a live turn — raw assistant stays muted while live reasoning/tool feed WidgetsDock
		mock.emit({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 11,
				time: 900,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "executor",
					prev: null,
					reason: "new-turn",
					plan: "## Steps\n1. Ship",
					notes: null,
					reviewRound: 0,
					selection: { provider: "openai", model: "gpt-5" },
				},
			},
		})
		await rowsHandle.send("run step")
		expect(rowsHandle.rows.some((r) => r.kind === "assistant")).toBe(false)
		const reasoningRow = rowsHandle.rows.find((r) => r.kind === "reasoning")
		expect(reasoningRow).toMatchObject({ kind: "reasoning", text: "muted thinking", streaming: false })
		expect(reasoningRow?.kind === "reasoning" ? reasoningRow.elapsedSec : undefined).toBeDefined()
		expect(rowsHandle.rows.some((r) => r.kind === "tool" && r.key === "tool:live:bash")).toBe(true)
		expect(rowsHandle.orchestratorState().openCard?.streamPreview).toBe("live answer chunk")
		dispose()
	})

	test("OrchestratorDock renders 0 rows when idle, 1 bounded row when active across narrow and wide widths", async () => {
		const fold = new OrchestratorStateFold()
		expect(buildOrchestratorDockLayout(fold.getState(), { innerWidth: 80, isRunning: false })).toBeNull()

		const idleSetup = await testRender(
			() => createComponent(OrchestratorDock, { state: () => fold.getState(), isRunning: () => false }),
			{ width: 80, height: 6 },
		)
		await idleSetup.renderOnce()
		expect(idleSetup.captureCharFrame().trim()).toBe("")
		idleSetup.renderer.destroy()

		fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "## Steps\n1. Build\n2. Test",
				notes: null,
				reviewRound: 2,
				selection: { provider: "openai", model: "gpt-5-very-long-identifier", reasoningEffort: "high" },
			},
		})
		for (const width of [50, 80, 106, 120]) {
			const layout = buildOrchestratorDockLayout(fold.getState(), { innerWidth: width - 4, isRunning: true })
			expect(layout).not.toBeNull()
			const plain = formatOrchestratorDockPlain(layout)
			expect(stringWidth(plain)).toBeLessThanOrEqual(width - 4)

			const setup = await testRender(
				() => createComponent(OrchestratorDock, { state: () => fold.getState(), isRunning: () => true }),
				{ width, height: 6 },
			)
			await setup.renderOnce()
			const lines = setup.captureCharFrame().split("\n").filter((l) => l.trim().length > 0)
			expect(lines.length).toBe(1)
			setup.renderer.destroy()
		}
	})

	test("WidgetsDock suppresses Todos content while orchestrator is active, but keeps todo_write as a tool call", async () => {
		const now = Date.now()
		const rows = [
			{
				key: "tool:live:1",
				kind: "tool" as const,
				name: "todo_write",
				args: "{\"todos\":[{\"content\":\"Task 1\",\"status\":\"in_progress\"}]}",
				status: "done" as const,
				output: "ok",
				startedAt: now - 100,
				elapsedSec: 0.1,
			},
		]
		const setup = await testRender(
			() =>
				createComponent(WidgetsDock, {
					get rows() {
						return rows
					},
					turnActive: () => true,
					orchestratorActive: () => true,
				}),
			{ width: 80, height: 10 },
		)
		try {
			let frame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				frame = setup.captureCharFrame()
				if (frame.includes("todo_write")) break
				await Bun.sleep(20)
			}
			expect(frame).toContain("✔")
			expect(frame).toContain("todo_write")
			expect(frame).not.toContain("Task 1")
			expect(frame).not.toContain("Todos")
		} finally {
			setup.renderer.destroy()
		}
	})

	test("OrchestratorPhaseCard and OrchestratorFinalCard render readable content", async () => {
		const fold = new OrchestratorStateFold()
		const opened = fold.applyEvent({
			seq: 1,
			time: 100,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "new-turn",
				plan: "## Steps\n1. Check",
				notes: null,
				reviewRound: 1,
				selection: { provider: "anthropic", model: "claude-opus" },
			},
		})
		const done = fold.applyEvent({
			seq: 2,
			time: 900,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: null,
				prev: "planner",
				reason: "done",
				plan: "## Steps\n1. Check",
				notes: "Note line",
				reviewRound: 1,
				selection: null,
				summary: "All complete.",
			},
		})
		const setup = await testRender(
			() =>
				createComponent(
					() => {
						const renderer = useRenderer()
						return (
							<box flexDirection="column" gap={1}>
								<OrchestratorPhaseCard entry={opened.openedCard!} />
								<OrchestratorFinalCard
									entry={done.openedFinalCard!}
									syntaxStyle={SyntaxStyle.fromStyles(
										{ default: { fg: RGBA.fromHex("#e6e6e6") } },
										renderer.nativeScene,
									)}
								/>
							</box>
						)
					},
					{},
				),
			{ width: 90, height: 20 },
		)
		let frame = ""
		for (let i = 0; i < 25; i++) {
			await setup.renderOnce()
			frame = setup.captureCharFrame()
			if (frame.includes("All complete.")) break
			await Bun.sleep(20)
		}
		expect(frame).toContain("Planner")
		expect(frame).toContain("All complete.")
		expect(frame).toContain("╭")
		expect(frame).toContain("╮")
		expect(frame).toContain("╰")
		expect(frame).toContain("╯")
		setup.renderer.destroy()
	})

	test("Inspector projections cover all 3 tabs and Alt+O keybind is registered", () => {
		expect(TuiKeybind.defaultValue("orchestrator.inspector")).toBe("alt+o")
		const fold = new OrchestratorStateFold()
		expect(buildInspectorTabLines("plan", fold.getState())[0]).toContain("/orchestrator")

		fold.applyEvent({
			seq: 1,
			time: 1000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "new-turn",
				plan: "## Steps\n1. Step A",
				notes: "Keep simple",
				reviewRound: 1,
				selection: { provider: "a", model: "m" },
			},
		})
		expect(buildInspectorTabLines("plan", fold.getState()).join("\n")).toContain("Step A")
		expect(buildInspectorTabLines("plan", fold.getState()).join("\n")).toContain("Keep simple")
		expect(buildInspectorTabLines("replies", fold.getState()).join("\n")).toContain("Planner")
		expect(buildInspectorTabLines("activity", fold.getState()).join("\n")).toContain("#1")
	})

	test("/orchestrator config|view|status routes to panels or falls back to host commands", async () => {
		const mock = makeMockSeam()
		const calls: string[] = []
		const ctx: SlashCommandContext = {
			seam: mock.seam,
			say: (msg) => calls.push(`say:${msg}`),
			clear: () => {},
			reload: () => {},
			quit: () => {},
			pickOne: async () => undefined,
			openOrchestratorConfig: async () => {
				calls.push("panel:config")
				return true
			},
			openOrchestratorView: () => {
				calls.push("panel:view")
			},
		}
		await runOrchestratorCommand(ctx, "config")
		await runOrchestratorCommand(ctx, "view")
		await runOrchestratorCommand(ctx, "status")
		expect(calls).toEqual(["panel:config", "panel:view", "say:executed /orchestrator status"])
		expect(mock.calls).toEqual(["host:/orchestrator status"])

		// Fall back cleanly when host omits config panel
		const fallbackCtx: SlashCommandContext = {
			...ctx,
			openOrchestratorConfig: async () => false,
		}
		const merged = mergeHostCommands([], [{ name: "orchestrator", description: "orch" }], { t: (k) => k })
		await merged[0]!.run(fallbackCtx, "config")
		expect(mock.calls).toEqual(["host:/orchestrator status", "host:/orchestrator config"])
	})

	test("/orchestrator on auto-enables settings and retries when host rejects only for disabled config", async () => {
		let enabled = false
		let footerRefreshes = 0
		const mutateCalls: Array<{ ns: string; ops: unknown[]; revision?: number }> = []
		const calls: string[] = []
		const seam = {
			hostCommands: {
				available: () => true,
				list: async () => [{ name: "orchestrator", description: "Control orchestrator" }],
				execute: async (line: string) => {
					calls.push(`host:${line}`)
					if (line === "/orchestrator on" && !enabled) {
						return { text: "Orchestrator is disabled (config `enabled`)." }
					}
					return { text: "Orchestrator on — you are the planner." }
				},
				refresh: () => {},
			},
			settings: {
				describe: async () => ({
					writable: true,
					namespaces: [
						{
							ns: "dsh-orchestrator",
							revision: 3,
							value: {
								enabled,
								planner: { provider: "zai", model: "glm-5.4", effort: "high" },
								executor: { provider: "zai", model: "glm-5.3-flash", effort: "max" },
							},
						},
					],
				}),
				mutate: async (ns: string, ops: unknown[], revision?: number) => {
					mutateCalls.push({ ns, ops, revision })
					enabled = true
					return { ok: true, revision: 4 }
				},
			},
		} as unknown as SessionSeam

		const said: string[] = []
		const ctx: SlashCommandContext = {
			seam,
			say: (msg) => said.push(msg),
			clear: () => {},
			reload: () => {},
			quit: () => {},
			pickOne: async () => undefined,
			refreshFooter: () => {
				footerRefreshes += 1
			},
		}
		await runOrchestratorCommand(ctx, "on")
		expect(mutateCalls).toEqual([
			{ ns: "dsh-orchestrator", ops: [{ op: "set", path: ["enabled"], value: true }], revision: 3 },
		])
		expect(calls).toEqual(["host:/orchestrator on", "host:/orchestrator on"])
		expect(said).toEqual(["Orchestrator on — you are the planner."])
		expect(footerRefreshes).toBe(1)
	})

	test("/model selecting dsh-orchestrator/orchestrator switches model without overwriting effort", async () => {
		const selectedEfforts: Array<string | undefined> = []
		const selectedModels: Array<[string, string]> = []
		let footerRefreshes = 0
		const seam = {
			modelCatalog: async () => [{ providerID: "dsh-orchestrator", modelID: "orchestrator" }],
			currentModelSelection: async () => ({ providerID: "zai", modelID: "glm-5.4" }),
			selectModel: async (p: string, m: string) => {
				selectedModels.push([p, m])
			},
			thinking: {
				efforts: async () => [{ id: "auto", name: "Auto" }],
				effortsFor: async () => [{ id: "auto", name: "Auto" }],
				currentEffort: async () => undefined,
				selectEffort: async (effort: string | undefined) => {
					selectedEfforts.push(effort)
				},
			},
		} as unknown as SessionSeam

		const modelCmd = coreCommands().find((c) => c.name === "/model")!
		const said: string[] = []
		const ctx: SlashCommandContext = {
			seam,
			say: (msg) => said.push(msg),
			clear: () => {},
			reload: () => {},
			quit: () => {},
			pickOne: async () => "dsh-orchestrator/orchestrator",
			refreshFooter: () => {
				footerRefreshes += 1
			},
		}
		await modelCmd.run(ctx, "")
		await modelCmd.run(ctx, "dsh-orchestrator/orchestrator")
		expect(selectedModels).toEqual([
			["dsh-orchestrator", "orchestrator"],
			["dsh-orchestrator", "orchestrator"],
		])
		expect(selectedEfforts).toEqual([])
		expect(footerRefreshes).toBe(2)
	})

	test("handles dsh-orchestrator >=0.7.0 activate, user, planner-role done, and off in live seam-rows + dock", async () => {
		const mock = makeMockSeam()
		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(mock.seam, () => "sess-1")
			return d
		})

		mock.emit({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 1,
				time: 100,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "planner",
					prev: null,
					reason: "activate",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "kimi", model: "kimi-k3.1-pro" },
				},
			},
		})
		expect(rowsHandle.orchestratorState().role).toBe("planner")
		expect(buildOrchestratorDockLayout(rowsHandle.orchestratorState(), { innerWidth: 100, isRunning: false })).not.toBeNull()
		expect(rowsHandle.rows.some((r) => r.kind === "orchestrator-phase")).toBe(false)

		mock.emit({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 2,
				time: 200,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "planner",
					prev: "planner",
					reason: "user",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "kimi", model: "kimi-k3.1-pro" },
				},
			},
		})
		await rowsHandle.send("hello")
		expect(rowsHandle.rows.some((r) => r.kind === "assistant")).toBe(false)
		expect(rowsHandle.rows.some((r) => r.kind === "reasoning")).toBe(true)
		expect(rowsHandle.rows.some((r) => r.kind === "tool" && r.key === "tool:live:bash")).toBe(true)
		expect(rowsHandle.rows.some((r) => r.kind === "orchestrator-phase")).toBe(true)

		mock.emit({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 3,
				time: 500,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "planner",
					prev: "planner",
					reason: "done",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "kimi", model: "kimi-k3.1-pro" },
					direct: true,
					summary: "Plugin inventory ready.",
				},
			},
		})
		expect(rowsHandle.rows.some((r) => r.kind === "orchestrator-final")).toBe(true)
		expect(buildOrchestratorDockLayout(rowsHandle.orchestratorState(), { innerWidth: 100, isRunning: false })).not.toBeNull()

		mock.emit({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 4,
				time: 600,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: null,
					prev: "planner",
					reason: "off",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: null,
				},
			},
		})
		expect(buildOrchestratorDockLayout(rowsHandle.orchestratorState(), { innerWidth: 100, isRunning: false })).toBeNull()
		expect(reasonLocaleKey("activate")).toBe("orchestrator.reason.activate")
		expect(reasonLocaleKey("user")).toBe("orchestrator.reason.newTurn")
		expect(reasonLocaleKey("model-changed")).toBe("orchestrator.reason.modelChanged")
		dispose()
	})

	test("staged resume (currentSessionId=undefined, stagedSessionId=id) loads Planner, Executor, and Final cards", async () => {
		let listener: ((event: SeamSessionEvent) => void) | undefined
		const seam = {
			currentSessionId: () => undefined,
			stagedSessionId: () => "sess-staged",
			storedTranscript: async (id: string) => {
				listener?.({
					type: "orchestrator.replay",
					details: {
						sessionID: id,
						reset: true,
						rows: [
							{
								seq: 2,
								time: 1000,
								type: ORCHESTRATOR_ROLE_RECORD,
								data: {
									role: "planner",
									prev: null,
									reason: "user",
									plan: null,
									notes: null,
									reviewRound: 0,
									selection: { provider: "zai", model: "glm-5.4" },
								},
							},
							{
								seq: 4,
								time: 2000,
								type: ORCHESTRATOR_ROLE_RECORD,
								data: {
									role: "executor",
									prev: "planner",
									reason: "handoff",
									plan: "## Steps\n1. Fix bug",
									notes: null,
									reviewRound: 0,
									selection: { provider: "xiaomi", model: "mimo-v2.6-pro" },
								},
							},
							{
								seq: 6,
								time: 4000,
								type: ORCHESTRATOR_ROLE_RECORD,
								data: {
									role: "planner",
									prev: "executor",
									reason: "done",
									plan: "## Steps\n1. Fix bug",
									notes: null,
									reviewRound: 0,
									selection: { provider: "zai", model: "glm-5.4" },
									summary: "Bug fixed.",
								},
							},
						],
					},
				})
				return [{ kind: "user", text: "fix it", final: true, seq: 1 }]
			},
			turn: async () => {},
			onSessionEvent(fn: (event: SeamSessionEvent) => void) {
				listener = fn
				return () => {
					listener = undefined
				}
			},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(seam, () => seam.currentSessionId() ?? seam.stagedSessionId?.() ?? "")
			return d
		})
		await rowsHandle.load("sess-staged")
		expect(rowsHandle.orchestratorState().seen).toBe(true)
		expect(rowsHandle.rows.map((r) => r.kind)).toEqual([
			"user",
			"orchestrator-phase",
			"orchestrator-phase",
			"orchestrator-final",
		])
		const phaseRoles = rowsHandle.rows
			.filter((r): r is Extract<typeof r, { kind: "orchestrator-phase" }> => r.kind === "orchestrator-phase")
			.map((r) => r.entry.role)
		expect(phaseRoles).toEqual(["planner", "executor"])
		dispose()
	})

	test("post-turn storedTranscript replay syncs orchestrator cards into rows without zeroing live timestamps", async () => {
		let listener: ((event: SeamSessionEvent) => void) | undefined
		const seam = {
			currentSessionId: () => "sess-1",
			storedTranscript: async (id: string) => {
				listener?.({
					type: "orchestrator.replay",
					details: {
						sessionID: id,
						reset: true,
						rows: [
							{
								seq: 2,
								time: 0,
								type: ORCHESTRATOR_ROLE_RECORD,
								data: {
									role: "planner",
									prev: null,
									reason: "user",
									plan: null,
									notes: null,
									reviewRound: 0,
									selection: { provider: "zai", model: "glm-5.4" },
								},
							},
							{
								seq: 5,
								time: 0,
								type: ORCHESTRATOR_ROLE_RECORD,
								data: {
									role: "planner",
									prev: "planner",
									reason: "done",
									plan: null,
									notes: null,
									reviewRound: 0,
									selection: { provider: "zai", model: "glm-5.4" },
									direct: true,
									summary: "Done in journal.",
								},
							},
						],
					},
				})
				return [{ kind: "user", text: "hi", final: true, seq: 1 }]
			},
			turn: async () => {
				listener?.({
					type: "orchestrator.event",
					details: {
						sessionID: "sess-1",
						seq: 2,
						time: 12_345,
						eventType: ORCHESTRATOR_ROLE_RECORD,
						data: {
							role: "planner",
							prev: null,
							reason: "user",
							plan: null,
							notes: null,
							reviewRound: 0,
							selection: { provider: "zai", model: "glm-5.4" },
						},
					},
				})
			},
			onSessionEvent(fn: (event: SeamSessionEvent) => void) {
				listener = fn
				return () => {
					listener = undefined
				}
			},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(seam, () => seam.currentSessionId() ?? "")
			return d
		})
		await rowsHandle.send("hi")
		await Bun.sleep(20)
		expect(rowsHandle.rows.some((r) => r.kind === "orchestrator-phase")).toBe(true)
		expect(rowsHandle.rows.some((r) => r.kind === "orchestrator-final")).toBe(true)
		const phaseRow = rowsHandle.rows.find(
			(r): r is Extract<typeof r, { kind: "orchestrator-phase" }> => r.kind === "orchestrator-phase",
		)
		expect(phaseRow?.entry.startedAt).toBe(12_345)
		dispose()
	})

	test("OrchestratorPhaseCard renders OpenTUI rounded card border, role pill, Todo progress bar, asks, sealed Markdown reply, and collapsed state", async () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 1000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "## Steps\n1. Inspect code\n2. Write fix",
				notes: null,
				reviewRound: 1,
				selection: { provider: "xiaomi", model: "mimo-v2.6-pro" },
			},
		})
		fold.applyEvent({
			seq: 2,
			time: 1200,
			type: "tool/call",
			surfaceOp: "append",
			data: {
				callId: "ask-1",
				name: "ask_user_question",
				arguments: "{\"questions\":[{\"id\":\"q1\",\"question\":\"Deploy now?\"}]}",
			},
		})
		fold.applyEvent({
			seq: 3,
			time: 1300,
			type: "user/message",
			surfaceOp: "append",
			data: {
				source: { kind: "user-question-reply", callId: "ask-1" },
				content: "{\"answers\":[{\"id\":\"q1\",\"selected\":[\"Yes\"]}]}",
			},
		})
		fold.applyEvent({
			seq: 4,
			time: 1500,
			type: "assistant/message",
			surfaceOp: "append",
			data: { message: { content: [{ type: "text", text: "Implemented the fix cleanly." }] } },
		})
		const closed = fold.applyEvent({
			seq: 5,
			time: 2000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "executor",
				reason: "review",
				plan: "## Steps\n1. Inspect code\n2. Write fix",
				notes: null,
				reviewRound: 1,
				selection: { provider: "zai", model: "glm-5.4" },
			},
		})
		const executorCard = closed.updatedCards.find((c): c is Extract<typeof c, { kind: "phase" }> => c.kind === "phase")!
		let inspectCalls = 0
		const setup = await testRender(
			() =>
				createComponent(
					() => {
						const renderer = useRenderer()
						return (
							<OrchestratorPhaseCard
								entry={executorCard}
								syntaxStyle={SyntaxStyle.fromStyles(
									{ default: { fg: RGBA.fromHex("#e6e6e6") } },
									renderer.nativeScene,
								)}
								onInspect={() => {
									inspectCalls += 1
								}}
							/>
						)
					},
					{},
				),
			{ width: 92, height: 26 },
		)
		let frame = ""
		for (let i = 0; i < 25; i++) {
			await setup.renderOnce()
			frame = setup.captureCharFrame()
			if (frame.includes("Implemented the fix cleanly.")) break
			await Bun.sleep(20)
		}
		expect(frame).toContain("╭")
		expect(frame).toContain("╮")
		expect(frame).toContain("╰")
		expect(frame).toContain("╯")
		expect(frame).toContain("Executor")
		expect(frame).toContain("░")
		expect(frame).toContain("0/2 · 0%")
		expect(frame).toContain("1. Inspect code")
		expect(frame).toContain("Deploy now? → Yes")
		expect(frame).toContain("Implemented the fix cleanly.")
		expect(frame).toContain("Details ▸")
		expect(frame).not.toContain("Alt+O")
		expect(inspectCalls).toBe(0)
		const lines = frame.split("\n")
		const btnY = lines.findIndex((line) => line.includes("Details ▸"))
		expect(btnY).toBeGreaterThan(-1)
		const btnX = lines[btnY]!.indexOf("Details ▸") + 1
		await setup.mockMouse.click(btnX, btnY)
		expect(inspectCalls).toBe(1)
		setup.renderer.destroy()

		// Collapsed state renders compact header summary and hides body content
		const collapsedSetup = await testRender(
			() => <OrchestratorPhaseCard entry={executorCard} initialCollapsed={true} />,
			{ width: 92, height: 6 },
		)
		await collapsedSetup.renderOnce()
		const collapsedFrame = collapsedSetup.captureCharFrame()
		expect(collapsedFrame).toContain("╭")
		expect(collapsedFrame).toContain("╯")
		expect(collapsedFrame).toContain("Executor")
		expect(collapsedFrame).toContain("1 tools · 0 steps")
		expect(collapsedFrame).not.toContain("1. Inspect code")
		collapsedSetup.renderer.destroy()

		// Pure palette & progress helpers maintain WCAG >= 4.5 contrast across dark and light accents
		for (const accent of ["#7aa2f7", "#9ece6a", "#e0af68", "#f7768e", "#2b5b84", "#d7e8ff"]) {
			const pal = resolveCardPalette(accent)
			expect(contrastRatio(parseColor(pal.pillFg), parseColor(pal.pillBg))).toBeGreaterThanOrEqual(4.5)
		}
		expect(formatTodoProgressBar(3, 4, 8)).toEqual({ filled: "▓▓▓▓▓▓", empty: "░░", label: "3/4 · 75%" })
		expect(formatTopToolsSummary({ bash: 2, read: 5, grep: 1, write: 1 })).toBe("read×5 · bash×2 · grep×1")
		expect(formatOrchestratorDuration(999)).toBe("999ms")
		expect(formatOrchestratorDuration(1000)).toBe("1.0s")
		expect(formatOrchestratorDuration(59_949)).toBe("59.9s")
		expect(formatOrchestratorDuration(59_950)).toBe("1m00s")
		expect(formatOrchestratorDuration(119_499)).toBe("1m59s")
		expect(formatOrchestratorDuration(119_500)).toBe("2m00s")
	})

	test("orchestrator live thinking streams and collapses on content delta without creating assistant row", async () => {
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let turnCb!: Parameters<SessionSeam["turn"]>[1]
		const seam = {
			currentSessionId: () => "sess-1",
			storedTranscript: async () => [],
			turn: async (_text: string, cb: Parameters<SessionSeam["turn"]>[1]) => {
				turnCb = cb
				await gate
			},
			onSessionEvent: () => () => {},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(seam, () => "sess-1", { thinkFadeMs: 5000, toolFadeMs: 5000 })
			return d
		})
		rowsHandle.apply({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 1,
				time: 100,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "planner",
					prev: null,
					reason: "new-turn",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "anthropic", model: "claude-opus" },
				},
			},
		})

		const pending = rowsHandle.send("analyze")
		await Promise.resolve()
		turnCb.onThinkingDelta("checking files")
		const liveThink = rowsHandle.rows.find((r) => r.kind === "reasoning")
		expect(liveThink).toMatchObject({
			kind: "reasoning",
			text: "checking files",
			streaming: true,
			final: false,
		})
		expect(liveThink?.kind === "reasoning" ? liveThink.startedAt : undefined).toBeDefined()

		turnCb.onContentDelta("draft plan")
		const collapsedThink = rowsHandle.rows.find((r) => r.kind === "reasoning")
		expect(collapsedThink).toMatchObject({
			kind: "reasoning",
			text: "checking files",
			streaming: false,
		})
		expect(collapsedThink?.kind === "reasoning" ? collapsedThink.elapsedSec : undefined).toBeDefined()
		expect(rowsHandle.rows.some((r) => r.kind === "assistant")).toBe(false)
		expect(rowsHandle.orchestratorState().openCard?.streamPreview).toBe("draft plan")

		release()
		await pending
		dispose()
	})

	test("orchestrator live tool start and settle populate tool:live row and forward onToolRun", async () => {
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let turnCb!: Parameters<SessionSeam["turn"]>[1]
		const forwardedRuns: string[] = []
		const seam = {
			currentSessionId: () => "sess-1",
			storedTranscript: async () => [],
			turn: async (_text: string, cb: Parameters<SessionSeam["turn"]>[1]) => {
				turnCb = cb
				await gate
			},
			onSessionEvent: () => () => {},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(seam, () => "sess-1", {
				thinkFadeMs: 5000,
				toolFadeMs: 5000,
				onToolRun: (run) => forwardedRuns.push(`${run.callId ?? run.name}:${run.ok}`),
			})
			return d
		})
		rowsHandle.apply({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 1,
				time: 100,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "executor",
					prev: null,
					reason: "new-turn",
					plan: "## Steps\n1. Run",
					notes: null,
					reviewRound: 0,
					selection: { provider: "openai", model: "gpt-5" },
				},
			},
		})

		const pending = rowsHandle.send("run command")
		await Promise.resolve()
		turnCb.onToolStart?.({ callId: "call-1", name: "bash", args: "{\"command\":\"pwd\"}" })
		expect(rowsHandle.rows.find((r) => r.key === "tool:live:call-1")).toMatchObject({
			kind: "tool",
			name: "bash",
			args: "{\"command\":\"pwd\"}",
			status: "running",
			faded: false,
		})

		turnCb.onToolRun?.({
			callId: "call-1",
			name: "bash",
			argsPretty: "",
			output: "/workspace",
			ok: true,
		})
		const settledTool = rowsHandle.rows.find((r) => r.key === "tool:live:call-1")
		expect(settledTool).toMatchObject({
			kind: "tool",
			name: "bash",
			args: "{\"command\":\"pwd\"}",
			status: "done",
			output: "/workspace",
		})
		expect(settledTool?.kind === "tool" ? settledTool.elapsedSec : undefined).toBeDefined()
		expect(forwardedRuns).toEqual(["call-1:true"])

		release()
		await pending
		dispose()
	})

	test("opening a phase card mid-turn preserves active live reasoning row", async () => {
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let turnCb!: Parameters<SessionSeam["turn"]>[1]
		const seam = {
			currentSessionId: () => "sess-1",
			storedTranscript: async () => [],
			turn: async (_text: string, cb: Parameters<SessionSeam["turn"]>[1]) => {
				turnCb = cb
				await gate
			},
			onSessionEvent: () => () => {},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(seam, () => "sess-1", { thinkFadeMs: 5000, toolFadeMs: 5000 })
			return d
		})
		rowsHandle.apply({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 1,
				time: 100,
				eventType: ORCHESTRATOR_ROLE_RECORD,
				data: {
					role: "planner",
					prev: null,
					reason: "activate",
					plan: null,
					notes: null,
					reviewRound: 0,
					selection: { provider: "anthropic", model: "claude-opus" },
				},
			},
		})

		const pending = rowsHandle.send("start")
		await Promise.resolve()
		turnCb.onThinkingDelta("thinking before lazy phase open")
		expect(rowsHandle.rows.some((r) => r.kind === "reasoning")).toBe(true)

		// Opening a lazy phase card via tool/call during the active turn must preserve reasoning
		rowsHandle.apply({
			type: "orchestrator.event",
			details: {
				sessionID: "sess-1",
				seq: 2,
				time: 150,
				eventType: "tool/call",
				data: { callId: "tc-1", name: "read", arguments: "{\"filePath\":\"a.ts\"}" },
			},
		})
		expect(rowsHandle.rows.some((r) => r.kind === "orchestrator-phase")).toBe(true)
		expect(rowsHandle.rows.find((r) => r.kind === "reasoning")).toMatchObject({
			kind: "reasoning",
			text: "thinking before lazy phase open",
			streaming: true,
		})

		release()
		await pending
		dispose()
	})

	test("WidgetsDock paints live Think and Tool (including todo_write tool call) for Planner and Executor while hiding Todos content", async () => {
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let turnCb!: Parameters<SessionSeam["turn"]>[1]
		const seam = {
			currentSessionId: () => "sess-1",
			storedTranscript: async () => [],
			turn: async (_text: string, cb: Parameters<SessionSeam["turn"]>[1]) => {
				turnCb = cb
				await gate
			},
			onSessionEvent: () => () => {},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const setup = await testRender(
			() => {
				rowsHandle = createSeamRows(seam, () => "sess-1", { thinkFadeMs: 0, toolFadeMs: 5000 })
				return createComponent(WidgetsDock, {
					get rows() {
						return rowsHandle.rows
					},
					turnActive: () => true,
					orchestratorActive: () => rowsHandle.orchestratorState().role !== null,
				})
			},
			{ width: 90, height: 14 },
		)
		try {
			// --- Planner phase ---
			rowsHandle.apply({
				type: "orchestrator.event",
				details: {
					sessionID: "sess-1",
					seq: 1,
					time: 100,
					eventType: ORCHESTRATOR_ROLE_RECORD,
					data: {
						role: "planner",
						prev: null,
						reason: "new-turn",
						plan: null,
						notes: null,
						reviewRound: 0,
						selection: { provider: "anthropic", model: "claude-opus" },
					},
				},
			})

			const pending = rowsHandle.send("verify active widgets")
			await Promise.resolve()

			turnCb.onThinkingDelta("planner inspecting codebase")
			let plannerThinkFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				plannerThinkFrame = setup.captureCharFrame()
				if (plannerThinkFrame.includes("planner inspecting codebase")) break
				await Bun.sleep(20)
			}
			expect(plannerThinkFrame).toContain("thinking")
			expect(plannerThinkFrame).toContain("planner inspecting codebase")

			turnCb.onToolStart?.({
				callId: "call-read",
				name: "read",
				args: "{\"filePath\":\"src/app.ts\"}",
			})
			let plannerRunningToolFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				plannerRunningToolFrame = setup.captureCharFrame()
				if (plannerRunningToolFrame.includes("read") && plannerRunningToolFrame.includes("src/app.ts")) break
				await Bun.sleep(20)
			}
			expect(plannerRunningToolFrame).toContain("⚙")
			expect(plannerRunningToolFrame).toContain("read")

			turnCb.onToolRun?.({
				callId: "call-read",
				name: "read",
				argsPretty: "",
				output: "ok",
				ok: true,
			})
			let plannerSettledToolFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				plannerSettledToolFrame = setup.captureCharFrame()
				if (plannerSettledToolFrame.includes("✔") && plannerSettledToolFrame.includes("read")) break
				await Bun.sleep(20)
			}
			expect(plannerSettledToolFrame).toContain("✔")
			expect(plannerSettledToolFrame).toContain("read")

			// --- Handoff to Executor phase ---
			rowsHandle.apply({
				type: "orchestrator.event",
				details: {
					sessionID: "sess-1",
					seq: 2,
					time: 200,
					eventType: ORCHESTRATOR_ROLE_RECORD,
					data: {
						role: "executor",
						prev: "planner",
						reason: "handoff",
						plan: "## Steps\n1. Ship fix",
						notes: null,
						reviewRound: 0,
						selection: { provider: "openai", model: "gpt-5" },
					},
				},
			})

			turnCb.onThinkingDelta("executor planning command")
			let execThinkFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				execThinkFrame = setup.captureCharFrame()
				if (execThinkFrame.includes("executor planning command")) break
				await Bun.sleep(20)
			}
			expect(execThinkFrame).toContain("thinking")
			expect(execThinkFrame).toContain("executor planning command")

			// todo_write renders as a normal tool call line (✔ todo_write),
			// while Todos tree content ("Ship fix" / "Todos") stays suppressed.
			turnCb.onToolStart?.({
				callId: "call-todo",
				name: "todo_write",
				args: "{\"todos\":[{\"content\":\"Ship fix\",\"status\":\"in_progress\"}]}",
			})
			turnCb.onToolRun?.({
				callId: "call-todo",
				name: "todo_write",
				argsPretty: "",
				output: "updated",
				ok: true,
			})
			let execTodoToolFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				execTodoToolFrame = setup.captureCharFrame()
				if (execTodoToolFrame.includes("todo_write") && execTodoToolFrame.includes("updated")) break
				await Bun.sleep(20)
			}
			expect(execTodoToolFrame).toContain("✔")
			expect(execTodoToolFrame).toContain("todo_write")
			expect(execTodoToolFrame).not.toContain("Ship fix")
			expect(execTodoToolFrame).not.toContain("Todos")

			turnCb.onToolStart?.({
				callId: "call-bash",
				name: "bash",
				args: "{\"command\":\"echo hello\"}",
			})
			let execRunningFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				execRunningFrame = setup.captureCharFrame()
				if (execRunningFrame.includes("bash") && execRunningFrame.includes("echo hello")) break
				await Bun.sleep(20)
			}
			expect(execRunningFrame).toContain("⚙")
			expect(execRunningFrame).toContain("bash")
			expect(execRunningFrame).toContain("echo hello")
			expect(execRunningFrame).not.toContain("Ship fix")
			expect(execRunningFrame).not.toContain("Todos")

			turnCb.onToolRun?.({
				callId: "call-bash",
				name: "bash",
				argsPretty: "",
				output: "hello",
				ok: true,
			})
			let execSettledFrame = ""
			for (let i = 0; i < 20; i++) {
				await setup.renderOnce()
				execSettledFrame = setup.captureCharFrame()
				if (execSettledFrame.includes("✔") && execSettledFrame.includes("bash")) break
				await Bun.sleep(20)
			}
			expect(execSettledFrame).toContain("✔")
			expect(execSettledFrame).toContain("bash")
			expect(execSettledFrame).not.toContain("Ship fix")
			expect(execSettledFrame).not.toContain("Todos")

			release()
			await pending
		} finally {
			setup.renderer.destroy()
		}
	})

	test("message.part.updated during active Planner/Executor accepts tool and reasoning while muting assistant text", () => {
		const seam = {
			currentSessionId: () => "sess-1",
			storedTranscript: async () => [],
			turn: async () => {},
			onSessionEvent: () => () => {},
		} as unknown as SessionSeam

		let rowsHandle!: ReturnType<typeof createSeamRows>
		const dispose = createRoot((d) => {
			rowsHandle = createSeamRows(seam, () => "sess-1")
			return d
		})
		for (const role of ["planner", "executor"] as const) {
			rowsHandle.apply({
				type: "orchestrator.event",
				details: {
					sessionID: "sess-1",
					seq: role === "planner" ? 1 : 2,
					time: 100,
					eventType: ORCHESTRATOR_ROLE_RECORD,
					data: {
						role,
						prev: null,
						reason: role === "planner" ? "new-turn" : "handoff",
						plan: null,
						notes: null,
						reviewRound: 0,
						selection: { provider: "openai", model: "gpt-5" },
					},
				},
			})
			rowsHandle.apply({
				type: "message.part.updated",
				details: {
					sessionID: "sess-1",
					messageID: `msg-${role}`,
					part: { type: "tool", id: `t-${role}`, name: "read", input: "{\"filePath\":\"a.ts\"}", status: "done", output: "ok" },
				},
			})
			rowsHandle.apply({
				type: "message.part.updated",
				details: {
					sessionID: "sess-1",
					messageID: `msg-${role}`,
					part: { type: "reasoning", id: `r-${role}`, text: `${role} reasoning` },
				},
			})
			rowsHandle.apply({
				type: "message.part.updated",
				details: {
					sessionID: "sess-1",
					messageID: `msg-${role}`,
					part: { type: "text", id: `a-${role}`, text: `${role} assistant text` },
				},
			})
			expect(rowsHandle.rows.some((r) => r.key === `tool:msg-${role}:t-${role}`)).toBe(true)
			expect(rowsHandle.rows.some((r) => r.key === `reasoning:msg-${role}:r-${role}`)).toBe(true)
			expect(rowsHandle.rows.some((r) => r.kind === "assistant")).toBe(false)
		}
		dispose()
	})

	test("OrchestratorPhaseCard shows live planner todos, collapses closed planner todos, and renders R0 plan / R1 notes handoff", async () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 1000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "user",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "anthropic", model: "opus" },
			},
		})
		fold.applyEvent({
			seq: 2,
			time: 1100,
			type: "todo/write",
			surfaceOp: "append",
			data: {
				todos: [
					{ content: "Read state.ts", status: "completed" },
					{ content: "Draft plan", status: "in_progress" },
				],
			},
		})
		const livePlanner = fold.getState().openCard!
		expect(livePlanner.todos).toHaveLength(2)
		expect(fold.getState().sessionTodos).toEqual([])

		const liveSetup = await testRender(
			() => <OrchestratorPhaseCard entry={livePlanner} />,
			{ width: 92, height: 14 },
		)
		await liveSetup.renderOnce()
		const liveFrame = liveSetup.captureCharFrame()
		expect(liveFrame).toContain("Planning checklist (Todo)")
		expect(liveFrame).toContain("Read state.ts")
		expect(liveFrame).toContain("Draft plan")
		liveSetup.renderer.destroy()

		// Handoff R0: seals planner card with closedCard.todos without overwriting executor plan todos
		const handoffR0 = fold.applyEvent({
			seq: 3,
			time: 2000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "# Ship feature\n\n## Steps\n1. Edit file\n2. Run test",
				notes: null,
				reviewRound: 0,
				selection: { provider: "zai", model: "glm-5.3" },
				closedCard: {
					openSeq: 1,
					role: "planner",
					startedAt: 1000,
					latestTool: null,
					asks: [],
					todos: [
						{ no: 1, text: "Read state.ts", status: "completed" },
						{ no: 2, text: "Draft plan", status: "completed" },
					],
					replies: [],
				},
			},
		})
		expect(fold.getState().sessionTodos.map((t) => t.text)).toEqual(["Edit file", "Run test"])
		expect(fold.getState().openCard!.todos.map((t) => t.text)).toEqual(["Edit file", "Run test"])

		const closedR0 = handoffR0.updatedCards.find((c): c is Extract<typeof c, { kind: "phase" }> => c.kind === "phase")!
		const r0Setup = await testRender(
			() => <OrchestratorPhaseCard entry={closedR0} />,
			{ width: 92, height: 22 },
		)
		await r0Setup.renderOnce()
		const r0Frame = r0Setup.captureCharFrame()
		expect(r0Frame).toContain("2/2")
		expect(r0Frame).toContain("Read state.ts")
		expect(r0Frame).toContain("Draft plan")
		expect(r0Frame).toContain("Handoff · Plan")
		expect(r0Frame).toContain("1. Edit file")
		r0Setup.renderer.destroy()

		// Review R1 send-back: notes expanded, full plan collapsed
		fold.applyEvent({
			seq: 4,
			time: 3000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: "executor",
				reason: "review",
				plan: "# Ship feature\n\n## Steps\n1. Edit file\n2. Run test",
				notes: null,
				reviewRound: 0,
				selection: { provider: "anthropic", model: "opus" },
			},
		})
		const handoffR1 = fold.applyEvent({
			seq: 5,
			time: 4000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "# Ship feature\n\n## Steps\n1. Edit file\n2. Run test",
				notes: "Add missing edge-case assertion.",
				reviewRound: 1,
				selection: { provider: "zai", model: "glm-5.3" },
			},
		})
		const closedR1 = handoffR1.updatedCards.find((c): c is Extract<typeof c, { kind: "phase" }> => c.kind === "phase")!
		const r1Setup = await testRender(
			() => <OrchestratorPhaseCard entry={closedR1} />,
			{ width: 92, height: 16 },
		)
		await r1Setup.renderOnce()
		const r1Frame = r1Setup.captureCharFrame()
		expect(r1Frame).toContain("Review send-back notes")
		expect(r1Frame).toContain("Add missing edge-case assertion.")
		expect(r1Frame).toContain("Full plan")
		expect(r1Frame).not.toContain("1. Edit file")
		r1Setup.renderer.destroy()
	})

	test("renders embedded Timeline task tree in Planner & Executor cards, Dock, and Inspector", async () => {
		const fold = new OrchestratorStateFold()
		fold.applyEvent({
			seq: 1,
			time: 1000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "planner",
				prev: null,
				reason: "user",
				plan: null,
				notes: null,
				reviewRound: 0,
				selection: { provider: "anthropic", model: "opus", reasoningEffort: "max" },
			},
		})
		const tlUpdate = fold.applyEvent({
			seq: 2,
			time: 1500,
			type: "plugin:timeline/tree",
			data: {
				tree: {
					id: "tree-ui",
					title: "Migrate Todo to Timeline",
					tasks: [
						{ id: "g1", parent: null, title: "Core", status: "active", done: [0, 1], timeShare: 1, priority: "P0" },
						{ id: "t1", parent: "g1", title: "Update fold", status: "done", done: [1, 1], timeShare: 1, priority: "P0" },
						{ id: "t2", parent: "g1", title: "Render cards", status: "active", done: [1, 2], timeShare: 1, priority: "P0", note: "Wiring ANSI bar" },
					],
				},
			},
		})
		const plannerEntry = tlUpdate.updatedCards.find((c): c is Extract<typeof c, { kind: "phase" }> => c.kind === "phase")!
		expect(plannerEntry.timeline?.title).toBe("Migrate Todo to Timeline")

		const plannerSetup = await testRender(
			() => <OrchestratorPhaseCard entry={plannerEntry} />,
			{ width: 96, height: 18 },
		)
		await plannerSetup.renderOnce()
		const plannerFrame = plannerSetup.captureCharFrame()
		expect(plannerFrame).toContain("🌳 Migrate Todo to Timeline")
		expect(plannerFrame).toContain("75% (1/2)")
		expect(plannerFrame).toContain("[t1]")
		expect(plannerFrame).toContain("[t2]")
		expect(plannerFrame).toContain("[P0]")
		expect(plannerFrame).toContain("Wiring ANSI bar")
		plannerSetup.renderer.destroy()

		const handoff = fold.applyEvent({
			seq: 3,
			time: 2000,
			type: ORCHESTRATOR_ROLE_RECORD,
			data: {
				role: "executor",
				prev: "planner",
				reason: "handoff",
				plan: "# Plan\n## Steps\n1. Legacy todo step",
				notes: null,
				reviewRound: 1,
				selection: { provider: "zai", model: "glm-5.3", reasoningEffort: "high" },
			},
		})
		const execEntry = handoff.openedCard!
		const execSetup = await testRender(
			() => <OrchestratorPhaseCard entry={execEntry} />,
			{ width: 96, height: 18 },
		)
		await execSetup.renderOnce()
		const execFrame = execSetup.captureCharFrame()
		expect(execFrame).toContain("🌳 Migrate Todo to Timeline")
		expect(execFrame).toContain("75% (1/2)")
		expect(execFrame).toContain("[t2]")
		expect(execFrame).not.toContain("Legacy todo step")
		execSetup.renderer.destroy()

		const dockPlain = formatOrchestratorDockPlain(buildOrchestratorDockLayout(fold.getState(), { innerWidth: 120, isRunning: true }))
		expect(dockPlain).toContain("Timeline 75% (1/2)")

		const inspectorLines = buildInspectorTabLines("plan", fold.getState())
		const inspectorText = inspectorLines.join("\n")
		expect(inspectorText).toContain("Migrate Todo to Timeline")
		expect(inspectorText).toContain("[t1]")
		expect(inspectorText).toContain("[t2]")
		expect(inspectorText).toContain("[P0]")
	})
})
