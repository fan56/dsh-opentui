/**
 * Companion plugin commands on the REAL slash palette (testpar WP5-ft,
 * design.md §3.3 "TUI 可见面补 ft: hostCommands 合并后 slash palette 出现
 * 插件真命令项").
 *
 * NEW FILE ONLY — the shell-render-fixture consumer discipline binds its five
 * EXISTING `-ft` consumers (their assertions stay verbatim); this test does
 * not import or modify that fixture, nor ANY existing file. The mount below
 * is a LOCAL fixture mirroring the production v2-entry wiring shape line for
 * line (the precedent fixtures/composer-host-*-ft.run.ts established): the
 * REAL SessionComposer + createSlashHost + SlashPalette on the @opentui test
 * renderer, raw stdin bytes through the native input parser, and the v2-entry
 * host-command refresh discipline (palette open edge → refresh() + ONE pull;
 * pulled rows land in the hostRows signal whenever they settle, resetting the
 * selection mid-open). In-process works because the package bunfig [test]
 * preload pins solid-js to its CLIENT build.
 *
 * What is under test: the pinned companion plugins' REAL commands — published
 * by dsh-opentui-bridge over the cap-generic arm (`@deepseek-ai/dsh-commands#
 * commands/list` + `commands/execute`; the bridge registers both method ids
 * at index.js:4578-4593, unary wire kinds at :6870-6871, generic release
 * whitelist at :8844) — appear in the slash palette AFTER mergeHostCommands.
 * The seam's `hostCommands` face (src/seams/session.ts:1184) is the seam
 * boundary stubbed here: the stub serves the real wire rows through list()
 * and records execute() rounds (the cap-generic commands/execute backchannel).
 *
 * ---------------------------------------------------------------------------
 * Fixture data provenance (18-pinned-companion 口径):
 *   - command names + descriptions copied VERBATIM from
 *     .proof/testpar-01/companion-seams.md 「外面」清单, cross-checked against
 *     the installed pinned copies at
 *     ~/.dsh/profiles/opentui-monday/node_modules/@aiwayds/ (file:line cited
 *     per row below).
 *   - pinned-version 口径 (design §3.1): the harness pins floor = the
 *     declaredRange lower bound exactly (^0.21.0 → 0.21.0; npm versions are
 *     immutable ⇒ deterministic). The installed-copy versions cited are the
 *     seams-doc survey state; feishu/llm-proxy drift vs their floors.
 *   - Wire names arrive BARE (the dsh CommandDescriptor carries no slash;
 *     ground truth `name: 'dcp'` etc.) — the merge normalizes them to the
 *     palette's `/name` gesture form (the 027 bare-name contract pinned in
 *     host-command-merge.test.ts; re-asserted here on the live merged table).
 *
 * The 10 command-bearing plugins (12 rows):
 *    1. dsh-dcp 0.15.0         → dcp              (lib/command.js:156-157)
 *    2. dsh-llm-stats 0.10.5   → llm-stats        (lib/index.js:124-126)
 *    3. dsh-cron 0.7.1         → cron             (lib/index.js:291-296)
 *    4. dsh-vault 0.8.2        → vault            (lib/index.js:160-165)
 *    5. dsh-workflow 0.2.3     → workflow, wf     (lib/commands.js:298-300, 225-227)
 *    6. dsh-topics-memory 0.27.1 → topics         (lib/commands.js:36-41)
 *    7. dsh-feishu (installed 0.19.1, drifted vs floor 0.21.0) → feishu-onboard
 *       (lib/index.js:433-438). The seams doc also lists bare `/feishu`, but
 *       the installed copy registers only feishu-onboard, and the doc's own
 *       version-sensitive note forbids hard-pinning the 0.19.1 list into
 *       assertions under the 0.21.0 pin — so only feishu-onboard rides here.
 *    8. dsh-model-sync 0.16.3  → model-sync, opencode-status
 *       (lib/index.js:562-566, 716-720). The doc's adjacent "credentials"
 *       name is an EVENT name (index.js:469), not a registered command.
 *    9. dsh-subagent-registry 0.27.5 → registry-config
 *       (lib/subagents-command.js:281, 311-315)
 *   10. dsh-orchestrator 1.2.0 → orchestrator     (lib/index.js:1805-1810) —
 *       present in the installed copy; the seams doc 「外面」 section missed
 *       this registration, so the count cites the installed source.
 *
 * Honest zeros — the other 8 of the 18 pinned companions register NO
 * commands, so they contribute ZERO palette rows (never fabricated):
 *   mcp-adapter, web-search-anysearch, web-search-tavily, llm-net-retry,
 *   llm-proxy, agent-dispatch (its `/dispatch` + `/jev` are TURN-TEXT trigger
 *   words per seams doc §14 — explicitly NOT ctx.commands.register),
 *   ask-router, approval-policy. (jev-core — pure lib — and session-shim —
 *   provision-generated shim — are 附加 legs outside the 18 threshold.)
 *
 * No sleeps: every wait is a frame predicate (`waitForFrame`) or a spy
 * predicate (`setup.waitFor`) over the renderer's own frame pump.
 */
