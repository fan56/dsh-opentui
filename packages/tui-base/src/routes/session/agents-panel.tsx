/**
 * AgentsPanel — the /agents agent-definition manager, migrated onto the
 * panel-kit modal stack (T18 sibling: /settings shares the same skeleton).
 *
 * Eight navigation levels map 1:1 onto PanelStack layers; depth increases with
 * every drill-down and Esc pops exactly one layer (inner-first, panel-kit's own
 * semantics — the consumer no longer owns an Esc chain):
 *
 *   table    — NAME | MODEL | THINK | DEEP | LIMITS columns (panel-kit List
 *              columns/cells), paged through List.pageSize (PgUp/PgDn/Home/End)
 *   fields   — model | thinking | deep (`✎` badge on every row)
 *   limits   — maxRounds | background (editable) + the two read-only official
 *              subagent caps (`n/a` when the host does not serve them)
 *   limitEdit— positive-integer editor for maxRounds (raw input, autofocused)
 *   picker   — provider/model route list
 *   effort   — the model's real effort ladder, row 0 = provider default
 *   deep     — spawn-depth editor (non-negative integer)
 *   viewer   — the system prompt body, truncated to the body window
 *
 * Zero-agent corpus lands on `limits` (its only layer, so Esc closes the
 * manager); this preserves the shipped behaviour and its device gate.
 *
 * The data face is unchanged: `seam.agents.list/set/body/modelEfforts/
 * officialCaps`, `bridgeOpen` → `openAgentsPanel(name?)`, and
 * `close()` → `agentsSummary(changed())` → `onClosed`. The panel re-reads the
 * corpus after every successful write (no optimistic rows).
 *
 * Keys: panel-kit owns Esc / Enter / arrows / Space for the top layer. The
 * letter hotkeys (m/t/d/v/l) stay on the consumer's own Keymap layer — they
 * are deliberately NOT added to the kit's PANEL_KEY_IDS. The paged-list keys
 * (PgUp/PgDn/Home/End) are bound there too: the session's global
 * `session.page.*` layer runs before the focused List, so without this layer
 * the table could never page; every binding returns false unless the panel is
 * stack-top and the list overflows one page. Every List pins `query=""` so a
 * stray printable key can never hide rows (the kit's List would otherwise
 * treat it as a filter).
 */
