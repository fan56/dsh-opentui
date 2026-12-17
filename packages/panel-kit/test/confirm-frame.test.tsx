/**
 * confirm-frame.test.tsx — confirm layer frame sizing (A-2 / B-1).
 *
 * panels.confirm used to hard-code height: 12, leaving only 2 message rows and
 * clipping longer confirmations (consequence / Preflight / description). The
 * frame now keeps 12 rows for short messages and grows with the wrapped line
 * count, capped by the terminal height; overflowing messages are truncated with
 * an ellipsis so the button row stays on screen.
 */
import { describe, expect, test } from "bun:test"
import type { JSX } from "solid-js"
import { testRender } from "@opentui/solid"
import type { PanelStackApi } from "../src/contracts"
import { FALLBACK_THEME } from "../src/fallback"
import { PanelKitProvider } from "../src/kit"
import {
  CONFIRM_FRAME_OVERHEAD,
  CONFIRM_MIN_HEIGHT,
  PanelStack,
  confirmMessageWidth,
  fitConfirmFrame,
  usePanels,
  wrapConfirmMessage,
} from "../src/stack"
import { STATIC_MOTION } from "../src/theme"

function frameRows(frame: string): number {
  const lines = frame.split("\n")
  const top = lines.findIndex((line) => line.includes("┏"))
  const bottom = lines.findLastIndex((line) => line.includes("┗"))
  if (top < 0 || bottom < top) return 0
  return bottom - top + 1
}

function visibleText(frame: string): string {
  return frame.replace(/[│┃┏┓┗┛━─┌┐└┘]/g, " ").replace(/\s+/g, "")
}

function Harness(props: { setup: (api: PanelStackApi) => void }) {
  props.setup(usePanels())
  return <text>base</text>
}

async function mount(width = 80, height = 24) {
  let panels!: PanelStackApi
  const renderer = await testRender(
    () => (
      <PanelKitProvider theme={FALLBACK_THEME} motion={STATIC_MOTION}>
        <PanelStack>
          <Harness setup={(api) => (panels = api)} />
        </PanelStack>
      </PanelKitProvider>
    ),
    { width, height },
  )
  await renderer.renderOnce()
  return { renderer, panels: () => panels }
}

