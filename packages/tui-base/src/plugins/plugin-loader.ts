/**
 * plugin-loader.ts — safe Tier-B OpenTUI plugin loader with shared runtime
 * singleton injection via `@opentui/core/runtime-plugin` (ADR-0015).
 */
import { pathToFileURL } from "node:url"
import type { SolidPlugin } from "@opentui/solid"
import type { JSX } from "solid-js"
import {
  OPENTUI_PLUGIN_API_VERSION,
  type DiscoveredUiPluginManifest,
  type OpenTuiSlotName,
  type PluginHostContext,
} from "../../../ui-protocol/src/index.ts"
import type { DshOpenTuiSlots, DshSlotRegistry } from "./slot-registry"

export type DshSolidPlugin = SolidPlugin<DshOpenTuiSlots, PluginHostContext>

export type LoadedTierBPlugin = {
  readonly pluginId: string
  readonly version: string
  readonly slots: readonly OpenTuiSlotName[]
}

export type SkippedTierBPlugin = {
  readonly pluginId: string
  readonly status: "disabled" | "incompatible"
  readonly reason: string
}

export type FailedTierBPlugin = {
  readonly pluginId: string
  readonly error: string
}

export interface LoadTierBPluginsResult {
  readonly loaded: readonly LoadedTierBPlugin[]
  readonly skipped: readonly SkippedTierBPlugin[]
  readonly errors: readonly FailedTierBPlugin[]
  disposeAll(): void
}

export function isUiPluginsDisabled(
  argv: readonly string[] = process.argv,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (argv.includes("--safe-mode")) return true
  return env.DSH_OPENTUI_DISABLE_UI_PLUGINS === "1"
}

let runtimePluginInstalled = false

/**
 * Install `@opentui/core/runtime-plugin` so dynamically loaded Tier-B plugin
 * bundles share the client's single `@opentui/core`, `@opentui/solid`,
 * `solid-js`, and `@aiwayds/dsh-opentui-kit` instances (no split renderer ctx).
 */
export async function installOpenTuiRuntimePlugin(
  additional: Record<string, Record<string, unknown>> = {},
): Promise<boolean> {
  if (runtimePluginInstalled) return true
  const bunGlobal = (globalThis as { Bun?: { plugin?: (p: unknown) => void } }).Bun
  if (!bunGlobal || typeof bunGlobal.plugin !== "function") return false
  try {
    const rt = await import("@opentui/core/runtime-plugin")
    const plugin = rt.createRuntimePlugin({ additional })
    bunGlobal.plugin(plugin)
    runtimePluginInstalled = true
    return true
  } catch {
    return false
  }
}

export interface LoadTierBPluginsOptions {
  readonly manifests: readonly DiscoveredUiPluginManifest[]
  readonly registry: DshSlotRegistry
  readonly hostCtx: PluginHostContext
  readonly argv?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly importModule?: (entryUrl: string) => Promise<Record<string, unknown>>
}

function isPluginObject(value: unknown): value is DshSolidPlugin {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { slots?: unknown }).slots === "object" &&
    (value as { slots?: unknown }).slots !== null
  )
}

/**
 * Use indirect Function constructor for dynamic external plugin entry loading
 * so the client bundler never flags a leaked repo-internal computed import.
 */
const defaultImportModule = new Function(
  "entryUrl",
  "return import(entryUrl)",
) as (entryUrl: string) => Promise<Record<string, unknown>>

export async function loadTierBPlugins(
  options: LoadTierBPluginsOptions,
): Promise<LoadTierBPluginsResult> {
  const loaded: LoadedTierBPlugin[] = []
  const skipped: SkippedTierBPlugin[] = []
  const errors: FailedTierBPlugin[] = []
  const disposers: Array<() => void> = []

  if (isUiPluginsDisabled(options.argv, options.env)) {
    for (const m of options.manifests) {
      skipped.push({
        pluginId: m.pluginId,
        status: "disabled",
        reason: "UI plugins disabled via --safe-mode or DSH_OPENTUI_DISABLE_UI_PLUGINS=1",
      })
    }
    return {
      loaded,
      skipped,
      errors,
      disposeAll() {},
    }
  }

  const importModule = options.importModule ?? defaultImportModule

  for (const item of options.manifests) {
    if (item.manifest.apiVersion !== OPENTUI_PLUGIN_API_VERSION) {
      skipped.push({
        pluginId: item.pluginId,
        status: "incompatible",
        reason: `plugin apiVersion=${item.manifest.apiVersion} is incompatible with host apiVersion=${OPENTUI_PLUGIN_API_VERSION}`,
      })
      continue
    }

    try {
      const entryUrl = pathToFileURL(item.entryPath).href
      const mod = await importModule(entryUrl)
      let candidate: unknown = mod.default
      if (typeof mod.createOpenTuiPlugin === "function") {
        candidate = await (mod.createOpenTuiPlugin as (ctx: PluginHostContext) => unknown)(options.hostCtx)
      }
      if (!isPluginObject(candidate)) {
        errors.push({
          pluginId: item.pluginId,
          error: "entry must export a default SolidPlugin or createOpenTuiPlugin(ctx)",
        })
        continue
      }
      const normalized: DshSolidPlugin = {
        ...candidate,
        id: candidate.id || item.pluginId,
        slots: candidate.slots as {
          [K in keyof DshOpenTuiSlots]?: (ctx: Readonly<PluginHostContext>, props: DshOpenTuiSlots[K]) => JSX.Element
        },
      }
      disposers.push(options.registry.register(normalized))
      loaded.push({
        pluginId: normalized.id,
        version: item.version,
        slots: item.manifest.slots,
      })
    } catch (err) {
      errors.push({
        pluginId: item.pluginId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return {
    loaded,
    skipped,
    errors,
    disposeAll() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          /* isolate dispose failures */
        }
      }
    },
  }
}
