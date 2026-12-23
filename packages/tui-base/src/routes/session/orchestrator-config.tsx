/**
 * Interactive configuration logic and `panel-kit` modal for
 * `@aiwayds/dsh-orchestrator`.
 *
 * Parity with web / desktop / `dsh-tui-pi`:
 * - Global defaults + per-workspace overrides (`workspaces[path]`).
 * - Planner & Executor route pickers excluding `dsh-orchestrator` itself.
 * - Independent Planner & Executor reasoning-effort pickers.
 * - Integer bounds validation for `executorStepCap`, `toolFailThreshold`,
 *   and `maxReviewRounds`.
 * - Minimal path ops (`diffOrchestratorOps`, `workspaceOrchestratorOps`) saved
 *   through revision-fenced `commitHostWrite`.
 * - Double-Esc guard when unsaved edits exist.
 */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core"
import {
	PanelActions,
	PanelBody,
	resolvePanelWidth,
	useControlKeys,
	usePanelTheme,
	usePanels,
	type PanelHandle,
} from "@aiwayds/dsh-opentui-kit"
import type {
	SeamProviderModel,
	SeamSettingsDocument,
	SeamSettingsOp,
	SessionSeam,
} from "../../seams/session"
import { commitHostWrite, currentHostRevision } from "./settings-panel"
import { Keymap } from "../../context/keymap"
import { t } from "../../i18n"
import { useThemeOptional } from "../../context/theme"

export const ORCHESTRATOR_CONFIG_NS = "dsh-orchestrator"
export const ORCHESTRATOR_PROVIDER = "dsh-orchestrator"
export const GLOBAL_SCOPE = "__global__"

export const ORCHESTRATOR_LIMITS = {
	executorStepCap: { min: 5, max: 500, fallback: 30 },
	toolFailThreshold: { min: 1, max: 20, fallback: 2 },
	maxReviewRounds: { min: 1, max: 10, fallback: 2 },
} as const

export type LimitKey = keyof typeof ORCHESTRATOR_LIMITS

export interface RouteConfigDraft {
	provider: string
	model: string
	effort: string
}

export interface OrchestratorConfigDraft {
	enabled: boolean
	workspaceScoped: boolean
	planner: RouteConfigDraft
	executor: RouteConfigDraft
	executorStepCap: number
	toolFailThreshold: number
	maxReviewRounds: number
}

export type WorkspaceOverridesMap = Record<string, Record<string, unknown>>

const ROLES = ["planner", "executor"] as const
const ROUTE_FIELDS = ["provider", "model", "effort"] as const

const LEAF_PATHS: ReadonlyArray<readonly string[]> = [
	["enabled"],
	["planner", "provider"],
	["planner", "model"],
	["planner", "effort"],
	["executor", "provider"],
	["executor", "model"],
	["executor", "effort"],
	["executorStepCap"],
	["toolFailThreshold"],
	["maxReviewRounds"],
]

// ---------------------------------------------------------------------------
// Module bridge (the /settings / /plugins / /history open-state pattern)
// ---------------------------------------------------------------------------

const [bridgeOpen, setBridgeOpen] = createSignal(false)
const [panelOpen, setPanelOpen] = createSignal(false)
export const orchestratorConfigPanelOpen = panelOpen

export function openOrchestratorConfigPanel(): void {
	setBridgeOpen(true)
}

export function useOrchestratorConfigOpenState() {
	onCleanup(() => setPanelOpen(false))
	return [orchestratorConfigPanelOpen, setPanelOpen] as const
}

// ---------------------------------------------------------------------------
// Pure normalization, validation & settings-op diffing
// ---------------------------------------------------------------------------

function isObj(raw: unknown): raw is Record<string, unknown> {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw)
}

function intOr(raw: unknown, fallback: number): number {
	return typeof raw === "number" && Number.isInteger(raw) ? raw : fallback
}

function normalizeRoute(raw: unknown, base?: RouteConfigDraft): RouteConfigDraft {
	const obj = isObj(raw) ? raw : {}
	return {
		provider: typeof obj.provider === "string" ? obj.provider : (base?.provider ?? ""),
		model: typeof obj.model === "string" ? obj.model : (base?.model ?? ""),
		effort: typeof obj.effort === "string" ? obj.effort : (base?.effort ?? ""),
	}
}

export function normalizeOrchestratorConfig(raw: unknown): OrchestratorConfigDraft {
	const obj = isObj(raw) ? raw : {}
	return {
		enabled: obj.enabled === true,
		workspaceScoped: obj.workspaceScoped === true,
		planner: normalizeRoute(obj.planner),
		executor: normalizeRoute(obj.executor),
		executorStepCap: intOr(obj.executorStepCap, ORCHESTRATOR_LIMITS.executorStepCap.fallback),
		toolFailThreshold: intOr(obj.toolFailThreshold, ORCHESTRATOR_LIMITS.toolFailThreshold.fallback),
		maxReviewRounds: intOr(obj.maxReviewRounds, ORCHESTRATOR_LIMITS.maxReviewRounds.fallback),
	}
}

export function workspaceScopedOf(raw: unknown): boolean {
	return isObj(raw) && raw.workspaceScoped === true
}

export function workspaceOverridesOf(raw: unknown): WorkspaceOverridesMap {
	if (!isObj(raw) || !isObj(raw.workspaces)) return {}
	const out: WorkspaceOverridesMap = {}
	for (const [key, entry] of Object.entries(raw.workspaces)) {
		if (key !== "" && isObj(entry)) out[key] = entry
	}
	return out
}

/** Resolve effective config for one workspace by merging its overrides over `base`. */
export function appliedWorkspaceConfig(
	base: OrchestratorConfigDraft,
	overrideRaw: unknown,
): OrchestratorConfigDraft {
	const ov = isObj(overrideRaw) ? overrideRaw : {}
	return {
		enabled: typeof ov.enabled === "boolean" ? ov.enabled : base.enabled,
		workspaceScoped: base.workspaceScoped,
		planner: normalizeRoute(ov.planner, base.planner),
		executor: normalizeRoute(ov.executor, base.executor),
		executorStepCap: intOr(ov.executorStepCap, base.executorStepCap),
		toolFailThreshold: intOr(ov.toolFailThreshold, base.toolFailThreshold),
		maxReviewRounds: intOr(ov.maxReviewRounds, base.maxReviewRounds),
	}
}

