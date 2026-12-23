/**
 * Host-side Tier-A declarative UI surface registry (`ctx.uiSurface`) and
 * Tier-B profile plugin manifest discovery (ADR-0015).
 *
 * Security & compatibility discipline:
 * - Zero `@deepseek-ai/*` runtime imports.
 * - Per-(pluginId, kind, id) coalescing (default 50ms, max 20Hz) prevents
 *   high-frequency plugins from saturating the stdio JSON-lines seam.
 * - Size quotas (`validateSurfacePayload`) and dock line clamping
 *   (`SURFACE_MAX_DOCK_LINES`) contain misbehaving plugins.
 * - All plugin callbacks (`onAction`, `onExecute`, `onSessionReplay`) execute
 *   inside `try/catch` so a plugin error never takes down the host or bridge.
 * - Tier-B discovery reads ONLY `<profileDir>/package.json#dependencies` and
 *   verifies `realpathSync(entryPath)` stays inside `realpathSync(pkgDir)`.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  SURFACE_CAPABILITIES,
  SURFACE_MAX_DOCK_LINES,
  SURFACE_MAX_PAYLOAD_BYTES,
  SURFACE_PROTOCOL_VERSION,
  validatePluginManifest,
  validateSurfacePayload,
  type ConfirmSpec,
  type DiscoveredUiPluginManifest,
  type Disposable,
  type DockSpec,
  type PanelRegistration,
  type PanelView,
  type PickSpec,
  type PluginRecord,
  type ReplayProjectionResult,
  type SettingsSectionSpec,
  type StatusSpec,
  type SurfaceActionRequest,
  type SurfaceActionResult,
  type SurfaceCommandSpec,
  type SurfaceItemEnvelope,
  type SurfaceKind,
  type SurfaceReplayRequest,
  type SurfaceReplayResult,
  type SurfaceScope,
  type SurfaceTone,
  type TranscriptCardSpec,
  type UiSurfaceService,
} from '../../ui-protocol/src/index.ts'

export const SURFACE_WIRE_METHODS: ReadonlySet<string> = new Set([
  'surface.snapshot',
  'surface.action',
  'surface.replay',
  'surface.manifests',
])

export interface SurfaceLogger {
  info?(format: unknown, ...params: unknown[]): void
  warn(format: unknown, ...params: unknown[]): void
  error?(format: unknown, ...params: unknown[]): void
}

export interface UiSurfaceRegistryOptions {
  emitEvent(type: string, payload: Record<string, unknown>): void
  logger: SurfaceLogger
  profileDir?: string
  coalesceMs?: number
  maxPayloadBytes?: number
}

interface ReplayEntry {
  pluginId: string
  prefixes: readonly string[]
  project: (sessionId: string, records: readonly PluginRecord[]) => ReplayProjectionResult
}

function scopeKey(scope?: SurfaceScope): string {
  if (!scope || scope === 'global') return 'global'
  return `session:${scope.sessionId}`
}

function itemKey(pluginId: string, kind: SurfaceKind, id: string, scope?: SurfaceScope): string {
  return `${pluginId}\0${kind}\0${id}\0${scopeKey(scope)}`
}

function clampDock(def: DockSpec): DockSpec {
  if (def.maxLines === undefined) return def
  const clamped = Math.max(1, Math.min(SURFACE_MAX_DOCK_LINES, Math.floor(def.maxLines)))
  return clamped === def.maxLines ? def : { ...def, maxLines: clamped }
}

/**
 * Discover Tier-B OpenTUI plugins strictly from `<profileDir>/package.json#dependencies`.
 * Never scans workspace directories. Rejects invalid manifests and any path
 * traversal escaping the package's real directory.
 */