import type { InputRenderable, Renderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import {
	List,
	PanelActions,
	PanelBody,
	usePanelTheme,
	usePanels,
	nextListPage,
	type ListColumn,
	type ListItem,
	type PanelHandle,
} from "@aiwayds/dsh-opentui-kit"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { stringWidth } from "../../util/string-width"
import type {
	SeamAgentOfficialCaps,
	SeamAgentRow,
	SeamAgentValueSource,
	SeamEffortOption,
	SeamSettingsDocument,
	SeamSettingsOp,
	SessionSeam,
} from "../../seams/session"
import { openSettingsPanel } from "./settings-panel"

// Translated value placeholders (read-time `t()`, never module-top-baked —
// design §6 getter law).
const inheritValue = () => t("panel.agents.value.inherit")
const inheritDefaultValue = () => t("panel.agents.value.inheritDefault")
/** Rows per paged window (List.pageSize); the kit pages, not the consumer. */
const PAGE_SIZE = 12
/** Frame preset: xlarge = 116 cells, clamped to terminalWidth - 2 by the kit. */
const PANEL_SIZE = "xlarge" as const
/** Host settings namespace owning agent enablement and built-in external `agy`. */
export const SUBAGENT_REGISTRY_NS = "dsh-subagent-registry"
export const BUILTIN_AGY_ID = "agy"

/** Advisory ACP model families for built-in `agy` (mirrors dsh-subagent-registry). */
export const AGY_MODEL_FAMILIES: readonly string[] = [
	"gemini-4-neon",
	"gemini-4-carbon",
	"gemini-4-argon",
	"gemini-4-hydrogen",
	"gemini-pro-orchestrator-neon",
	"gemini-pro-orchestrator",
	"gemini-pro-orchestrator-argon",
	"gemini-3.8-flash",
	"claude-opus-5-5",
	"claude-sonnet-5-5",
	"gpt-oss-120b-medium",
]

/** Thinking tiers supported by built-in `agy`. */
export const AGY_THINKING_TIERS: readonly SeamEffortOption[] = [
	{ id: "low", name: "low" },
	{ id: "medium", name: "medium" },
	{ id: "high", name: "high" },
	{ id: "xhigh", name: "xhigh" },
]

/** Authoritative thinking levels accepted by `dsh-subagent-registry.agentSwitches`. */
export const AGENT_SWITCH_THINKING_LEVELS: readonly string[] = ["off", "low", "medium", "high", "xhigh", "max"]
const AGENT_SWITCH_THINKING_SET = new Set(AGENT_SWITCH_THINKING_LEVELS)

export interface AgentSwitchEntry {
	model?: string
	thinking?: string
}

function isCompleteModelString(value: unknown): value is string {
	if (typeof value !== "string") return false
	const trimmed = value.trim()
	if (trimmed === "") return false
	const slash = trimmed.indexOf("/")
	return slash > 0 && slash < trimmed.length - 1
}

/** Normalize one `dsh-subagent-registry.agentSwitches` entry (mirrors `lib/agent-switches.js`). */
export function normalizeAgentSwitch(raw: unknown, agentName?: string): AgentSwitchEntry | null {
	if (typeof agentName === "string" && agentName.trim() === BUILTIN_AGY_ID) return null
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null
	const rec = raw as Record<string, unknown>
	const model = isCompleteModelString(rec.model) ? rec.model.trim() : undefined
	const thinkingRaw = typeof rec.thinking === "string" ? rec.thinking.trim() : ""
	const thinking = AGENT_SWITCH_THINKING_SET.has(thinkingRaw) ? thinkingRaw : undefined
	if (model === undefined && thinking === undefined) return null
	return {
		...(model !== undefined ? { model } : {}),
		...(thinking !== undefined ? { thinking } : {}),
	}
}

export interface RegistryAgentsState {
	available: boolean
	writable: boolean
	revision?: number
	disabledAgents: string[]
	agyEnabled: boolean
	agyModel: string
	agyThinking: string
	agyBackground: boolean
	agentSwitches: Record<string, AgentSwitchEntry>
}

function unavailableRegistryState(): RegistryAgentsState {
	return {
		available: false,
		writable: false,
		disabledAgents: [],
		agyEnabled: false,
		agyModel: "",
		agyThinking: "",
		agyBackground: true,
		agentSwitches: {},
	}
}

/** Extract volatile `dsh-subagent-registry` state from a host settings document.
 * Local-file fallback or missing namespace yields `available: false` (honest degrade). */
export function extractRegistryAgentsState(doc: SeamSettingsDocument | undefined): RegistryAgentsState {
	if (doc === undefined || doc.source === "local-file") return unavailableRegistryState()
	const row = doc.namespaces.find((ns) => ns.ns === SUBAGENT_REGISTRY_NS)
	if (row === undefined) return unavailableRegistryState()
	const raw = row.value !== null && typeof row.value === "object" && !Array.isArray(row.value)
		? (row.value as Record<string, unknown>)
		: {}
	const disabledAgents = Array.isArray(raw.disabledAgents)
		? raw.disabledAgents.filter((name): name is string => typeof name === "string" && name !== "")
		: []
	const agentSwitches: Record<string, AgentSwitchEntry> = {}
	if (raw.agentSwitches !== null && typeof raw.agentSwitches === "object" && !Array.isArray(raw.agentSwitches)) {
		for (const [key, val] of Object.entries(raw.agentSwitches as Record<string, unknown>)) {
			const name = key.trim()
			if (name === "") continue
			const normalized = normalizeAgentSwitch(val, name)
			if (normalized !== null) agentSwitches[name] = normalized
		}
	}
	return {
		available: true,
		writable: doc.writable !== false,
		...(typeof row.revision === "number" ? { revision: row.revision } : {}),
		disabledAgents,
		agyEnabled: raw.agyEnabled === true,
		agyModel: typeof raw.agyModel === "string" ? raw.agyModel.trim() : "",
		agyThinking: typeof raw.agyThinking === "string" ? raw.agyThinking.trim() : "",
		agyBackground: raw.agyBackground !== false,
		agentSwitches,
	}
}

/** Merge file-based rows with live host registry enablement, inline `agentSwitches`, and built-in `agy`.
 * A user-owned `agy.md` (valid OR broken) shadows the built-in external row. */
export function mergeRegistryAgents(
	fileRows: readonly SeamAgentRow[],
	brokenNames: ReadonlySet<string>,
	registry: RegistryAgentsState | undefined,
): SeamAgentRow[] {
	if (!registry?.available) return [...fileRows]
	const disabledSet = new Set(registry.disabledAgents)
	const merged = fileRows.map((row) => {
		const sw = registry.agentSwitches[row.name]
		const model = sw?.model ?? row.model
		const modelSource: SeamAgentValueSource =
			sw?.model !== undefined
				? "switch"
				: row.modelSource ?? (row.model !== undefined ? (row.pin !== undefined ? "profile" : "frontmatter") : "inherit")
		const thinking = sw?.thinking ?? row.thinking
		const thinkingSource: SeamAgentValueSource =
			sw?.thinking !== undefined
				? "switch"
				: row.thinkingSource ?? (row.thinking !== undefined ? (row.pin !== undefined ? "profile" : "frontmatter") : "inherit")
		const next: SeamAgentRow = {
			...row,
			enabled: !disabledSet.has(row.name),
			modelSource,
			thinkingSource,
		}
		if (model !== undefined) next.model = model
		if (thinking !== undefined) next.thinking = thinking
		return next
	})
	const shadowedByFile =
		fileRows.some((row) => row.name === BUILTIN_AGY_ID) || brokenNames.has(BUILTIN_AGY_ID)
	if (!shadowedByFile) {
		merged.push({
			name: BUILTIN_AGY_ID,
			displayName: t("panel.agents.external.agyDisplayName"),
			description: t("panel.agents.external.agyDescription"),
			external: true,
			enabled: registry.agyEnabled && !disabledSet.has(BUILTIN_AGY_ID),
			...(registry.agyModel !== "" ? { model: registry.agyModel } : {}),
			...(registry.agyThinking !== "" ? { thinking: registry.agyThinking } : {}),
			deep: 0,
			background: registry.agyBackground,
			file: "",
		})
	}
	return merged
}

/** Plan `settings.mutate` ops to enable/disable a file agent or built-in `agy`. */
export function planAgentEnableOps(
	row: Pick<SeamAgentRow, "name" | "external">,
	enable: boolean,
	current: RegistryAgentsState,
): SeamSettingsOp[] {
	const disabled = current.disabledAgents
	const has = disabled.includes(row.name)
	const nextDisabled = enable
		? has
			? disabled.filter((name) => name !== row.name)
			: undefined
		: has
			? undefined
			: [...disabled, row.name]
	if (row.external === true) {
		const ops: SeamSettingsOp[] = [{ op: "set", path: ["agyEnabled"], value: enable }]
		if (nextDisabled !== undefined) {
			ops.push({ op: "set", path: ["disabledAgents"], value: nextDisabled })
		}
		return ops
	}
	return [{ op: "set", path: ["disabledAgents"], value: nextDisabled ?? [...disabled] }]
}

/** Plan `settings.mutate` ops to update one agent's `agentSwitches` entry (mirrors `lib/presets-rpc.js`). */
export function planAgentSwitchOps(
	agentName: string,
	patch: { model?: string | null; thinking?: string | null },
	current: RegistryAgentsState,
): SeamSettingsOp[] {
	const next: Record<string, AgentSwitchEntry> = {}
	for (const [key, entry] of Object.entries(current.agentSwitches)) {
		next[key] = { ...entry }
	}
	const updated: AgentSwitchEntry = { ...(next[agentName] ?? {}) }
	if ("model" in patch) {
		if (patch.model === null || patch.model === "") delete updated.model
		else updated.model = patch.model
	}
	if ("thinking" in patch) {
		if (patch.thinking === null || patch.thinking === "") delete updated.thinking
		else updated.thinking = patch.thinking
	}
	if (updated.model === undefined && updated.thinking === undefined) delete next[agentName]
	else next[agentName] = updated
	return [{ op: "set", path: ["agentSwitches"], value: next }]
}

/** Plan `settings.mutate` ops for built-in external `agy` fields. */
export function planExternalFieldOps(
	field: "model" | "thinking" | "background",
	value: string | boolean | null,
): SeamSettingsOp[] {
	if (field === "model") {
		return [{ op: "set", path: ["agyModel"], value: typeof value === "string" ? value : "" }]
	}
	if (field === "thinking") {
		return [{ op: "set", path: ["agyThinking"], value: typeof value === "string" ? value : "" }]
	}
	return [{ op: "set", path: ["agyBackground"], value: value === true }]
}

export interface RegistryMutateOutcome {
	ok: boolean
	state: RegistryAgentsState
	error?: string
}

/** Execute a `dsh-subagent-registry` settings mutation with one conflict retry
 * that re-describes the fresh snapshot and rebuilds ops against it. */
export async function mutateRegistryWithRetry(
	settingsFace: NonNullable<SessionSeam["settings"]>,
	initialState: RegistryAgentsState,
	buildOps: (state: RegistryAgentsState) => SeamSettingsOp[],
): Promise<RegistryMutateOutcome> {
	let state = initialState
	let res = await settingsFace.mutate(SUBAGENT_REGISTRY_NS, buildOps(state), state.revision)
	if (!res.ok && res.conflict) {
		try {
			const freshState = extractRegistryAgentsState(await settingsFace.describe())
			if (!freshState.available) {
				return { ok: false, state: freshState, error: t("panel.agents.status.registryUnavailable") }
			}
			if (!freshState.writable) {
				return { ok: false, state: freshState, error: res.error }
			}
			state = freshState
			res = await settingsFace.mutate(SUBAGENT_REGISTRY_NS, buildOps(state), state.revision)
		} catch (error) {
			return { ok: false, state, error: error instanceof Error ? error.message : String(error) }
		}
	}
	if (!res.ok) {
		return { ok: false, state, error: res.error ?? "mutation failed" }
	}
	try {
		const refreshed = extractRegistryAgentsState(await settingsFace.describe())
		if (refreshed.available) state = refreshed
	} catch {
		/* keep last committed state if refresh describe fails */
	}
	return { ok: true, state }
}

/** Column-exact clip (keeps leading spaces and runs - layout, not prose). */
function clipText(text: string, limit: number): string {
	if (limit <= 0) return ""
	if (stringWidth(text) <= limit) return text
	let width = 0
	let out = ""
	for (const char of text) {
		const charWidth = stringWidth(char)
		if (width + charWidth > limit - 1) break
		out += char
		width += charWidth
	}
	return limit <= 1 ? "…" : `${out}…`
}

const [bridgeOpen, setBridgeOpen] = createSignal<string | undefined>(undefined)
// The panel's own open state lives at module scope so the session's sidebar
// Esc layer (routes/session/index.tsx, priority 10) can yield while the
// panel owns the screen — one signal, no mirrored "is open" copy.
const [panelOpen, setPanelOpen] = createSignal(false)
/** Whether the /agents manager is on screen. */
export const agentsPanelOpen = panelOpen

/** Open the /agents manager; `name` preselects the exact agent `name` row. */
export function openAgentsPanel(name?: string): void {
	setBridgeOpen(name ?? "")
}

/**
 * The panel's module-scope open state. Unmount resets it: the sidebar's
 * priority-10 Esc layer yields on this signal, so a stale `true` would leave
 * Esc dead for the rest of the session.
 */
export function useAgentsPanelOpenState() {
	onCleanup(() => setPanelOpen(false))
	return [agentsPanelOpen, setPanelOpen] as const
}

export type PanelLevel =
	| "table"
	| "fields"
	| "limits"
	| "limitEdit"
	| "picker"
	| "effort"
	| "deep"
	| "viewer"

/**
 * The level a fresh open lands on. The table needs a row to render; an empty
 * corpus goes straight to the limits layer (the official caps stay reachable)
 * where Esc closes the manager instead of returning to an absent table.
 */
export function initialAgentLevel(rows: readonly SeamAgentRow[]): PanelLevel {
	return rows.length === 0 ? "limits" : "table"
}

export function agentName(row: SeamAgentRow): string {
	return row.displayName ?? row.name
}

/** The corpus-level broken-file notice (table + limits layers both print it). */
export function brokenLine(count: number): string {
	return t("panel.agents.brokenLine", { count: String(count) })
}

// ---------------------------------------------------------------------------
// Table / fields / limits / picker row models (panel-kit List items)
// ---------------------------------------------------------------------------

/** Fixed table columns. Widths are declared cells; List shrinks the widest
 * first when the body budget is smaller (never overlapping).
 *
 * `deep` is deliberately LEFT-aligned and 6 wide: the kit's fixed COLUMN_GAP
 * is one cell, and the old right-aligned 5-wide column put all its padding on
 * the left, so the rendered `DEEP`/value sat one cell away from `LIMITS` —
 * the header read "DEEP LIMITS" and the value read "0 —". Left alignment
 * turns the column's own trailing pad into the visible gap: header ≥3 cells,
 * value ≥6 cells, both before LIMITS (total 92 of the 108-cell xlarge body). */
/** The table column set (read-time `t()` titles — design §6 getter law). */
export function agentTableColumns(): ListColumn[] {
	return [
		{ id: "name", title: t("panel.agents.column.name"), width: 18 },
		{ id: "state", title: t("panel.agents.column.state"), width: 6 },
		{ id: "model", title: t("panel.agents.column.model"), width: 28 },
		{ id: "thinking", title: t("panel.agents.column.think"), width: 10 },
		{ id: "deep", title: t("panel.agents.column.deep"), width: 6, align: "left" },
		{ id: "limits", title: t("panel.agents.column.limits"), width: 22 },
	]
}

export function agentStateCell(row: SeamAgentRow): string {
	if (row.enabled === true) return t("panel.agents.state.on")
	if (row.enabled === false) return t("panel.agents.state.off")
	return "—"
}

/** The LIMITS cell summary: per-agent frontmatter caps or external badge. */
export function agentLimitsCell(row: SeamAgentRow): string {
	const parts: string[] = []
	if (row.external === true) {
		parts.push(t("panel.agents.cell.external"))
		if (row.background !== false) parts.push(t("panel.agents.cell.background"))
		return parts.join(" · ")
	}
	if (row.maxRounds !== undefined) parts.push(t("panel.agents.cell.rounds", { count: String(row.maxRounds) }))
	if (row.background === true) parts.push(t("panel.agents.cell.background"))
	return parts.join(" · ")
}

/**
 * One agent-table row. `cells` deliberately omits `name`: panel-kit's List
 * falls back to `label` in the first column, so the display name rides the
 * label (and the state/model/thinking/deep/limits ride `cells`).
 */
export function agentTableItem(row: SeamAgentRow): ListItem<SeamAgentRow> {
	return {
		id: row.name,
		label: agentName(row),
		value: row,
		cells: {
			state: agentStateCell(row),
			model: row.model ?? (row.external === true ? t("panel.agents.value.default") : inheritValue()),
			thinking: row.thinking ?? "—",
			deep: row.external === true ? "—" : String(row.deep),
			limits: agentLimitsCell(row) || "—",
		},
	}
}

export function agentTableItems(rows: readonly SeamAgentRow[]): ListItem<SeamAgentRow>[] {
	return rows.map(agentTableItem)
}

/** The field-layer content rows (description + scope hint). */
export function agentFieldContent(agent: SeamAgentRow): string[] {
	const lines = (agent.description ?? t("panel.agents.field.noDescription")).split("\n")
	if (agent.external === true) {
		lines.push(t("panel.agents.field.externalScope"))
		return lines
	}
	lines.push(t("panel.agents.field.switchScope"))
	return lines
}

function formatAgentFieldWithSource(
	value: string,
	source: SeamAgentValueSource | undefined,
	pin: string | undefined,
): string {
	if (source === "switch") return t("panel.agents.valueWithSource.switch", { value })
	if (source === "profile") {
		return pin !== undefined
			? t("panel.agents.valueWithSource.profile", { value, profile: pin })
			: t("panel.agents.valueWithSource.profileUnnamed", { value })
	}
	if (source === "frontmatter") return t("panel.agents.valueWithSource.frontmatter", { value })
	return value
}

export function agentFieldColumns(): ListColumn[] {
	return [
		{ id: "field", title: t("panel.agents.column.field"), width: 20 },
		{ id: "value", title: t("panel.agents.column.value"), width: 62 },
	]
}

export type AgentFieldKey = "enabled" | "model" | "thinking" | "deep" | "background"

/** Editable field rows. `enabled` appears whenever live registry state is known;
 * external `agy` exposes `enabled | model | thinking | background` (no local `deep`). */
export function agentFieldItems(agent: SeamAgentRow): ListItem<AgentFieldKey>[] {
	if (agent.external === true) {
		return [
			{
				id: "enabled",
				label: "enabled",
				value: "enabled",
				badge: "✎",
				cells: { value: agentStateCell(agent) },
			},
			{
				id: "model",
				label: "model",
				value: "model",
				badge: "✎",
				cells: { value: agent.model ?? t("panel.agents.picker.agyDefault") },
			},
			{
				id: "thinking",
				label: "thinking",
				value: "thinking",
				badge: "✎",
				cells: { value: agent.thinking ?? t("panel.agents.value.default") },
			},
			{
				id: "background",
				label: "background",
				value: "background",
				badge: "✎",
				cells: {
					value: agent.background !== false ? t("panel.agents.value.on") : t("panel.agents.value.off"),
				},
			},
		]
	}
	const items: ListItem<AgentFieldKey>[] = []
	if (agent.enabled !== undefined) {
		items.push({
			id: "enabled",
			label: "enabled",
			value: "enabled",
			badge: "✎",
			cells: { value: agentStateCell(agent) },
		})
	}
	items.push(
		{
			id: "model",
			label: "model",
			value: "model",
			badge: "✎",
			cells: {
				value:
					agent.model !== undefined
						? formatAgentFieldWithSource(agent.model, agent.modelSource, agent.pin)
						: inheritDefaultValue(),
			},
		},
		{
			id: "thinking",
			label: "thinking",
			value: "thinking",
			badge: "✎",
			cells: {
				value:
					agent.thinking !== undefined
						? formatAgentFieldWithSource(agent.thinking, agent.thinkingSource, agent.pin)
						: inheritValue(),
			},
		},
		{
			id: "deep",
			label: "deep",
			value: "deep",
			badge: "✎",
			cells: { value: String(agent.deep) },
		},
	)
	return items
}

/** One limits-layer row: key, value phrase, and whether Enter edits it. */
export interface AgentLimitsRow {
	key: "maxRounds" | "background" | "maxActiveSubagents" | "maxDepth"
	editable: boolean
	value: string
	/** B1 S5 — why an official cap is n/a (host unavailable); rendered beside it. */
	note?: string
}

/** The per-key description (read-time `t()` — design §6 getter law). */
export function limitDescription(key: AgentLimitsRow["key"]): string {
	return t(`panel.agents.limits.desc.${key}`)
}

/** The limits rows in FIXED order. The two official caps are always there;
 * the per-agent rows exist only when an agent is selected (zero corpus →
 * official caps + empty hint). Unreadable official caps render `n/a`. */
export function agentLimitsRows(agent: SeamAgentRow | undefined, caps: SeamAgentOfficialCaps | undefined): AgentLimitsRow[] {
	const rows: AgentLimitsRow[] = []
	if (agent !== undefined) {
		if (agent.external !== true) {
			rows.push({
				key: "maxRounds",
				editable: true,
				value: agent.maxRounds === undefined ? inheritValue() : String(agent.maxRounds),
			})
		}
		rows.push({
			key: "background",
			editable: true,
			value: (agent.external === true ? agent.background !== false : agent.background === true)
				? t("panel.agents.value.on")
				: t("panel.agents.value.off"),
		})
	}
	const capsUnavailable = caps?.source === "unavailable"
	// B1 S5 — a reason line for the host-unavailable case (never local numbers).
	const capsNote = capsUnavailable && caps?.reason
		? t("panel.agents.capsUnavailable", { reason: caps.reason })
		: undefined
	rows.push({
		key: "maxActiveSubagents",
		editable: false,
		value: caps?.maxActiveSubagents === undefined ? t("panel.agents.value.na") : String(caps.maxActiveSubagents),
		...(capsNote !== undefined ? { note: capsNote } : {}),
	})
	rows.push({
		key: "maxDepth",
		editable: false,
		value: caps?.maxDepth === undefined ? t("panel.agents.value.na") : String(caps.maxDepth),
	})
	return rows
}

export function agentLimitsItem(row: AgentLimitsRow): ListItem<AgentLimitsRow["key"]> {
	return {
		id: row.key,
		label: row.key,
		value: row.key,
		...(row.editable ? { badge: "✎" } : { tone: "muted" as const }),
		cells: { value: `${row.value} · ${limitDescription(row.key)}${row.note !== undefined ? ` · ${row.note}` : ""}` },
	}
}

export function agentLimitsItems(rows: readonly AgentLimitsRow[]): ListItem<AgentLimitsRow["key"]>[] {
	return rows.map(agentLimitsItem)
}

/** The /settings row id an official-cap Enter jumps to (settings whitelist
 * ids: `subagent.maxActiveSubagents` / `subagent.maxDepth`). */
export function officialCapSettingsRow(key: "maxActiveSubagents" | "maxDepth"): string {
	return `subagent.${key}`
}

// ---------------------------------------------------------------------------
// Model picker rows
// ---------------------------------------------------------------------------

export interface AgentModelChoice {
	providerID: string
	modelID: string
	label?: string
}

export function agentPickerColumns(): ListColumn[] {
	return [
		{ id: "model", title: t("panel.agents.column.model"), width: 40 },
		{ id: "provider", title: t("panel.agents.column.provider"), width: 24 },
	]
}

export function agentPickerItems(models: readonly AgentModelChoice[]): ListItem<AgentModelChoice>[] {
	return models.map((model) => ({
		id: `${model.providerID}/${model.modelID}`,
		label: model.label ?? model.modelID,
		value: model,
		cells: { provider: model.providerID },
	}))
}

/** Build the advisory model list for built-in external `agy`. */
export function agyPickerModels(currentModel: string | undefined): AgentModelChoice[] {
	const providerID = t("panel.agents.picker.agyProvider")
	const choices: AgentModelChoice[] = [
		{ providerID, modelID: "", label: t("panel.agents.picker.agyDefault") },
		...AGY_MODEL_FAMILIES.map((family) => ({ providerID, modelID: family })),
	]
	if (currentModel !== undefined && currentModel !== "" && !AGY_MODEL_FAMILIES.includes(currentModel)) {
		choices.push({ providerID, modelID: currentModel })
	}
	return choices
}

export function agentEffortColumns(): ListColumn[] {
	return [
		{ id: "effort", title: t("panel.agents.column.effort"), width: 24 },
		{ id: "description", title: t("panel.agents.column.description"), width: 56 },
	]
}

/** Row 0 is `(provider default)` = clear the recorded effort override. */
export function agentEffortItems(efforts: readonly SeamEffortOption[]): ListItem<string | null>[] {
	return [
		{
			id: "default",
			label: t("panel.agents.effort.default"),
			value: null,
			cells: { description: t("panel.agents.effort.defaultDescription") },
		},
		...efforts.map((effort) => ({
			id: effort.id,
			label: effort.name,
			value: effort.id,
			cells: { description: effort.description ?? "" },
		})),
	]
}

// ---------------------------------------------------------------------------
// Viewer window
// ---------------------------------------------------------------------------

export interface ViewerWindow {
	lines: string[]
	/** Lines dropped by the row cap (`… N more line(s)` when > 0). */
	hidden: number
}

/**
 * Truncate the system-prompt body to `maxRows` lines. v1.1 ships no scroll
 * container, so the viewer pages/truncates instead (the overflow counter keeps
 * the loss visible).
 */
export function viewerWindow(body: string, maxRows: number): ViewerWindow {
	const all = body.split("\n")
	const cap = Math.max(0, Math.floor(maxRows))
	if (all.length <= cap) return { lines: all, hidden: 0 }
	return { lines: all.slice(0, cap), hidden: all.length - cap }
}

// ---------------------------------------------------------------------------
// Editors + pure flows
// ---------------------------------------------------------------------------

/** Deep-editor parse (tui-pi parseDeepInput): empty = keep, non-digit = error. */
export type DeepInputOutcome = { kind: "keep" } | { kind: "error"; error: string } | { kind: "value"; value: number }

export function parseDeepInput(text: string): DeepInputOutcome {
	const trimmed = text.trim()
	if (trimmed === "") return { kind: "keep" }
	if (!/^\d+$/.test(trimmed)) return { kind: "error", error: t("panel.agents.input.deepError", { value: trimmed }) }
	return { kind: "value", value: Number(trimmed) }
}

/** The same keep/error/value shape for the per-agent round cap. The value is
 * a POSITIVE integer: the registry (the consumer of this key) rejects 0 and
 * marks the file broken, so 0 must never be written. Empty = keep (inherit
 * the global ladder). */
export function parseMaxRoundsInput(text: string): DeepInputOutcome {
	const trimmed = text.trim()
	if (trimmed === "") return { kind: "keep" }
	const value = Number(trimmed)
	if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value < 1) {
		return { kind: "error", error: t("panel.agents.input.roundsError", { value: trimmed }) }
	}
	return { kind: "value", value }
}

