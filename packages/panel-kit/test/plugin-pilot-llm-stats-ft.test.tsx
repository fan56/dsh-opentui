/**
 * Self-contained end-to-end Tier-A pilot test simulating `@aiwayds/dsh-llm-stats`
 * flowing through `bridge` (`createUiSurfaceRegistry`) → `panel-kit`
 * (`createSurfaceStore` + `SurfacePanelHost` + `SurfaceBlockRenderer`) on a
 * real OpenTUI 0.8.1 renderer (ADR-0015).
 */
import { describe, expect, test } from "bun:test"
import type { SurfaceSnapshotResult, SurfaceWireEvent } from "../../ui-protocol/src/index.ts"
import { createUiSurfaceRegistry } from "../../bridge/src/ui-surface.ts"
import { createSurfaceStore, PanelStack, SurfacePanelHost } from "../src/index"
import { renderKitTest } from "../src/testing"

function makeStatsPanelBlocks(model: string, reqs: string, hitPct: number) {
  return [
    {
      type: "tabs" as const,
      activeId: "day",
      tabs: [
        {
          id: "day",
          title: "Today",
          body: [
            {
              type: "badges" as const,
              items: [
                { label: "today", tone: "accent" as const },
                { label: `CH ${hitPct}%`, tone: hitPct >= 50 ? ("success" as const) : ("warning" as const) },
              ],
            },
            {
              type: "kv" as const,
              rows: [
                { key: "Sessions", value: "1" },
                { key: "Requests / Steps", value: `${reqs} / ${reqs}` },
              ],
            },
            {
              type: "progress" as const,
              label: "Cache",
              done: hitPct,
              total: 100,
              detail: `${hitPct}%`,
            },
            {
              type: "table" as const,
              columns: ["Model", "Reqs", "In", "Out", "Cache", "LLM"],
              rows: [[model, reqs, "1.0K", "200", `${hitPct}%`, "1.2s"]],
            },
          ],
        },
        { id: "week", title: "7 Days", body: [{ type: "text" as const, text: "Week summary" }] },
        { id: "month", title: "30 Days", body: [{ type: "text" as const, text: "Month summary" }] },
      ],
    },
  ]
}

describe("Tier-A pilot: dsh-llm-stats bridge -> surface store -> OpenTUI PanelStack", () => {
  test("hydrates snapshot, opens native 3-tab panel, and refreshes live via surface.action", async () => {
    let store!: ReturnType<typeof createSurfaceStore>
    const bridge = createUiSurfaceRegistry({
      emitEvent: (type, payload) => {
        store?.applyEvent({ type, payload } as SurfaceWireEvent)
      },
      logger: { warn: () => {} },
      coalesceMs: 0,
    })

    store = createSurfaceStore({
      onAction: async (req) =>
        (await bridge.handleRpc(
          "surface.action",
          req as unknown as Record<string, unknown>,
        )) as { ok: boolean; result?: unknown; error?: string },
    })

    const plugin = bridge.forPlugin("@aiwayds/dsh-llm-stats")
    plugin.registerStatus({ id: "today", text: "1.2K tok · CH 80%", tone: "success", priority: 5, align: "right" })
    plugin.registerPanel({
      id: "overview",
      title: "LLM Usage Stats",
      size: "large",
      blocks: makeStatsPanelBlocks("glm-4.6", "1", 80),
      actions: [{ id: "refresh", label: "Refresh", tone: "primary" }],
      onAction(actionId) {
        if (actionId === "refresh") {
          plugin.updatePanel("overview", {
            blocks: makeStatsPanelBlocks("deepseek-v4", "5", 92),
          })
          return { refreshed: true }
        }
        return { ignored: actionId }
      },
    })

    const snap = (await bridge.handleRpc("surface.snapshot")) as SurfaceSnapshotResult
    store.applySnapshot(snap)
    expect(store.activeStatuses()[0]?.data.text).toBe("1.2K tok · CH 80%")

    const h = await renderKitTest(
      () => (
        <PanelStack>
          <text>BASE_VIEW</text>
          <SurfacePanelHost store={store} />
        </PanelStack>
      ),
      { width: 100, height: 30 },
    )
    try {
      plugin.openPanel("overview")
      const frame1 = await h.renderFrame()
      expect(frame1).toContain("LLM Usage Stats")
      expect(frame1).toContain("Today")
      expect(frame1).toContain("7 Days")
      expect(frame1).toContain("30 Days")
      expect(frame1).toContain("glm-4.6")
      expect(frame1).toContain("CH 80%")
      expect(frame1).toContain("│")

      const actionRes = await store.dispatchAction({
        pluginId: "@aiwayds/dsh-llm-stats",
        kind: "panel",
        id: "overview",
        actionId: "refresh",
      })
      expect(actionRes).toEqual({ ok: true, result: { refreshed: true } })

      const frame2 = await h.renderFrame()
      expect(frame2).toContain("deepseek-v4")
      expect(frame2).toContain("CH 92%")
    } finally {
      h.cleanup()
      bridge.dispose()
    }
  })
})
