/**
 * verify-assembly.test.tsx — panel-kit assembly contract (issue #70).
 *
 * tui-base has had a `verify:` assembly-gate suite since the /agents
 * incident; panel-kit had none, so a bunfig [test].preload vacuum (solid-js
 * resolving to the SSR build, createEffect a no-op) left this package
 * silently green: tests "ran" while nothing ever rendered. Both existing
 * defenses — the parallel runner's `^verify:` sentinel
 * (scripts/lib/parallel-domains.mjs) and ci.yml's `bun test -t '^verify:'`
 * leg — were empty for this package.
 *
 * Every assertion here is a CAPTURED FRAME assertion (captureCharFrame): a
 * test only passes if the real renderer actually painted the expected
 * glyphs. Under a preload vacuum the frame stays blank and these go red.
 *
 * The `verify:` name prefix is load-bearing: the runner keys its sentinel
 * off `/["'`]verify:/` and requires a "(pass) verify:" line per domain, and
 * CI runs `bun test -t '^verify:'` for this package. The describe is also
 * `verify:`-prefixed so bun's anchored `-t '^verify:'` filter matches
 * (the filter sees "<describe> > <name>").
 */
import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import type { JSX } from "solid-js"
import type { PanelKeyAdapter, PanelKeyCommands, PanelStackApi } from "../src/contracts"
import { FALLBACK_THEME } from "../src/fallback"
import { PanelKitProvider } from "../src/kit"
import { PanelStack, usePanels } from "../src/stack"
import { STATIC_MOTION } from "../src/theme"

// Distinctive frame markers: a stale frame from another test or a leftover
// panel can never satisfy them, and a blank (vacuum) frame fails all three.
const BASE_MARKER = "verify70-base"
const PANEL_TITLE = "Verify70"
const PANEL_BODY = "verify70-body"

function fakeKeys() {
  const state: { table?: PanelKeyCommands; scopes: PanelKeyCommands[] } = { scopes: [] }
  const adapter: PanelKeyAdapter = {
    scope(commands) {
      state.table = commands
      state.scopes.push(commands)
      return () => {
        const at = state.scopes.lastIndexOf(commands)
        if (at >= 0) state.scopes.splice(at, 1)
        if (state.table === commands) state.table = state.scopes.at(-1)
      }
    },
  }
  return { state, adapter }
}

function Harness(props: { setup: (api: PanelStackApi) => void }): JSX.Element {
  props.setup(usePanels())
  return <text> </text>
}

async function mount(keys?: PanelKeyAdapter, setup?: (api: PanelStackApi) => void) {
  const renderer = await testRender(
    () => (
      <PanelKitProvider theme={FALLBACK_THEME} motion={STATIC_MOTION} keys={keys}>
        <box flexDirection="column">
          <box focusable width={20} height={1}>
            <text>{BASE_MARKER}</text>
          </box>
          <PanelStack>{setup ? <Harness setup={setup} /> : undefined}</PanelStack>
        </box>
      </PanelKitProvider>
    ),
    { width: 80, height: 24 },
  )
  return { renderer }
}

describe("verify: panel-kit assembly", () => {
  test("verify: provider children paint the base frame (no vacuum)", async () => {
    const { renderer } = await mount()
    try {
      await renderer.renderOnce()
      // The provider must render its children through the real renderer. In
      // the bunfig preload vacuum the frame is blank and this is the first
      // line to go red.
      expect(renderer.captureCharFrame()).toContain(BASE_MARKER)
    } finally {
      await renderer.dispose()
    }
  })

  test("verify: an opened panel paints its title and body into the frame", async () => {
    let panels!: PanelStackApi
    const keys = fakeKeys()
    const { renderer } = await mount(keys.adapter, (api) => (panels = api))
    try {
      panels.open(() => <text>{PANEL_BODY}</text>, { title: PANEL_TITLE, height: 6 })
      await renderer.renderOnce()
      const frame = renderer.captureCharFrame()
      expect(frame).toContain(PANEL_TITLE)
      expect(frame).toContain(PANEL_BODY)
      // The painted frame matches the stack API state: one open panel.
      expect(panels.depth).toBe(1)
    } finally {
      await renderer.dispose()
    }
  })

  test("verify: closing the panel re-renders the frame without it", async () => {
    let panels!: PanelStackApi
    const keys = fakeKeys()
    const { renderer } = await mount(keys.adapter, (api) => (panels = api))
    try {
      panels.open(() => <text>{PANEL_BODY}</text>, { title: PANEL_TITLE, height: 6 })
      await renderer.renderOnce()
      expect(renderer.captureCharFrame()).toContain(PANEL_TITLE)

      // Reactive round-trip: the Esc command goes through the key adapter,
      // the signal update must actually re-paint. In the vacuum shape
      // (no-op createEffect) the close never reaches the frame.
      keys.state.table?.escape?.()
      await renderer.renderOnce()
      const frame = renderer.captureCharFrame()
      expect(frame).not.toContain(PANEL_TITLE)
      expect(frame).not.toContain(PANEL_BODY)
      expect(frame).toContain(BASE_MARKER)
      expect(panels.depth).toBe(0)
    } finally {
      await renderer.dispose()
    }
  })
})