/** The cursor index of an agent row for an exact `name` preselect (display
 * names never match - tui-pi parity); -1 when absent. */
export function preselectAgentIndex(rows: readonly SeamAgentRow[], name: string | undefined): number {
	if (name === undefined || name === "") return -1
	return rows.findIndex((row) => row.name === name)
}

/** The two-stage model picker as a pure flow. The panel renders each stage as
 * its own layer, so Esc walks back one stage at a time (effort → model →
 * fields); only an explicit selection commits. */
export type AgentPickerFlow =
	| { stage: "model"; cursor: number }
	| { stage: "effort"; model: string; efforts: SeamEffortOption[]; cursor: number }
	| { stage: "done"; model: string; thinking: string | null }
	| { stage: "cancelled" }

export function beginPickerFlow(cursor = 0): AgentPickerFlow {
	return { stage: "model", cursor }
}

/** Stage-2 cursor: row 0 is `(provider default)`; a recorded effort that is
 * on the ladder sits one past its index. */
export function effortCursorFor(efforts: readonly SeamEffortOption[], thinking: string | undefined): number {
	if (thinking === undefined) return 0
	const index = efforts.findIndex((effort) => effort.id === thinking)
	return index >= 0 ? index + 1 : 0
}

/** Row 0 clears the override (`thinking: null`); other rows pick the effort. */
export function pickerSelectModel(
	flow: AgentPickerFlow,
	choice: AgentModelChoice,
	ladder: readonly SeamEffortOption[],
	currentThinking: string | undefined,
): AgentPickerFlow {
	if (flow.stage !== "model") return flow
	const model = `${choice.providerID}/${choice.modelID}`
	if (ladder.length === 0) return { stage: "done", model, thinking: null }
	return { stage: "effort", model, efforts: [...ladder], cursor: effortCursorFor(ladder, currentThinking) }
}

