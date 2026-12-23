/**
 * @aiwayds/dsh-ui-protocol — zero-dependency cross-process plugin UI protocol
 * for dsh-opentui (ADR-0015).
 *
 * Host plugins only take this package as a devDependency for types; they never
 * pull in Solid, OpenTUI, or Bun.
 */

export const SURFACE_PROTOCOL_VERSION = 1
export const OPENTUI_PLUGIN_API_VERSION = 1
export const SURFACE_MAX_PAYLOAD_BYTES = 64 * 1024
export const SURFACE_MAX_DOCK_LINES = 8

export const SURFACE_CAPABILITIES = [
  "surface.v1",
  "block.text",
  "block.badges",
  "block.kv",
  "block.progress",
  "block.markdown",
  "block.code",
  "block.diff",
  "block.table",
  "block.list",
  "block.tabs",
  "block.form",
  "block.card",
  "block.divider",
] as const

export const OPENTUI_SLOT_NAMES = [
  "session.statusline",
  "session.dock",
  "session.transcript.card",
  "session.panel",
  "session.overlay",
] as const

export type SurfaceCapability = (typeof SURFACE_CAPABILITIES)[number]
export type OpenTuiSlotName = (typeof OPENTUI_SLOT_NAMES)[number]

export type SurfaceTone =
  | "base"
  | "muted"
  | "accent"
  | "success"
  | "warning"
  | "danger"
  | "code"

export type SurfaceScope = "global" | { sessionId: string }

export interface Disposable {
  dispose(): void
}

export interface ActionSpec {
  readonly id: string
  readonly label: string
  readonly tone?: "primary" | "ghost" | "danger"
  readonly shortcut?: string
}

export interface FormSelectOption {
  readonly value: string
  readonly label: string
}

export type FormFieldSpec =
  | {
      readonly kind: "text"
      readonly name: string
      readonly label: string
      readonly value: string
      readonly placeholder?: string
      readonly description?: string
    }
  | {
      readonly kind: "number"
      readonly name: string
      readonly label: string
      readonly value: number
      readonly min?: number
      readonly max?: number
      readonly description?: string
    }
  | {
      readonly kind: "toggle"
      readonly name: string
      readonly label: string
      readonly value: boolean
      readonly description?: string
    }
  | {
      readonly kind: "select"
      readonly name: string
      readonly label: string
      readonly value: string
      readonly options: readonly FormSelectOption[]
      readonly description?: string
    }

export interface ListItemSpec {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly value?: string
}

export interface TabSpec {
  readonly id: string
  readonly title: string
  readonly body: readonly UiBlock[]
}

export interface BadgeItemSpec {
  readonly label: string
  readonly tone?: SurfaceTone
}

export interface KeyValueItemSpec {
  readonly key: string
  readonly value: string
  readonly tone?: SurfaceTone
}

export type UiBlock =
  | {
      readonly type: "text"
      readonly text: string
      readonly tone?: SurfaceTone
      readonly bold?: boolean
      readonly wrap?: boolean
    }
  | {
      readonly type: "badges"
      readonly items: readonly BadgeItemSpec[]
    }
  | {
      readonly type: "kv"
      readonly rows: readonly KeyValueItemSpec[]
    }
  | {
      readonly type: "progress"
      readonly label?: string
      readonly done: number
      readonly total: number
      readonly detail?: string
    }
  | {
      readonly type: "markdown"
      readonly content: string
    }
  | {
      readonly type: "code"
      readonly code: string
      readonly lang?: string
      readonly title?: string
      readonly lineNumbers?: boolean
    }
  | {
      readonly type: "diff"
      readonly diff: string
      readonly mode?: "unified" | "split"
      readonly lang?: string
    }
  | {
      readonly type: "table"
      readonly columns: readonly string[]
      readonly rows: readonly (readonly string[])[]
      readonly selectable?: boolean
      readonly actionId?: string
    }
  | {
      readonly type: "list"
      readonly items: readonly ListItemSpec[]
      readonly searchable?: boolean
      readonly actionId: string
    }
  | {
      readonly type: "tabs"
      readonly activeId?: string
      readonly tabs: readonly TabSpec[]
      readonly actionId?: string
    }
  | {
      readonly type: "form"
      readonly fields: readonly FormFieldSpec[]
      readonly submitActionId: string
      readonly submitLabel?: string
      readonly dirtyGuard?: boolean
    }
  | {
      readonly type: "card"
      readonly title: string
      readonly tone?: "accent" | "warning" | "danger"
      readonly collapsible?: boolean
      readonly collapsed?: boolean
      readonly body: readonly UiBlock[]
      readonly actions?: readonly ActionSpec[]
    }
  | {
      readonly type: "divider"
    }
  | {
      readonly type: string
      readonly fallbackText?: string
      readonly [key: string]: unknown
    }

