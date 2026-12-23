/**
 * Real-renderer ft tests for the OpenTUI 0.8.1 native component suite,
 * design-system layout primitives, and shared AnimationClock.
 */
import { describe, expect, test } from "bun:test"
import { createSignal, Show } from "solid-js"
import {
  AnimationClockProvider,
  Badge,
  Card,
  CodeView,
  DataTable,
  DiffView,
  Divider,
  EmptyState,
  KeyValueRow,
  ProgressBar,
  ScrollView,
  Section,
  SelectList,
  SplitPane,
  TabBar,
  useAnimationClock,
  useAnimationTick,
} from "../src/index"
import { renderKitTest } from "../src/testing"

describe("OpenTUI 0.8.1 native kit components", () => {
  test("DataTable renders headers, rows, borders, and CJK content", async () => {
    const h = await renderKitTest(
      () => (
        <DataTable
          headers={["工具", "次数", "状态"]}
          rows={[
            ["read_file", "12", "ok"],
            ["bash", "4", "warn"],
          ]}
        />
      ),
      { width: 60, height: 12 },
    )
    try {
      const frame = await h.renderFrame()
      expect(frame).toContain("工具")
      expect(frame).toContain("read_file")
      expect(frame).toContain("12")
      expect(frame).toContain("bash")
      expect(frame).toContain("│")
    } finally {
      h.cleanup()
    }
  })

  test("CodeView renders code with optional title and line numbers", async () => {
    const h = await renderKitTest(
      () => (
        <CodeView
          title="demo.ts"
          filetype="typescript"
          lineNumbers={true}
          code={"const x = 1\nconst y = x + 2"}
        />
      ),
      { width: 60, height: 10 },
    )
    try {
      const frame = await h.renderFrame()
      expect(frame).toContain("demo.ts")
      expect(frame).toContain("const x = 1")
      expect(frame).toContain("const y = x + 2")
      expect(frame).toContain("1")
      expect(frame).toContain("2")
    } finally {
      h.cleanup()
    }
  })

  test("DiffView renders unified diff additions and deletions", async () => {
    const patch = [
      "--- a/foo.ts",
      "+++ b/foo.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1",
      "+const a = 2",
      " const b = 3",
    ].join("\n")

    const h = await renderKitTest(
      () => <DiffView diff={patch} view="unified" filetype="typescript" />,
      { width: 70, height: 12 },
    )
    try {
      const frame = await h.renderFrame()
      expect(frame).toContain("const a = 1")
      expect(frame).toContain("const a = 2")
      expect(frame).toContain("const b = 3")
    } finally {
      h.cleanup()
    }
  })

  test("TabBar and SelectList render tabs and selectable options", async () => {
    const h = await renderKitTest(
      () => (
        <box flexDirection="column" gap={1}>
          <TabBar
            tabs={[
              { id: "plan", name: "Plan" },
              { id: "replies", name: "Replies" },
              { id: "activity", name: "Activity" },
            ]}
          />
          <SelectList
            height={5}
            options={[
              { name: "Option Alpha", description: "first item", value: "a" },
              { name: "Option Beta", description: "second item", value: "b" },
            ]}
          />
        </box>
      ),
      { width: 70, height: 14 },
    )
    try {
      const frame = await h.renderFrame()
      expect(frame).toContain("Plan")
      expect(frame).toContain("Replies")
      expect(frame).toContain("Activity")
      expect(frame).toContain("Option Alpha")
      expect(frame).toContain("Option Beta")
    } finally {
      h.cleanup()
    }
  })

  test("ScrollView and design-system layout primitives render cleanly", async () => {
    const h = await renderKitTest(
      () => (
        <ScrollView height={16} width={76}>
          <Card title="Status" badge="READY" tone="accent" footer={<text>footer-line</text>}>
            <Section title="Metrics" badge="live">
              <KeyValueRow label="Mode" value="client" labelWidth={8} />
              <ProgressBar label="Tasks" done={3} total={4} width={8} />
              <ProgressBar label="Empty" done={0} total={0} width={8} />
              <Badge label="ok" tone="success" />
            </Section>
            <Divider width={20} />
            <EmptyState message="Nothing pending" hint="Press Esc to close" />
          </Card>
        </ScrollView>
      ),
      { width: 80, height: 20 },
    )
    try {
      const frame = await h.renderFrame()
      expect(frame).toContain("Status")
      expect(frame).toContain("[READY]")
      expect(frame).toContain("Metrics")
      expect(frame).toContain("Mode")
      expect(frame).toContain("client")
      expect(frame).toContain("3/4")
      expect(frame).toContain("0/0")
      expect(frame).toContain("▓▓▓▓▓▓░░")
      expect(frame).toContain("Nothing pending")
      expect(frame).toContain("footer-line")
    } finally {
      h.cleanup()
    }
  })

  test("SplitPane renders side-by-side when wide and stacked when narrow", async () => {
    const wide = await renderKitTest(
      () => <SplitPane breakpoint={90} leftWidth={20} left={<text>LEFT_PANE</text>} right={<text>RIGHT_PANE</text>} />,
      { width: 100, height: 8 },
    )
    try {
      const frame = await wide.renderFrame()
      const lineWithBoth = frame.split("\n").find((l) => l.includes("LEFT_PANE") && l.includes("RIGHT_PANE"))
      expect(lineWithBoth).toBeDefined()
    } finally {
      wide.cleanup()
    }

    const narrow = await renderKitTest(
      () => <SplitPane breakpoint={90} leftWidth={20} left={<text>LEFT_PANE</text>} right={<text>RIGHT_PANE</text>} />,
      { width: 70, height: 8 },
    )
    try {
      const frame = await narrow.renderFrame()
      const lines = frame.split("\n")
      const leftRow = lines.findIndex((l) => l.includes("LEFT_PANE"))
      const rightRow = lines.findIndex((l) => l.includes("RIGHT_PANE"))
      expect(leftRow).toBeGreaterThanOrEqual(0)
      expect(rightRow).toBeGreaterThan(leftRow)
    } finally {
      narrow.cleanup()
    }
  })
})

describe("AnimationClockProvider", () => {
  test("tracks active subscriber count and returns to 0 on cleanup", async () => {
    const [show, setShow] = createSignal(false)
    let observedActiveCount: (() => number) | undefined

    function Consumer() {
      useAnimationTick(() => true)
      return <text>animating</text>
    }

    function Probe() {
      const clock = useAnimationClock()
      observedActiveCount = clock?.activeCount
      return (
        <Show when={show()} fallback={<text>idle</text>}>
          <Consumer />
        </Show>
      )
    }

    const h = await renderKitTest(
      () => (
        <AnimationClockProvider fps={() => 12.5}>
          <Probe />
        </AnimationClockProvider>
      ),
      { width: 40, height: 6 },
    )
    try {
      expect(observedActiveCount?.()).toBe(0)
      setShow(true)
      await h.renderFrame()
      expect(observedActiveCount?.()).toBe(1)
      setShow(false)
      await h.renderFrame()
      expect(observedActiveCount?.()).toBe(0)
    } finally {
      h.cleanup()
    }
  })
})
