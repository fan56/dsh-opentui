/**
 * Real-renderer ft tests for Tier-B OpenTUI SlotRegistry, crash isolation,
 * `--safe-mode` / env disable switches, apiVersion mismatch degradation, and
 * `@aiwayds/dsh-orchestrator` built-in fallback yielding (ADR-0015).
 */
import { describe, expect, test } from "bun:test"
import { useRenderer } from "@opentui/solid"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import type { PluginErrorEvent } from "@opentui/core"
import type { DiscoveredUiPluginManifest, PluginHostContext } from "../../ui-protocol/src/index.ts"
import { createDshSlotRegistry, hasRegisteredPlugin } from "../src/plugins/slot-registry"
import { isUiPluginsDisabled, loadTierBPlugins } from "../src/plugins/plugin-loader"

function mockHostCtx(): PluginHostContext {
  return {
    apiVersion: 1,
    theme: () => ({}),
    syntaxStyle: () => ({}),
    locale: () => "en",
    registerMessages: () => {},
    panels: {
      open: () => ({ close() {} }),
      toast: () => {},
    },
    keymap: {
      registerLayer: () => ({ dispose() {} }),
      registerCommand: () => ({ dispose() {} }),
    },
    animation: {
      onTick: () => () => {},
    },
    bridge: {
      invoke: async () => undefined as never,
      onPluginEvent: () => ({ dispose() {} }),
      readSessionRecords: async () => [],
    },
  }
}

describe("Tier-B SlotRegistry & loader (ADR-0015)", () => {
  test("mounts plugin into session.dock and isolates crashes with pluginFailurePlaceholder", async () => {
    const errors: PluginErrorEvent[] = []
    let registeredOrchestrator = false

    const setup = await testRender(
      () => {
        const renderer = useRenderer()
        const bundle = createDshSlotRegistry(renderer, mockHostCtx(), {
          onPluginError: (e) => errors.push(e),
        })
        bundle.registry.register({
          id: "@aiwayds/dsh-orchestrator",
          slots: {
            "session.dock": () => <text>EXT_ORCH_DOCK</text>,
          },
        })
        bundle.registry.register({
          id: "bad-plugin",
          slots: {
            "session.dock": () => {
              throw new Error("boom in slot")
            },
          },
        })
        registeredOrchestrator = hasRegisteredPlugin(bundle.registry, "session.dock", "@aiwayds/dsh-orchestrator")

        const [sid] = createSignal<string | undefined>("s-1")
        const [width] = createSignal(80)
        const [busy] = createSignal(false)
        const Slot = bundle.Slot
        return (
          <box flexDirection="column">
            <text>SHELL_OK</text>
            <Slot name="session.dock" sessionId={sid} width={width} busy={busy} />
          </box>
        )
      },
      { width: 90, height: 12 },
    )
    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain("SHELL_OK")
      expect(frame).toContain("EXT_ORCH_DOCK")
      expect(frame).toContain("bad-plugin")
      expect(frame).toContain("boom in slot")
      expect(errors.length).toBeGreaterThanOrEqual(1)
      expect(registeredOrchestrator).toBe(true)
    } finally {
      setup.renderer.destroy()
    }
  })

  test("honors --safe-mode and DSH_OPENTUI_DISABLE_UI_PLUGINS=1", () => {
    expect(isUiPluginsDisabled(["node", "cli", "--safe-mode"], {})).toBe(true)
    expect(isUiPluginsDisabled(["node", "cli"], { DSH_OPENTUI_DISABLE_UI_PLUGINS: "1" })).toBe(true)
    expect(isUiPluginsDisabled(["node", "cli"], {})).toBe(false)
  })

  test("skips disabled/incompatible apiVersion plugins and loads valid factory plugins", async () => {
    const registered: string[] = []
    const fakeRegistry = {
      register(plugin: { id: string }) {
        registered.push(plugin.id)
        return () => {}
      },
    } as any

    const manifests: DiscoveredUiPluginManifest[] = [
      {
        pluginId: "future-plugin",
        version: "9.0.0",
        packageDir: "/tmp/future",
        entryPath: "/tmp/future/ui.js",
        manifest: { apiVersion: 2, entry: "./ui.js", slots: ["session.dock"] },
      },
      {
        pluginId: "good-plugin",
        version: "1.0.0",
        packageDir: "/tmp/good",
        entryPath: "/tmp/good/ui.js",
        manifest: { apiVersion: 1, entry: "./ui.js", slots: ["session.dock"] },
      },
    ]

    const disabledRes = await loadTierBPlugins({
      manifests,
      registry: fakeRegistry,
      hostCtx: mockHostCtx(),
      argv: ["--safe-mode"],
      env: {},
    })
    expect(disabledRes.loaded).toHaveLength(0)
    expect(disabledRes.skipped).toHaveLength(2)
    expect(disabledRes.skipped[0]!.status).toBe("disabled")

    const activeRes = await loadTierBPlugins({
      manifests,
      registry: fakeRegistry,
      hostCtx: mockHostCtx(),
      argv: [],
      env: {},
      importModule: async () => ({
        createOpenTuiPlugin: () => ({
          id: "good-plugin",
          slots: { "session.dock": () => null },
        }),
      }),
    })
    expect(activeRes.loaded.map((p) => p.pluginId)).toEqual(["good-plugin"])
    expect(activeRes.skipped.map((s) => s.status)).toEqual(["incompatible"])
    expect(activeRes.errors).toHaveLength(0)
    expect(registered).toEqual(["good-plugin"])
    activeRes.disposeAll()
  })
})
