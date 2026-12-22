/**
 * slot-registry.tsx — Tier-B OpenTUI SlotRegistry wrapping `@opentui/solid`'s
 * `createSolidSlotRegistry` with crash-isolating failure placeholders
 * (ADR-0015).
 */
import type { CliRenderer, PluginErrorEvent, SlotRegistry } from "@opentui/core"
import { createSlot, createSolidSlotRegistry, type SolidSlotComponent } from "@opentui/solid"
import { createContext, useContext, type Accessor, type JSX } from "solid-js"
import type { OpenTuiSlotName, PluginHostContext } from "../../../ui-protocol/src/index.ts"

export type DshOpenTuiSlots = {
  "session.statusline": {
    readonly width: Accessor<number>
  }
  "session.dock": {
    readonly sessionId: Accessor<string | undefined>
    readonly width: Accessor<number>
    readonly busy: Accessor<boolean>
  }
  "session.transcript.card": {
    readonly sessionId: Accessor<string | undefined>
    readonly recordType: string
    readonly recordData: unknown
  }
  "session.panel": {
    readonly panelId: string
    readonly onClose: () => void
  }
  "session.overlay": {
    readonly width: Accessor<number>
    readonly maxHeight: Accessor<number>
    readonly onClose: () => void
  }
}

export type DshSlotRegistry = SlotRegistry<JSX.Element, DshOpenTuiSlots, PluginHostContext>

export interface DshSlotBundle {
  readonly registry: DshSlotRegistry
  readonly Slot: SolidSlotComponent<DshOpenTuiSlots>
}

export interface CreateDshSlotRegistryOptions {
  onPluginError?: (event: PluginErrorEvent) => void
  pluginFailurePlaceholder?: (failure: PluginErrorEvent) => JSX.Element
}

function defaultFailurePlaceholder(failure: PluginErrorEvent): JSX.Element {
  return (
    <text fg="#f7768e" wrapMode="none">
      {`[plugin ${failure.pluginId} error: ${failure.error.message}]`}
    </text>
  )
}

export function createDshSlotRegistry(
  renderer: CliRenderer,
  hostCtx: PluginHostContext,
  options: CreateDshSlotRegistryOptions = {},
): DshSlotBundle {
  const registry = createSolidSlotRegistry<DshOpenTuiSlots, PluginHostContext>(renderer, hostCtx, {
    onPluginError: options.onPluginError,
  })
  const Slot = createSlot(registry, {
    pluginFailurePlaceholder: options.pluginFailurePlaceholder ?? defaultFailurePlaceholder,
  })
  return { registry, Slot }
}

export const DshSlotRegistryContext = createContext<DshSlotBundle | undefined>(undefined)

export function useDshSlotRegistry(): DshSlotBundle | undefined {
  return useContext(DshSlotRegistryContext)
}

/** Check whether a specific plugin registered a renderer for `slot`. */
export function hasRegisteredPlugin(
  registry: DshSlotRegistry,
  slot: OpenTuiSlotName,
  pluginId: string,
): boolean {
  return registry.resolveEntries(slot).some((entry) => entry.id === pluginId)
}
