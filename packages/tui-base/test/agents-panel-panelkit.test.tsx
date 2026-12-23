/**
 * /agents on the panel-kit modal stack: the real layer chain, not a stand-in.
 *
 * Mounted through @opentui/solid testRender with the production host wiring
 * (Keymap.Provider → PanelKitProvider + PanelStack, the same shape
 * PanelKitHost mounts in examples/v2-entry.tsx), so keys travel the real path:
 * the kit's modal table for Escape, the focused List for arrows/Enter/paging,
 * and the consumer's own Keymap layer for the m/t/d/v/l hotkeys.
 *
 * Covers: the 8-level table → fields → picker/effort/deep/viewer and
 * table → limits → limitEdit chains with Esc popping exactly one layer per
 * press, table column rendering (including the label first-column fallback),
 * the List.pageSize window boundaries, `/agents <name>` preselect and the
 * close summary carrying the changed-name list.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { createComponent, onMount } from "solid-js"
import {
	FALLBACK_THEME,
	PanelKitProvider,
	PanelStack,
	STATIC_MOTION,
	createHostKeyAdapter,
	usePanels,
	type PanelStackApi,
} from "@aiwayds/dsh-opentui-kit"
import { Keymap } from "../src/context/keymap"
import { createTuiPanelKeymapHost } from "../src/context/panel-kit-host"
import { AgentsPanel, agentsPanelOpen, openAgentsPanel } from "../src/routes/session/agents-panel"
import type {
	SeamAgentRow,
	SeamSettingsDocument,
	SeamSettingsMutateResult,
	SeamSettingsOp,
	SessionSeam,
} from "../src/seams/session"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"

// The facet copy resolves through `t()` (T6 panel facet migration): boot the
// bundled registry so the en-literal assertions stay hermetic in isolation.
beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})

const keymapConfig = {
	keybinds: { get: () => [] },
} as unknown as Parameters<typeof Keymap.Provider>[0]["config"]

interface FakeAgent extends SeamAgentRow {}

function corpus(count: number): FakeAgent[] {
	return Array.from({ length: count }, (_, index) => ({
		name: `agent${String(index).padStart(2, "0")}`,
		displayName: `Agent ${String(index).padStart(2, "0")}`,
		model: index === 0 ? "bigmodel/glm-5.3" : "other/model",
		thinking: "high",
		deep: index,
		description: `does task ${index}`,
		maxRounds: index === 0 ? 12 : undefined,
		background: index === 0,
		file: `/tmp/agent${index}.md`,
	}))
}

interface FakeSeam {
	seam: SessionSeam
	writes: { name: string; field: string; value: string | null }[]
	settingsMutates: { ns: string; ops: SeamSettingsOp[]; revision?: number }[]
	registryState: {
		revision: number
		disabledAgents: string[]
		agyEnabled: boolean
		agyModel: string
		agyThinking: string
		agyBackground: boolean
		agentSwitches: Record<string, { model?: string; thinking?: string }>
	}
}

interface FakeSeamOptions {
	/** Land the model write, then reject the effort write (P2-3). */
	failThinking?: boolean
	/** Enable mock `seam.settings` backing `dsh-subagent-registry`. */
	withSettings?: boolean
	settingsSource?: "host" | "local-file"
	settingsWritable?: boolean
	omitRegistryNs?: boolean
	initialRegistry?: Partial<FakeSeam["registryState"]>
	/** Simulate one SETTINGS_CONFLICT before succeeding, injecting a concurrent change. */
	conflictOnce?: (state: FakeSeam["registryState"]) => void
	/** Simulate a non-conflict host mutate refusal (e.g. home patch override). */
	mutateError?: string
}