export function pickerSelectEffort(flow: AgentPickerFlow, cursor: number): AgentPickerFlow {
	if (flow.stage !== "effort") return flow
	if (cursor <= 0) return { stage: "done", model: flow.model, thinking: null }
	return { stage: "done", model: flow.model, thinking: flow.efforts[cursor - 1]?.id ?? null }
}

function splitRoute(model: string | undefined): AgentModelChoice | undefined {
	if (model === undefined) return undefined
	const slash = model.indexOf("/")
	if (slash <= 0) return undefined
	return { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) }
}

/** Exit summary (tui-pi tri-state, seed branch unreachable in phase 1). */
export function agentsSummary(changed: readonly string[]): string {
	// The changed-name list joins into the {names} param (§6 pattern 3).
	return changed.length > 0 ? t("panel.agents.summary.updated", { names: changed.join(", ") }) : t("panel.agents.summary.unchanged")
}

// ---------------------------------------------------------------------------
// Focus helper: focus the first focusable control inside a layer
// ---------------------------------------------------------------------------

function findFocusable(node: Renderable | undefined): Renderable | undefined {
	if (!node) return undefined
	if (node.focusable === true) return node
	for (const child of node.getChildren()) {
		const hit = findFocusable(child)
		if (hit) return hit
	}
	return undefined
}

/**
 * Focus the first focusable control of a freshly mounted layer (deferred one
 * tick so children are attached). The kit's stack blurs the previous layer's
 * focus on push and restores it on pop, so this is the only focus owner.
 */
function focusWhenReady(renderable: Renderable): void {
	const attempt = () => {
		if (renderable.isDestroyed) return
		findFocusable(renderable)?.focus()
	}
	// Children attach during the same render pass; the microtask lands right
	// after it, the timer covers a delayed layout.
	attempt()
	queueMicrotask(attempt)
	setTimeout(attempt, 1)
}

function FocusRoot(props: { children?: JSX.Element }): JSX.Element {
	return (
		<box flexDirection="column" flexGrow={1} ref={(renderable: Renderable) => focusWhenReady(renderable)}>
			{props.children}
		</box>
	)
}

// ---------------------------------------------------------------------------
// The panel component
// ---------------------------------------------------------------------------

interface LayerEntry {
	id: string
	level: PanelLevel
	handle: PanelHandle
}