import { beforeAll, describe, expect, test } from "bun:test"
import { createComponent, createSignal } from "solid-js"
import { testRender } from "@opentui/solid"
import type { TestRendererSetup } from "@opentui/core/testing"
import { bundledLocalesDir, loadLocales, setLanguages } from "@dsh-opentui/i18n"
import { SessionComposer } from "../src/routes/session/session-composer"
import {
	createHostCommandsPull,
	createSlashHost,
	hostCommandsStatusLine,
	SlashPalette,
} from "../src/routes/session/slash-palette"
import { coreCommands, mergeHostCommands } from "../src/routes/session/commands"
import { t } from "../src/i18n"
import type { SeamHostCommandRow, SessionSeam } from "../src/seams/session"

// i18n boot parity with the real client (v2-entry boots before mounting): the
// palette's hints read t() — without the bundled registry the en-literal
// assertions would see raw keys. Hermetic boot per agents-panel-panelkit.
beforeAll(() => {
	const { languages } = loadLocales({ bundledDir: bundledLocalesDir() })
	setLanguages(languages)
})

// ---------------------------------------------------------------------------
// The pinned companion wire rows (BARE names — the commands/list wire shape).
// ---------------------------------------------------------------------------

interface CompanionCommandRow {
	plugin: string
	name: string
	description: string
}

const COMPANION_WIRE_ROWS: readonly CompanionCommandRow[] = [
	{
		plugin: "dsh-dcp",
		name: "dcp",
		description: "dsh-dcp: compact now (deterministic, zero LLM) — /dcp --help for status and controls",
	},
	{
		plugin: "dsh-llm-stats",
		name: "llm-stats",
		description: "Show LLM usage statistics (tokens, cache hit, time) over a rolling window",
	},
	{
		plugin: "dsh-cron",
		name: "cron",
		description: "定时任务：list | create | delete | fires | history | help（绑定会话、有界、可追溯）",
	},
	{
		plugin: "dsh-vault",
		name: "vault",
		description: "加密备份 / 恢复 / 迁移 dsh 配置到 GitHub 私有仓库（backup | list | restore | config | set）",
	},
	{
		plugin: "dsh-workflow",
		name: "workflow",
		description: "Run, resume, and inspect declarative YAML workflows (dsh-workflow plugin)",
	},
	{
		plugin: "dsh-workflow",
		name: "wf",
		description: "Pick and run a workflow (dsh-workflow): /wf opens the picker, /wf <number> runs it, /wf list shows the table",
	},
	{
		plugin: "dsh-topics-memory",
		name: "topics",
		description: "OKF topic 记忆：onboard | distill | consolidate | status | stats | list | show | history | graph | sync | config | set",
	},
	{
		plugin: "dsh-feishu",
		name: "feishu-onboard",
		description: "配置飞书机器人：扫码一键创建应用或绑定已有应用，自动写入凭据与管理员白名单",
	},
	{
		plugin: "dsh-model-sync",
		name: "model-sync",
		description: "Sync pi.dev Builtin Providers (bare), or sync/migrate/rollback/status official custom providers (e.g. /model-sync go, /model-sync migrate zai-cn)",
	},
	{
		plugin: "dsh-model-sync",
		name: "opencode-status",
		description: "Read-only diagnostic for OpenCode Go Official Sync status (alias for /model-sync status go)",
	},
	{
		plugin: "dsh-subagent-registry",
		name: "registry-config",
		description: "Manage subagents: toggle roster agents on/off, install opt-in agents (ptc-subagent / minimal-subagent), flip the codemode (PTC) toolchain switch.",
	},
	{
		plugin: "dsh-orchestrator",
		name: "orchestrator",
		description: "Planner → executor loop: on [combo] | off | status | config",
	},
]