export type SurfaceKind = "status" | "dock" | "panel" | "card" | "settings" | "command"

export interface StatusSpec {
  readonly id: string
  readonly text: string
  readonly tone?: SurfaceTone
  readonly priority?: number
  readonly align?: "left" | "right"
}

export interface DockSpec {
  readonly id: string
  readonly title?: string
  readonly priority?: number
  readonly maxLines?: number
  readonly scope?: SurfaceScope
  readonly blocks: readonly UiBlock[]
  readonly actions?: readonly ActionSpec[]
  onAction?(actionId: string, payload?: unknown, sessionId?: string): unknown | Promise<unknown>
}

export interface PanelView {
  readonly id: string
  readonly title: string
  readonly size?: "medium" | "large" | "xlarge" | "full"
  readonly blocks: readonly UiBlock[]
  readonly actions?: readonly ActionSpec[]
}

export interface PanelRegistration {
  readonly id: string
  readonly title: string
  readonly size?: "medium" | "large" | "xlarge" | "full"
  readonly blocks?: readonly UiBlock[]
  readonly actions?: readonly ActionSpec[]
  onAction?(actionId: string, payload?: unknown, sessionId?: string): unknown | Promise<unknown>
}

export interface TranscriptCardSpec {
  readonly id: string
  readonly title: string
  readonly tone?: "accent" | "warning" | "danger"
  readonly collapsible?: boolean
  readonly collapsed?: boolean
  readonly blocks: readonly UiBlock[]
  readonly actions?: readonly ActionSpec[]
}

export interface SettingsSectionSpec {
  readonly id: string
  readonly title: string
  readonly blocks: readonly UiBlock[]
  onAction?(actionId: string, payload?: unknown): unknown | Promise<unknown>
}

export interface SurfaceCommandSpec {
  readonly id: string
  readonly command: string
  readonly description: string
  onExecute?(args: string, sessionId?: string): unknown | Promise<unknown>
}

export interface ConfirmSpec {
  readonly title: string
  readonly message: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly destructive?: boolean
}

export interface PickOption<T extends string = string> {
  readonly value: T
  readonly label: string
  readonly description?: string
}

export interface PickSpec<T extends string = string> {
  readonly title: string
  readonly options: readonly PickOption<T>[]
}

export interface PluginRecord {
  readonly type: string
  readonly data: unknown
  readonly time?: number
}

export interface ReplayProjectionResult {
  readonly cards?: readonly TranscriptCardSpec[]
  readonly dock?: DockSpec | null
}

/** Host-side Cordis service exposed as `ctx.uiSurface` by dsh-opentui-bridge. */
export interface UiSurfaceService {
  readonly protocolVersion: number
  readonly capabilities: ReadonlySet<string>
  forPlugin?(pluginId: string): UiSurfaceService
  registerStatus(def: StatusSpec): Disposable
  upsertDock(def: DockSpec): void
  removeDock(id: string, scope?: SurfaceScope): void
  registerPanel(def: PanelRegistration): Disposable
  openPanel(panelId: string, params?: Record<string, unknown>): void
  updatePanel(panelId: string, patch: Partial<PanelView>): void
  upsertTranscriptCard(sessionId: string, card: TranscriptCardSpec): void
  onSessionReplay(
    recordPrefixes: readonly string[],
    project: (sessionId: string, records: readonly PluginRecord[]) => ReplayProjectionResult,
  ): Disposable
  registerSettingsSection(def: SettingsSectionSpec): Disposable
  registerCommand(def: SurfaceCommandSpec): Disposable
  toast(message: string, tone?: SurfaceTone): void
  confirm(req: ConfirmSpec): Promise<boolean>
  pick<T extends string>(req: PickSpec<T>): Promise<T | null>
}

