/**
 * Real-renderer ft tests for Tier-A declarative `SurfaceStore` and
 * `SurfaceBlockRenderer` (ADR-0015).
 */
import { describe, expect, test } from "bun:test"
import type { SurfaceActionRequest } from "../../ui-protocol/src/index.ts"
import {
  createSurfaceStore,
  SurfaceBlockRenderer,
  SurfaceDockHost,
} from "../src/index"
import { renderKitTest } from "../src/testing"

describe("Tier-A declarative SurfaceBlockRenderer", () => {
  test("renders all core UiBlock primitives and forward-compatible unknown blocks", async () => {
    const blocks = [
      { type: "text" as const, text: "Hello Surface", tone: "accent" as const, bold: true },
      {
        type: "badges" as const,
        items: [
          { label: "v1", tone: "success" as const },
          { label: "live", tone: "warning" as const },
        ],
      },
      { type: "kv" as const, rows: [{ key: "Plugin", value: "demo" }] },
      { type: "progress" as const, label: "Sync", done: 2, total: 4, detail: "50%" },
      { type: "markdown" as const, content: "MD **bold** text" },
      { type: "code" as const, code: "const n = 42", lang: "ts", title: "snippet.ts", lineNumbers: true },
      {
        type: "diff" as const,
        diff: "--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-old\n+new",
        mode: "unified" as const,
      },
      { type: "table" as const, columns: ["ColA", "ColB"], rows: [["r1a", "r1b"]] },
      { type: "list" as const, actionId: "pick", items: [{ id: "1", label: "First Row" }] },
      {
        type: "tabs" as const,
        tabs: [
          { id: "t1", title: "TabOne", body: [{ type: "text" as const, text: "TabOneBody" }] },
          { id: "t2", title: "TabTwo", body: [{ type: "text" as const, text: "TabTwoBody" }] },
        ],
      },
      {
        type: "form" as const,
        submitActionId: "save",
        submitLabel: "Apply",
        fields: [
          { kind: "text" as const, name: "name", label: "Name", value: "alpha" },
          { kind: "number" as const, name: "count", label: "Count", value: 7 },
          { kind: "toggle" as const, name: "enabled", label: "Enabled", value: true },
          {
            kind: "select" as const,
            name: "mode",
            label: "Mode",
            value: "fast",
            options: [{ value: "fast", label: "Fast Mode" }],
          },
        ],
      },
      {
        type: "card" as const,
        title: "CardTitle",
        collapsible: true,
        body: [{ type: "text" as const, text: "CardBody" }],
        actions: [{ id: "act", label: "Run" }],
      },
      { type: "divider" as const },
      { type: "future_widget", fallbackText: "Graceful fallback text" },
      { type: "unknown_no_fallback" },
    ]

    const h = await renderKitTest(
      () => (
        <box flexDirection="column">
          {blocks.map((block) => (
            <SurfaceBlockRenderer block={block} width={60} />
          ))}
        </box>
      ),
      { width: 90, height: 80 },
    )
    try {
      const frame = await h.renderFrame()
      expect(frame).toContain("Hello Surface")
      expect(frame).toContain("[v1]")
      expect(frame).toContain("Plugin")
      expect(frame).toContain("demo")
      expect(frame).toContain("2/4")
      expect(frame).toContain("snippet.ts")
      expect(frame).toContain("const n = 42")
      expect(frame).toContain("ColA")
      expect(frame).toContain("r1b")
      expect(frame).toContain("First Row")
      expect(frame).toContain("TabOne")
      expect(frame).toContain("TabOneBody")
      expect(frame).toContain("Apply")
      expect(frame).toContain("Fast Mode")
      expect(frame).toContain("CardTitle")
      expect(frame).toContain("CardBody")
      expect(frame).toContain("Graceful fallback text")
      expect(frame).toContain("[unsupported block: unknown_no_fallback]")
    } finally {
      h.cleanup()
    }
  })

  test("SurfaceStore handles snapshot, upsert, remove, session scoping, and action dispatch", async () => {
    const dispatched: SurfaceActionRequest[] = []
    const toasts: string[] = []
    const store = createSurfaceStore({
      onAction: async (req) => {
        dispatched.push(req)
        return { ok: true, result: "done" }
      },
      onToast: (msg) => toasts.push(msg),
    })

    store.applySnapshot({
      protocolVersion: 1,
      capabilities: ["surface.v1"],
      statuses: [{ pluginId: "p1", kind: "status", id: "s1", data: { id: "s1", text: "OK", priority: 1 } }],
      docks: [
        {
          pluginId: "p1",
          kind: "dock",
          id: "global-dock",
          scope: "global",
          data: { id: "global-dock", title: "GlobalDock", blocks: [{ type: "text", text: "G1" }] },
        },
        {
          pluginId: "p1",
          kind: "dock",
          id: "session-dock",
          scope: { sessionId: "s-A" },
          data: { id: "session-dock", title: "OnlyA", blocks: [{ type: "text", text: "A1" }] },
        },
      ],
      panels: [],
      transcriptCards: [],
      settingsSections: [],
      commands: [],
    })

    expect(store.docksForSession("s-A")).toHaveLength(2)
    expect(store.docksForSession("s-B")).toHaveLength(1)

    const h = await renderKitTest(
      () => <SurfaceDockHost store={store} sessionId={() => "s-A"} />,
      { width: 70, height: 12 },
    )
    try {
      const frame1 = await h.renderFrame()
      expect(frame1).toContain("GlobalDock")
      expect(frame1).toContain("OnlyA")

      store.applyEvent({
        type: "surface.remove",
        payload: { pluginId: "p1", kind: "dock", id: "session-dock", scope: { sessionId: "s-A" } },
      })
      const frame2 = await h.renderFrame()
      expect(frame2).toContain("GlobalDock")
      expect(frame2).not.toContain("OnlyA")
    } finally {
      h.cleanup()
    }

    store.applyEvent({ type: "surface.toast", payload: { pluginId: "p1", message: "hello" } })
    expect(toasts).toEqual(["hello"])

    const res = await store.dispatchAction({
      pluginId: "p1",
      kind: "panel",
      id: "x",
      actionId: "submit",
      payload: { ok: true },
    })
    expect(res).toEqual({ ok: true, result: "done" })
    expect(dispatched).toHaveLength(1)
  })
})
