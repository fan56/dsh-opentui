/**
 * Self-contained end-to-end Tier-A test simulating `@aiwayds/dsh-orchestrator`
 * flowing through `bridge` (`createUiSurfaceRegistry`) → `panel-kit`
 * (`createSurfaceStore` + `SurfaceDockHost` + `SurfacePanelHost`) on a real
 * OpenTUI 0.8.1 renderer (ADR-0015).
 */
import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import type { SurfaceSnapshotResult, SurfaceWireEvent, UiBlock } from "../../ui-protocol/src/index.ts"
import { createUiSurfaceRegistry } from "../../bridge/src/ui-surface.ts"
import {
  createSurfaceStore,
  PanelStack,
  SurfaceDockHost,
  SurfacePanelHost,
} from "../src/index"
import { renderKitTest } from "../src/testing"

function makeInspectorBlocks(activeTab: "overview" | "tasks" | "phases" = "overview"): UiBlock[] {
  return [
    {
      type: "tabs",
      activeId: activeTab,
      tabs: [
        {
          id: "overview",
          title: "Overview & Plan",
          body: [
            {
              type: "badges",
              items: [
                { label: "Executor", tone: "success" },
                { label: "running", tone: "warning" },
                { label: "R1", tone: "accent" },
              ],
            },
            {
              type: "kv",
              rows: [
                { key: "Combo", value: "orchestrator" },
                { key: "Model", value: "deepseek/deepseek-chat" },
                { key: "Review Round", value: "1/3" },
              ],
            },
            {
              type: "markdown",
              content: "# Plan\n- Ship Tier-A dock and inspector",
            },
          ],
        },
        {
          id: "tasks",
          title: "Tasks & DAG",
          body: [
            {
              type: "progress",
              label: "DAG Tasks",
              done: 2,
              total: 3,
              detail: "1 running",
            },
            {
              type: "table",
              columns: ["ID", "Title", "Mode", "Status", "Tools", "Verify"],
              rows: [
                ["t1", "Protocol", "inline", "completed", "2", "pass"],
                ["t2", "Bridge", "subagent", "completed", "4", "pass"],
                ["t3", "Inspector", "subagent", "running", "1", "—"],
              ],
            },
          ],
        },
        {
          id: "phases",
          title: "Phases & Activity",
          body: [
            {
              type: "table",
              columns: ["Role", "Round", "Reason", "Steps", "Tools", "Summary"],
              rows: [["Planner", "—", "handoff", "2", "3", "Plan ready"]],
            },
          ],
        },
      ],
    },
  ]
}

describe("Tier-A pilot: dsh-orchestrator bridge -> surface store -> OpenTUI Dock & PanelStack", () => {
  test("renders scoped dock with DAG progress, opens 3-tab inspector via dock action, and clears on off", async () => {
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

    const plugin = bridge.service.forPlugin!("@aiwayds/dsh-orchestrator")
    plugin.registerStatus({ id: "role", text: "▸ Executor · 2/3", tone: "success", priority: 20, align: "right" })
    plugin.registerPanel({
      id: "inspector",
      title: "Orchestrator Inspector",
      size: "xlarge",
      blocks: makeInspectorBlocks("overview"),
      actions: [{ id: "refresh", label: "Refresh", tone: "ghost" }],
      onAction(actionId) {
        if (actionId === "refresh") {
          plugin.updatePanel("inspector", { blocks: makeInspectorBlocks("tasks") })
          return { refreshed: true }
        }
        return { ignored: actionId }
      },
    })
    plugin.upsertDock({
      id: "status",
      priority: 10,
      maxLines: 3,
      scope: { sessionId: "s-orch" },
      blocks: [
        {
          type: "badges",
          items: [
            { label: "▸ Executor", tone: "success" },
            { label: "R1/3", tone: "accent" },
          ],
        },
        {
          type: "progress",
          label: "DAG Tasks",
          done: 2,
          total: 3,
          detail: "1 running",
        },
      ],
      actions: [{ id: "inspect", label: "Inspect (Alt+O)", tone: "primary" }],
      onAction(actionId, _payload, sessionId) {
        if (actionId === "inspect") {
          plugin.openPanel("inspector", { sessionId })
          return { opened: "inspector" }
        }
        return { ok: false }
      },
    })

    const snap = (await bridge.handleRpc("surface.snapshot")) as SurfaceSnapshotResult
    store.applySnapshot(snap)
    expect(store.activeStatuses()[0]?.data.text).toBe("▸ Executor · 2/3")

    const [sessionId] = createSignal<string | undefined>("s-orch")
    const h = await renderKitTest(
      () => (
        <PanelStack>
          <box flexDirection="column" flexGrow={1}>
            <text>TRANSCRIPT</text>
            <SurfaceDockHost store={store} sessionId={sessionId} width={() => 90} />
          </box>
          <SurfacePanelHost store={store} sessionId={sessionId} />
        </PanelStack>
      ),
      { width: 100, height: 32 },
    )
    try {
      const dockFrame = await h.renderFrame()
      expect(dockFrame).toContain("Executor")
      expect(dockFrame).toContain("R1/3")
      expect(dockFrame).toContain("DAG Tasks")
      expect(dockFrame).toContain("2/3")

      const inspectRes = await store.dispatchAction({
        pluginId: "@aiwayds/dsh-orchestrator",
        kind: "dock",
        id: "status",
        actionId: "inspect",
        sessionId: "s-orch",
      })
      expect(inspectRes).toEqual({ ok: true, result: { opened: "inspector" } })

      const panelFrame = await h.renderFrame()
      expect(panelFrame).toContain("Orchestrator Inspector")
      expect(panelFrame).toContain("Overview & Plan")
      expect(panelFrame).toContain("Tasks & DAG")
      expect(panelFrame).toContain("Phases & Activity")

      const refreshRes = await store.dispatchAction({
        pluginId: "@aiwayds/dsh-orchestrator",
        kind: "panel",
        id: "inspector",
        actionId: "refresh",
        sessionId: "s-orch",
      })
      expect(refreshRes).toEqual({ ok: true, result: { refreshed: true } })

      const tasksFrame = await h.renderFrame()
      expect(tasksFrame).toContain("Protocol")
      expect(tasksFrame).toContain("Bridge")
      expect(tasksFrame).toContain("Inspector")
      expect(tasksFrame).toContain("│")

      plugin.removeDock("status", { sessionId: "s-orch" })
      store.closePanel("@aiwayds/dsh-orchestrator", "inspector")
      const offFrame = await h.renderFrame()
      expect(offFrame).not.toContain("DAG Tasks")
    } finally {
      h.cleanup()
      bridge.dispose()
    }
  })
})