export function discoverProfileUiPlugins(profileDir: string | undefined): DiscoveredUiPluginManifest[] {
  if (!profileDir) return []
  const manifestPath = join(profileDir, 'package.json')
  if (!existsSync(manifestPath)) return []
  let rootPkg: { dependencies?: Record<string, unknown> }
  try {
    rootPkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, unknown> }
  } catch {
    return []
  }
  const deps = rootPkg?.dependencies
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) return []

  const results: DiscoveredUiPluginManifest[] = []
  for (const pkgName of Object.keys(deps).sort()) {
    const pkgDir = join(profileDir, 'node_modules', pkgName)
    const pkgJsonPath = join(pkgDir, 'package.json')
    if (!existsSync(pkgJsonPath)) continue
    let pkg: { name?: unknown; version?: unknown; dsh?: { opentui?: unknown } }
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as typeof pkg
    } catch {
      continue
    }
    const rawOpenTui = pkg?.dsh?.opentui
    if (rawOpenTui === undefined) continue
    const validated = validatePluginManifest(rawOpenTui)
    if (!validated.ok) continue

    let realPkgDir: string
    let realEntryPath: string
    try {
      realPkgDir = realpathSync(pkgDir)
      const candidate = resolve(realPkgDir, validated.manifest.entry)
      if (!existsSync(candidate)) continue
      realEntryPath = realpathSync(candidate)
    } catch {
      continue
    }
    if (realEntryPath !== realPkgDir && !realEntryPath.startsWith(realPkgDir + sep)) {
      continue
    }
    results.push({
      pluginId: typeof pkg.name === 'string' && pkg.name ? pkg.name : pkgName,
      version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
      packageDir: realPkgDir,
      entryPath: realEntryPath,
      manifest: validated.manifest,
    })
  }
  return results
}

export interface UiSurfaceRegistry {
  readonly service: UiSurfaceService
  forPlugin(pluginId: string): UiSurfaceService
  handleRpc(method: string, params?: Record<string, unknown>): Promise<unknown>
  snapshot(): Record<string, unknown>
  dispose(): void
}