// ---------------------------------------------------------------------------
// Wire frames (Bridge ↔ Client, strictly additive JSON-lines)
// ---------------------------------------------------------------------------

export interface SurfaceItemEnvelope<T = unknown> {
  readonly pluginId: string
  readonly kind: SurfaceKind
  readonly id: string
  readonly scope?: SurfaceScope
  readonly data: T
}

export interface SurfaceUpsertEvent {
  readonly type: "surface.upsert"
  readonly payload: SurfaceItemEnvelope
}

export interface SurfaceRemoveEvent {
  readonly type: "surface.remove"
  readonly payload: {
    readonly pluginId: string
    readonly kind: SurfaceKind
    readonly id: string
    readonly scope?: SurfaceScope
  }
}

export interface SurfaceOpenEvent {
  readonly type: "surface.open"
  readonly payload: {
    readonly pluginId: string
    readonly panelId: string
    readonly params?: Record<string, unknown>
  }
}

export interface SurfaceCloseEvent {
  readonly type: "surface.close"
  readonly payload: {
    readonly pluginId: string
    readonly panelId: string
  }
}

export interface SurfaceToastEvent {
  readonly type: "surface.toast"
  readonly payload: {
    readonly pluginId: string
    readonly message: string
    readonly tone?: SurfaceTone
  }
}

export type SurfaceWireEvent =
  | SurfaceUpsertEvent
  | SurfaceRemoveEvent
  | SurfaceOpenEvent
  | SurfaceCloseEvent
  | SurfaceToastEvent

export interface SurfaceSnapshotResult {
  readonly protocolVersion: number
  readonly capabilities: readonly string[]
  readonly statuses: readonly SurfaceItemEnvelope<StatusSpec>[]
  readonly docks: readonly SurfaceItemEnvelope<DockSpec>[]
  readonly panels: readonly SurfaceItemEnvelope<PanelView>[]
  readonly transcriptCards: readonly SurfaceItemEnvelope<TranscriptCardSpec>[]
  readonly settingsSections: readonly SurfaceItemEnvelope<Omit<SettingsSectionSpec, "onAction">>[]
  readonly commands: readonly SurfaceItemEnvelope<Omit<SurfaceCommandSpec, "onExecute">>[]
}

export interface SurfaceActionRequest {
  readonly pluginId: string
  readonly kind: SurfaceKind
  readonly id: string
  readonly actionId: string
  readonly payload?: unknown
  readonly sessionId?: string
}

export interface SurfaceActionResult {
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: string
}

export interface SurfaceReplayRequest {
  readonly sessionId: string
  readonly records: readonly PluginRecord[]
}

export interface SurfaceReplayResult {
  readonly cards: readonly SurfaceItemEnvelope<TranscriptCardSpec>[]
  readonly docks: readonly SurfaceItemEnvelope<DockSpec>[]
}

// ---------------------------------------------------------------------------
// Tier B — Client-side OpenTUI Slot Plugin Contract
// ---------------------------------------------------------------------------

export interface OpenTuiPluginManifest {
  readonly apiVersion: number
  readonly entry: string
  readonly slots: readonly OpenTuiSlotName[]
  readonly eventPrefixes?: readonly string[]
}

export interface DiscoveredUiPluginManifest {
  readonly pluginId: string
  readonly version: string
  readonly packageDir: string
  readonly entryPath: string
  readonly manifest: OpenTuiPluginManifest
}