/** The other 8 of the 18 pinned companions: zero registered commands (see the
 * header for the per-plugin reasoning). Documentation-as-data: the fixture
 * adds no palette rows for them. */
const ZERO_COMMAND_COMPANIONS: readonly string[] = [
	"dsh-mcp-adapter",
	"dsh-web-search-anysearch",
	"dsh-web-search-tavily",
	"dsh-llm-net-retry",
	"dsh-llm-proxy",
	"dsh-agent-dispatch",
	"dsh-ask-router",
	"dsh-approval-policy",
]

const asWireRows = (): SeamHostCommandRow[] =>
	COMPANION_WIRE_ROWS.map((row) => ({ name: row.name, description: row.description }))

// ---------------------------------------------------------------------------
// Local fixture: the production v2-entry wiring shape over a stubbed
// hostCommands seam face (the cap-generic commands/list | commands/execute
// boundary).
// ---------------------------------------------------------------------------

function findTextarea(node: any): any {
	if (!node) return undefined
	if (node.constructor?.name === "TextareaRenderable") return node
	for (const child of node.getChildren?.() ?? []) {
		const hit = findTextarea(child)
		if (hit) return hit
	}
	return undefined
}

/** Per-line substring norm (the ft convention: never whole-frame equality). */
const lineIncludes = (frame: string, needle: string): boolean =>
	frame.split("\n").some((line) => line.includes(needle))

const waitForRow = (setup: TestRendererSetup, needle: string): Promise<string> =>
	setup.waitForFrame((frame) => lineIncludes(frame, needle))

