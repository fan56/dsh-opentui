import { expect, test } from "bun:test"
import { createDshSlotRegistry, hasRegisteredPlugin } from "../src/plugins/slot-registry"
import { loadTierBPlugins } from "../src/plugins/plugin-loader"
import type { DiscoveredUiPluginManifest, PluginHostContext } from "../../ui-protocol/src/index.ts"

test("loadTierBPlugins registers @aiwayds/dsh-orchestrator slots so built-in fallbacks yield cleanly", async () => {
  const registered: Array<{ id: string; slots: Record<string, unknown> }> = []
  const fakeRenderer = {
    isDestroyed: false,
    on() {},
    once() {},
    off() {},
    requestRender() {},
  }
  const hostCtx: PluginHostContext = {
    apiVersion: 1,
    theme: () => ({}),
    syntaxStyle: () => undefined,
    locale: () => "en",
    registerMessages() {},
    panels: {
      open: () => ({ close() {} }),
      toast() {},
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
  const { registry } = createDshSlotRegistry(fakeRenderer as never, hostCtx)
  expect(hasRegisteredPlugin(registry, "session.dock", "@aiwayds/dsh-orchestrator")).toBe(false)
  expect(hasRegisteredPlugin(registry, "session.transcript.card", "@aiwayds/dsh-orchestrator")).toBe(false)
  expect(hasRegisteredPlugin(registry, "session.panel", "@aiwayds/dsh-orchestrator")).toBe(false)

  const manifests: DiscoveredUiPluginManifest[] = [
    {
      pluginId: "@aiwayds/dsh-orchestrator",
      version: "1.14.0",
      packageDir: "/fake/dsh-orchestrator",
      entryPath: "/fake/dsh-orchestrator/opentui/index.mjs",
      manifest: {
        apiVersion: 1,
        entry: "./opentui/index.mjs",
        slots: ["session.dock", "session.transcript.card", "session.panel"],
        eventPrefixes: ["plugin:dsh-orchestrator/"],
      },
    },
  ]

  const res = await loadTierBPlugins({
    manifests,
    registry,
    hostCtx,
    argv: [],
    env: {},
    importModule: async () => ({
      async createOpenTuiPlugin() {
        const plugin = {
          id: "@aiwayds/dsh-orchestrator",
          slots: {
            "session.dock": () => null,
            "session.transcript.card": () => null,
            "session.panel": () => null,
          },
        }
        registered.push(plugin)
        return plugin
      },
    }),
  })

  expect(res.errors).toEqual([])
  expect(res.loaded.length).toBe(1)
  expect(registered.length).toBe(1)
  expect(hasRegisteredPlugin(registry, "session.dock", "@aiwayds/dsh-orchestrator")).toBe(true)
  expect(hasRegisteredPlugin(registry, "session.transcript.card", "@aiwayds/dsh-orchestrator")).toBe(true)
  expect(hasRegisteredPlugin(registry, "session.panel", "@aiwayds/dsh-orchestrator")).toBe(true)

  res.disposeAll()
  expect(hasRegisteredPlugin(registry, "session.dock", "@aiwayds/dsh-orchestrator")).toBe(false)
})
