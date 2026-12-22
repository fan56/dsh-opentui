/**
 * surface-store.ts — reactive client-side store for Tier-A declarative plugin
 * UI surfaces (ADR-0015).
 */
import { createSignal, type Accessor } from "solid-js"
import type {
  DockSpec,
  PanelView,
  StatusSpec,
  SurfaceActionRequest,
  SurfaceActionResult,
  SurfaceItemEnvelope,
  SurfaceScope,
  SurfaceSnapshotResult,
  SurfaceTone,
  SurfaceWireEvent,
  TranscriptCardSpec,
} from "../../../ui-protocol/src/index.ts"

function scopeMatches(scope: SurfaceScope | undefined, sessionId: string | undefined): boolean {
  if (!scope || scope === "global") return true
  if (!sessionId) return false
  return scope.sessionId === sessionId
}

function envelopeKey(pluginId: string, id: string, scope?: SurfaceScope): string {
  const s = !scope || scope === "global" ? "global" : `session:${scope.sessionId}`
  return `${pluginId}\0${id}\0${s}`
}

export function panelLookupKey(pluginId: string, panelId: string): string {
  return `${pluginId}\0${panelId}`
}

export interface CreateSurfaceStoreOptions {
  onAction?: (req: SurfaceActionRequest) => Promise<SurfaceActionResult>
  onToast?: (message: string, tone?: SurfaceTone, pluginId?: string) => void
}

export interface SurfaceStore {
  readonly activeStatuses: Accessor<SurfaceItemEnvelope<StatusSpec>[]>
  readonly openPanelKey: Accessor<string | undefined>
  readonly allPanels: Accessor<SurfaceItemEnvelope<PanelView>[]>
  docksForSession(sessionId: string | undefined): SurfaceItemEnvelope<DockSpec>[]
  cardsForSession(sessionId: string | undefined): SurfaceItemEnvelope<TranscriptCardSpec>[]
  getPanel(key: string): SurfaceItemEnvelope<PanelView> | undefined
  applySnapshot(snap: SurfaceSnapshotResult): void
  applyEvent(event: SurfaceWireEvent): void
  dispatchAction(req: SurfaceActionRequest): Promise<SurfaceActionResult>
  openPanel(pluginId: string, panelId: string): void
  closePanel(pluginId?: string, panelId?: string): void
}

export function createSurfaceStore(options: CreateSurfaceStoreOptions = {}): SurfaceStore {
  const [statuses, setStatuses] = createSignal<Record<string, SurfaceItemEnvelope<StatusSpec>>>({})
  const [docks, setDocks] = createSignal<Record<string, SurfaceItemEnvelope<DockSpec>>>({})
  const [panels, setPanels] = createSignal<Record<string, SurfaceItemEnvelope<PanelView>>>({})
  const [cards, setCards] = createSignal<Record<string, SurfaceItemEnvelope<TranscriptCardSpec>>>({})
  const [openPanelKey, setOpenPanelKey] = createSignal<string | undefined>(undefined)

  function applySnapshot(snap: SurfaceSnapshotResult): void {
    const nextStatuses: Record<string, SurfaceItemEnvelope<StatusSpec>> = {}
    for (const s of snap.statuses ?? []) nextStatuses[envelopeKey(s.pluginId, s.id)] = s
    setStatuses(nextStatuses)

    const nextDocks: Record<string, SurfaceItemEnvelope<DockSpec>> = {}
    for (const d of snap.docks ?? []) nextDocks[envelopeKey(d.pluginId, d.id, d.scope)] = d
    setDocks(nextDocks)

    const nextPanels: Record<string, SurfaceItemEnvelope<PanelView>> = {}
    for (const p of snap.panels ?? []) nextPanels[panelLookupKey(p.pluginId, p.id)] = p
    setPanels(nextPanels)

    const nextCards: Record<string, SurfaceItemEnvelope<TranscriptCardSpec>> = {}
    for (const c of snap.transcriptCards ?? []) nextCards[envelopeKey(c.pluginId, c.id, c.scope)] = c
    setCards(nextCards)
  }

  function applyEvent(event: SurfaceWireEvent): void {
    if (event.type === "surface.upsert") {
      const env = event.payload
      if (env.kind === "status") {
        setStatuses((prev) => ({
          ...prev,
          [envelopeKey(env.pluginId, env.id)]: env as SurfaceItemEnvelope<StatusSpec>,
        }))
      } else if (env.kind === "dock") {
        setDocks((prev) => ({
          ...prev,
          [envelopeKey(env.pluginId, env.id, env.scope)]: env as SurfaceItemEnvelope<DockSpec>,
        }))
      } else if (env.kind === "panel") {
        setPanels((prev) => ({
          ...prev,
          [panelLookupKey(env.pluginId, env.id)]: env as SurfaceItemEnvelope<PanelView>,
        }))
      } else if (env.kind === "card") {
        setCards((prev) => ({
          ...prev,
          [envelopeKey(env.pluginId, env.id, env.scope)]: env as SurfaceItemEnvelope<TranscriptCardSpec>,
        }))
      }
      return
    }

    if (event.type === "surface.remove") {
      const { pluginId, kind, id, scope } = event.payload
      if (kind === "status") {
        const key = envelopeKey(pluginId, id)
        setStatuses((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      } else if (kind === "dock") {
        const key = envelopeKey(pluginId, id, scope)
        setDocks((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      } else if (kind === "panel") {
        const key = panelLookupKey(pluginId, id)
        setPanels((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
        if (openPanelKey() === key) setOpenPanelKey(undefined)
      } else if (kind === "card") {
        const key = envelopeKey(pluginId, id, scope)
        setCards((prev) => {
          if (!(key in prev)) return prev
          const next = { ...prev }
          delete next[key]
          return next
        })
      }
      return
    }

    if (event.type === "surface.open") {
      setOpenPanelKey(panelLookupKey(event.payload.pluginId, event.payload.panelId))
      return
    }

    if (event.type === "surface.close") {
      const key = panelLookupKey(event.payload.pluginId, event.payload.panelId)
      if (openPanelKey() === key) setOpenPanelKey(undefined)
      return
    }

    if (event.type === "surface.toast") {
      options.onToast?.(event.payload.message, event.payload.tone, event.payload.pluginId)
    }
  }

  return {
    activeStatuses: () =>
      Object.values(statuses()).sort((a, b) => (b.data.priority ?? 0) - (a.data.priority ?? 0)),
    openPanelKey,
    allPanels: () => Object.values(panels()),
    docksForSession(sessionId) {
      return Object.values(docks())
        .filter((d) => scopeMatches(d.scope, sessionId))
        .sort((a, b) => (b.data.priority ?? 0) - (a.data.priority ?? 0))
    },
    cardsForSession(sessionId) {
      return Object.values(cards()).filter((c) => scopeMatches(c.scope, sessionId))
    },
    getPanel(key) {
      return panels()[key]
    },
    applySnapshot,
    applyEvent,
    async dispatchAction(req) {
      if (!options.onAction) {
        return { ok: false, error: "no surface action transport attached" }
      }
      return options.onAction(req)
    },
    openPanel(pluginId, panelId) {
      setOpenPanelKey(panelLookupKey(pluginId, panelId))
    },
    closePanel(pluginId, panelId) {
      if (pluginId === undefined || panelId === undefined) {
        setOpenPanelKey(undefined)
        return
      }
      const key = panelLookupKey(pluginId, panelId)
      if (openPanelKey() === key) setOpenPanelKey(undefined)
    },
  }
}