async function mountCompanionPalette() {
	const ran: string[] = []
	const said: string[] = []
	const sent: string[] = []
	const executed: string[] = []
	let listCalls = 0
	let refreshCalls = 0
	const wireRows = asWireRows()

	// The hostRows signal + per-read merge is v2-entry.tsx:399-403 verbatim.
	const [hostRows, setHostRows] = createSignal<readonly SeamHostCommandRow[]>([])
	const [hostRowsRevision, setHostRowsRevision] = createSignal(0)

	// The stubbed seam boundary: in production this face is served by
	// dsh-opentui-bridge's cap-generic commands/list + commands/execute.
	const seam = {
		steer: (text: string) => sent.push(`steer:${text}`),
		hostCommands: {
			list: async () => {
				listCalls += 1
				return wireRows.map((row) => ({ ...row }))
			},
			execute: async (line: string) => {
				executed.push(line)
				return { text: "dsh-dcp: compaction complete (deterministic, zero LLM)" }
			},
			available: () => true,
			refresh: () => {
				refreshCalls += 1
			},
		},
	} as unknown as SessionSeam

	const host = createSlashHost({
		seam,
		// v2-entry.tsx:403 — the merge runs per read over the live host rows.
		commands: () => mergeHostCommands(coreCommands(), hostRows(), { t }),
		say: (text) => said.push(text),
		clear: () => {},
		reload: () => {},
		quit: () => {},
		pickOne: async () => undefined,
	})

	// v2-entry.tsx:1164-1191 — apply-on-settle + reset-selection-while-open.
	const applyHostRows = (rows: readonly SeamHostCommandRow[]) => {
		setHostRows(rows)
		setHostRowsRevision((n) => n + 1)
		if (host.controller.open) host.controller.resetSelection()
	}
	const hostPull = createHostCommandsPull({ seam, applyRows: applyHostRows })

	// v2-entry.tsx:1184-1191 — ONE pull per palette open edge.
	let paletteWasOpen = false
	const slashSync = (buffer: string) => {
		const wasOpen = paletteWasOpen
		host.controller.sync(buffer, host.commands)
		const open = host.controller.open
		if (open && !wasOpen) {
			hostPull.onPaletteOpen()
		}
		paletteWasOpen = open
	}

	const setup = await testRender(
		() =>
			createComponent(SessionComposer, {
				seam,
				send: (text: string) => {
					sent.push(text)
					return Promise.resolve()
				},
				slashKeyFilter: host.slashKeyFilter,
				slashSync,
				interceptSubmit: host.interceptSubmit,
				// v2-entry.tsx:1624-1637 — live palette + the host status line.
				slashPalette: () =>
					createComponent(SlashPalette, {
						controller: host.controller,
						commands: host.commands,
						statusLine: () => {
							hostRowsRevision()
							return hostCommandsStatusLine({
								hostRowCount: hostRows().length,
								localRowCount: host.commands.length,
								available: seam.hostCommands?.available(),
								reason: hostPull.pullError(),
							})
						},
					}),
				slashHeight: () => host.controller.rows(),
			}),
		{ width: 80, height: 16, useMouse: false },
	)
	await setup.flush()

	const textarea = findTextarea(setup.renderer.root)
	// Hand-run defense (fixture precedent): a mount that lost its textarea
	// would emit plausible garbage below — fail loudly instead.
	if (!textarea) throw new Error("FT mount: no TextareaRenderable under the renderer root")
	if (!textarea.parent) throw new Error("FT mount: textarea has no parent box")

	// Raw stdin bytes — the same path a PTY write takes (fixture precedent).
	const write = async (bytes: string) => {
		setup.renderer.stdin.emit("data", Buffer.from(bytes))
		await setup.flush()
	}

	return {
		setup,
		host,
		write,
		ran,
		said,
		sent,
		executed,
		counts: () => ({ listCalls, refreshCalls }),
	}
}