export interface PluginHostContext {
  readonly apiVersion: 1
  readonly theme: () => unknown
  readonly syntaxStyle: () => unknown
  readonly locale: () => string
  registerMessages(pluginId: string, tables: Record<string, Record<string, string>>): void
  readonly panels: {
    open(id: string, render: () => unknown, opts?: Record<string, unknown>): { close(): void }
    toast(message: string, tone?: SurfaceTone): void
  }
  readonly keymap: {
    registerLayer(layer: unknown): Disposable
    registerCommand(cmd: unknown): Disposable
  }
  readonly animation: {
    onTick(active: () => boolean, cb: (deltaMs: number) => void): () => void
  }
  readonly bridge: {
    invoke<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>
    onPluginEvent(prefix: string, cb: (event: { type: string; payload: unknown }) => void): Disposable
    readSessionRecords(sessionId: string, prefix: string): Promise<readonly PluginRecord[]>
  }
}

// ---------------------------------------------------------------------------
// Pure validators (size quotas, manifest safety)
// ---------------------------------------------------------------------------

const VALID_SLOT_SET: ReadonlySet<string> = new Set(OPENTUI_SLOT_NAMES)
const UTF8_ENCODER = new TextEncoder()

export function measureJsonBytes(value: unknown): number {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) return 0
  return UTF8_ENCODER.encode(encoded).byteLength
}

export function validateSurfacePayload(
  payload: unknown,
  maxBytes: number = SURFACE_MAX_PAYLOAD_BYTES,
): { ok: true } | { ok: false; reason: string } {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, reason: "payload must be a plain object" }
  }
  const rec = payload as Record<string, unknown>
  if (typeof rec.pluginId !== "string" || rec.pluginId.trim() === "") {
    return { ok: false, reason: "pluginId must be a non-empty string" }
  }
  if (typeof rec.id !== "string" || rec.id.trim() === "") {
    return { ok: false, reason: "id must be a non-empty string" }
  }
  let size = 0
  try {
    size = measureJsonBytes(payload)
  } catch {
    return { ok: false, reason: "payload must be JSON-serializable" }
  }
  if (size > maxBytes) {
    return { ok: false, reason: `payload exceeds byte limit (${size} > ${maxBytes})` }
  }
  return { ok: true }
}

export function validatePluginManifest(
  raw: unknown,
): { ok: true; manifest: OpenTuiPluginManifest } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "dsh.opentui must be an object" }
  }
  const rec = raw as Record<string, unknown>
  if (typeof rec.apiVersion !== "number" || !Number.isInteger(rec.apiVersion) || rec.apiVersion < 1) {
    return { ok: false, reason: "apiVersion must be a positive integer" }
  }
  if (typeof rec.entry !== "string" || rec.entry.trim() === "") {
    return { ok: false, reason: "entry must be a non-empty relative path string" }
  }
  const entry = rec.entry.trim()
  if (entry.startsWith("/") || entry.startsWith("\\") || /^[A-Za-z]:/.test(entry)) {
    return { ok: false, reason: "entry must be a relative path" }
  }
  const segments = entry.split(/[/\\]+/)
  if (segments.includes("..")) {
    return { ok: false, reason: "entry must not traverse parent directories" }
  }
  if (!Array.isArray(rec.slots) || rec.slots.length === 0) {
    return { ok: false, reason: "slots must be a non-empty array" }
  }
  const slots: OpenTuiSlotName[] = []
  for (const s of rec.slots) {
    if (typeof s !== "string" || !VALID_SLOT_SET.has(s)) {
      return { ok: false, reason: `unknown slot name: ${String(s)}` }
    }
    slots.push(s as OpenTuiSlotName)
  }
  let eventPrefixes: string[] | undefined
  if (rec.eventPrefixes !== undefined) {
    if (!Array.isArray(rec.eventPrefixes) || !rec.eventPrefixes.every((p) => typeof p === "string" && p.length > 0)) {
      return { ok: false, reason: "eventPrefixes must be an array of non-empty strings" }
    }
    eventPrefixes = [...rec.eventPrefixes]
  }
  return {
    ok: true,
    manifest: {
      apiVersion: rec.apiVersion,
      entry,
      slots,
      ...(eventPrefixes ? { eventPrefixes } : {}),
    },
  }
}
