/**
 * testing.ts — reusable rendering helper for panel-kit and external Tier-B
 * plugin tests (`@aiwayds/dsh-opentui-kit/testing`).
 */
import { testRender } from "@opentui/solid"
import type { TestRendererSetup } from "@opentui/core/testing"
import type { Accessor, JSX } from "solid-js"
import { AnimationClockProvider } from "./animation-clock"
import type { PanelTheme } from "./contracts"
import { FALLBACK_THEME } from "./fallback"
import { PanelKitProvider } from "./kit"
import { STATIC_MOTION } from "./theme"

export interface RenderKitTestOptions {
  width?: number
  height?: number
  theme?: PanelTheme
  fps?: Accessor<number | undefined>
}

export interface KitTestHarness {
  setup: TestRendererSetup
  renderFrame(): Promise<string>
  cleanup(): void
}

export async function renderKitTest(
  node: () => JSX.Element,
  options: RenderKitTestOptions = {},
): Promise<KitTestHarness> {
  const theme = () => options.theme ?? FALLBACK_THEME
  const fps = options.fps ?? (() => 12.5)
  const setup = await testRender(
    () => (
      <PanelKitProvider theme={theme} motion={STATIC_MOTION}>
        <AnimationClockProvider fps={fps}>{node()}</AnimationClockProvider>
      </PanelKitProvider>
    ),
    {
      width: options.width ?? 100,
      height: options.height ?? 30,
    },
  )
  await setup.renderOnce()
  return {
    setup,
    async renderFrame() {
      await setup.renderOnce()
      return setup.captureCharFrame()
    },
    cleanup() {
      setup.renderer.destroy()
    },
  }
}