export function AgentsPanel(props: { seam: SessionSeam; onClosed?: (summary?: string) => void }) {
	const panels = usePanels()
	const theme = usePanelTheme()
	const dimensions = useTerminalDimensions()

	// The module-level open signal (shared with the sidebar Esc layer).
	const [open, setOpen] = useAgentsPanelOpenState()
	const [layers, setLayers] = createSignal<LayerEntry[]>([])
	const [fileRows, setFileRows] = createSignal<SeamAgentRow[]>([])
	const [brokenNames, setBrokenNames] = createSignal<ReadonlySet<string>>(new Set())
	const [registryState, setRegistryState] = createSignal<RegistryAgentsState | undefined>(undefined)
	const [tableCursor, setTableCursor] = createSignal(0)
	const [fieldCursor, setFieldCursor] = createSignal(0)
	const [pickerCursor, setPickerCursor] = createSignal(0)
	const [effortCursor, setEffortCursor] = createSignal(0)
	const [selectedName, setSelectedName] = createSignal<string | undefined>(undefined)
	const [models, setModels] = createSignal<AgentModelChoice[]>([])
	const [efforts, setEfforts] = createSignal<SeamEffortOption[]>([])
	const [status, setStatus] = createSignal<string | undefined>(undefined)
	const [deepError, setDeepError] = createSignal<string | undefined>(undefined)
	const [deepNotice, setDeepNotice] = createSignal<string | undefined>(undefined)
	const [deepValue, setDeepValue] = createSignal("")
	const [deepCommitted, setDeepCommitted] = createSignal(false)
	const [viewerBody, setViewerBody] = createSignal("")
	const [changed, setChanged] = createSignal<string[]>([])
	const [limitsCursor, setLimitsCursor] = createSignal(0)
	const [caps, setCaps] = createSignal<SeamAgentOfficialCaps | undefined>(undefined)
	const [limitValue, setLimitValue] = createSignal("")
	const [limitError, setLimitError] = createSignal<string | undefined>(undefined)
	const [brokenCount, setBrokenCount] = createSignal(0)
	let sequence = 0
	let openGeneration = 0
	let loadingOpen = false
	let tableCursorTouched = false
	let registryBusy = false
	/** The route picked at stage 1 of the model flow while the effort layer is
	 * open; undefined for the thinking-only picker. Without it the stage-2
	 * commit saved only the effort against the OLD model and the pick was lost. */
	let pendingModel: string | undefined
	let disposed = false
	onCleanup(() => {
		disposed = true
		openGeneration += 1
	})

	const rows = createMemo(() => mergeRegistryAgents(fileRows(), brokenNames(), registryState()))
	const agent = createMemo(() => rows().find((row) => row.name === selectedName()))
	const activeLevel = createMemo(() => layers().at(-1)?.level)
	/** Body text budget in cells (List columns shrink inside it). */
	const bodyWidth = createMemo(() => {
		const frame = Math.min(116, dimensions().width - 2)
		const inner = Math.max(1, frame - 2)
		const inset = inner < 64 || dimensions().height - 4 < 20 ? 1 : 3
		return Math.max(20, inner - inset * 2)
	})
	/** Viewer row cap: leave room for title/actions inside `height - 4`. */
	const viewerRows = createMemo(() => Math.max(3, dimensions().height - 10))

	/** Every parsed row, broken files included (the caller splits them). */
	function readAllRows(): SeamAgentRow[] {
		try {
			return props.seam.agents?.list() ?? []
		} catch {
			return []
		}
	}

	/** Re-read the local file corpus; keeps broken names for shadow + count. */
	function reloadRows(): SeamAgentRow[] {
		const all = readAllRows()
		const valid = all.filter((row) => row.broken === undefined)
		const broken = new Set(all.filter((row) => row.broken !== undefined).map((row) => row.name))
		setFileRows(valid)
		setBrokenNames(broken)
		setBrokenCount(all.length - valid.length)
		return valid
	}

	async function loadRegistryState(preselected?: string, generation = openGeneration): Promise<void> {
		const settingsFace = props.seam.settings
		if (settingsFace === undefined) return
		try {
			const next = extractRegistryAgentsState(await settingsFace.describe())
			if (disposed || openGeneration !== generation) return
			setRegistryState(next)
			if (preselected !== undefined && preselected !== "" && !tableCursorTouched) {
				const index = preselectAgentIndex(rows(), preselected)
				if (index >= 0) setTableCursor(index)
			}
		} catch {
			if (!disposed && openGeneration === generation) setRegistryState(undefined)
		}
	}

	function markChanged(name: string) {
		setChanged((list) => (list.includes(name) ? list : [...list, name]))
	}

	// ---- stack plumbing ----
	function finish() {
		openGeneration += 1
		loadingOpen = false
		tableCursorTouched = false
		pendingModel = undefined
		setOpen(false)
		setStatus(undefined)
		setSelectedName(undefined)
		setEfforts([])
		setRegistryState(undefined)
		const summary = agentsSummary(changed())
		setChanged([])
		// Refocus AFTER teardown (the plugins-panel C15 law).
		setTimeout(() => props.onClosed?.(summary), 3)
	}

	function removeLayer(id: string) {
		setLayers((list) => list.filter((entry) => entry.id !== id))
		if (layers().length === 0) finish()
	}

	function pushLevel(level: PanelLevel, subtitle?: string) {
		const id = `agents-${level}-${++sequence}`
		const handle = panels.open(() => renderLevel(level), {
			id,
			title: levelTitle(level),
			...(subtitle === undefined ? {} : { subtitle }),
			size: PANEL_SIZE,
			onClose: () => {
				if (level === "deep") leaveDeepEditor()
				removeLayer(id)
			},
		})
		setLayers((list) => [...list, { id, level, handle }])
	}

	/** Pop the top layer (panel-kit fades it out; its onClose runs teardown). */
	function closeTop() {
		panels.close()
	}

	/** Pop every layer above `level`, top-down, so Esc lands one level back. */
	function popAbove(level: PanelLevel) {
		const at = layers().findIndex((entry) => entry.level === level)
		if (at < 0) return
		const above = layers().slice(at + 1)
		for (let index = above.length - 1; index >= 0; index -= 1) panels.close(above[index]!.handle)
	}

	function levelTitle(level: PanelLevel): string {
		switch (level) {
			case "table":
				return t("panel.agents.title.table")
			case "fields": {
				const current = agent()
				return current === undefined ? t("panel.agents.title.agent") : agentName(current)
			}
			case "limits":
				return t("panel.agents.title.limits")
			case "limitEdit": {
				const current = agent()
				return current === undefined ? t("panel.agents.title.maxRounds") : t("panel.agents.title.maxRoundsAgent", { name: agentName(current) })
			}
			case "picker":
				return t("panel.agents.title.model")
			case "effort":
				return t("panel.agents.title.effort")
			case "deep": {
				const current = agent()
				return current === undefined ? t("panel.agents.title.deep") : t("panel.agents.title.deepAgent", { name: agentName(current) })
			}
			case "viewer": {
				const current = agent()
				return current === undefined ? t("panel.agents.title.viewer") : t("panel.agents.title.viewerAgent", { name: agentName(current) })
			}
		}
	}

	// ---- open / close ----
	createEffect(() => {
		const preselected = bridgeOpen()
		if (preselected === undefined) return
		setBridgeOpen(undefined)
		// A second /agents while the manager is on screen is a no-op (the
		// command is not reachable from inside the modal anyway).
		if (layers().length > 0 || loadingOpen) return
		const generation = ++openGeneration
		tableCursorTouched = false
		setRegistryState(undefined)
		const nextFileRows = reloadRows()
		setStatus(undefined)
		setChanged([])
		setEfforts([])
		setLimitError(undefined)
		const hasSettings = props.seam.settings !== undefined
		if (nextFileRows.length > 0 || !hasSettings) {
			const index = preselectAgentIndex(rows(), preselected)
			setTableCursor(index >= 0 ? index : 0)
			setLimitsCursor(0)
			setOpen(true)
			const level = initialAgentLevel(rows())
			if (level === "limits") {
				setSelectedName(undefined)
				setCaps(undefined)
				void loadOfficialCaps()
				pushLevel("limits")
				return
			}
			pushLevel("table")
			if (hasSettings) void loadRegistryState(preselected, generation)
			return
		}
		loadingOpen = true
		void (async () => {
			try {
				await loadRegistryState(preselected, generation)
				if (disposed || openGeneration !== generation || layers().length > 0) return
				const next = rows()
				const index = preselectAgentIndex(next, preselected)
				setTableCursor(index >= 0 ? index : 0)
				setLimitsCursor(0)
				setOpen(true)
				if (initialAgentLevel(next) === "limits") {
					setSelectedName(undefined)
					setCaps(undefined)
					void loadOfficialCaps()
					pushLevel("limits")
					return
				}
				pushLevel("table")
			} finally {
				if (openGeneration === generation) loadingOpen = false
			}
		})()
	})

	// ---- limits layer (l) ----
	const limitsRows = createMemo(() => agentLimitsRows(agent(), caps()))

	function showLimits() {
		const row = rows()[tableCursor()]
		setSelectedName(row?.name)
		setLimitsCursor(0)
		setLimitError(undefined)
		setCaps(undefined)
		setStatus(undefined)
		pushLevel("limits", row === undefined ? undefined : t("panel.agents.limits.target", { name: agentName(row) }))
		void loadOfficialCaps()
	}

	/** Official caps ride the host settings document; `n/a` until/unless read. */
	async function loadOfficialCaps() {
		let next: SeamAgentOfficialCaps = {}
		try {
			next = (await props.seam.agents?.officialCaps?.()) ?? {}
		} catch {
			next = {}
		}
		setCaps(next)
	}

	/**
	 * The two official caps are host settings (ns `subagent`), so Enter jumps
	 * to their real editor in /settings instead of a dead hint (the old copy
	 * said "edit them in /settings" with no way to get there).
	 */
	function openSettingsRow(key: "maxActiveSubagents" | "maxDepth") {
		// B1 S5 — with no host settings document the /settings rows are read-only
		// n/a; jumping there would dead-end the user. Explain instead (no jump).
		if (caps()?.source === "unavailable") {
			setStatus(t("panel.agents.status.capsUnavailable"))
			return
		}
		panels.closeAll()
		setTimeout(() => openSettingsPanel(officialCapSettingsRow(key)), 3)
	}

	function openMaxRoundsEditor() {
		const current = agent()
		if (current === undefined) return
		setLimitValue(current.maxRounds === undefined ? "" : String(current.maxRounds))
		setLimitError(undefined)
		pushLevel("limitEdit")
	}

	async function mutateRegistryField(
		targetName: string,
		buildOps: (state: RegistryAgentsState) => SeamSettingsOp[],
		successMessage: () => string,
		unavailableMessage?: () => string,
	): Promise<boolean> {
		if (registryBusy) return false
		const settingsFace = props.seam.settings
		const currentRegistry = registryState()
		if (settingsFace === undefined || currentRegistry === undefined || !currentRegistry.available) {
			setStatus((unavailableMessage ?? (() => t("panel.agents.status.registryUnavailable")))())
			return false
		}
		if (!currentRegistry.writable) {
			setStatus(t("panel.agents.status.registryReadOnly", { name: targetName }))
			return false
		}
		registryBusy = true
		const generation = openGeneration
		try {
			const outcome = await mutateRegistryWithRetry(settingsFace, currentRegistry, buildOps)
			if (disposed || openGeneration !== generation || !open()) return false
			setRegistryState(outcome.state)
			if (!outcome.ok) {
				setStatus(t("panel.agents.status.error", { error: outcome.error ?? "mutation failed" }))
				return false
			}
			markChanged(targetName)
			setStatus(successMessage())
			return true
		} finally {
			registryBusy = false
		}
	}

	async function toggleEnabled(explicit?: SeamAgentRow) {
		const target = explicit ?? (activeLevel() === "fields" ? agent() : rows()[tableCursor()])
		if (target === undefined) return
		const nextEnable = target.enabled !== true
		await mutateRegistryField(
			target.name,
			(state) => planAgentEnableOps(target, nextEnable, state),
			() =>
				nextEnable
					? t("panel.agents.status.enabledOn", { name: agentName(target) })
					: t("panel.agents.status.enabledOff", { name: agentName(target) }),
		)
	}

	async function toggleBackground() {
		const current = agent()
		if (current === undefined) return
		if (current.external === true) {
			const next = !(current.background !== false)
			await mutateRegistryField(
				current.name,
				() => planExternalFieldOps("background", next),
				() => (next ? t("panel.agents.status.backgroundOn") : t("panel.agents.status.backgroundOff")),
			)
			return
		}
		const seam = props.seam.agents
		if (seam === undefined) return
		const next = current.background !== true
		const result = seam.set(current.name, "background", next ? "true" : "false")
		if (result.error !== undefined) {
			setStatus(t("panel.agents.status.error", { error: result.error }))
			return
		}
		setStatus(
			next
				? t("panel.agents.status.backgroundOn")
				: t("panel.agents.status.backgroundOff"),
		)
		markChanged(current.name)
		reloadRows()
	}

	function commitMaxRounds(text: string) {
		const current = agent()
		if (current === undefined) return
		const parsed = parseMaxRoundsInput(text)
		if (parsed.kind === "keep") {
			setLimitError(undefined)
			closeTop()
			return
		}
		if (parsed.kind === "error") {
			setLimitError(parsed.error)
			return
		}
		const seam = props.seam.agents
		if (seam === undefined) return
		const result = seam.set(current.name, "maxRounds", String(parsed.value))
		if (result.error !== undefined) {
			setLimitError(result.error)
			return
		}
		setLimitError(undefined)
		setStatus(t("panel.agents.status.maxRoundsSaved", { value: String(parsed.value) }))
		markChanged(current.name)
		reloadRows()
		closeTop()
	}

	async function openModelPicker() {
		const current = agent()
		if (current === undefined) return
		if (current.external === true) {
			const catalog = agyPickerModels(current.model)
			setModels(catalog)
			const index = current.model === undefined ? 0 : catalog.findIndex((model) => model.modelID === current.model)
			setPickerCursor(index >= 0 ? index : 0)
			setStatus(undefined)
			pushLevel("picker")
			return
		}
		let catalog: { providerID: string; modelID: string }[] = []
		try {
			catalog = await props.seam.modelCatalog()
		} catch {
			catalog = []
		}
		if (catalog.length === 0) {
			setStatus(t("panel.agents.status.noModels"))
			return
		}
		setModels(catalog)
		const index = current.model === undefined ? 0 : catalog.findIndex((model) => `${model.providerID}/${model.modelID}` === current.model)
		setPickerCursor(index >= 0 ? index : 0)
		setStatus(undefined)
		pushLevel("picker")
	}

	async function chooseModel(model: AgentModelChoice) {
		const current = agent()
		if (current?.external === true) {
			await mutateRegistryField(
				current.name,
				() => planExternalFieldOps("model", model.modelID),
				() =>
					t("panel.agents.status.savedAgyModel", {
						model: model.modelID === "" ? t("panel.agents.value.default") : model.modelID,
					}),
			)
			popAbove("fields")
			return
		}
		let ladder: SeamEffortOption[] = []
		try {
			ladder = await props.seam.agents?.modelEfforts(model.providerID, model.modelID) ?? []
		} catch {
			ladder = []
		}
		const next = pickerSelectModel(beginPickerFlow(pickerCursor()), model, ladder, agent()?.thinking)
		if (next.stage === "done") {
			await commitModel(next.model, next.thinking)
			return
		}
		if (next.stage === "effort") {
			pendingModel = next.model
			setEfforts(next.efforts)
			setEffortCursor(next.cursor)
			pushLevel("effort")
		}
	}

	async function commitModel(model: string, thinking: string | null) {
		const current = agent()
		if (current === undefined) return
		await mutateRegistryField(
			current.name,
			(state) => planAgentSwitchOps(current.name, { model, thinking }, state),
			() =>
				thinking === null
					? t("panel.agents.status.savedModelSwitch", { name: current.name, model })
					: t("panel.agents.status.savedModelThinkSwitch", { name: current.name, model, thinking }),
			() => t("panel.agents.status.switchUnavailable"),
		)
		popAbove("fields")
	}

	async function openThinkingPicker() {
		const current = agent()
		if (current === undefined) return
		pendingModel = undefined
		if (current.external === true) {
			setEfforts([...AGY_THINKING_TIERS])
			const index = current.thinking === undefined ? 0 : AGY_THINKING_TIERS.findIndex((effort) => effort.id === current.thinking) + 1
			setEffortCursor(index > 0 ? index : 0)
			setStatus(undefined)
			pushLevel("effort")
			return
		}
		if (current.model === undefined) {
			setStatus(t("panel.agents.status.noModelSet"))
			return
		}
		const route = splitRoute(current.model)
		if (route === undefined) {
			setStatus(t("panel.agents.status.cannotResolveThink", { model: current.model }))
			return
		}
		let ladder: SeamEffortOption[] = []
		try {
			ladder = await props.seam.agents?.modelEfforts(route.providerID, route.modelID) ?? []
		} catch {
			ladder = []
		}
		if (ladder.length === 0) {
			setStatus(t("panel.agents.status.noThinkLevels", { model: current.model }))
			return
		}
		setEfforts(ladder)
		const index = current.thinking === undefined ? 0 : ladder.findIndex((effort) => effort.id === current.thinking) + 1
		setEffortCursor(index > 0 ? index : 0)
		setStatus(undefined)
		pushLevel("effort")
	}

	async function commitThinking(cursor: number) {
		const current = agent()
		if (current === undefined) return
		if (current.external === true) {
			const tier = cursor <= 0 ? "" : (efforts()[cursor - 1]?.id ?? "")
			await mutateRegistryField(
				current.name,
				() => planExternalFieldOps("thinking", tier),
				() =>
					t("panel.agents.status.savedAgyThink", {
						thinking: tier === "" ? t("panel.agents.value.default") : tier,
					}),
			)
			popAbove("fields")
			return
		}
		// Model flow stage 2: commit the PICKED model together with the effort.
		if (pendingModel !== undefined) {
			const picked = pickerSelectEffort({ stage: "effort", model: pendingModel, efforts: efforts(), cursor }, cursor)
			pendingModel = undefined
			if (picked.stage === "done") {
				await commitModel(picked.model, picked.thinking)
				return
			}
		}
		const next = pickerSelectEffort({ stage: "effort", model: current.model ?? "", efforts: efforts(), cursor }, cursor)
		const thinking = next.stage === "done" ? next.thinking : null
		// "inherit" is the en fallback value for a cleared effort (zh mirrors
		// it via the table value), so it stays a data param, not a key.
		const thinkingText = thinking ?? "inherit"
		await mutateRegistryField(
			current.name,
			(state) => planAgentSwitchOps(current.name, { thinking }, state),
			() => t("panel.agents.status.savedThinkSwitch", { name: current.name, thinking: thinkingText }),
			() => t("panel.agents.status.switchUnavailable"),
		)
		popAbove("fields")
	}

	function openDeepEditor() {
		const current = agent()
		if (current === undefined) return
		setDeepValue(String(current.deep))
		setDeepError(undefined)
		setDeepNotice(undefined)
		setDeepCommitted(false)
		pushLevel("deep")
	}

	function commitDeep(text: string) {
		const current = agent()
		if (current === undefined) return
		const parsed = parseDeepInput(text)
		if (parsed.kind === "keep") {
			closeTop()
			return
		}
		if (parsed.kind === "error") {
			setDeepError(parsed.error)
			setDeepNotice(undefined)
			return
		}
		const trimmed = String(parsed.value)
		const seam = props.seam.agents
		if (seam === undefined) return
		const result = seam.set(current.name, "deep", trimmed)
		if (result.error !== undefined) {
			setDeepError(result.error)
			setDeepNotice(undefined)
			return
		}
		const n = Number(trimmed)
		setDeepError(undefined)
		setDeepNotice(t("panel.agents.status.depthSaved", { value: String(n) }))
		setDeepCommitted(true)
		markChanged(current.name)
		reloadRows()
	}

	/** Esc routed through the stack still reports the committed depth. */
	function leaveDeepEditor() {
		const current = agent()
		if (deepCommitted() && current !== undefined) {
			setStatus(t("panel.agents.status.savedDepth", { name: current.name, value: String(current.deep) }))
		}
		setDeepError(undefined)
		setDeepNotice(undefined)
	}

	function showViewer() {
		const current = agent()
		if (current === undefined) return
		if (current.external === true) {
			setStatus(t("panel.agents.status.externalNoPrompt"))
			return
		}
		let body = ""
		try {
			body = props.seam.agents?.body(current.name) ?? ""
		} catch {
			body = ""
		}
		setViewerBody(body)
		pushLevel("viewer")
	}

	function openFields(name: string) {
		setSelectedName(name)
		setFieldCursor(0)
		setStatus(undefined)
		pushLevel("fields")
	}

	/**
	 * The paged List state of the current level, or undefined when the level
	 * has no paged list. Only the table and the model picker page; the fields,
	 * limits, effort and viewer lists are short by construction.
	 */
	function pagedList(): { count: number; cursor: number; setCursor: (index: number) => void } | undefined {
		switch (activeLevel()) {
			case "table":
				return { count: rows().length, cursor: tableCursor(), setCursor: setTableCursor }
			case "picker":
				return { count: models().length, cursor: pickerCursor(), setCursor: setPickerCursor }
			default:
				return undefined
		}
	}

	/**
	 * PgUp/PgDn/Home/End for the level's paged List. The session's global
	 * `session.page.*` bindings consume these keys before the focused
	 * renderable, so the kit List never receives them; this layer re-applies
	 * the same semantics. Returns false (= not consumed) when the level is not
	 * a paged list or the list fits one page, so the transcript pager keeps the
	 * keys on a fitting window (and never loses them to a swallowed key).
	 *
	 * The cursor moves to the target page's first row (`end`: the last row) and
	 * the kit List's cursor-follow pulls the window to that row — reusing its
	 * page/clamp logic instead of a second implementation.
	 */
	function pageList(action: "pageup" | "pagedown" | "home" | "end"): boolean {
		const list = pagedList()
		if (list === undefined || list.count <= PAGE_SIZE) return false
		const pages = Math.max(1, Math.ceil(list.count / PAGE_SIZE))
		const page = Math.floor(list.cursor / PAGE_SIZE)
		const targetPage = nextListPage(action, page, pages)
		if (targetPage === undefined) return false
		const target = action === "end" ? list.count - 1 : action === "home" ? 0 : targetPage * PAGE_SIZE
		if (activeLevel() === "table") tableCursorTouched = true
		list.setCursor(Math.max(0, Math.min(list.count - 1, target)))
		return true
	}

	// ---- letter hotkeys: the consumer's own Keymap layer (not PANEL_KEY_IDS) ----
	Keymap.createLayer(() => {
		// Only the manager's own top layer may answer. Ownership is the kit's
		// frame predicate (`ownsInput`, ADR-0008): a kit layer pushed on top (a
		// confirm dialog, a settings dropdown) or a dialog above the panel
		// makes the deepest own handle yield, so the hotkeys stay parked there
		// instead of leaking into the layer below the popup.
		const ownTop = layers().at(-1)?.handle
		return {
			mode: "global",
			// ADR-R4: the agents panel is an `overlay` surface; its hotkeys (and
			// its pager) yield to a dialog stacked above the panel.
			capture: "overlay",
			enabled: open() && ownTop?.ownsInput() === true,
			priority: 2,
			commands: [
			{
				bind: "space",
				title: t("panel.agents.keymap.toggle"),
				group: "Agents",
				enabled: () => activeLevel() === "table" || activeLevel() === "fields",
				run: () => {
					void toggleEnabled()
					return true
				},
			},
			{
				bind: "e",
				title: t("panel.agents.keymap.toggle"),
				group: "Agents",
				enabled: () => activeLevel() === "table" || activeLevel() === "fields",
				run: () => {
					void toggleEnabled()
					return true
				},
			},
			{
				bind: "m",
				title: t("panel.agents.keymap.model"),
				group: "Agents",
				enabled: () => activeLevel() === "fields",
				run: () => void openModelPicker(),
			},
			{
				bind: "t",
				title: t("panel.agents.keymap.think"),
				group: "Agents",
				enabled: () => activeLevel() === "fields",
				run: () => void openThinkingPicker(),
			},
			{
				bind: "d",
				title: t("panel.agents.keymap.deep"),
				group: "Agents",
				enabled: () => activeLevel() === "fields" || activeLevel() === "limits",
				run: () => {
					if (activeLevel() === "fields") {
						if (agent()?.external === true) void toggleBackground()
						else openDeepEditor()
					} else {
						void toggleBackground()
					}
				},
			},
			{
				bind: "v",
				title: t("panel.agents.keymap.prompt"),
				group: "Agents",
				enabled: () => activeLevel() === "fields",
				run: () => showViewer(),
			},
			{
				bind: "l",
				title: t("panel.agents.keymap.limits"),
				group: "Agents",
				enabled: () => activeLevel() === "table",
				run: () => showLimits(),
			},
			// The kit List pages itself, but the session's global
			// `session.page.*` layer consumes these keys first. Bind them here
			// (top layer + over-window only; `pageList` returns false otherwise)
			// and let the List's cursor-follow move the window.
			{ bind: "pageup", title: t("panel.agents.keymap.pageUp"), group: "Agents", run: () => pageList("pageup") },
			{ bind: "pagedown", title: t("panel.agents.keymap.pageDown"), group: "Agents", run: () => pageList("pagedown") },
			{ bind: "home", title: t("panel.agents.keymap.firstRow"), group: "Agents", run: () => pageList("home") },
			{ bind: "end", title: t("panel.agents.keymap.lastRow"), group: "Agents", run: () => pageList("end") },
			// The editors' Enter commit path. On every other level the binding
			// is disabled, so panel-kit's Enter (List select) is untouched.
			{
				bind: "return",
				title: t("panel.agents.keymap.save"),
				group: "Agents",
				enabled: () => activeLevel() === "deep" || activeLevel() === "limitEdit",
				run: () => {
					if (activeLevel() === "deep") commitDeep(deepValue())
					else commitMaxRounds(limitValue())
				},
			},
			],
		}
	})

	// ---- layer rendering ----
	function statusLine() {
		return (
			<Show when={status() !== undefined}>
				<text fg={theme().text.warning} wrapMode="none">
					{clipText(status()!, bodyWidth())}
				</text>
			</Show>
		)
	}

	function brokenLineView() {
		return (
			<Show when={brokenCount() > 0}>
				<text fg={theme().text.muted} wrapMode="none">
					{clipText(brokenLine(brokenCount()), bodyWidth())}
				</text>
			</Show>
		)
	}

	function renderLevel(level: PanelLevel): JSX.Element {
		switch (level) {
			case "table":
				return renderTable()
			case "fields":
				return renderFields()
			case "limits":
				return renderLimits()
			case "limitEdit":
				return renderLimitEditor()
			case "picker":
				return renderPicker()
			case "effort":
				return renderEffort()
			case "deep":
				return renderDeepEditor()
			case "viewer":
				return renderViewer()
		}
	}

	function renderTable(): JSX.Element {
		return (
			<FocusRoot>
				<PanelBody>
					<List
						items={agentTableItems(rows())}
						columns={agentTableColumns()}
						pageSize={PAGE_SIZE}
						width={bodyWidth()}
						query=""
						onQueryChange={() => {}}
						emptyLabel={t("panel.agents.empty.noAgents")}
						activeId={rows()[tableCursor()]?.name}
						onActiveChange={(id) => {
							const index = rows().findIndex((row) => row.name === id)
							if (index >= 0) {
								tableCursorTouched = true
								setTableCursor(clampStep(tableCursor(), index, rows().length))
							}
						}}
						onSelect={(item) => openFields(item.id)}
					/>
					{brokenLineView()}
					{statusLine()}
				</PanelBody>
				<PanelActions hint={t("panel.agents.hint.table")} />
			</FocusRoot>
		)
	}

	/** The kit's List wraps at both ends; /agents has always clamped. Recognise
	 * the one-step wrap and pin the cursor to the edge instead. */
	function clampStep(previous: number, next: number, count: number): number {
		if (count <= 1) return Math.max(0, Math.min(Math.max(0, count - 1), next))
		if (next === 0 && previous === count - 1) return count - 1
		if (next === count - 1 && previous === 0) return 0
		return next
	}

	function renderFields(): JSX.Element {
		const fieldContent = createMemo(() => {
			const row = agent()
			return row === undefined ? [] : agentFieldContent(row)
		})
		const fieldItems = createMemo(() => {
			const row = agent()
			return row === undefined ? [] : agentFieldItems(row)
		})
		return (
			<FocusRoot>
				<PanelBody>
					<Show when={agent() !== undefined} fallback={<text fg={theme().text.muted}>{t("panel.agents.fields.notFound")}</text>}>
						<For each={fieldContent()}>
							{(line) => (
								<text fg={theme().text.muted} wrapMode="none">
									{clipText(line === "" ? " " : line, bodyWidth())}
								</text>
							)}
						</For>
						<box height={1} flexShrink={0} />
						<List
							items={fieldItems()}
							columns={agentFieldColumns()}
							width={bodyWidth()}
							query=""
							onQueryChange={() => {}}
							activeId={fieldItems()[fieldCursor()]?.id}
							onActiveChange={(id) => {
								const index = fieldItems().findIndex((item) => item.id === id)
								if (index >= 0) setFieldCursor(index)
							}}
							onSelect={(item) => {
								const row = agent()
								if (row === undefined) return
								if (item.value === "enabled") void toggleEnabled(row)
								else if (item.value === "model") void openModelPicker()
								else if (item.value === "thinking") void openThinkingPicker()
								else if (item.value === "background") void toggleBackground()
								else openDeepEditor()
							}}
						/>
						{statusLine()}
					</Show>
				</PanelBody>
				<PanelActions hint={agent()?.external === true ? t("panel.agents.hint.fieldsExternal") : t("panel.agents.hint.fields")} />
			</FocusRoot>
		)
	}

	function renderLimits(): JSX.Element {
		const emptyCopy = () =>
			t("panel.agents.empty.dir", { dir: props.seam.agents?.dir?.() ?? "$DSH_HOME/agents" })
		return (
			<FocusRoot>
				<PanelBody>
					<Show when={agent() === undefined}>
						<text fg={theme().text.muted} wrapMode="none">
							{clipText(emptyCopy(), bodyWidth())}
						</text>
						<box height={1} flexShrink={0} />
					</Show>
					<List
						items={agentLimitsItems(limitsRows())}
						columns={agentFieldColumns()}
						width={bodyWidth()}
						query=""
						onQueryChange={() => {}}
						emptyLabel={t("panel.agents.empty.noLimits")}
						activeId={limitsRows()[limitsCursor()]?.key}
						onActiveChange={(id) => {
							const index = limitsRows().findIndex((row) => row.key === id)
							if (index >= 0) setLimitsCursor(index)
						}}
						onSelect={(item) => {
							if (item.value === "maxRounds") openMaxRoundsEditor()
							else if (item.value === "background") void toggleBackground()
							else openSettingsRow(item.value as "maxActiveSubagents" | "maxDepth")
						}}
					/>
					{brokenLineView()}
					{statusLine()}
				</PanelBody>
				<PanelActions hint={t("panel.agents.hint.limits")} />
			</FocusRoot>
		)
	}

	function renderLimitEditor(): JSX.Element {
		return (
			<PanelBody>
				<text fg={theme().text.muted} wrapMode="none">
					{t("panel.agents.limitEdit.hint")}
				</text>
				<Show when={limitError() !== undefined}>
					<text fg={theme().text.danger} wrapMode="none">
						{clipText(t("panel.agents.status.error", { error: limitError()! }), bodyWidth())}
					</text>
				</Show>
				<box height={1} flexShrink={0} />
				<box flexDirection="row" height={1} flexShrink={0}>
					<text fg={theme().text.accent} wrapMode="none">
						{"> "}
					</text>
					<input
						flexGrow={1}
						value={limitValue()}
						onInput={(value: string) => setLimitValue(value)}
						onSubmit={() => commitMaxRounds(limitValue())}
						ref={(renderable: Renderable) => {
							const attempt = () => {
								if (renderable.isDestroyed) return
								renderable.focus()
							}
							attempt()
							queueMicrotask(attempt)
							setTimeout(attempt, 1)
						}}
					/>
				</box>
				<PanelActions hint={t("panel.agents.hint.editor")} />
			</PanelBody>
		)
	}

	function renderDeepEditor(): JSX.Element {
		return (
			<PanelBody>
				<text fg={theme().text.muted} wrapMode="none">
					{t("panel.agents.deep.hint")}
				</text>
				<Show when={deepError() !== undefined}>
					<text fg={theme().text.danger} wrapMode="none">
						{clipText(t("panel.agents.status.error", { error: deepError()! }), bodyWidth())}
					</text>
				</Show>
				<Show when={deepError() === undefined && deepNotice() !== undefined}>
					<text fg={theme().text.muted} wrapMode="none">
						{clipText(deepNotice()!, bodyWidth())}
					</text>
				</Show>
				<box height={1} flexShrink={0} />
				<box flexDirection="row" height={1} flexShrink={0}>
					<text fg={theme().text.accent} wrapMode="none">
						{"> "}
					</text>
					<input
						flexGrow={1}
						value={deepValue()}
						onInput={(value: string) => setDeepValue(value)}
						onSubmit={() => commitDeep(deepValue())}
						ref={(renderable: InputRenderable) => {
							const attempt = () => {
								if (renderable.isDestroyed) return
								renderable.focus()
							}
							attempt()
							queueMicrotask(attempt)
							setTimeout(() => {
								if (renderable.isDestroyed) return
								renderable.focus()
								renderable.gotoLineEnd()
							}, 1)
						}}
					/>
				</box>
				<PanelActions hint={t("panel.agents.hint.editor")} />
			</PanelBody>
		)
	}

	function renderPicker(): JSX.Element {
		return (
			<FocusRoot>
				<PanelBody>
					<List
						items={agentPickerItems(models())}
						columns={agentPickerColumns()}
						pageSize={PAGE_SIZE}
						width={bodyWidth()}
						query=""
						onQueryChange={() => {}}
						emptyLabel={t("panel.agents.empty.noModels")}
						activeId={models()[pickerCursor()] === undefined ? undefined : `${models()[pickerCursor()]!.providerID}/${models()[pickerCursor()]!.modelID}`}
						onActiveChange={(id) => {
							const index = models().findIndex((model) => `${model.providerID}/${model.modelID}` === id)
							if (index >= 0) setPickerCursor(index)
						}}
						onSelect={(item) => void chooseModel(item.value!)}
					/>
				</PanelBody>
				<PanelActions hint={t("panel.agents.hint.navigate")} />
			</FocusRoot>
		)
	}

	function renderEffort(): JSX.Element {
		const items = () => agentEffortItems(efforts())
		return (
			<FocusRoot>
				<PanelBody>
					<List
						items={items()}
						columns={agentEffortColumns()}
						width={bodyWidth()}
						query=""
						onQueryChange={() => {}}
						emptyLabel={t("panel.agents.empty.noEffort")}
						activeId={items()[effortCursor()]?.id ?? "default"}
						onActiveChange={(id) => {
							const index = items().findIndex((item) => item.id === id)
							if (index >= 0) setEffortCursor(index)
						}}
						onSelect={(item) => void commitThinking(items().findIndex((entry) => entry.id === item.id))}
					/>
				</PanelBody>
				<PanelActions hint={t("panel.agents.hint.navigate")} />
			</FocusRoot>
		)
	}

	function renderViewer(): JSX.Element {
		const view = createMemo(() => viewerWindow(viewerBody(), viewerRows()))
		return (
			<PanelBody maxRows={viewerRows()}>
				<For each={view().lines}>
					{(line) => (
						<text fg={theme().text.muted} wrapMode="none">
							{clipText(line === "" ? " " : line, bodyWidth())}
						</text>
					)}
				</For>
				<Show when={view().hidden > 0}>
					<text fg={theme().text.faint} wrapMode="none">
						{clipText(t("panel.agents.viewer.moreLines", { count: String(view().hidden) }), bodyWidth())}
					</text>
				</Show>
			</PanelBody>
		)
	}

	return null
}
