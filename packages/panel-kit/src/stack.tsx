/**
 * stack.tsx — PanelStack: layer host, handle API, focus save/restore.
 *
 * Contract: contracts.ts §3.3 (StackLayer / PanelStackApi / PanelStackProps).
 * Semantics: spec §4.2 (one-shot exit, second-Esc fast close), §6.1-§6.4
 * (z-order, per-layer scrim, inner-first Esc, focus trap/restore).
 *
 * Each layer renders `<Panel depth={index} active={isTop} onReady={...} />`:
 *   - `depth` feeds the scrim formula and `zIndex = 3000 + depth`;
 *   - `active` makes only the top layer register the modal table, so Esc is
 *     inner-first (a popup/confirm handler consumes it before the panel close);
 *   - `onReady` publishes the shell handle used by PanelHandle.close/closeNow.
 *
 * No timers: focus restore is a microtask (spec §9.5 forbids setTimeout in this
 * package). T17-INT2.
 */
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import type { Renderable } from "@opentui/core"
import {
  For,
  batch,
  createContext,
  createSignal,
  onCleanup,
  useContext,
  type JSX,
} from "solid-js"
import type {
  ConfirmOptions,
  PanelHandle,
  PanelOptions,
  PanelShellHandle,
  PanelStackApi,
  PanelStackProps,
} from "./contracts"
import { ConfirmDialog } from "./controls/confirm"
import {
  Panel,
  resolvePanelHeightLimit,
  resolvePanelMetrics,
  resolvePanelWidth,
} from "./panel"
import { graphemes, measure, takeCells } from "./text"
import { resolveScrimAlpha, usePanelKit, usePanelTheme } from "./theme"

interface StackEntry {
  readonly id: string
  readonly options: PanelOptions
  readonly render: () => JSX.Element
  readonly focusBefore: Renderable | null
  /** ADR-0008 ownership claim, mirrored by this entry's lifetime. */
  readonly frame?: unknown
  handle?: PanelShellHandle
  pendingClose: boolean
}

const PanelStackContext = createContext<PanelStackApi | undefined>(undefined)

export function usePanels(): PanelStackApi {
  const api = useContext(PanelStackContext)
  if (!api) throw new Error("panel-kit: usePanels() requires <PanelStack>")
  return api
}