function fakeSeam(rows: FakeAgent[], options: FakeSeamOptions = {}): FakeSeam {
	const writes: { name: string; field: string; value: string | null }[] = []
	const settingsMutates: { ns: string; ops: SeamSettingsOp[]; revision?: number }[] = []
	const registryState: FakeSeam["registryState"] = {
		revision: options.initialRegistry?.revision ?? 1,
		disabledAgents: [...(options.initialRegistry?.disabledAgents ?? [])],
		agyEnabled: options.initialRegistry?.agyEnabled ?? false,
		agyModel: options.initialRegistry?.agyModel ?? "",
		agyThinking: options.initialRegistry?.agyThinking ?? "",
		agyBackground: options.initialRegistry?.agyBackground ?? true,
		agentSwitches: structuredClone(options.initialRegistry?.agentSwitches ?? {}),
	}
	let conflictArmed = options.conflictOnce !== undefined
	const corpus = rows.map((row) => ({ ...row }))
	const settings: SessionSeam["settings"] | undefined =
		options.withSettings === true
			? {
					describe: async (): Promise<SeamSettingsDocument> => ({
						writable: options.settingsWritable ?? true,
						hasDocument: true,
						source: options.settingsSource ?? "host",
						namespaces: options.omitRegistryNs === true
							? [{ ns: "subagent", revision: 1, value: { maxActiveSubagents: 8, maxDepth: 1 } }]
							: [
									{
										ns: "dsh-subagent-registry",
										revision: registryState.revision,
										value: {
											disabledAgents: [...registryState.disabledAgents],
											agyEnabled: registryState.agyEnabled,
											agyModel: registryState.agyModel,
											agyThinking: registryState.agyThinking,
											agyBackground: registryState.agyBackground,
											agentSwitches: structuredClone(registryState.agentSwitches),
										},
									},
								],
					}),
					mutate: async (ns: string, ops: SeamSettingsOp[], revision?: number): Promise<SeamSettingsMutateResult> => {
						settingsMutates.push({ ns, ops, revision })
						if (options.mutateError !== undefined) {
							return { ok: false, conflict: false, error: options.mutateError }
						}
						if (conflictArmed) {
							conflictArmed = false
							registryState.revision += 1
							options.conflictOnce?.(registryState)
							return { ok: false, conflict: true, error: "SETTINGS_CONFLICT" }
						}
						if (ns === "dsh-subagent-registry") {
							for (const op of ops) {
								if (op.op !== "set" || op.path.length !== 1) continue
								const key = op.path[0]
								if (key === "disabledAgents" && Array.isArray(op.value)) {
									registryState.disabledAgents = op.value.filter((v): v is string => typeof v === "string")
								} else if (key === "agyEnabled" && typeof op.value === "boolean") {
									registryState.agyEnabled = op.value
								} else if (key === "agyModel" && typeof op.value === "string") {
									registryState.agyModel = op.value
								} else if (key === "agyThinking" && typeof op.value === "string") {
									registryState.agyThinking = op.value
								} else if (key === "agyBackground" && typeof op.value === "boolean") {
									registryState.agyBackground = op.value
								} else if (key === "agentSwitches" && op.value !== null && typeof op.value === "object" && !Array.isArray(op.value)) {
									registryState.agentSwitches = structuredClone(
										op.value as Record<string, { model?: string; thinking?: string }>,
									)
								}
							}
							registryState.revision += 1
						}
						return { ok: true }
					},
				}
			: undefined

	const seam = {
		modelCatalog: async () => [
			{ providerID: "bigmodel", modelID: "glm-5.3" },
			{ providerID: "other", modelID: "model" },
		],
		...(settings === undefined ? {} : { settings }),
		agents: {
			list: () => corpus,
			dir: () => "/home/u/.dsh/agents",
			set: (name: string, field: string, value: string | null) => {
				writes.push({ name, field, value })
				if (options.failThinking === true && field === "thinking") {
					return { target: { kind: "frontmatter" }, error: "thinking write refused" }
				}
				// Mirror the real seam: writes are re-read by the panel.
				const row = corpus.find((entry) => entry.name === name)
				if (row !== undefined) {
					if (field === "deep") row.deep = Number(value)
					else if (field === "maxRounds") row.maxRounds = value === null ? undefined : Number(value)
					else if (field === "background") row.background = value === "true"
					else if (field === "model") row.model = value ?? undefined
					// thinking is composed with the model; the panel only re-reads
				}
				return { target: { kind: "frontmatter" } }
			},
			body: () => "You are the workhorse.\nSecond prompt line.",
			modelEfforts: async (providerID: string, modelID: string) =>
				providerID === "other"
					? []
					: [
							{ id: "low", name: "Low" },
							{ id: "high", name: "High" },
						],
			officialCaps: async () => ({ maxActiveSubagents: 8, maxDepth: 1 }),
		},
	} as unknown as SessionSeam
	return { seam, writes, settingsMutates, registryState }
}

function PanelsProbe(props: { onReady: (api: PanelStackApi) => void }) {
	onMount(() => props.onReady(usePanels()))
	return null
}

/**
 * Stand-in for the session transcript pager: a lower-priority global layer
 * that records the paging keys which fell through the panel layer.
 */
function PagerSpy(props: { onPage: (key: string) => void }) {
	Keymap.createLayer(() => ({
		mode: "global",
		priority: 0,
		commands: (["pageup", "pagedown", "home", "end"] as const).map((key) => ({
			bind: key,
			title: `spy ${key}`,
			group: "Spy",
			run: () => {
				props.onPage(key)
				return true
			},
		})),
	}))
	return null
}

function Harness(props: {
	seam: SessionSeam
	onClosed?: (summary?: string) => void
	onPanels?: (api: PanelStackApi) => void
	onPage?: (key: string) => void
}) {
	const keymap = Keymap.use()
	const keys = createHostKeyAdapter(createTuiPanelKeymapHost(keymap))
	return (
		<PanelKitProvider theme={FALLBACK_THEME} motion={STATIC_MOTION} keys={keys}>
			<PanelStack>
				{createComponent(AgentsPanel, {
					get seam() {
						return props.seam
					},
					onClosed: props.onClosed,
				})}
				{props.onPanels === undefined ? undefined : <PanelsProbe onReady={props.onPanels} />}
				{props.onPage === undefined ? undefined : <PagerSpy onPage={props.onPage} />}
			</PanelStack>
		</PanelKitProvider>
	)
}

async function mount(options: {
	rows: FakeAgent[]
	onClosed?: (summary?: string) => void
	onPanels?: (api: PanelStackApi) => void
	onPage?: (key: string) => void
	preselect?: string
	width?: number
	height?: number
	failThinking?: boolean
	withSettings?: boolean
	settingsSource?: "host" | "local-file"
	settingsWritable?: boolean
	omitRegistryNs?: boolean
	initialRegistry?: Partial<FakeSeam["registryState"]>
	conflictOnce?: (state: FakeSeam["registryState"]) => void
	mutateError?: string
}): Promise<{
	setup: Awaited<ReturnType<typeof testRender>>
	seam: SessionSeam
	writes: FakeSeam["writes"]
	settingsMutates: FakeSeam["settingsMutates"]
	registryState: FakeSeam["registryState"]
	frame: () => string
}> {
	const fake = fakeSeam(options.rows, {
		failThinking: options.failThinking,
		withSettings: options.withSettings,
		settingsSource: options.settingsSource,
		settingsWritable: options.settingsWritable,
		omitRegistryNs: options.omitRegistryNs,
		initialRegistry: options.initialRegistry,
		conflictOnce: options.conflictOnce,
		mutateError: options.mutateError,
	})
	const setup = await testRender(
		() => (
			<Keymap.Provider config={keymapConfig}>
				<Harness
					seam={fake.seam}
					onClosed={options.onClosed}
					onPanels={options.onPanels}
					onPage={options.onPage}
				/>
			</Keymap.Provider>
		),
		{ width: options.width ?? 120, height: options.height ?? 34 },
	)
	await settle(setup)
	openAgentsPanel(options.preselect)
	await settle(setup)
	return {
		setup,
		seam: fake.seam,
		writes: fake.writes,
		settingsMutates: fake.settingsMutates,
		registryState: fake.registryState,
		frame: () => setup.captureCharFrame(),
	}
}

