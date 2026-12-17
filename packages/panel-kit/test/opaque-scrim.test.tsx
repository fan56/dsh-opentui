/**
 * opaque-scrim.test.tsx — regression: the page scrim is always painted opaque
 * (opentui #837 workaround).
 *
 * Engine defect (opentui 0.8.1, native scene): a background fill with
 * alpha < 255 rewrites the cells it covers and drops the trailing half of a
 * double-width glyph, so CJK/emoji under the page scrim disappear. Until the
 * upstream fix (#2297, merged 2026-12-16, unreleased) lands in a published
 * release, resolveScrimColor clamps the scrim alpha to 255 regardless of the
 * theme, the stack depth or an explicit scrimAlpha.
 */
import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { RGBA } from "@opentui/core"
import type { PanelStackApi, PanelTheme } from "../src/contracts"
import { FALLBACK_THEME } from "../src/fallback"
import { PanelKitProvider } from "../src/kit"
import { PanelStack, usePanels } from "../src/stack"
import { STATIC_MOTION, resolveScrimColor } from "../src/theme"

interface NodeLike {
  zIndex: number
  width: number
  height: number
  backgroundColor?: RGBA
  getChildren(): readonly NodeLike[]
}

function walk(node: NodeLike, out: NodeLike[] = []): NodeLike[] {
  out.push(node)
  for (const child of node.getChildren()) walk(child, out)
  return out
}

function findScrim(root: NodeLike, width: number, height: number): RGBA | undefined {
  const node = walk(root).find(
    (item) =>
      item.zIndex === 3000 &&
      item.width === width &&
      item.height === height &&
      item.backgroundColor !== undefined,
  )
  return node?.backgroundColor
}

/** A theme whose scrim RGB is non-black and whose alpha is translucent. */
const translucentTheme: PanelTheme = {
  ...FALLBACK_THEME,
  background: {
    ...FALLBACK_THEME.background,
    scrim: RGBA.fromInts(10, 20, 30, 150),
  },
}

function Harness(props: { setup: (api: PanelStackApi) => void }) {
  props.setup(usePanels())
  return <text> </text>
}

async function mountStack(theme: PanelTheme = FALLBACK_THEME) {
  let panels!: PanelStackApi
  const renderer = await testRender(
    () => (
      <PanelKitProvider theme={theme} motion={STATIC_MOTION}>
        <PanelStack>
          <Harness setup={(api) => (panels = api)} />
        </PanelStack>
      </PanelKitProvider>
    ),
    { width: 80, height: 24 },
  )
  return { renderer, panels: () => panels }
}

describe("opaque page scrim (opentui #837)", () => {
  test("resolveScrimColor clamps alpha to 255 and keeps the theme RGB", () => {
    expect(resolveScrimColor(translucentTheme).toInts()).toEqual([10, 20, 30, 255])
    expect(resolveScrimColor(translucentTheme, 150).toInts()).toEqual([10, 20, 30, 255])
    expect(resolveScrimColor(translucentTheme, 254).toInts()).toEqual([10, 20, 30, 255])
    expect(resolveScrimColor(FALLBACK_THEME, 222).toInts()).toEqual([0, 0, 0, 255])
  })

  test("page scrim alpha is 255 at stack depths 1, 2, 3 and 4", async () => {
    // Run the loop on a translucent theme so the clamp (not the default theme's
    // literal 255) is what keeps the scrim opaque at every depth.
    for (const depth of [1, 2, 3, 4]) {
      const { renderer, panels } = await mountStack(translucentTheme)
      try {
        for (let layer = 0; layer < depth; layer += 1) {
          panels().open(() => <text>{`layer ${layer}`}</text>, {
            title: `Layer ${layer}`,
            height: 5,
          })
        }
        await renderer.renderOnce()
        const scrim = findScrim(renderer.renderer.root as unknown as NodeLike, 80, 24)
        expect(scrim).toBeDefined()
        expect(scrim!.toInts()).toEqual([10, 20, 30, 255])
      } finally {
        await renderer.dispose()
      }
    }
  })

  test("translucent theme scrim or explicit scrimAlpha still paints opaque", async () => {
    const { renderer, panels } = await mountStack(translucentTheme)
    try {
      panels().open(() => <text>body</text>, { title: "Theme", height: 5, scrimAlpha: 120 })
      await renderer.renderOnce()
      const scrim = findScrim(renderer.renderer.root as unknown as NodeLike, 80, 24)
      expect(scrim).toBeDefined()
      // RGB comes from the theme; alpha is clamped to 255 despite both the
      // translucent theme value (150) and the explicit override (120).
      expect(scrim!.toInts()).toEqual([10, 20, 30, 255])
    } finally {
      await renderer.dispose()
    }
  })
})