/** True when `node` is still mounted under the renderer root. */
function inTree(root: Renderable, node: Renderable): boolean {
  if (root === node) return true
  for (const child of root.getChildren()) {
    if (inTree(child, node)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Confirm frame sizing (A-2 / B-1)
// ---------------------------------------------------------------------------

/** Default frame height of a confirm layer (the pre-growth appearance). */
export const CONFIRM_MIN_HEIGHT = 12
/**
 * Rows outside the confirm message: Frame border (2) + paddingTop (1) +
 * title row (1) + paddingBottom (1) + button marginTop (1) + four-sided
 * button frame (3) + hint row (1) = 10. The message gets the rest.
 */
export const CONFIRM_FRAME_OVERHEAD = 10
/** Frame size of a confirm layer (size: "medium"; stack.tsx). */
const CONFIRM_PANEL_SIZE = "medium" as const

/** Display width available to the confirm message at this terminal size. */
export function confirmMessageWidth(terminalWidth: number, terminalHeight: number): number {
  const frameWidth = resolvePanelWidth(CONFIRM_PANEL_SIZE, undefined, terminalWidth)
  const innerWidth = Math.max(1, frameWidth - 2)
  const heightLimit = resolvePanelHeightLimit(undefined, terminalHeight)
  const inset = resolvePanelMetrics(innerWidth, Math.max(0, heightLimit - 2)).compact ? 1 : 3
  return Math.max(1, innerWidth - inset * 2)
}

/** Break-after punctuation matching OpenTUI's word wrap break opportunities. */
const CONFIRM_WORD_BREAKS = new Set(["-", "/", ".", ",", ":"])

interface ConfirmWrapToken {
  text: string
  width: number
}

function confirmWrapTokens(paragraph: string): ConfirmWrapToken[] {
  const tokens: ConfirmWrapToken[] = []
  let buf = ""
  const flush = () => {
    if (buf === "") return
    tokens.push({ text: buf, width: measure(buf) })
    buf = ""
  }
  for (const glyph of graphemes(paragraph)) {
    if (/\s/.test(glyph)) {
      flush()
      tokens.push({ text: glyph, width: Math.max(1, measure(glyph)) })
      continue
    }
    const glyphWidth = measure(glyph)
    if (glyphWidth >= 2) {
      // Wide (CJK/emoji) glyphs are individual break points.
      flush()
      tokens.push({ text: glyph, width: glyphWidth })
      continue
    }
    buf += glyph
    if (CONFIRM_WORD_BREAKS.has(glyph)) flush()
  }
  flush()
  return tokens
}

function confirmWrapHard(token: ConfirmWrapToken, limit: number, lines: string[]): { text: string; width: number } {
  let chunk = ""
  let chunkWidth = 0
  for (const glyph of graphemes(token.text)) {
    const glyphWidth = Math.max(1, measure(glyph))
    if (chunk !== "" && chunkWidth + glyphWidth > limit) {
      lines.push(chunk)
      chunk = glyph
      chunkWidth = glyphWidth
    } else {
      chunk += glyph
      chunkWidth += glyphWidth
    }
  }
  return { text: chunk, width: chunkWidth }
}

/**
 * Conservative greedy word wrap mirroring `<text wrapMode="word">` for
 * frame-height sizing. Rule set (kept in sync with `wrappedLineCount` in
 * packages/tui-base/src/routes/session/command-families/prune.ts — panel-kit
 * cannot import tui-base, so the pure function is duplicated verbatim):
 *  - explicit `\n` paragraphs each cost at least one row;
 *  - every wide (CJK/emoji) grapheme is its own break point (mixed CJK+ASCII
 *    without spaces wraps instead of being hard-split as one word);
 *  - `- / . , :` are break-after points;
 *  - whitespace runs keep their measured width, including leading and
 *    consecutive spaces (never collapsed);
 *  - a single token wider than the row is hard-split by display cells.
 * Prefer over-counting a row to silently clipping text.
 */
export function wrapConfirmMessage(message: string, width: number): string[] {
  const limit = Math.max(1, Math.floor(width))
  const lines: string[] = []
  for (const paragraph of message.split("\n")) {
    if (paragraph === "") {
      lines.push("")
      continue
    }
    const tokens = confirmWrapTokens(paragraph)
    if (tokens.length === 0) {
      lines.push("")
      continue
    }
    let current = ""
    let currentWidth = 0
    for (const token of tokens) {
      if (current === "" && currentWidth === 0) {
        if (token.width <= limit) {
          current = token.text
          currentWidth = token.width
        } else {
          const placed = confirmWrapHard(token, limit, lines)
          current = placed.text
          currentWidth = placed.width
        }
        continue
      }
      if (currentWidth + token.width <= limit) {
        current += token.text
        currentWidth += token.width
        continue
      }
      lines.push(current)
      current = ""
      currentWidth = 0
      if (token.width <= limit) {
        current = token.text
        currentWidth = token.width
      } else {
        const placed = confirmWrapHard(token, limit, lines)
        current = placed.text
        currentWidth = placed.width
      }
    }
    lines.push(current)
  }
  return lines
}

/**
 * Fit a confirm layer to its message: short messages keep the historical
 * 12-row frame; longer ones grow by the wrapped line count up to the terminal
 * height limit. When even the capped frame cannot hold every line, the message
 * is shown as the first lines with an ellipsis on the last line, so the
 * button row and hint stay on screen (omission, not scrolling, because the
 * confirm's keyboard model reserves the arrows/enter/space/escape and a
 * scroll container would need its own focus).
 */
export function fitConfirmFrame(
  options: Pick<ConfirmOptions, "message">,
  terminalWidth: number,
  terminalHeight: number,
): { height: number; message: string | JSX.Element } {
  const maxHeight = resolvePanelHeightLimit(undefined, terminalHeight)
  if (typeof options.message !== "string") {
    return { height: Math.min(CONFIRM_MIN_HEIGHT, maxHeight), message: options.message }
  }
  const width = confirmMessageWidth(terminalWidth, terminalHeight)
  const lines = wrapConfirmMessage(options.message, width)
  const maxLines = Math.max(1, maxHeight - CONFIRM_FRAME_OVERHEAD)
  const overflow = lines.length > maxLines
  const shown = overflow ? lines.slice(0, maxLines) : lines
  if (overflow) {
    const last = shown[shown.length - 1] ?? ""
    shown[shown.length - 1] = `${takeCells(last, Math.max(0, width - 1))}…`
  }
  const message = overflow ? shown.join("\n") : options.message
  const desired = (overflow ? maxLines : lines.length) + CONFIRM_FRAME_OVERHEAD
  const floor = Math.min(CONFIRM_MIN_HEIGHT, maxHeight)
  return { height: Math.max(floor, Math.min(desired, maxHeight)), message }
}

export function PanelStack(props: PanelStackProps): JSX.Element {
  const renderer = useRenderer()
  const dimensions = useTerminalDimensions()
  const panelTheme = usePanelTheme()
  // ADR-0008: one ownership frame per layer, pushed/popped in lockstep with
  // this stack. Absent when the host passes no bridge (standalone mounts).
  const ownership = usePanelKit()?.ownership
  const [layers, setLayers] = createSignal<StackEntry[]>([])
  const handles = new Map<string, PanelHandle>()
  let counter = 0
  let baseFocus: Renderable | null = null
  onCleanup(() => {
    for (const entry of layers()) ownership?.pop(entry.frame)
    ownership?.setTopFrame(undefined)
  })

  const maxDepth = () => props.maxDepth ?? 4

  /** Scrim alpha a layer asked for (0 when it paints none). */
  const layerScrimAlpha = (index: number): number => {
    const entry = layers()[index]
    if (!entry || entry.options.scrim === false) return 0
    return (
      entry.options.scrimAlpha ??
      resolveScrimAlpha(panelTheme().background.scrim.toInts()[3], index)
    )
  }

  /**
   * Covered-layer dim baseline (opentui #837 workaround decouples dim from the
   * painted page scrim). Pre-#837 the theme scrim alpha was 150, so
   * resolveScrimAlpha(150, 0..3) yielded 150/174/198/210 per layer; covered
   * layers keep those coefficients even though the painted scrim is now opaque.
   */
  const DIM_BASE_SCRIM_ALPHA = 150

  /** Scrim alpha a layer contributed to covered-layer dimming (pre-#837 basis). */
  const layerDimAlpha = (index: number): number => {
    const entry = layers()[index]
    if (!entry || entry.options.scrim === false) return 0
    return (
      entry.options.scrimAlpha ??
      resolveScrimAlpha(DIM_BASE_SCRIM_ALPHA, index)
    )
  }

  /**
   * A scrim is a full-screen alpha fill. The engine composites it cell by cell
   * and drops the trailing half of a double-width glyph (opentui 0.8.1), so a
   * scrim above a panel blanks that panel's CJK. The stack therefore dims the
   * covered layers through their theme projection (`dim`) and paints a scrim
   * only on the deepest layer, where it dims the page behind (which has no kit
   * canvas of its own to recolor).
   *
   * `dimFor` is the brightness left after the dim coefficients of the layers
   * above `index`: each contributes a black overlay at alpha a, leaving
   * (1 - a/255) of the color.
   */
  const dimFor = (index: number): number => {
    let left = 1
    for (let above = index + 1; above < layers().length; above += 1) {
      left *= 1 - layerDimAlpha(above) / 255
    }
    return left
  }

  /**
   * The page scrim keeps the depth it had before layer scrims were dropped:
   * every level's scrim used to stack on the page, so the deepest layer gets
   * their composite alpha. Explicit consumer alphas are left untouched.
   */
  const pageScrimAlpha = (index: number): number | undefined => {
    if (index !== 0 || layers().length < 2) return undefined
    if (layers()[0]?.options.scrimAlpha !== undefined) return undefined
    let left = 1
    for (let at = 0; at < layers().length; at += 1) {
      left *= 1 - layerScrimAlpha(at) / 255
    }
    return Math.round((1 - left) * 255)
  }

  const restore = (target: Renderable | null) => {
    queueMicrotask(() => {
      if (layers().length > 0) return
      if (!target || target.isDestroyed) return
      if (!inTree(renderer.root, target)) return
      target.focus()
    })
  }

  const restoreUnder = (closing: StackEntry) => {
    queueMicrotask(() => {
      if (layers().length === 0) return
      const target = closing.focusBefore
      if (!target || target.isDestroyed) return
      if (!inTree(renderer.root, target)) return
      target.focus()
    })
  }

  const removeEntry = (id: string) => {
    const closing = layers().find((entry) => entry.id === id)
    if (!closing) return
    const next = layers().filter((entry) => entry.id !== id)
    handles.delete(id)
    setLayers(next)
    // Popped in the same call that removes the entry (ADR-0008); the token
    // may already be gone on a double close, and pop is idempotent.
    ownership?.pop(closing.frame)
    ownership?.setTopFrame(next.at(-1)?.frame)
    if (next.length === 0) restore(baseFocus)
    else restoreUnder(closing)
  }

  const makeHandle = (entry: StackEntry): PanelHandle => ({
    id: entry.id,
    get depth() {
      return Math.max(0, layers().findIndex((item) => item.id === entry.id))
    },
    get frame() {
      return entry.frame
    },
    // ADR-0008: the consumer-layer gate. The host bridge owns the real
    // predicate (dialogs and deeper surfaces push above this frame); without
    // a bridge, stack-top identity keeps the pre-ADR behavior.
    ownsInput: () =>
      ownership !== undefined
        ? ownership.owns(entry.frame)
        : layers().at(-1)?.id === entry.id,
    close() {
      if (entry.handle) entry.handle.close()
      else entry.pendingClose = true
    },
    closeNow() {
      if (entry.handle) entry.handle.closeNow()
      else {
        entry.options.onClose?.()
        removeEntry(entry.id)
      }
    },
  })

  const api: PanelStackApi = {
    open(render, options) {
      const id = options.id ?? `panel-${++counter}`
      if (layers().some((entry) => entry.id === id)) {
        throw new Error(`panel-kit: duplicate panel id "${id}"`)
      }
      if (layers().length >= maxDepth()) {
        if (typeof process === "undefined" || process.env.NODE_ENV !== "production") {
          throw new Error(`panel-kit: maxDepth ${maxDepth()} exceeded`)
        }
        // Production: silent no-op handle (spec §3.3).
        return {
          id,
          depth: 0,
          frame: undefined,
          ownsInput: () => false,
          close: () => {},
          closeNow: () => {},
        }
      }

      const focused = renderer.currentFocusedRenderable
      if (layers().length === 0) baseFocus = focused
      focused?.blur()

      // ADR-0008: the frame is pushed before the layer exists, so the kit's
      // modal layer sees ownership on its first read (deepest = owner).
      const frame = ownership?.push("panel")
      const entry: StackEntry = {
        id,
        options: { ...options, id },
        render,
        focusBefore: focused,
        frame,
        pendingClose: false,
      }
      setLayers((current) => [...current, entry])
      ownership?.setTopFrame(frame)
      const handle = makeHandle(entry)
      handles.set(id, handle)
      return handle
    },

    close(handle) {
      const target = handle ?? (layers().length > 0 ? handles.get(layers().at(-1)!.id) : undefined)
      target?.close()
    },

    closeAll() {
      const entries = layers()
      batch(() => {
        for (const entry of entries) {
          if (entry.handle) entry.handle.closeNow()
          else entry.options.onClose?.()
        }
        handles.clear()
        setLayers([])
      })
      for (const entry of entries) ownership?.pop(entry.frame)
      ownership?.setTopFrame(undefined)
      restore(baseFocus)
    },

    confirm(options: ConfirmOptions) {
      return new Promise<boolean>((resolve) => {
        let settled = false
        let handle: PanelHandle | undefined
        const finish = (value: boolean) => {
          if (settled) return
          settled = true
          resolve(value)
          handle?.close()
        }
        const dims = dimensions()
        const fitted = fitConfirmFrame(options, dims.width, dims.height)
        handle = api.open(
          () => (
            <ConfirmDialog
              {...options}
              message={fitted.message}
              onConfirm={() => finish(true)}
              onCancel={() => finish(false)}
            />
          ),
          {
            title: options.title,
            tone: options.tone ?? "warning",
            size: CONFIRM_PANEL_SIZE,
            // Short messages keep the historical 12-row frame; longer ones
            // grow with the wrapped line count (capped by the terminal height
            // inside fitConfirmFrame so the button row never leaves the screen).
            height: fitted.height,
            onClose: () => {
              if (settled) return
              settled = true
              resolve(false)
            },
          },
        )
      })
    },

    get depth() {
      return layers().length
    },

    get top() {
      if (layers().length === 0) return undefined
      return handles.get(layers().at(-1)!.id)
    },
  }

  return (
    <PanelStackContext.Provider value={api}>
      {props.children}
      <For each={layers()}>
        {(entry, index) => (
          <Panel
            {...entry.options}
            id={entry.id}
            depth={index()}
            active={index() === layers().length - 1}
            // Only the deepest layer keeps a scrim (it dims the page behind).
            scrim={index() === 0 ? entry.options.scrim : false}
            scrimAlpha={index() === 0 ? pageScrimAlpha(index()) : entry.options.scrimAlpha}
            dim={dimFor(index())}
            onClose={() => {
              entry.options.onClose?.()
              removeEntry(entry.id)
            }}
            onReady={(handle) => {
              entry.handle = handle
              if (entry.pendingClose) {
                entry.pendingClose = false
                handle.close()
              }
            }}
          >
            {entry.render()}
          </Panel>
        )}
      </For>
    </PanelStackContext.Provider>
  )
}