/** Flush the effect that consumes the open bridge, layout, and the deferred
 * focus tick (1 ms from FocusRoot / editor refs). */
async function settle(setup: Awaited<ReturnType<typeof testRender>>, rounds = 4): Promise<void> {
	for (let index = 0; index < rounds; index += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5))
		await setup.renderOnce()
	}
}

/** Poll until `predicate` holds (the close summary lands on a 3 ms refocus
 * timer, so a fixed wait can lose a loaded-worker race). */
async function settleUntil(
	setup: Awaited<ReturnType<typeof testRender>>,
	predicate: () => boolean,
): Promise<void> {
	for (let index = 0; index < 100; index += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5))
		await setup.renderOnce()
		if (predicate()) return
	}
}

function text(frame: string): string {
	return frame.replace(/\s+/g, " ")
}

describe("/agents panel-kit modal (8 layers)", () => {
	test("table renders the column headers and the label first-column fallback", async () => {
		const { setup, frame } = await mount({ rows: corpus(3) })
		try {
			const flat = text(frame())
			expect(flat).toContain("NAME")
			expect(flat).toContain("MODEL")
			expect(flat).toContain("THINK")
			expect(flat).toContain("DEEP")
			expect(flat).toContain("LIMITS")
			// label fallback: the display name is not in cells.name
			expect(flat).toContain("Agent 00")
			expect(flat).toContain("bigmodel/glm-5.3")
			expect(flat).toContain("rounds 12 · background")
			// Column-gap regression (raw frame: text() collapses whitespace, so
			// spacing cannot be asserted there): DEEP and LIMITS must read as two
			// columns — header words ≥2 cells apart, deep value ≥2 cells from the
			// limits dash.
			const raw = frame()
			expect(raw).toMatch(/DEEP {2,}LIMITS/)
			expect(raw).toMatch(/\d {2,}—/)
			expect(agentsPanelOpen()).toBe(true)
		} finally {
			await setup.dispose()
		}
	})

	test("80-column body shrinks the table without gluing DEEP and LIMITS", async () => {
		const { setup, frame } = await mount({ rows: corpus(3), width: 80, height: 24 })
		try {
			const raw = frame()
			// The budget shrink takes cells from the widest column, so DEEP keeps
			// its width: header words and value/dash stay ≥2 cells apart, and the
			// trailing column survives intact (no clip, no overlap).
			expect(raw).toMatch(/DEEP {2,}LIMITS/)
			expect(raw).toMatch(/\d {2,}—/)
			expect(raw).toContain("LIMITS")
			expect(raw).toContain("MODEL")
		} finally {
			await setup.dispose()
		}
	})

	test("drill-down chain pushes one stacked layer per level; Esc pops one per press", async () => {
		const summaries: (string | undefined)[] = []
		const { setup, frame } = await mount({ rows: corpus(3), onClosed: (summary) => summaries.push(summary) })
		try {
			// table → fields (Enter on the focused List selects the active row)
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("FIELD")
			expect(text(frame())).toContain("✎ model")
			expect(text(frame())).toContain("bigmodel/glm-5.3")

			// fields → picker (letter hotkey on the consumer layer)
			setup.mockInput.pressKey("m")
			await settle(setup)
			expect(text(frame())).toContain("PROVIDER")
			expect(text(frame())).toContain("glm-5.3")

			// picker → effort (the fake ladder is non-empty)
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("EFFORT")
			expect(text(frame())).toContain("(provider default)")

			// effort → picker → fields, one Esc each
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("PROVIDER")
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("FIELD")

			// fields → deep editor; Esc back to fields
			setup.mockInput.pressKey("d")
			await settle(setup)
			expect(text(frame())).toContain("Max spawn depth")
			expect(text(frame())).toContain("0 = this agent never spawns subagents")
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("FIELD")

			// fields → viewer; Esc back to fields
			setup.mockInput.pressKey("v")
			await settle(setup)
			expect(text(frame())).toContain("You are the workhorse.")
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("FIELD")

			// fields → table: only the layer pops, the manager stays on screen
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("LIMITS")
			expect(text(frame())).toContain("NAME")
			expect(agentsPanelOpen()).toBe(true)

			// table → limits → limitEdit; Esc back twice, then close
			setup.mockInput.pressKey("l")
			await settle(setup)
			expect(text(frame())).toContain("maxRounds")
			expect(text(frame())).toContain("assistant messages before wrap-up")
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("Max rounds")
			expect(text(frame())).toContain("positive integer")
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("maxRounds")
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).toContain("LIMITS")

			setup.mockInput.pressEscape()
			await settleUntil(setup, () => summaries.length > 0)
			expect(agentsPanelOpen()).toBe(false)
			expect(summaries.at(-1)).toBe("Agents unchanged.")
		} finally {
			await setup.dispose()
		}
	})

	test("pageSize pages with PgUp/PgDn; the boundary never paints 13 rows", async () => {
		const { setup, frame } = await mount({ rows: corpus(14) })
		try {
			const first = text(frame())
			expect(first).toContain("1-12/14")
			expect(first).toContain("Agent 00")
			expect(first).not.toContain("Agent 12")

			setup.mockInput.pressKey("\u001b[6~") // PgDn
			await settle(setup)
			const second = text(frame())
			expect(second).toContain("13-14/14")
			expect(second).toContain("Agent 12")
			expect(second).toContain("Agent 13")
			expect(second).not.toContain("Agent 00")

			setup.mockInput.pressKey("\u001b[H") // Home → first page
			await settle(setup)
			expect(text(frame())).toContain("1-12/14")
		} finally {
			await setup.dispose()
		}
	})

	test("/agents <name> preselects the exact agent row", async () => {
		const { setup, frame } = await mount({ rows: corpus(5), preselect: "agent03" })
		try {
			// The active row is agent03, so the first Enter opens ITS fields.
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("Agent 03")
			expect(text(frame())).toContain("does task 3")
		} finally {
			await setup.dispose()
		}
	})

	test("empty corpus lands on limits and Esc closes the manager", async () => {
		const summaries: (string | undefined)[] = []
		const { setup, frame } = await mount({ rows: [], onClosed: (summary) => summaries.push(summary) })
		try {
			const flat = text(frame())
			expect(flat).toContain("Limits")
			expect(flat).toContain("no agents in /home/u/.dsh/agents yet")
			expect(flat).toContain("maxActiveSubagents")
			expect(flat).toContain("8 · official concurrent-children cap")
			expect(flat).not.toContain("maxRounds")
			setup.mockInput.pressEscape()
			await settleUntil(setup, () => summaries.length > 0)
			expect(agentsPanelOpen()).toBe(false)
			expect(summaries.at(-1)).toBe("Agents unchanged.")
		} finally {
			await setup.dispose()
		}
	})

	test("a deep write rides seam.set and the close summary reports the change", async () => {
		const summaries: (string | undefined)[] = []
		const { setup, writes, frame } = await mount({ rows: corpus(2), onClosed: (summary) => summaries.push(summary) })
		try {
			setup.mockInput.pressEnter() // fields
			await settle(setup)
			setup.mockInput.pressKey("d") // deep editor
			await settle(setup)
			expect(text(frame())).toContain("Max spawn depth")
			setup.mockInput.pressBackspace()
			setup.mockInput.pressKey("4")
			await settle(setup)
			setup.mockInput.pressEnter() // commit (consumer Keymap "return")
			await settle(setup)
			expect(writes).toEqual([{ name: "agent00", field: "deep", value: "4" }])
			expect(text(frame())).toContain("max depth 4 saved")

			setup.mockInput.pressEscape() // deep → fields (reports the saved depth)
			await settle(setup)
			expect(text(frame())).toContain("saved agent00 → max depth 4")

			setup.mockInput.pressEscape() // fields → table
			await settle(setup)
			setup.mockInput.pressEscape() // table → closed
			await settleUntil(setup, () => summaries.length > 0)
			expect(summaries.at(-1)).toBe("Agents updated: agent00")
		} finally {
			await setup.dispose()
		}
	})

	test("broken files are hidden but counted on the table and limits layers", async () => {
		const rows: FakeAgent[] = [
			...corpus(2),
			{ name: "broken0", displayName: "Broken Agent", deep: 0, file: "/tmp/broken0.md", broken: "invalid frontmatter" },
		]
		const { setup, frame } = await mount({ rows })
		try {
			const table = text(frame())
			expect(table).toContain("1 broken file(s) ignored")
			expect(table).not.toContain("Broken Agent")

			setup.mockInput.pressKey("l") // table → limits
			await settle(setup)
			const limits = text(frame())
			expect(limits).toContain("maxRounds")
			expect(limits).toContain("1 broken file(s) ignored")
		} finally {
			await setup.dispose()
		}
	})

	test("14 rows at pageSize 12: ↓ walks to the last row and keeps it visible", async () => {
		const { setup, frame } = await mount({ rows: corpus(14) })
		try {
			expect(text(frame())).toContain("1-12/14")
			for (let index = 0; index < 13; index += 1) {
				setup.mockInput.pressArrow("down")
				await settle(setup, 2)
			}
			const flat = text(frame())
			expect(flat).toContain("Agent 13")
			expect(flat).toContain("13-14/14")
		} finally {
			await setup.dispose()
		}
	})

	test("atomic model+thinking host switch failure keeps state and exit summary unchanged", async () => {
		const summaries: (string | undefined)[] = []
		const { setup, writes, registryState, frame } = await mount({
			rows: corpus(2),
			withSettings: true,
			mutateError: "host refused switch write",
			onClosed: (summary) => summaries.push(summary),
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("STATE"))
			setup.mockInput.pressEnter() // fields
			await settle(setup)
			setup.mockInput.pressKey("m") // picker
			await settle(setup)
			setup.mockInput.pressArrow("down") // other/model has no ladder → direct commit
			await settle(setup)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("host refused switch write"))

			expect(writes).toEqual([])
			expect(registryState.agentSwitches).toEqual({})
			const flat = text(frame())
			expect(flat).toContain("✘ host refused switch write")
			expect(flat).toContain("bigmodel/glm-5.3")
			expect(flat).toContain("FIELD")

			setup.mockInput.pressEscape() // fields → table
			await settle(setup)
			setup.mockInput.pressEscape() // table → closed
			await settleUntil(setup, () => summaries.length > 0)
			expect(summaries.at(-1)).toBe("Agents unchanged.")
		} finally {
			await setup.dispose()
		}
	})

	test("picking a model that has an effort ladder saves the picked model together with the effort", async () => {
		const { setup, writes, registryState, settingsMutates, frame } = await mount({
			rows: corpus(2),
			preselect: "agent01",
			withSettings: true,
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("STATE"))
			// agent01 runs other/model; the laddered route bigmodel/glm-5.3 is a DIFFERENT
			// model, so a regression that saves only the effort cannot pass this test.
			setup.mockInput.pressEnter() // fields (agent01: other/model)
			await settle(setup)
			setup.mockInput.pressKey("m") // picker (cursor starts on the current other/model row)
			await settle(setup)
			setup.mockInput.pressArrow("up") // bigmodel/glm-5.3 (has a low/high ladder)
			await settle(setup)
			setup.mockInput.pressEnter() // → effort layer
			await settle(setup)
			expect(text(frame())).toContain("EFFORT")
			setup.mockInput.pressArrow("up") // cursor starts on the current "high" → low
			await settle(setup)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("saved agent01 → bigmodel/glm-5.3 · think low (agent switch)"))

			// Written atomically to host dsh-subagent-registry.agentSwitches, never legacy seam.agents.set.
			expect(writes).toEqual([])
			expect(settingsMutates.at(-1)?.ns).toBe("dsh-subagent-registry")
			expect(registryState.agentSwitches).toEqual({
				agent01: { model: "bigmodel/glm-5.3", thinking: "low" },
			})
			expect(text(frame())).toContain("FIELD")
			expect(text(frame())).toContain("bigmodel/glm-5.3 [switch]")
			expect(text(frame())).toContain("low [switch]")
		} finally {
			await setup.dispose()
		}
	})

	test("a thinking-only edit after an abandoned model flow does not write a stale model", async () => {
		const { setup, writes, registryState, frame } = await mount({
			rows: corpus(2),
			withSettings: true,
			initialRegistry: { agentSwitches: { agent01: { model: "other/model" } } },
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("STATE"))
			setup.mockInput.pressEnter() // fields
			await settle(setup)
			setup.mockInput.pressKey("m")
			await settle(setup)
			setup.mockInput.pressEnter() // → effort layer (pendingModel set)
			await settle(setup)
			setup.mockInput.pressEscape() // effort → picker
			await settle(setup)
			setup.mockInput.pressEscape() // picker → fields
			await settle(setup)
			setup.mockInput.pressKey("t") // thinking-only picker
			await settle(setup)
			setup.mockInput.pressArrow("up")
			await settle(setup)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("(agent switch)"))
			expect(writes).toEqual([])
			expect(registryState.agentSwitches.agent00).toEqual({ thinking: "low" })
			// Sibling agentSwitches entry is preserved.
			expect(registryState.agentSwitches.agent01).toEqual({ model: "other/model" })
		} finally {
			await setup.dispose()
		}
	})

	test("a kit layer on top parks the letter hotkeys (no leak below the confirm)", async () => {
		let panels: PanelStackApi | undefined
		const { setup, frame } = await mount({ rows: corpus(2), onPanels: (api) => (panels = api) })
		try {
			setup.mockInput.pressEnter() // table → fields
			await settle(setup)
			expect(text(frame())).toContain("FIELD")

			void panels!.confirm({ title: "Confirm write", message: "Proceed with the write?" })
			await settle(setup)
			expect(text(frame())).toContain("Proceed with the write?")

			// Before the stack gate this pushed the model picker ABOVE the confirm.
			setup.mockInput.pressKey("m")
			await settle(setup)
			expect(text(frame())).toContain("Proceed with the write?")
			expect(text(frame())).not.toContain("PROVIDER")

			// Cancelling the confirm re-enables the hotkeys on the fields layer.
			setup.mockInput.pressEscape()
			await settle(setup)
			expect(text(frame())).not.toContain("Proceed with the write?")
			setup.mockInput.pressKey("m")
			await settle(setup)
			expect(text(frame())).toContain("PROVIDER")
		} finally {
			await setup.dispose()
		}
	})

	test("15 rows: PgDn/PgUp/Home/End page the table and move the cursor", async () => {
		const pages: string[] = []
		const { setup, frame } = await mount({ rows: corpus(15), onPage: (key) => pages.push(key) })
		try {
			expect(text(frame())).toContain("1-12/15")

			setup.mockInput.pressKey("\u001b[6~") // PgDn
			await settle(setup)
			expect(text(frame())).toContain("13-15/15")
			// The panel layer consumed it: the session pager never saw the key.
			expect(pages).toEqual([])
			// The cursor sits on the new page's first row: Enter opens Agent 12.
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("Agent 12")
			expect(text(frame())).toContain("FIELD")
			setup.mockInput.pressEscape()
			await settle(setup)

			setup.mockInput.pressKey("\u001b[5~") // PgUp
			await settle(setup)
			expect(text(frame())).toContain("1-12/15")

			setup.mockInput.pressKey("\u001b[F") // End → last row
			await settle(setup)
			expect(text(frame())).toContain("13-15/15")

			setup.mockInput.pressKey("\u001b[H") // Home → first row
			await settle(setup)
			expect(text(frame())).toContain("1-12/15")
			expect(pages).toEqual([])
		} finally {
			await setup.dispose()
		}
	})

	test("12 rows (one page): PgDn falls through to the session pager", async () => {
		const pages: string[] = []
		const { setup, frame } = await mount({ rows: corpus(12), onPage: (key) => pages.push(key) })
		try {
			expect(text(frame())).not.toContain("/12")
			setup.mockInput.pressKey("\u001b[6~") // PgDn
			await settle(setup)
			// Not consumed by the panel: the spy (session pager stand-in) gets it
			// and the table window is untouched.
			expect(pages).toEqual(["pagedown"])
			expect(text(frame())).toContain("Agent 00")
			expect(text(frame())).toContain("Agent 11")
		} finally {
			await setup.dispose()
		}
	})

	test("a confirm on top keeps the paging keys; paging resumes after it pops", async () => {
		let panels: PanelStackApi | undefined
		const { setup, frame } = await mount({ rows: corpus(15), onPanels: (api) => (panels = api) })
		try {
			setup.mockInput.pressKey("\u001b[6~") // PgDn → page 2
			await settle(setup)
			expect(text(frame())).toContain("13-15/15")

			void panels!.confirm({ title: "Confirm", message: "Hold the pager" })
			await settle(setup)
			expect(text(frame())).toContain("Hold the pager")

			setup.mockInput.pressKey("\u001b[5~") // PgUp while the confirm is on top
			await settle(setup)
			expect(text(frame())).toContain("Hold the pager")
			expect(text(frame())).toContain("13-15/15") // the panel did not page

			setup.mockInput.pressEscape() // cancel the confirm
			await settle(setup)
			expect(text(frame())).not.toContain("Hold the pager")
			setup.mockInput.pressKey("\u001b[5~") // PgUp now reaches the panel
			await settle(setup)
			expect(text(frame())).toContain("1-12/15")
		} finally {
			await setup.dispose()
		}
	})

	test("fields UI repaints model and enabled rows immediately in place after saving", async () => {
		const { setup, writes, registryState, frame } = await mount({
			rows: corpus(2),
			withSettings: true,
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("STATE"))
			// table → fields for agent00 (bigmodel/glm-5.3, enabled on)
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("bigmodel/glm-5.3")
			expect(text(frame())).toContain("● on")

			// m → picker → down to other/model (empty effort ladder) → Enter commits back to fields
			setup.mockInput.pressKey("m")
			await settle(setup)
			expect(text(frame())).toContain("model other")
			setup.mockInput.pressKey("\u001b[B")
			await settle(setup)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("other/model") && text(frame()).includes("saved"))

			const updatedFields = text(frame())
			expect(updatedFields).toContain("other/model [switch]")
			expect(updatedFields).not.toContain("bigmodel/glm-5.3")
			expect(writes).toEqual([])
			expect(registryState.agentSwitches.agent00).toEqual({ model: "other/model" })

			// Row 0 in fields is enabled: Enter twice must toggle ● on → ○ off → ● on in place
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("○ off"))
			expect(registryState.disabledAgents).toContain("agent00")

			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("● on"))
			expect(registryState.disabledAgents).not.toContain("agent00")
		} finally {
			await setup.dispose()
		}
	})

	test("host settings surfaces STATE column, built-in agy [ext], and Space/e toggle", async () => {
		const summaries: (string | undefined)[] = []
		const { setup, settingsMutates, registryState, frame } = await mount({
			rows: corpus(2),
			withSettings: true,
			initialRegistry: { disabledAgents: ["agent01"], agyEnabled: false },
			onClosed: (summary) => summaries.push(summary),
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))
			const initial = text(frame())
			expect(initial).toContain("STATE")
			expect(initial).toContain("● on")
			expect(initial).toContain("○ off")
			expect(initial).toContain("agy [ext]")
			expect(initial).toContain("external · background")

			// Toggle agent00 off with Space
			setup.mockInput.pressKey(" ")
			await settleUntil(setup, () => text(frame()).includes("Agent 00 disabled"))
			expect(registryState.disabledAgents).toContain("agent00")
			expect(registryState.disabledAgents).toContain("agent01")

			// Move to agy [ext] (row 2) and enable it with 'e'
			setup.mockInput.pressArrow("down")
			await settle(setup)
			setup.mockInput.pressArrow("down")
			await settle(setup)
			setup.mockInput.pressKey("e")
			await settleUntil(setup, () => text(frame()).includes("agy [ext] enabled"))
			expect(registryState.agyEnabled).toBe(true)
			expect(settingsMutates.at(-1)?.ops).toEqual([{ op: "set", path: ["agyEnabled"], value: true }])

			setup.mockInput.pressEscape()
			await settleUntil(setup, () => summaries.length > 0)
			expect(summaries.at(-1)).toBe("Agents updated: agent00, agy")
		} finally {
			await setup.dispose()
		}
	})

	test("external agy fields layer edits model, thinking, background, and refuses viewer", async () => {
		const { setup, registryState, frame } = await mount({
			rows: corpus(1),
			withSettings: true,
			preselect: "agy",
			initialRegistry: { agyEnabled: true, agyModel: "", agyThinking: "", agyBackground: true },
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))
			setup.mockInput.pressEnter() // fields for agy
			await settle(setup)
			const fields = text(frame())
			expect(fields).toContain("✎ enabled")
			expect(fields).toContain("✎ model")
			expect(fields).toContain("✎ thinking")
			expect(fields).toContain("✎ background")
			expect(fields).toContain("external ACP agent")

			// v refuses local prompt viewer
			setup.mockInput.pressKey("v")
			await settle(setup)
			expect(text(frame())).toContain("external agent has no local system-prompt file")

			// m opens agy model picker and persists agyModel
			setup.mockInput.pressKey("m")
			await settle(setup)
			expect(text(frame())).toContain("gemini-4-neon")
			setup.mockInput.pressArrow("down")
			await settle(setup)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("saved agy model → gemini-4-neon"))
			expect(registryState.agyModel).toBe("gemini-4-neon")

			// t opens thinking tiers and persists agyThinking
			setup.mockInput.pressKey("t")
			await settle(setup)
			setup.mockInput.pressArrow("down") // low
			await settle(setup)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("saved agy thinking → low"))
			expect(registryState.agyThinking).toBe("low")

			// d toggles agyBackground
			setup.mockInput.pressKey("d")
			await settleUntil(setup, () => text(frame()).includes("background off"))
			expect(registryState.agyBackground).toBe(false)
		} finally {
			await setup.dispose()
		}
	})

	test("conflict retry re-describes fresh disabledAgents, preserves concurrent changes, and succeeds", async () => {
		const { setup, settingsMutates, registryState, frame } = await mount({
			rows: corpus(2),
			withSettings: true,
			initialRegistry: { disabledAgents: [] },
			conflictOnce: (state) => {
				// Concurrent writer disabled agent01 while we were toggling agent00
				state.disabledAgents = ["agent01"]
			},
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))
			setup.mockInput.pressKey(" ")
			await settleUntil(setup, () => text(frame()).includes("Agent 00 enabled") === false && text(frame()).includes("Agent 00 disabled"))
			expect(settingsMutates).toHaveLength(2)
			expect(registryState.disabledAgents).toEqual(["agent01", "agent00"])
		} finally {
			await setup.dispose()
		}
	})

	test("zero local .md files with host registry lands on table showing agy [ext]", async () => {
		const { setup, frame } = await mount({
			rows: [],
			withSettings: true,
			initialRegistry: { agyEnabled: false },
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))
			const flat = text(frame())
			expect(flat).toContain("STATE")
			expect(flat).toContain("agy [ext]")
			expect(flat).toContain("○ off")
		} finally {
			await setup.dispose()
		}
	})

	test("local-file / read-only settings degrade honestly without mutating", async () => {
		const local = await mount({
			rows: corpus(1),
			withSettings: true,
			settingsSource: "local-file",
		})
		try {
			await settle(local.setup)
			const flat = text(local.frame())
			expect(flat).not.toContain("agy [ext]")
			local.setup.mockInput.pressKey(" ")
			await settle(local.setup)
			expect(text(local.frame())).toContain("registry settings unavailable")
			expect(local.settingsMutates).toHaveLength(0)
		} finally {
			await local.setup.dispose()
		}

		const ro = await mount({
			rows: corpus(1),
			withSettings: true,
			settingsWritable: false,
		})
		try {
			await settleUntil(ro.setup, () => text(ro.frame()).includes("agy [ext]"))
			ro.setup.mockInput.pressKey(" ")
			await settle(ro.setup)
			expect(text(ro.frame())).toContain("host settings are read-only")
			expect(ro.settingsMutates).toHaveLength(0)
		} finally {
			await ro.setup.dispose()
		}
	})

	test("user-owned agy.md shadows built-in agy (no duplicate row)", async () => {
		const { setup, frame } = await mount({
			rows: [
				...corpus(1),
				{ name: "agy", displayName: "User Agy", deep: 1, file: "/tmp/agy.md" },
			],
			withSettings: true,
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("User Agy"))
			const flat = text(frame())
			expect(flat).toContain("User Agy")
			expect(flat).not.toContain("agy [ext]")
		} finally {
			await setup.dispose()
		}
	})

	test("host mutate refusal (home patch overlay) surfaces error, keeps state, and closes unchanged", async () => {
		const summaries: (string | undefined)[] = []
		const refusal = 'Configuration for "dsh-subagent-registry" is overridden by a home patch or command-line overlay'
		const { setup, registryState, frame } = await mount({
			rows: corpus(1),
			withSettings: true,
			preselect: "agy",
			initialRegistry: { agyEnabled: true },
			mutateError: refusal,
			onClosed: (summary) => summaries.push(summary),
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))
			setup.mockInput.pressKey(" ")
			await settleUntil(setup, () => text(frame()).includes("overridden by a home patch"))
			const flat = text(frame())
			expect(flat).toContain(`✘ ${refusal}`)
			expect(flat).toContain("● on")
			expect(registryState.agyEnabled).toBe(true)

			setup.mockInput.pressEscape()
			await settleUntil(setup, () => summaries.length > 0)
			expect(summaries.at(-1)).toBe("Agents unchanged.")
		} finally {
			await setup.dispose()
		}
	})

	test("fields toggle, external agy limits layer, and reopen persistence round-trip", async () => {
		const summaries: (string | undefined)[] = []
		const { setup, registryState, frame } = await mount({
			rows: corpus(1),
			withSettings: true,
			preselect: "agy",
			initialRegistry: { agyEnabled: false, agyModel: "gemini-4-neon", agyThinking: "high", agyBackground: true },
			onClosed: (summary) => summaries.push(summary),
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))

			// Enter fields layer and toggle `enabled` with Enter on `✎ enabled`, then off with Space
			setup.mockInput.pressEnter()
			await settle(setup)
			expect(text(frame())).toContain("✎ enabled")
			setup.mockInput.pressEnter() // enables agy (cursor is on row 0 = enabled)
			await settleUntil(setup, () => text(frame()).includes("agy [ext] enabled"))
			expect(registryState.agyEnabled).toBe(true)

			setup.mockInput.pressKey(" ") // disables agy again via Space inside fields
			await settleUntil(setup, () => text(frame()).includes("agy [ext] disabled"))
			expect(registryState.agyEnabled).toBe(false)

			// Esc back to table, open limits layer (l) on agy [ext]
			setup.mockInput.pressEscape()
			await settle(setup)
			setup.mockInput.pressKey("l")
			await settle(setup)
			const limits = text(frame())
			expect(limits).toContain("target: agy [ext]")
			expect(limits).not.toContain("maxRounds")
			expect(limits).toContain("background")
			expect(limits).toContain("maxActiveSubagents")
			expect(limits).toContain("maxDepth")

			// Toggle background via Enter on the limits row (row 0 = background)
			setup.mockInput.pressEnter()
			await settleUntil(setup, () => text(frame()).includes("background off"))
			expect(registryState.agyBackground).toBe(false)

			// Close manager completely, then reopen to verify persisted state reloads
			setup.mockInput.pressEscape()
			await settle(setup)
			setup.mockInput.pressEscape()
			await settleUntil(setup, () => summaries.length > 0)
			expect(summaries.at(-1)).toBe("Agents updated: agy")

			openAgentsPanel()
			await settleUntil(setup, () => text(frame()).includes("agy [ext]"))
			const reopened = text(frame())
			expect(reopened).toContain("gemini-4-neon")
			expect(reopened).toContain("high")
			expect(reopened).toContain("○ off")
			expect(reopened).not.toContain("external · background")
		} finally {
			await setup.dispose()
		}
	})

	test("host agentSwitches override profile/frontmatter with source labels and conflict retry", async () => {
		const rows: FakeAgent[] = [
			{
				name: "workhorse",
				displayName: "Workhorse",
				model: "openai/gpt-5",
				modelSource: "profile",
				pin: "desktop",
				thinking: "medium",
				thinkingSource: "frontmatter",
				deep: 1,
				file: "/tmp/workhorse.md",
			},
			{
				name: "reviewer",
				displayName: "Reviewer",
				model: "anthropic/claude-sonnet-4",
				modelSource: "frontmatter",
				deep: 1,
				file: "/tmp/reviewer.md",
			},
		]
		const { setup, writes, registryState, settingsMutates, frame } = await mount({
			rows,
			withSettings: true,
			initialRegistry: {
				agentSwitches: {
					workhorse: { model: "bigmodel/glm-5.3" },
					reviewer: { model: "other/model" },
				},
			},
			conflictOnce: (state) => {
				// Concurrent writer changed reviewer while we update workhorse thinking.
				state.agentSwitches = {
					...state.agentSwitches,
					reviewer: { model: "openai/gpt-5.4", thinking: "high" },
				}
			},
		})
		try {
			await settleUntil(setup, () => text(frame()).includes("STATE"))
			const table = text(frame())
			expect(table).toContain("bigmodel/glm-5.3")
			expect(table).not.toContain("openai/gpt-5")

			setup.mockInput.pressEnter() // fields for workhorse
			await settle(setup)
			const fields = text(frame())
			expect(fields).toContain("bigmodel/glm-5.3 [switch]")
			expect(fields).toContain("medium [frontmatter]")

			// Clear thinking to provider default while model stays bigmodel/glm-5.3 in switch.
			setup.mockInput.pressKey("t")
			await settle(setup)
			setup.mockInput.pressEnter() // row 0 = (provider default) -> null
			await settleUntil(setup, () => text(frame()).includes("saved workhorse → think inherit (agent switch)"))

			expect(writes).toEqual([])
			expect(settingsMutates).toHaveLength(2)
			expect(registryState.agentSwitches).toEqual({
				workhorse: { model: "bigmodel/glm-5.3" },
				reviewer: { model: "openai/gpt-5.4", thinking: "high" },
			})
		} finally {
			await setup.dispose()
		}
	})

	test("local model/thinking edits refuse without falling back when registry settings are unavailable or read-only", async () => {
		const missing = await mount({ rows: corpus(1), withSettings: false })
		try {
			await settle(missing.setup)
			missing.setup.mockInput.pressEnter() // fields
			await settle(missing.setup)
			missing.setup.mockInput.pressKey("m")
			await settle(missing.setup)
			missing.setup.mockInput.pressArrow("down")
			await settle(missing.setup)
			missing.setup.mockInput.pressEnter()
			await settle(missing.setup)
			expect(text(missing.frame())).toContain("host subagent-registry settings unavailable")
			expect(missing.writes).toEqual([])
		} finally {
			await missing.setup.dispose()
		}

		const localFile = await mount({ rows: corpus(1), withSettings: true, settingsSource: "local-file" })
		try {
			await settle(localFile.setup)
			localFile.setup.mockInput.pressEnter()
			await settle(localFile.setup)
			localFile.setup.mockInput.pressKey("t")
			await settle(localFile.setup)
			localFile.setup.mockInput.pressEnter()
			await settle(localFile.setup)
			expect(text(localFile.frame())).toContain("host subagent-registry settings unavailable")
			expect(localFile.writes).toEqual([])
			expect(localFile.settingsMutates).toHaveLength(0)
		} finally {
			await localFile.setup.dispose()
		}

		const ro = await mount({ rows: corpus(1), withSettings: true, settingsWritable: false })
		try {
			await settleUntil(ro.setup, () => text(ro.frame()).includes("STATE"))
			ro.setup.mockInput.pressEnter()
			await settle(ro.setup)
			ro.setup.mockInput.pressKey("t")
			await settle(ro.setup)
			ro.setup.mockInput.pressEnter()
			await settle(ro.setup)
			expect(text(ro.frame())).toContain("host settings are read-only")
			expect(ro.writes).toEqual([])
			expect(ro.settingsMutates).toHaveLength(0)
		} finally {
			await ro.setup.dispose()
		}
	})
})
