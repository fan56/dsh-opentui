/**
 * register-opentui.ts — idempotent registration of OpenTUI 0.8.1 native
 * renderables not yet in `@opentui/solid`'s default intrinsic catalogue.
 *
 * Built-in intrinsics (`box`, `text`, `span`, `input`, `textarea`, `select`,
 * `tab_select`, `scrollbox`, `code`, `markdown`, `ascii_font`, `image`, `video`)
 * require no registration; this module adds `diff`, `text_table`, and
 * `line_number` with full JSX typing.
 */
import { DiffRenderable, LineNumberRenderable, TextTableRenderable } from "@opentui/core"
import { extend } from "@opentui/solid"

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    diff: typeof DiffRenderable
    text_table: typeof TextTableRenderable
    line_number: typeof LineNumberRenderable
  }
}

let registered = false

export function registerOpenTuiPrimitives(): void {
  if (registered) return
  registered = true
  extend({
    diff: DiffRenderable,
    text_table: TextTableRenderable,
    line_number: LineNumberRenderable,
  })
}

registerOpenTuiPrimitives()