describe("confirm frame sizing (pure)", () => {
  test("short messages keep the historical 12-row frame", () => {
    const fitted = fitConfirmFrame({ message: "This cannot be undone." }, 80, 24)
    expect(CONFIRM_MIN_HEIGHT).toBe(12)
    expect(fitted.height).toBe(12)
    expect(fitted.message).toBe("This cannot be undone.")
  })

  test("longer messages grow by their wrapped line count", () => {
    const message =
      "enable/disable bundle: plugin-01\nPersists the choice and tries a live apply; a restart may still be required."
    const width = confirmMessageWidth(110, 28)
    const lines = wrapConfirmMessage(message, width)
    expect(lines.length).toBeGreaterThan(2)
    const fitted = fitConfirmFrame({ message }, 110, 28)
    expect(fitted.height).toBe(CONFIRM_FRAME_OVERHEAD + lines.length)
    expect(fitted.height).toBeGreaterThan(12)
    expect(fitted.message).toBe(message)
  })

  test("messages longer than the terminal cap are truncated with an ellipsis", () => {
    const message = Array.from({ length: 40 }, (_, index) => `line-${index + 1}`).join("\n")
    const fitted = fitConfirmFrame({ message }, 80, 24)
    expect(fitted.height).toBeLessThanOrEqual(24 - 4)
    expect(String(fitted.message)).toEndWith("…")
    expect(String(fitted.message).split("\n").length).toBe(24 - 4 - CONFIRM_FRAME_OVERHEAD)
  })

  test("wrapConfirmMessage: mixed CJK + ASCII without spaces breaks at wide glyphs", () => {
    expect(
      wrapConfirmMessage("一二三四五六七八九abcdefghij klmnopqrst", 20).map((line) => line.trimEnd()),
    ).toEqual(["一二三四五六七八九", "abcdefghij", "klmnopqrst"])
  })

  test("wrapConfirmMessage: - / . , : are break points", () => {
    const lines = wrapConfirmMessage("a".repeat(12) + "-" + "b".repeat(12) + " " + "c".repeat(10), 20)
    expect(lines.map((line) => line.trimEnd())).toEqual([
      "aaaaaaaaaaaa-",
      "bbbbbbbbbbbb",
      "cccccccccc",
    ])
    for (const punct of ["-", "/", ".", ",", ":"]) {
      expect(wrapConfirmMessage(`aa${punct}bb`, 4)).toEqual([`aa${punct}`, "bb"])
    }
  })

  test("wrapConfirmMessage: keeps consecutive and leading spaces", () => {
    const mid = wrapConfirmMessage("alpha       beta gamma", 20)
    expect(mid).toHaveLength(2)
    expect(mid[0]!.startsWith("alpha       beta")).toBe(true)
    const lead = wrapConfirmMessage("     alpha beta gamma", 20)
    expect(lead).toHaveLength(2)
    expect(lead[0]!.startsWith("     alpha")).toBe(true)
  })

  test("wrapConfirmMessage: explicit newlines and empty paragraphs", () => {
    expect(wrapConfirmMessage("line one\nline two", 40)).toEqual(["line one", "line two"])
    expect(wrapConfirmMessage("a\n\nb", 40)).toEqual(["a", "", "b"])
  })

  test("fitConfirmFrame: conservative wrap overflows with an ellipsis instead of silently clipping", () => {
    const line = "a".repeat(12) + "-" + "b".repeat(12) + " " + "c".repeat(10)
    // 11 hyphenated paragraphs -> 33 estimated lines > maxLines (20 - 10 = 10 at 80x24).
    const message = Array.from({ length: 11 }, () => line).join("\n")
    const fitted = fitConfirmFrame({ message }, 80, 24)
    expect(fitted.height).toBe(20)
    expect(String(fitted.message).endsWith("…")).toBe(true)
    expect(String(fitted.message).split("\n")).toHaveLength(20 - CONFIRM_FRAME_OVERHEAD)
    // Short hyphenated message that fits is passed through unchanged.
    const short = fitConfirmFrame({ message: line }, 80, 24)
    expect(short.message).toBe(line)
  })

  test("JSX messages keep the historical 12-row frame", () => {
    const message = { custom: true } as unknown as JSX.Element
    const fitted = fitConfirmFrame({ message }, 80, 24)
    expect(fitted.height).toBe(12)
    expect(fitted.message).toBe(message)
  })
})

describe("confirm frame sizing on the real stack", () => {
  test("default short confirm still paints a 12-row frame", async () => {
    const { renderer, panels } = await mount()
    try {
      void panels().confirm({ title: "Delete?", message: "This cannot be undone." })
      await renderer.renderOnce()
      const frame = renderer.captureCharFrame()
      expect(frame).toContain("This cannot be undone.")
      expect(frameRows(frame)).toBe(12)
    } finally {
      await renderer.dispose()
    }
  })

  test("a multi-line confirm grows and shows the full message", async () => {
    const { renderer, panels } = await mount(110, 28)
    try {
      const message =
        "install plugin: demo-pkg@1.2.3\n" +
        "Installs the package into this profile and enables its bundle.\n" +
        "Preflight: install demo-pkg@1.2.3\n" +
        "Demo advisory text"
      void panels().confirm({ title: "Install plugin?", message })
      await renderer.renderOnce()
      const frame = renderer.captureCharFrame()
      expect(frameRows(frame)).toBeGreaterThan(12)
      expect(visibleText(frame)).toContain(visibleText(message))
    } finally {
      await renderer.dispose()
    }
  })

  test("80x24 caps a very long confirm and keeps the button row on screen", async () => {
    const { renderer, panels } = await mount(80, 24)
    try {
      const message = Array.from({ length: 40 }, (_, index) => `detail-${index + 1}`).join("\n")
      void panels().confirm({
        title: "Long confirm",
        message,
        confirmLabel: "Install",
        cancelLabel: "Cancel",
      })
      await renderer.renderOnce()
      const frame = renderer.captureCharFrame()
      const rows = frameRows(frame)
      expect(rows).toBeGreaterThan(12)
      expect(rows).toBeLessThanOrEqual(20)
      expect(frame).toContain("Install")
      expect(frame).toContain("Cancel")
      expect(frame).toContain("…")
    } finally {
      await renderer.dispose()
    }
  })
})