export function createUiSurfaceRegistry(options: UiSurfaceRegistryOptions): UiSurfaceRegistry {
  const { emitEvent, logger, profileDir } = options
  const coalesceMs = options.coalesceMs ?? 50
  const maxPayloadBytes = options.maxPayloadBytes ?? SURFACE_MAX_PAYLOAD_BYTES
  const capabilitySet: ReadonlySet<string> = new Set(SURFACE_CAPABILITIES)

  const statuses = new Map<string, SurfaceItemEnvelope<StatusSpec>>()
  const docks = new Map<string, SurfaceItemEnvelope<Omit<DockSpec, 'onAction'>>>()
  const dockHandlers = new Map<string, NonNullable<DockSpec['onAction']>>()
  const panels = new Map<string, SurfaceItemEnvelope<PanelView>>()
  const panelHandlers = new Map<string, NonNullable<PanelRegistration['onAction']>>()
  const transcriptCards = new Map<string, SurfaceItemEnvelope<TranscriptCardSpec>>()
  const settingsSections = new Map<string, SurfaceItemEnvelope<Omit<SettingsSectionSpec, 'onAction'>>>()
  const settingsHandlers = new Map<string, NonNullable<SettingsSectionSpec['onAction']>>()
  const commands = new Map<string, SurfaceItemEnvelope<Omit<SurfaceCommandSpec, 'onExecute'>>>()
  const commandHandlers = new Map<string, NonNullable<SurfaceCommandSpec['onExecute']>>()
  const replayHandlers: ReplayEntry[] = []

  const pendingUpserts = new Map<string, { timer: ReturnType<typeof setTimeout>; envelope: SurfaceItemEnvelope }>()

  function cancelPending(key: string): void {
    const pending = pendingUpserts.get(key)
    if (!pending) return
    clearTimeout(pending.timer)
    pendingUpserts.delete(key)
  }

  function safeEmit(type: string, payload: Record<string, unknown>): void {
    try {
      emitEvent(type, payload)
    } catch (err) {
      logger.warn(`[ui-surface] emit ${type} failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  function scheduleUpsert(key: string, envelope: SurfaceItemEnvelope): boolean {
    const check = validateSurfacePayload(envelope, maxPayloadBytes)
    if (!check.ok) {
      logger.warn(`[ui-surface] dropped ${envelope.pluginId}/${envelope.kind}/${envelope.id}: ${check.reason}`)
      return false
    }
    if (coalesceMs <= 0) {
      safeEmit('surface.upsert', envelope as unknown as Record<string, unknown>)
      return true
    }
    const existing = pendingUpserts.get(key)
    if (existing) {
      existing.envelope = envelope
      return true
    }
    const timer = setTimeout(() => {
      const entry = pendingUpserts.get(key)
      pendingUpserts.delete(key)
      if (entry) safeEmit('surface.upsert', entry.envelope as unknown as Record<string, unknown>)
    }, coalesceMs)
    pendingUpserts.set(key, { timer, envelope })
    return true
  }

  function emitRemove(key: string, pluginId: string, kind: SurfaceKind, id: string, scope?: SurfaceScope): void {
    cancelPending(key)
    safeEmit('surface.remove', {
      pluginId,
      kind,
      id,
      ...(scope !== undefined ? { scope } : {}),
    })
  }

  function forPlugin(pluginId: string): UiSurfaceService {
    const cleanPluginId = pluginId.trim() || 'unknown'

    return {
      protocolVersion: SURFACE_PROTOCOL_VERSION,
      capabilities: capabilitySet,
      forPlugin,

      registerStatus(def: StatusSpec): Disposable {
        const key = itemKey(cleanPluginId, 'status', def.id)
        const envelope: SurfaceItemEnvelope<StatusSpec> = {
          pluginId: cleanPluginId,
          kind: 'status',
          id: def.id,
          data: def,
        }
        if (scheduleUpsert(key, envelope)) {
          statuses.set(key, envelope)
        }
        return {
          dispose() {
            if (!statuses.delete(key)) return
            emitRemove(key, cleanPluginId, 'status', def.id)
          },
        }
      },

      upsertDock(def: DockSpec): void {
        const { onAction, ...serializable } = clampDock(def)
        const scope = serializable.scope ?? 'global'
        const key = itemKey(cleanPluginId, 'dock', serializable.id, scope)
        const envelope: SurfaceItemEnvelope<Omit<DockSpec, 'onAction'>> = {
          pluginId: cleanPluginId,
          kind: 'dock',
          id: serializable.id,
          scope,
          data: serializable,
        }
        if (scheduleUpsert(key, envelope)) {
          docks.set(key, envelope)
          if (onAction) dockHandlers.set(key, onAction)
          else dockHandlers.delete(key)
        }
      },

      removeDock(id: string, scope: SurfaceScope = 'global'): void {
        const key = itemKey(cleanPluginId, 'dock', id, scope)
        dockHandlers.delete(key)
        docks.delete(key)
        emitRemove(key, cleanPluginId, 'dock', id, scope)
      },

      registerPanel(def: PanelRegistration): Disposable {
        const key = itemKey(cleanPluginId, 'panel', def.id)
        const view: PanelView = {
          id: def.id,
          title: def.title,
          ...(def.size !== undefined ? { size: def.size } : {}),
          blocks: def.blocks ?? [],
          ...(def.actions !== undefined ? { actions: def.actions } : {}),
        }
        const envelope: SurfaceItemEnvelope<PanelView> = {
          pluginId: cleanPluginId,
          kind: 'panel',
          id: def.id,
          data: view,
        }
        if (scheduleUpsert(key, envelope)) {
          panels.set(key, envelope)
          if (def.onAction) panelHandlers.set(key, def.onAction)
        }
        return {
          dispose() {
            panelHandlers.delete(key)
            if (!panels.delete(key)) return
            emitRemove(key, cleanPluginId, 'panel', def.id)
          },
        }
      },

      openPanel(panelId: string, params?: Record<string, unknown>): void {
        safeEmit('surface.open', {
          pluginId: cleanPluginId,
          panelId,
          ...(params !== undefined ? { params } : {}),
        })
      },

      updatePanel(panelId: string, patch: Partial<PanelView>): void {
        const key = itemKey(cleanPluginId, 'panel', panelId)
        const prev = panels.get(key)
        if (!prev) return
        const nextView: PanelView = {
          ...prev.data,
          ...patch,
          id: prev.data.id,
        }
        const envelope: SurfaceItemEnvelope<PanelView> = {
          ...prev,
          data: nextView,
        }
        if (scheduleUpsert(key, envelope)) {
          panels.set(key, envelope)
        }
      },

      upsertTranscriptCard(sessionId: string, card: TranscriptCardSpec): void {
        const scope: SurfaceScope = { sessionId }
        const key = itemKey(cleanPluginId, 'card', card.id, scope)
        const envelope: SurfaceItemEnvelope<TranscriptCardSpec> = {
          pluginId: cleanPluginId,
          kind: 'card',
          id: card.id,
          scope,
          data: card,
        }
        if (scheduleUpsert(key, envelope)) {
          transcriptCards.set(key, envelope)
        }
      },

      onSessionReplay(
        recordPrefixes: readonly string[],
        project: (sessionId: string, records: readonly PluginRecord[]) => ReplayProjectionResult,
      ): Disposable {
        const entry: ReplayEntry = {
          pluginId: cleanPluginId,
          prefixes: [...recordPrefixes],
          project,
        }
        replayHandlers.push(entry)
        return {
          dispose() {
            const idx = replayHandlers.indexOf(entry)
            if (idx >= 0) replayHandlers.splice(idx, 1)
          },
        }
      },

      registerSettingsSection(def: SettingsSectionSpec): Disposable {
        const key = itemKey(cleanPluginId, 'settings', def.id)
        const view = { id: def.id, title: def.title, blocks: def.blocks }
        const envelope: SurfaceItemEnvelope<Omit<SettingsSectionSpec, 'onAction'>> = {
          pluginId: cleanPluginId,
          kind: 'settings',
          id: def.id,
          data: view,
        }
        if (scheduleUpsert(key, envelope)) {
          settingsSections.set(key, envelope)
          if (def.onAction) settingsHandlers.set(key, def.onAction)
        }
        return {
          dispose() {
            settingsHandlers.delete(key)
            if (!settingsSections.delete(key)) return
            emitRemove(key, cleanPluginId, 'settings', def.id)
          },
        }
      },

      registerCommand(def: SurfaceCommandSpec): Disposable {
        const key = itemKey(cleanPluginId, 'command', def.id)
        const view = { id: def.id, command: def.command, description: def.description }
        const envelope: SurfaceItemEnvelope<Omit<SurfaceCommandSpec, 'onExecute'>> = {
          pluginId: cleanPluginId,
          kind: 'command',
          id: def.id,
          data: view,
        }
        if (scheduleUpsert(key, envelope)) {
          commands.set(key, envelope)
          if (def.onExecute) commandHandlers.set(key, def.onExecute)
        }
        return {
          dispose() {
            commandHandlers.delete(key)
            if (!commands.delete(key)) return
            emitRemove(key, cleanPluginId, 'command', def.id)
          },
        }
      },

      toast(message: string, tone?: SurfaceTone): void {
        safeEmit('surface.toast', {
          pluginId: cleanPluginId,
          message,
          ...(tone !== undefined ? { tone } : {}),
        })
      },

      async confirm(_req: ConfirmSpec): Promise<boolean> {
        return false
      },

      async pick<T extends string>(_req: PickSpec<T>): Promise<T | null> {
        return null
      },
    }
  }

  function snapshot() {
    return {
      protocolVersion: SURFACE_PROTOCOL_VERSION,
      capabilities: [...SURFACE_CAPABILITIES],
      statuses: [...statuses.values()],
      docks: [...docks.values()],
      panels: [...panels.values()],
      transcriptCards: [...transcriptCards.values()],
      settingsSections: [...settingsSections.values()],
      commands: [...commands.values()],
    }
  }

  async function handleAction(req: SurfaceActionRequest): Promise<SurfaceActionResult> {
    const key = itemKey(req.pluginId, req.kind, req.id)
    try {
      if (req.kind === 'dock') {
        const scopedKey = req.sessionId
          ? itemKey(req.pluginId, 'dock', req.id, { sessionId: req.sessionId })
          : undefined
        const handler =
          (scopedKey !== undefined ? dockHandlers.get(scopedKey) : undefined) ??
          dockHandlers.get(itemKey(req.pluginId, 'dock', req.id, 'global'))
        if (!handler) return { ok: false, error: `no dock action handler for ${req.pluginId}/${req.id}` }
        const result = await handler(req.actionId, req.payload, req.sessionId)
        return { ok: true, result }
      }
      if (req.kind === 'panel') {
        const handler = panelHandlers.get(key)
        if (!handler) return { ok: false, error: `no panel action handler for ${req.pluginId}/${req.id}` }
        const result = await handler(req.actionId, req.payload, req.sessionId)
        return { ok: true, result }
      }
      if (req.kind === 'settings') {
        const handler = settingsHandlers.get(key)
        if (!handler) return { ok: false, error: `no settings action handler for ${req.pluginId}/${req.id}` }
        const result = await handler(req.actionId, req.payload)
        return { ok: true, result }
      }
      if (req.kind === 'command') {
        const handler = commandHandlers.get(key)
        if (!handler) return { ok: false, error: `no command handler for ${req.pluginId}/${req.id}` }
        const args = typeof req.payload === 'string' ? req.payload : ''
        const result = await handler(args, req.sessionId)
        return { ok: true, result }
      }
      return { ok: false, error: `unsupported surface action kind: ${req.kind}` }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.warn(`[ui-surface] action ${req.pluginId}/${req.kind}/${req.id}:${req.actionId} failed: ${message}`)
      return { ok: false, error: message }
    }
  }

  function handleReplay(req: SurfaceReplayRequest): SurfaceReplayResult {
    const cards: SurfaceItemEnvelope<TranscriptCardSpec>[] = []
    const replayedDocks: SurfaceItemEnvelope<DockSpec>[] = []
    const sessionId = req.sessionId
    const records = Array.isArray(req.records) ? req.records : []

    for (const entry of replayHandlers) {
      const matching = records.filter((rec) => entry.prefixes.some((p) => rec.type.startsWith(p)))
      if (matching.length === 0) continue
      try {
        const projected = entry.project(sessionId, matching)
        if (projected.cards) {
          for (const card of projected.cards) {
            cards.push({
              pluginId: entry.pluginId,
              kind: 'card',
              id: card.id,
              scope: { sessionId },
              data: card,
            })
          }
        }
        if (projected.dock) {
          const clamped = clampDock(projected.dock)
          replayedDocks.push({
            pluginId: entry.pluginId,
            kind: 'dock',
            id: clamped.id,
            scope: { sessionId },
            data: clamped,
          })
        }
      } catch (err) {
        logger.warn(
          `[ui-surface] replay ${entry.pluginId} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    return { cards, docks: replayedDocks }
  }

  async function handleRpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case 'surface.snapshot':
        return snapshot()
      case 'surface.action':
        return handleAction(params as unknown as SurfaceActionRequest)
      case 'surface.replay':
        return handleReplay(params as unknown as SurfaceReplayRequest)
      case 'surface.manifests':
        return { manifests: discoverProfileUiPlugins(profileDir) }
      default:
        return { ok: false, error: `unknown surface method: ${method}` }
    }
  }

  function dispose(): void {
    for (const pending of pendingUpserts.values()) clearTimeout(pending.timer)
    pendingUpserts.clear()
  }

  return {
    service: forPlugin('default'),
    forPlugin,
    handleRpc,
    snapshot,
    dispose,
  }
}