export function matchWorkspaceKey(overrides: WorkspaceOverridesMap, cwd: string): string | undefined {
	if (cwd === "") return undefined
	const norm = cwd.replace(/\/+$/, "")
	let best: string | undefined
	for (const key of Object.keys(overrides)) {
		const candidate = key.replace(/\/+$/, "")
		if (candidate === "") continue
		if (norm === candidate || norm.startsWith(`${candidate}/`)) {
			if (best === undefined || key.length > best.length) best = key
		}
	}
	return best
}

export function sameRouteConfig(a: RouteConfigDraft, b: RouteConfigDraft): boolean {
	return a.provider === b.provider && a.model === b.model && a.effort === b.effort
}

export function isRouteReady(route: RouteConfigDraft): boolean {
	return route.provider !== "" && route.model !== "" && route.provider !== ORCHESTRATOR_PROVIDER
}

export function formatOrchestratorRoute(route: RouteConfigDraft): string {
	if (route.provider === "" || route.model === "") return t("orchestrator.config.notConfigured")
	return `${route.provider}/${route.model}${route.effort === "" ? "" : ` (${route.effort})`}`
}

/** Validate a draft before saving; returns `[]` when valid. */
export function validateOrchestratorConfig(values: OrchestratorConfigDraft): string[] {
	const errors: string[] = []
	const needsRoutes =
		values.enabled
		|| ROLES.some((role) => {
			const r = values[role]
			return r.provider !== "" || r.model !== "" || r.effort !== ""
		})
	if (needsRoutes) {
		for (const role of ROLES) {
			const route = values[role]
			if (!isRouteReady(route)) {
				errors.push(
					route.provider === ORCHESTRATOR_PROVIDER
						? `${role}: ${t("orchestrator.config.errSelf")}`
						: `${role}: ${t("orchestrator.config.errRoutes")}`,
				)
			}
		}
		if (errors.length === 0 && sameRouteConfig(values.planner, values.executor)) {
			errors.push(t("orchestrator.config.errSame"))
		}
	}
	const limitLabels: Record<LimitKey, string> = {
		executorStepCap: t("orchestrator.config.field.executorStepCap"),
		toolFailThreshold: t("orchestrator.config.field.toolFailThreshold"),
		maxReviewRounds: t("orchestrator.config.field.maxReviewRounds"),
	}
	for (const [key, bounds] of Object.entries(ORCHESTRATOR_LIMITS) as Array<[LimitKey, { min: number; max: number }]>) {
		const val = values[key]
		if (!Number.isInteger(val) || val < bounds.min || val > bounds.max) {
			errors.push(
				`${limitLabels[key]}: ${t("orchestrator.config.errRange", {
					min: String(bounds.min),
					max: String(bounds.max),
				})}`,
			)
		}
	}
	return errors
}

function leafAt(values: unknown, path: readonly string[]): unknown {
	let node: unknown = values
	for (const key of path) {
		if (!isObj(node)) return undefined
		node = node[key]
	}
	return node
}

/** Minimal `set` ops for global-layer edits. */
export function diffOrchestratorOps(
	accepted: OrchestratorConfigDraft,
	next: OrchestratorConfigDraft,
): SeamSettingsOp[] {
	const ops: SeamSettingsOp[] = []
	const put = (path: string[], value: unknown, previous: unknown) => {
		if (JSON.stringify(value) !== JSON.stringify(previous)) {
			ops.push({ op: "set", path, value })
		}
	}
	put(["enabled"], next.enabled, accepted.enabled)
	put(["workspaceScoped"], next.workspaceScoped, accepted.workspaceScoped)
	for (const role of ROLES) {
		for (const field of ROUTE_FIELDS) {
			put([role, field], next[role][field], accepted[role][field])
		}
	}
	for (const key of Object.keys(ORCHESTRATOR_LIMITS) as LimitKey[]) {
		put([key], next[key], accepted[key])
	}
	return ops
}

/**
 * Minimal `set`/`unset` ops for one workspace override layer (`workspaces[path]`).
 * Unsets leaves reverted back to the global value, and drops the workspace entry
 * altogether when every leaf is unset.
 */
export function workspaceOrchestratorOps(
	base: OrchestratorConfigDraft,
	path: string,
	next: OrchestratorConfigDraft,
	previousOverride: unknown,
): SeamSettingsOp[] {
	const ops: SeamSettingsOp[] = []
	for (const leaf of LEAF_PATHS) {
		const value = leafAt(next, leaf)
		const before = leafAt(previousOverride, leaf)
		if (before !== undefined && JSON.stringify(before) === JSON.stringify(value)) continue
		if (JSON.stringify(value) === JSON.stringify(leafAt(base, leaf))) {
			if (before !== undefined) ops.push({ op: "unset", path: ["workspaces", path, ...leaf] })
			continue
		}
		ops.push({ op: "set", path: ["workspaces", path, ...leaf], value })
	}
	if (ops.length > 0 && ops.every((op) => op.op === "unset")) {
		ops.push({ op: "unset", path: ["workspaces", path] })
	}
	return ops
}

/** True when `settings.describe()` exposes `dsh-orchestrator`. */
export function hasOrchestratorSettings(doc: SeamSettingsDocument | undefined): boolean {
	return doc?.namespaces.some((ns) => ns.ns === ORCHESTRATOR_CONFIG_NS) === true
}

/**
 * Enable `dsh-orchestrator` automatically once both distinct routes are
 * configured, unless the operator explicitly toggled `enabled` in this edit
 * pass. Mirrors `dsh-orchestrator`'s own `/orchestrator config` wizard.
 */
export function autoEnableIfReady(
	draft: OrchestratorConfigDraft,
	enabledExplicitlySet: boolean,
): OrchestratorConfigDraft {
	if (
		!enabledExplicitlySet &&
		!draft.enabled &&
		isRouteReady(draft.planner) &&
		isRouteReady(draft.executor) &&
		!sameRouteConfig(draft.planner, draft.executor)
	) {
		return { ...draft, enabled: true }
	}
	return draft
}