describe("pinned companion commands on the real slash palette (WP5-ft)", () => {
	test("host command merge paints the pinned plugin rows: first window, per-plugin narrowing sweep, /dcp is host never builtin", async () => {
		const r = await mountCompanionPalette()
		await r.write("/")

		// ONE open-edge pull; the rows land whenever they settle (no close/
		// reopen needed). /dcp sorts INTO the first MAX_ROWS window of the
		// merged 45-row table (…/clear /cron /cwd /dcp /export …), so bare "/"
		// already paints it — the cap-generic wire visible after merge.
		const openFrame = await waitForRow(r.setup, "/dcp dsh-dcp: compact now")
		// first window also carries /cron and /feishu-onboard (plugin
		// descriptions painted beside the gestures)
		expect(lineIncludes(openFrame, "/cron 定时任务")).toBe(true)
		expect(lineIncludes(openFrame, "/feishu-onboard 配置飞书")).toBe(true)
		// honest cap law: /vault sorts far below the first 10-row window and
		// must NOT be in this frame (the sweep below reaches it by narrowing)
		expect(lineIncludes(openFrame, "/vault 加密备份")).toBe(false)

		// merged table: all 12 wire rows present, BARE names normalized to the
		// slash gesture (the 027 contract, live on the merged table)
		const merged = r.host.commands
		expect(merged.filter((c) => c.source === "host")).toHaveLength(12)
		for (const row of COMPANION_WIRE_ROWS) {
			expect(merged.some((c) => c.source === "host" && c.name === `/${row.name}`)).toBe(true)
		}

		// NEGATIVE — /dcp belongs to the HOST command face (bridge cap-generic
		// commands/list), never to the builtin local registry:
		expect(coreCommands().some((c) => c.name === "/dcp")).toBe(false)
		const dcp = merged.find((c) => c.name === "/dcp")
		expect(dcp?.source).toBe("host")
		expect(dcp?.description).toBe(COMPANION_WIRE_ROWS[0]?.description)
		// and exactly one /dcp row — no builtin twin to confuse dispatch
		expect(merged.filter((c) => c.name === "/dcp")).toHaveLength(1)

		// per-plugin narrowing sweep: every pinned companion command paints
		// through the palette's own /-prefix filter (queries narrow INTO the
		// plugin row; the row line carries the real plugin description)
		const sweep: [query: string, needle: string][] = [
			["/llm-stats", "/llm-stats Show LLM usage statistics"],
			["/cron", "/cron 定时任务"],
			["/vault", "/vault 加密备份"],
			["/workflow", "/workflow Run, resume, and inspect declarative YAML workflows"],
			["/topics", "/topics OKF topic"],
			["/feishu", "/feishu-onboard 配置飞书"],
			["/model-sync", "/model-sync Sync pi.dev"],
			["/opencode-status", "/opencode-status Read-only diagnostic"],
			["/registry-config", "/registry-config Manage subagents"],
			["/orchestrator", "/orchestrator Planner"],
			["/dcp", "/dcp dsh-dcp: compact now"],
		]
		let bufLen = 1 // the "/" still in the editor
		for (const [query, needle] of sweep) {
			await r.write("\b".repeat(bufLen) + query)
			bufLen = query.length
			const frame = await waitForRow(r.setup, needle)
			expect(lineIncludes(frame, needle)).toBe(true)
		}

		// workflow's second gesture: "/wf" narrows to exactly its own row —
		// filterCommands is a strict name-prefix match ("/wf" is NOT a prefix
		// of "/workflow"), so one gesture never shadows its sibling
		await r.write("\b".repeat(bufLen) + "/wf")
		const wfFrame = await waitForRow(r.setup, "/wf Pick and run a workflow")
		expect(lineIncludes(wfFrame, "/wf Pick and run a workflow")).toBe(true)
		expect(lineIncludes(wfFrame, "/workflow Run, resume")).toBe(false)

		await r.setup.dispose()
	}, 60_000)

	test("Enter on /dcp executes through the seam's commands/execute face (cap-generic), never a builtin run or model send; pull discipline + fixture-data honesty", async () => {
		const r = await mountCompanionPalette()
		await r.write("/")
		await waitForRow(r.setup, "/dcp dsh-dcp: compact now") // the pull landed
		await r.write("dcp") // narrow "/dcp" — no new open edge, same table
		await waitForRow(r.setup, "/dcp dsh-dcp: compact now")
		await r.write("\r") // Enter on the highlighted host row
		// the host run is fire-and-forget (`void command.run`) — await the
		// execute round through the spy, no sleeps
		await r.setup.waitFor(() => r.executed.length === 1)
		await r.setup.flush()

		expect(r.executed).toEqual(["/dcp"]) // raw gesture + no args
		expect(r.ran).toEqual([]) // never a builtin run
		expect(r.sent).toEqual([]) // never a model send/steer
		expect(r.said).toEqual(["dsh-dcp: compaction complete (deterministic, zero LLM)"]) // echo text wins

		// pull discipline (v2-entry): exactly ONE list pull + ONE refresh for
		// the session's single open edge
		const counts = r.counts()
		expect(counts.listCalls).toBe(1)
		expect(counts.refreshCalls).toBe(1)

		// fixture-data honesty: 12 rows across 10 pinned plugins, wire names
		// bare (the commands/list shape), the 8 zero-command companions add
		// nothing (never fabricated)
		expect(COMPANION_WIRE_ROWS).toHaveLength(12)
		expect(new Set(COMPANION_WIRE_ROWS.map((row) => row.plugin)).size).toBe(10)
		for (const row of COMPANION_WIRE_ROWS) {
			expect(row.name.startsWith("/")).toBe(false)
		}
		expect(ZERO_COMMAND_COMPANIONS).toHaveLength(8)
		expect(ZERO_COMMAND_COMPANIONS.some((p) => COMPANION_WIRE_ROWS.some((row) => row.plugin === p))).toBe(false)

		await r.setup.dispose()
	}, 60_000)
})