/**
 * Resolve settings mutation ops to flip `enabled: true` when routes are already
 * configured & distinct in `doc`, or `undefined` when already enabled or
 * unconfigured. Used by `/orchestrator on` when `dsh-orchestrator` rejects
 * activation solely because `enabled` defaulted to `false`.
 */
export function enableOrchestratorOpsForDoc(
	doc: SeamSettingsDocument | undefined,
	cwd: string,
): { ops: SeamSettingsOp[]; revision: number | undefined } | undefined {
	const desc = doc?.namespaces.find((entry) => entry.ns === ORCHESTRATOR_CONFIG_NS)
	if (desc === undefined) return undefined
	const raw = isObj(desc.value) ? desc.value : {}
	const scoped = workspaceScopedOf(raw)
	const overrides = workspaceOverridesOf(raw)
	const globalDraft = normalizeOrchestratorConfig(raw)
	const scopedPath = scoped ? matchWorkspaceKey(overrides, cwd) : undefined
	const previousOverride = scopedPath === undefined ? undefined : (overrides[scopedPath] ?? {})
	const effective = scopedPath === undefined ? globalDraft : appliedWorkspaceConfig(globalDraft, previousOverride)
	if (effective.enabled) return undefined
	if (!isRouteReady(effective.planner) || !isRouteReady(effective.executor)) return undefined
	if (sameRouteConfig(effective.planner, effective.executor)) return undefined
	return {
		ops: [
			{
				op: "set",
				path: scopedPath !== undefined ? ["workspaces", scopedPath, "enabled"] : ["enabled"],
				value: true,
			},
		],
		revision: desc.revision,
	}
}

export function filterSelectableOrchestratorModels(catalog: readonly SeamProviderModel[]): SeamProviderModel[] {
	return catalog.filter((m) => m.providerID !== ORCHESTRATOR_PROVIDER)
}

// ---------------------------------------------------------------------------
// Interactive panel-kit modal component
// ---------------------------------------------------------------------------

type FieldId =
	| "scope"
	| "enabled"
	| "workspaceScoped"
	| "planner"
	| "plannerEffort"
	| "executor"
	| "executorEffort"
	| "executorStepCap"
	| "toolFailThreshold"
	| "maxReviewRounds"
	| "save"
	| "reset"

type ConfigView = "main" | "scope" | "model" | "effort" | "number" | "workspacePath"

interface ConfigFieldRow {
	id: FieldId
	label: string
	value: string
	editable: boolean
}

function clampCursorIndex(next: number, total: number): number {
	if (total <= 0) return 0
	return Math.max(0, Math.min(next, total - 1))
}

/** Keep the highlighted list item visible inside its `<scrollbox>` viewport. */
function syncScrollBoxToCursor(box: ScrollBoxRenderable | undefined, index: number, total: number): void {
	if (box === undefined || box.isDestroyed || total <= 0) return
	const clamped = clampCursorIndex(index, total)
	const child = box.getChildren()[clamped]
	if (child !== undefined) {
		box.scrollChildIntoView(child, { align: "nearest" })
		return
	}
	const vpHeight = Math.max(1, box.viewport.height || box.height || 1)
	const top = box.scrollTop
	if (clamped < top) {
		box.scrollTo(clamped)
	} else if (clamped >= top + vpHeight) {
		box.scrollTo(clamped - vpHeight + 1)
	}
}

function ConfigFieldLine(props: {
	row: ConfigFieldRow
	selected: boolean
	dirtyField?: boolean
	onSelect?: () => void
}): JSX.Element {
	const kitTheme = usePanelTheme()
	const fgLabel = () => (props.selected ? kitTheme().text.accent : kitTheme().text.base)
	const fgVal = () => (props.row.editable ? kitTheme().text.code : kitTheme().text.muted)
	return (
		<box
			height={1}
			flexShrink={0}
			width="100%"
			flexDirection="row"
			gap={2}
			{...(props.onSelect !== undefined ? { onMouseUp: props.onSelect } : {})}
		>
			<text fg={fgLabel()} wrapMode="none">
				{`${props.selected ? "› " : "  "}${props.row.label}`}
			</text>
			<text fg={fgVal()} wrapMode="none">
				{props.row.value}
			</text>
		</box>
	)
}

function OrchestratorConfigBody(props: {
	seam: SessionSeam
	cwd?: string
	layerHandle: PanelHandle | undefined
	onRequestClose: () => void
}): JSX.Element {
	const kitTheme = usePanelTheme()
	const theme = useThemeOptional()
	const dimensions = useTerminalDimensions()

	const [doc, setDoc] = createSignal<SeamSettingsDocument | undefined>(undefined)
	const [loading, setLoading] = createSignal(true)
	const [saving, setSaving] = createSignal(false)
	const [scope, setScope] = createSignal<string>(GLOBAL_SCOPE)
	const [draft, setDraft] = createSignal<OrchestratorConfigDraft | undefined>(undefined)
	const [status, setStatus] = createSignal<string | undefined>(undefined)
	const [statusKind, setStatusKind] = createSignal<"info" | "warn" | "error">("info")
	const [confirmEsc, setConfirmEsc] = createSignal(false)
	const [enabledExplicitlySet, setEnabledExplicitlySet] = createSignal(false)

	const [view, setView] = createSignal<ConfigView>("main")
	const [cursor, setCursor] = createSignal(0)

	// Subview states
	const [scopeCursor, setScopeCursor] = createSignal(0)
	const [pickingRole, setPickingRole] = createSignal<"planner" | "executor">("planner")
	const [modelOptions, setModelOptions] = createSignal<SeamProviderModel[]>([])
	const [modelFilter, setModelFilter] = createSignal("")
	const [modelCursor, setModelCursor] = createSignal(0)
	const [effortOptions, setEffortOptions] = createSignal<string[]>([])
	const [effortCursor, setEffortCursor] = createSignal(0)
	const [editingLimitKey, setEditingLimitKey] = createSignal<LimitKey>("executorStepCap")
	const [textInput, setTextInput] = createSignal("")
	let inputBox: { focus(): void; isDestroyed?: boolean } | undefined
	let mainScroll: ScrollBoxRenderable | undefined
	let scopeScroll: ScrollBoxRenderable | undefined
	let modelScroll: ScrollBoxRenderable | undefined
	let effortScroll: ScrollBoxRenderable | undefined

	const activeCwd = () => props.cwd ?? process.cwd()

	const descriptor = createMemo(() =>
		doc()?.namespaces.find((entry) => entry.ns === ORCHESTRATOR_CONFIG_NS),
	)
	const writable = createMemo(() => doc()?.writable === true && descriptor() !== undefined)

	const layers = createMemo(() => {
		const raw = descriptor()?.value
		const rawObj = isObj(raw) ? raw : {}
		const scoped = workspaceScopedOf(rawObj)
		const overrides = workspaceOverridesOf(rawObj)
		const globalDraft = normalizeOrchestratorConfig(rawObj)
		const scopedPath = scoped && scope() !== GLOBAL_SCOPE ? scope() : undefined
		const previousOverride = scopedPath === undefined ? undefined : (overrides[scopedPath] ?? {})
		const accepted = scopedPath === undefined
			? globalDraft
			: appliedWorkspaceConfig(globalDraft, previousOverride)
		const values = draft() ?? accepted
		const ops =
			scopedPath === undefined
				? diffOrchestratorOps(accepted, values)
				: workspaceOrchestratorOps(globalDraft, scopedPath, values, previousOverride)
		return {
			scoped,
			overrides,
			globalDraft,
			scopedPath,
			previousOverride,
			accepted,
			values,
			ops,
			dirty: ops.length > 0,
		}
	})

	async function reloadDocument(): Promise<void> {
		setLoading(true)
		try {
			const next = await props.seam.settings?.describe()
			setDoc(next)
			const desc = next?.namespaces.find((entry) => entry.ns === ORCHESTRATOR_CONFIG_NS)
			const raw = desc?.value
			if (scope() === GLOBAL_SCOPE && workspaceScopedOf(raw)) {
				const matched = matchWorkspaceKey(workspaceOverridesOf(raw), activeCwd())
				if (matched !== undefined) setScope(matched)
			}
			if (desc === undefined) {
				setStatus(t("orchestrator.config.unavailable"))
				setStatusKind("warn")
			}
			setEnabledExplicitlySet(false)
		} catch (error) {
			setStatus(error instanceof Error ? error.message : String(error))
			setStatusKind("error")
		} finally {
			setLoading(false)
		}
	}

	onMount(() => {
		void reloadDocument()
	})

	const fieldRows = createMemo<ConfigFieldRow[]>(() => {
		const current = layers()
		const vals = current.values
		const scopeLabel =
			current.scopedPath === undefined
				? t("orchestrator.config.scope.global")
				: t("orchestrator.config.scope.workspace", { path: current.scopedPath })
		const rows: ConfigFieldRow[] = []
		if (current.scoped || current.scopedPath !== undefined) {
			rows.push({
				id: "scope",
				label: t("orchestrator.config.field.scope"),
				value: scopeLabel,
				editable: true,
			})
		}
		rows.push({
			id: "enabled",
			label: t("orchestrator.config.field.enabled"),
			value: vals.enabled ? t("orchestrator.config.on") : t("orchestrator.config.off"),
			editable: true,
		})
		if (current.scopedPath === undefined) {
			rows.push({
				id: "workspaceScoped",
				label: t("orchestrator.config.field.workspaceScoped"),
				value: vals.workspaceScoped ? t("orchestrator.config.on") : t("orchestrator.config.off"),
				editable: true,
			})
		}
		rows.push(
			{
				id: "planner",
				label: t("orchestrator.config.field.planner"),
				value:
					vals.planner.provider !== "" && vals.planner.model !== ""
						? `${vals.planner.provider}/${vals.planner.model}`
						: t("orchestrator.config.notConfigured"),
				editable: true,
			},
			{
				id: "plannerEffort",
				label: t("orchestrator.config.field.plannerEffort"),
				value: vals.planner.effort !== "" ? vals.planner.effort : t("orchestrator.config.effortDefault"),
				editable: vals.planner.model !== "",
			},
			{
				id: "executor",
				label: t("orchestrator.config.field.executor"),
				value:
					vals.executor.provider !== "" && vals.executor.model !== ""
						? `${vals.executor.provider}/${vals.executor.model}`
						: t("orchestrator.config.notConfigured"),
				editable: true,
			},
			{
				id: "executorEffort",
				label: t("orchestrator.config.field.executorEffort"),
				value: vals.executor.effort !== "" ? vals.executor.effort : t("orchestrator.config.effortDefault"),
				editable: vals.executor.model !== "",
			},
			{
				id: "executorStepCap",
				label: t("orchestrator.config.field.executorStepCap"),
				value: String(vals.executorStepCap),
				editable: true,
			},
			{
				id: "toolFailThreshold",
				label: t("orchestrator.config.field.toolFailThreshold"),
				value: String(vals.toolFailThreshold),
				editable: true,
			},
			{
				id: "maxReviewRounds",
				label: t("orchestrator.config.field.maxReviewRounds"),
				value: String(vals.maxReviewRounds),
				editable: true,
			},
			{
				id: "save",
				label: t("orchestrator.config.action.save"),
				value: current.dirty ? t("orchestrator.config.dirtyBadge") : t("orchestrator.config.cleanBadge"),
				editable: current.dirty && writable(),
			},
			{
				id: "reset",
				label:
					current.scopedPath !== undefined
						? t("orchestrator.config.action.resetWorkspace")
						: t("orchestrator.config.action.discard"),
				value: "",
				editable: current.dirty || current.scopedPath !== undefined,
			},
		)
		return rows
	})

	const scopeChoices = createMemo(() => {
		const current = layers()
		const list: Array<{ id: string; label: string; deletable: boolean }> = [
			{ id: GLOBAL_SCOPE, label: t("orchestrator.config.scope.global"), deletable: false },
		]
		const cwdPath = activeCwd()
		if (cwdPath !== "" && current.overrides[cwdPath] === undefined) {
			list.push({ id: cwdPath, label: t("orchestrator.config.scope.currentDir", { path: cwdPath }), deletable: false })
		}
		for (const key of Object.keys(current.overrides)) {
			list.push({ id: key, label: key, deletable: true })
		}
		list.push({ id: "__add__", label: t("orchestrator.config.scope.add"), deletable: false })
		return list
	})

	const filteredModels = createMemo(() => {
		const q = modelFilter().trim().toLowerCase()
		const rows = modelOptions()
		if (q === "") return rows
		return rows.filter((m) => `${m.providerID}/${m.modelID}`.toLowerCase().includes(q))
	})

	function mutateDraft(updater: (next: OrchestratorConfigDraft) => void) {
		setConfirmEsc(false)
		setStatus(undefined)
		const base = layers().values
		const copy: OrchestratorConfigDraft = {
			...base,
			planner: { ...base.planner },
			executor: { ...base.executor },
		}
		updater(copy)
		setDraft(copy)
	}

	async function saveDraft(): Promise<void> {
		if (saving()) return
		const current = layers()
		if (!writable()) {
			setStatus(t("settings.error.hostNotWritable"))
			setStatusKind("warn")
			return
		}
		if (current.ops.length === 0) {
			setStatus(t("orchestrator.config.noChanges"))
			setStatusKind("info")
			return
		}
		const errors = validateOrchestratorConfig(current.values)
		if (errors.length > 0) {
			setStatus(errors[0]!)
			setStatusKind("error")
			return
		}
		const face = props.seam.settings
		if (face === undefined) {
			setStatus(t("settings.error.hostFaceUnavailable"))
			setStatusKind("error")
			return
		}
		setSaving(true)
		try {
			const outcome = await commitHostWrite({
				mutate: (ns, ops, rev) => face.mutate(ns, ops, rev),
				describe: () => face.describe(),
				ns: ORCHESTRATOR_CONFIG_NS,
				ops: current.ops,
				revision: currentHostRevision(doc(), ORCHESTRATOR_CONFIG_NS),
			})
			if (outcome.document !== undefined) setDoc(outcome.document)
			if (!outcome.result.ok) {
				setStatus(outcome.result.error ?? t("settings.error.conflictStill"))
				setStatusKind("error")
				return
			}
			setDraft(undefined)
			setConfirmEsc(false)
			setEnabledExplicitlySet(false)
			setStatus(t("orchestrator.config.saved"))
			setStatusKind("info")
		} catch (error) {
			setStatus(error instanceof Error ? error.message : String(error))
			setStatusKind("error")
		} finally {
			setSaving(false)
		}
	}

	async function openModelPicker(role: "planner" | "executor"): Promise<void> {
		setPickingRole(role)
		setModelFilter("")
		setModelCursor(0)
		try {
			const catalog = await props.seam.modelCatalog()
			const eligible = filterSelectableOrchestratorModels(catalog)
			if (eligible.length === 0) {
				setStatus(t("command.model.emptyCatalog"))
				setStatusKind("warn")
				return
			}
			setModelOptions(eligible)
			const cur = layers().values[role]
			const matchIdx = eligible.findIndex((m) => m.providerID === cur.provider && m.modelID === cur.model)
			setModelCursor(matchIdx >= 0 ? matchIdx : 0)
			setView("model")
		} catch (error) {
			setStatus(error instanceof Error ? error.message : String(error))
			setStatusKind("error")
		}
	}

	async function openEffortPicker(role: "planner" | "executor"): Promise<void> {
		const route = layers().values[role]
		if (route.provider === "" || route.model === "") {
			setStatus(t("orchestrator.config.selectModelFirst"))
			setStatusKind("warn")
			return
		}
		let list: string[] = []
		try {
			const ladder = (await props.seam.thinking?.effortsFor?.(route.provider, route.model)) ?? []
			list = ladder.map((item) => item.id)
		} catch {
			list = []
		}
		if (list.length === 0) {
			setStatus(t("orchestrator.config.noEfforts"))
			setStatusKind("info")
			setView("main")
			return
		}
		const choices = ["", ...list]
		setPickingRole(role)
		setEffortOptions(choices)
		const idx = choices.indexOf(route.effort)
		setEffortCursor(idx >= 0 ? idx : 0)
		setView("effort")
	}

	async function selectPickedModel(picked: SeamProviderModel): Promise<void> {
		const role = pickingRole()
		const explicitEnabled = enabledExplicitlySet()
		mutateDraft((next) => {
			next[role] = {
				provider: picked.providerID,
				model: picked.modelID,
				effort: "",
			}
			const updated = autoEnableIfReady(next, explicitEnabled)
			next.enabled = updated.enabled
		})
		await openEffortPicker(role)
	}

	async function removeWorkspaceOverride(path: string): Promise<void> {
		const face = props.seam.settings
		if (face === undefined || !writable()) return
		setSaving(true)
		try {
			const outcome = await commitHostWrite({
				mutate: (ns, ops, rev) => face.mutate(ns, ops, rev),
				describe: () => face.describe(),
				ns: ORCHESTRATOR_CONFIG_NS,
				ops: [{ op: "unset", path: ["workspaces", path] }],
				revision: currentHostRevision(doc(), ORCHESTRATOR_CONFIG_NS),
			})
			if (outcome.document !== undefined) setDoc(outcome.document)
			if (scope() === path) setScope(GLOBAL_SCOPE)
			setDraft(undefined)
			setEnabledExplicitlySet(false)
			setStatus(t("orchestrator.config.workspaceRemoved", { path }))
			setStatusKind("info")
		} catch (error) {
			setStatus(error instanceof Error ? error.message : String(error))
			setStatusKind("error")
		} finally {
			setSaving(false)
		}
	}

	function resetCurrentScope(): void {
		const current = layers()
		if (draft() !== undefined && current.scopedPath === undefined) {
			setDraft(undefined)
			setConfirmEsc(false)
			setEnabledExplicitlySet(false)
			setStatus(t("orchestrator.config.discarded"))
			setStatusKind("info")
			return
		}
		if (current.scopedPath !== undefined) {
			setDraft({
				...current.globalDraft,
				planner: { ...current.globalDraft.planner },
				executor: { ...current.globalDraft.executor },
			})
			setConfirmEsc(false)
			setEnabledExplicitlySet(false)
			setStatus(t("orchestrator.config.workspaceResetStaged"))
			setStatusKind("info")
		}
	}

	function activateRow(row: ConfigFieldRow | undefined): void {
		if (row === undefined) return
		switch (row.id) {
			case "scope":
				setScopeCursor(0)
				setView("scope")
				return
			case "enabled":
				setEnabledExplicitlySet(true)
				mutateDraft((next) => {
					next.enabled = !next.enabled
				})
				return
			case "workspaceScoped":
				mutateDraft((next) => {
					next.workspaceScoped = !next.workspaceScoped
				})
				return
			case "planner":
				void openModelPicker("planner")
				return
			case "executor":
				void openModelPicker("executor")
				return
			case "plannerEffort":
				void openEffortPicker("planner")
				return
			case "executorEffort":
				void openEffortPicker("executor")
				return
			case "executorStepCap":
			case "toolFailThreshold":
			case "maxReviewRounds": {
				const key = row.id
				setEditingLimitKey(key)
				setTextInput(String(layers().values[key]))
				setView("number")
				return
			}
			case "save":
				void saveDraft()
				return
			case "reset":
				resetCurrentScope()
				return
		}
	}

	function handleMainEscape(): void {
		const current = layers()
		if (current.dirty && !confirmEsc()) {
			setConfirmEsc(true)
			setStatus(t("orchestrator.config.unsavedEsc"))
			setStatusKind("warn")
			return
		}
		setDraft(undefined)
		setConfirmEsc(false)
		props.onRequestClose()
	}

	function submitNumberInput(): void {
		const key = editingLimitKey()
		const bounds = ORCHESTRATOR_LIMITS[key]
		const parsed = Number(textInput().trim())
		if (!Number.isInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
			setStatus(
				t("orchestrator.config.errRange", { min: String(bounds.min), max: String(bounds.max) }),
			)
			setStatusKind("error")
			return
		}
		mutateDraft((next) => {
			next[key] = parsed
		})
		setView("main")
	}

	function submitWorkspacePath(): void {
		const clean = textInput().trim()
		if (clean !== "") {
			setScope(clean)
			setDraft(undefined)
			setEnabledExplicitlySet(false)
		}
		setView("main")
	}

	const registerKeys = useControlKeys()
	onMount(() => {
		const dispose = registerKeys({
			up: () => {
				if (view() === "main") {
					setCursor((i) => (i - 1 + fieldRows().length) % Math.max(1, fieldRows().length))
					return true
				}
				if (view() === "scope") {
					setScopeCursor((i) => (i - 1 + scopeChoices().length) % Math.max(1, scopeChoices().length))
					return true
				}
				if (view() === "model") {
					setModelCursor((i) => (i - 1 + filteredModels().length) % Math.max(1, filteredModels().length))
					return true
				}
				if (view() === "effort") {
					setEffortCursor((i) => (i - 1 + effortOptions().length) % Math.max(1, effortOptions().length))
					return true
				}
				return false
			},
			down: () => {
				if (view() === "main") {
					setCursor((i) => (i + 1) % Math.max(1, fieldRows().length))
					return true
				}
				if (view() === "scope") {
					setScopeCursor((i) => (i + 1) % Math.max(1, scopeChoices().length))
					return true
				}
				if (view() === "model") {
					setModelCursor((i) => (i + 1) % Math.max(1, filteredModels().length))
					return true
				}
				if (view() === "effort") {
					setEffortCursor((i) => (i + 1) % Math.max(1, effortOptions().length))
					return true
				}
				return false
			},
			enter: () => {
				if (view() === "main") {
					activateRow(fieldRows()[cursor()])
					return true
				}
				if (view() === "scope") {
					const picked = scopeChoices()[scopeCursor()]
					if (picked === undefined) return true
					if (picked.id === "__add__") {
						setTextInput(activeCwd())
						setView("workspacePath")
						return true
					}
					setScope(picked.id)
					setDraft(undefined)
					setConfirmEsc(false)
					setEnabledExplicitlySet(false)
					setView("main")
					return true
				}
				if (view() === "model") {
					const picked = filteredModels()[modelCursor()]
					if (picked !== undefined) void selectPickedModel(picked)
					return true
				}
				if (view() === "effort") {
					const choice = effortOptions()[effortCursor()]
					if (choice !== undefined) {
						const role = pickingRole()
						const explicitEnabled = enabledExplicitlySet()
						mutateDraft((next) => {
							next[role] = { ...next[role], effort: choice }
							const updated = autoEnableIfReady(next, explicitEnabled)
							next.enabled = updated.enabled
						})
					}
					setView("main")
					return true
				}
				return false
			},
			space: () => {
				if (view() === "main") {
					activateRow(fieldRows()[cursor()])
					return true
				}
				return false
			},
			escape: () => {
				if (view() === "model" && modelFilter() !== "") {
					setModelFilter("")
					setModelCursor(0)
					modelScroll?.scrollTo(0)
					return true
				}
				if (view() !== "main") {
					setView("main")
					return true
				}
				handleMainEscape()
				return true
			},
		})
		if (dispose !== undefined) onCleanup(dispose)
	})

	const maxListRows = createMemo(() => Math.max(4, dimensions().height - 13))
	const modelViewportRows = createMemo(() =>
		Math.max(4, Math.min(Math.max(1, filteredModels().length), Math.max(4, maxListRows() - 3))),
	)

	function stepActiveCursor(delta: number, edge?: "start" | "end"): void {
		const v = view()
		if (v === "main") {
			const total = fieldRows().length
			const next = edge === "start" ? 0 : edge === "end" ? total - 1 : cursor() + delta
			setCursor(clampCursorIndex(next, total))
			return
		}
		if (v === "scope") {
			const total = scopeChoices().length
			const next = edge === "start" ? 0 : edge === "end" ? total - 1 : scopeCursor() + delta
			setScopeCursor(clampCursorIndex(next, total))
			return
		}
		if (v === "model") {
			const total = filteredModels().length
			const next = edge === "start" ? 0 : edge === "end" ? total - 1 : modelCursor() + delta
			setModelCursor(clampCursorIndex(next, total))
			return
		}
		if (v === "effort") {
			const total = effortOptions().length
			const next = edge === "start" ? 0 : edge === "end" ? total - 1 : effortCursor() + delta
			setEffortCursor(clampCursorIndex(next, total))
		}
	}

	Keymap.createLayer(() => ({
		mode: "global",
		enabled: props.layerHandle?.ownsInput() === true && (view() === "main" || view() === "scope"),
		commands: [
			{
				bind: "s",
				title: t("orchestrator.config.action.save"),
				group: "Orchestrator",
				run: () => void saveDraft(),
			},
			{
				bind: "r",
				title: t("orchestrator.config.action.discard"),
				group: "Orchestrator",
				run: () => resetCurrentScope(),
			},
			{
				bind: "d",
				title: t("orchestrator.config.scope.remove"),
				group: "Orchestrator",
				run: () => {
					if (view() === "scope") {
						const item = scopeChoices()[scopeCursor()]
						if (item !== undefined && item.deletable) {
							void removeWorkspaceOverride(item.id)
							setView("main")
						}
					}
				},
			},
		],
	}))

	Keymap.createLayer(() => ({
		mode: "global",
		enabled:
			props.layerHandle?.ownsInput() === true
			&& (view() === "main" || view() === "scope" || view() === "model" || view() === "effort"),
		commands: [
			{
				bind: "pageup",
				title: "Page Up",
				group: "Orchestrator",
				run: () => stepActiveCursor(-Math.max(1, (view() === "model" ? modelViewportRows() : maxListRows()) - 1)),
			},
			{
				bind: "pagedown",
				title: "Page Down",
				group: "Orchestrator",
				run: () => stepActiveCursor(Math.max(1, (view() === "model" ? modelViewportRows() : maxListRows()) - 1)),
			},
			{
				bind: "home",
				title: "Top",
				group: "Orchestrator",
				run: () => stepActiveCursor(0, "start"),
			},
			{
				bind: "end",
				title: "Bottom",
				group: "Orchestrator",
				run: () => stepActiveCursor(0, "end"),
			},
		],
	}))

	createEffect(() => {
		const len = filteredModels().length
		if (len === 0) {
			if (modelCursor() !== 0) setModelCursor(0)
		} else if (modelCursor() >= len) {
			setModelCursor(len - 1)
		}
	})

	createEffect(() => {
		if (loading() || view() !== "main") return
		syncScrollBoxToCursor(mainScroll, cursor(), fieldRows().length)
	})
	createEffect(() => {
		if (loading() || view() !== "scope") return
		syncScrollBoxToCursor(scopeScroll, scopeCursor(), scopeChoices().length)
	})
	createEffect(() => {
		if (loading() || view() !== "model") return
		syncScrollBoxToCursor(modelScroll, modelCursor(), filteredModels().length)
	})
	createEffect(() => {
		if (loading() || view() !== "effort") return
		syncScrollBoxToCursor(effortScroll, effortCursor(), effortOptions().length)
	})

	const statusColor = () => {
		const kind = statusKind()
		if (kind === "error") return theme?.text.feedback.error.base ?? kitTheme().text.danger ?? "#f7768e"
		if (kind === "warn") return theme?.text.feedback.warning.base ?? kitTheme().text.warning ?? "#e0af68"
		return theme?.text.feedback.success.base ?? kitTheme().text.accent ?? "#9ece6a"
	}

	const focusInput = (el: BoxRenderable | { focus(): void; isDestroyed?: boolean } | undefined) => {
		inputBox = el as { focus(): void; isDestroyed?: boolean } | undefined
		setTimeout(() => {
			if (inputBox !== undefined && inputBox.isDestroyed !== true) inputBox.focus()
		}, 1)
	}

	const bodyWidth = createMemo(() => Math.max(24, resolvePanelWidth("xlarge", undefined, dimensions().width) - 6))

	return (
		<box flexDirection="column" flexGrow={1}>
			<PanelBody>
				<Show when={!loading()} fallback={<text fg={kitTheme().text.muted}>{t("settings.loading")}</text>}>
					<Show when={view() === "main"}>
						<scrollbox
							ref={(el: ScrollBoxRenderable) => {
								mainScroll = el
								queueMicrotask(() => syncScrollBoxToCursor(el, cursor(), fieldRows().length))
							}}
							scrollX={false}
							scrollY={true}
							height={Math.max(1, Math.min(fieldRows().length, maxListRows()))}
							width={bodyWidth()}
						>
							<For each={fieldRows()}>
								{(row, idx) => (
									<ConfigFieldLine
										row={row}
										selected={idx() === cursor()}
										onSelect={() => {
											setCursor(idx())
											activateRow(row)
										}}
									/>
								)}
							</For>
						</scrollbox>
					</Show>

					<Show when={view() === "scope"}>
						<box flexDirection="column">
							<text fg={kitTheme().text.accent}>{t("orchestrator.config.scope.title")}</text>
							<scrollbox
								ref={(el: ScrollBoxRenderable) => {
									scopeScroll = el
									queueMicrotask(() => syncScrollBoxToCursor(el, scopeCursor(), scopeChoices().length))
								}}
								scrollX={false}
								scrollY={true}
								height={Math.max(1, Math.min(scopeChoices().length, Math.max(4, maxListRows() - 1)))}
								width={bodyWidth()}
							>
								<For each={scopeChoices()}>
									{(choice, idx) => (
										<box
											height={1}
											flexShrink={0}
											width="100%"
											onMouseUp={() => {
												setScopeCursor(idx())
												if (choice.id === "__add__") {
													setTextInput(activeCwd())
													setView("workspacePath")
													return
												}
												setScope(choice.id)
												setDraft(undefined)
												setConfirmEsc(false)
												setView("main")
											}}
										>
											<text fg={idx() === scopeCursor() ? kitTheme().text.accent : kitTheme().text.base} wrapMode="none">
												{`${idx() === scopeCursor() ? "› " : "  "}${choice.label}`}
											</text>
										</box>
									)}
								</For>
							</scrollbox>
						</box>
					</Show>

					<Show when={view() === "model"}>
						<box flexDirection="column">
							<text fg={kitTheme().text.accent}>
								{`${t("orchestrator.config.picker.modelTitle", { role: t(`orchestrator.role.${pickingRole()}`) })} (${filteredModels().length === 0 ? 0 : modelCursor() + 1}/${filteredModels().length})`}
							</text>
							<box flexDirection="row" gap={1} height={1} flexShrink={0}>
								<text fg={kitTheme().text.muted} wrapMode="none">/</text>
								<input
									placeholder={t("orchestrator.config.picker.filterPlaceholder")}
									value={modelFilter()}
									onInput={(next: string) => {
										setModelFilter(next)
										setModelCursor(0)
										modelScroll?.scrollTo(0)
									}}
									ref={focusInput}
								/>
							</box>
							<Show
								when={filteredModels().length > 0}
								fallback={<text fg={kitTheme().text.muted}>{t("orchestrator.config.picker.noMatches")}</text>}
							>
								<scrollbox
									ref={(el: ScrollBoxRenderable) => {
										modelScroll = el
										queueMicrotask(() => syncScrollBoxToCursor(el, modelCursor(), filteredModels().length))
									}}
									scrollX={false}
									scrollY={true}
									height={modelViewportRows()}
									width={bodyWidth()}
								>
									<For each={filteredModels()}>
										{(item, idx) => (
											<box
												height={1}
												flexShrink={0}
												width="100%"
												onMouseUp={() => {
													setModelCursor(idx())
													void selectPickedModel(item)
												}}
											>
												<text
													fg={idx() === modelCursor() ? kitTheme().text.accent : kitTheme().text.base}
													wrapMode="none"
												>
													{`${idx() === modelCursor() ? "› " : "  "}${item.providerID}/${item.modelID}`}
												</text>
											</box>
										)}
									</For>
								</scrollbox>
							</Show>
						</box>
					</Show>

					<Show when={view() === "effort"}>
						<box flexDirection="column">
							<text fg={kitTheme().text.accent}>
								{t("orchestrator.config.picker.effortTitle", { role: t(`orchestrator.role.${pickingRole()}`) })}
							</text>
							<scrollbox
								ref={(el: ScrollBoxRenderable) => {
									effortScroll = el
									queueMicrotask(() => syncScrollBoxToCursor(el, effortCursor(), effortOptions().length))
								}}
								scrollX={false}
								scrollY={true}
								height={Math.max(1, Math.min(effortOptions().length, Math.max(4, maxListRows() - 1)))}
								width={bodyWidth()}
							>
								<For each={effortOptions()}>
									{(item, idx) => (
										<box
											height={1}
											flexShrink={0}
											width="100%"
											onMouseUp={() => {
												setEffortCursor(idx())
												const role = pickingRole()
												mutateDraft((next) => {
													next[role] = { ...next[role], effort: item }
												})
												setView("main")
											}}
										>
											<text fg={idx() === effortCursor() ? kitTheme().text.accent : kitTheme().text.base} wrapMode="none">
												{`${idx() === effortCursor() ? "› " : "  "}${item === "" ? t("orchestrator.config.effortDefault") : item}`}
											</text>
										</box>
									)}
								</For>
							</scrollbox>
						</box>
					</Show>

					<Show when={view() === "number" || view() === "workspacePath"}>
						<box flexDirection="column" gap={1}>
							<text fg={kitTheme().text.accent}>
								{view() === "number"
									? `${t(`orchestrator.config.field.${editingLimitKey()}`)} (${ORCHESTRATOR_LIMITS[editingLimitKey()].min}..${ORCHESTRATOR_LIMITS[editingLimitKey()].max})`
									: t("orchestrator.config.scope.enterPath")}
							</text>
							<box border={["top", "bottom", "left", "right"]} borderStyle="single" paddingLeft={1}>
								<input
									value={textInput()}
									onInput={(next: string) => setTextInput(next)}
									onSubmit={() => (view() === "number" ? submitNumberInput() : submitWorkspacePath())}
									ref={focusInput}
								/>
							</box>
						</box>
					</Show>

					<Show when={status() !== undefined}>
						<box marginTop={1} flexShrink={0}>
							<text fg={statusColor()} wrapMode="word">
								{status()}
							</text>
						</box>
					</Show>
				</Show>
			</PanelBody>
			<PanelActions hint={t("orchestrator.config.hint")} />
		</box>
	)
}

export function OrchestratorConfigHost(props: {
	seam: SessionSeam
	cwd?: string
	onClosed?: () => void
}): JSX.Element {
	const panels = usePanels()
	const [, setOpen] = useOrchestratorConfigOpenState()
	let handle: PanelHandle | undefined
	const [layerHandle, setLayerHandle] = createSignal<PanelHandle | undefined>(undefined)

	createEffect(() => {
		if (!bridgeOpen()) return
		setBridgeOpen(false)
		if (handle !== undefined) return
		handle = panels.open(
			() => (
				<OrchestratorConfigBody
					seam={props.seam}
					{...(props.cwd !== undefined ? { cwd: props.cwd } : {})}
					layerHandle={layerHandle()}
					onRequestClose={() => handle?.close()}
				/>
			),
			{
				id: "orchestrator-config-modal",
				title: t("orchestrator.config.title"),
				subtitle: t("orchestrator.config.subtitle"),
				size: "xlarge",
				layered: true,
				onClose: () => {
					handle = undefined
					setLayerHandle(undefined)
					setOpen(false)
					props.onClosed?.()
				},
			},
		)
		setLayerHandle(handle)
		setOpen(true)
	})

	return <box height={0} flexShrink={0} />
}
