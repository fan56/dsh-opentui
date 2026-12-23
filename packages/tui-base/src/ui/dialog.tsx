import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import {
  batch,
  children,
  createContext,
  createEffect,
  createSignal,
  For,
  onCleanup,
  Show,
  useContext,
  type JSX,
  type ParentProps,
} from "solid-js"
import { Keymap } from "../context/keymap"
import { useInputOwnershipOptional, type OwnerFrame } from "../context/input-ownership"
import { ThemeContextProvider, useTheme } from "../context/theme"
import { InputRenderable, MouseButton, Renderable, RGBA, TextAttributes } from "@opentui/core"
import { createStore } from "solid-js/store"
import { useToast } from "./toast"
import { useClipboard } from "../context/clipboard"
import { useConfig, useNewDesigns } from "../config"
import { copy, copyOnSelectEnabled, copyOnSelectRelease } from "../util/selection"
import { focusedBorderColor, warningColor } from "../skin/semantic"
import { dialogPaddingTop } from "./dialog-metrics"

export type DialogSize = "medium" | "large" | "xlarge"

/** Full-screen dialog backdrop mode. "opaque" paints the #837-safe black
 *  backdrop (alpha 255). "none" skips the outer fill and border so the dialog
 *  floats over the page without hiding it; z-order, modal keys and
 *  click-outside dismissal are unchanged. */
export type DialogBackdrop = "opaque" | "none"

/**
 * Skin frame tone (skin contract §1): "accent" = the focused panel (heavy
 * line + accent), "warning" = approval/ask cards (heavy line + warning).
 * Selected per stack entry via the `replace` options; an open dialog always
 * holds focus (the vendored blur/refocus law below), so its frame is always
 * heavy. Border colors switch instantly — NEVER animated (user directive).
 */
export type DialogTone = "accent" | "warning"

const DialogToneContext = createContext<DialogTone>("accent")

export const DIALOG_INSET = 3
// List rows reserve a 1-cell gutter for the ▌ bar / ● marker.
export const DIALOG_LIST_INSET = DIALOG_INSET + 1

export function dialogWidth(size: DialogSize) {
  if (size === "xlarge") return 116
  if (size === "large") return 88
  return 60
}

/** Usable content width inside a dialog card: clamp the card to the terminal
 *  (`maxWidth = terminalWidth - 2`), then subtract the two border columns and
 *  the DIALOG_INSET padding on both sides. */
export function dialogContentWidth(size: DialogSize, terminalWidth: number): number {
  const cardWidth = Math.min(dialogWidth(size), terminalWidth - 2)
  return Math.max(8, cardWidth - 2 - DIALOG_INSET * 2)
}

export function Dialog(
  props: ParentProps<{
    size?: DialogSize
    centered?: boolean
    tone?: DialogTone
    backdrop?: DialogBackdrop
    onClose: () => void
  }>,
) {
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const renderer = useRenderer()
  // Skin frame: an open dialog owns focus (init() blurred the editor when
  // the first entry pushed), so the panel paints the focused frame — heavy
  // line; warning tone recolors it for approval/ask cards. Explicit `border`
  // (setting only borderColor would implicitly open all four sides).
  const tone = () => props.tone ?? "accent"
  const frame = () =>
    tone() === "warning" ? warningColor(theme) : focusedBorderColor(theme)

  let dismiss = false
  return (
    <ThemeContextProvider context="dialog">
      <DialogToneContext.Provider value={tone()}>
        <box
          onMouseDown={() => {
            dismiss = !!renderer.getSelection()
          }}
          onMouseUp={() => {
            if (dismiss) {
              dismiss = false
              return
            }
            props.onClose?.()
          }}
          width={dimensions().width}
          height={dimensions().height}
          alignItems="center"
          justifyContent={props.centered ? "center" : undefined}
          position="absolute"
          zIndex={3100}
          paddingTop={props.centered ? 0 : dialogPaddingTop(dimensions().height)}
          left={0}
          top={0}
          // Opaque backdrop: opentui #837 (unfixed in 0.8.1) blanks wide glyphs
          // under any background fill with alpha < 255 (upstream fix #2297 is
          // merged but not released). `backdrop: "none"` skips the fill and
          // border entirely: a transparent, borderless box is not painted, so
          // the page stays visible and #837 cannot trigger.
          backgroundColor={props.backdrop === "none" ? undefined : RGBA.fromInts(0, 0, 0, 255)}
        >
          <box
            onMouseUp={(e: { stopPropagation(): void }) => {
              // A selection release must bubble up to the copy-on-select handler in
              // DialogProvider; the backdrop's dismiss flag keeps it from closing the dialog.
              if (renderer.getSelection()?.getSelectedText()) return
              dismiss = false
              e.stopPropagation()
            }}
            width={dialogWidth(props.size ?? "medium")}
            maxWidth={dimensions().width - 2}
            backgroundColor={theme.background.base}
            paddingTop={1}
            border={["top", "bottom", "left", "right"]}
            borderStyle="heavy"
            borderColor={frame()}
          >
            {props.children}
          </box>
        </box>
      </DialogToneContext.Provider>
    </ThemeContextProvider>
  )
}

/** The active panel tone (Dialog frames + header accents). */
export function useDialogTone(): DialogTone {
  return useContext(DialogToneContext)
}

export function DialogHeader(
  props: ParentProps<{
    title?: JSX.Element
    titleView?: JSX.Element
    closeLabel?: string
    onClose?: () => void
    gap?: number
    /** Muted line below the title. Shown only under the "new-designs" experiment. */
    description?: string
  }>,
) {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  // Warning-tier panels (approval/ask cards) paint their title in the
  // warning color (skin contract: 警示档边框与标题).
  const tone = useDialogTone()
  const titleColor = () => (tone === "warning" ? warningColor(theme) : theme.text.base)
  const row = () => (
    <box flexDirection="row" justifyContent="space-between" gap={props.gap}>
      {props.titleView ?? (
        <text attributes={newDesigns() ? undefined : TextAttributes.BOLD} fg={titleColor()}>
          {props.title}
        </text>
      )}
      {props.children}
      <text
        fg={theme.text.muted}
        flexShrink={0}
        onMouseUp={() => (props.onClose ?? dialog.clear)()}
      >
        {props.closeLabel ?? "esc"}
      </text>
    </box>
  )
  return (
    <Show when={newDesigns() && props.description} fallback={row()}>
      <box>
        {row()}
        <text fg={theme.text.muted} wrapMode="word">
          {props.description}
        </text>
      </box>
    </Show>
  )
}

/**
 * Standard dialog layout: header, body and an optional footer, one blank row between
 * each and one blank row at the bottom, with the shared side padding.
 */
export function DialogLayout(
  props: ParentProps<{
    id?: string
    /** Usually a `DialogHeader`. */
    header: JSX.Element
    /** Rendered as a `DialogFooter`. */
    footer?: DialogFooterProps
    /** Footer shown while the "new-designs" experiment is off. Remove when the experiment graduates. */
    legacyFooter?: JSX.Element
    /** Side padding in cells. Defaults to DIALOG_INSET. */
    inset?: number
    /** Blank rows between the body and the footer under the "new-designs" experiment. Defaults to 1. */
    footerGap?: number
  }>,
) {
  const inset = () => props.inset ?? DIALOG_INSET
  const newDesigns = useNewDesigns()
  return (
    <box id={props.id} paddingLeft={inset()} paddingRight={inset()} paddingBottom={1} gap={1}>
      {props.header}
      <box paddingBottom={newDesigns() && props.footer ? (props.footerGap ?? 1) - 1 : 0}>{props.children}</box>
      <Show when={newDesigns() || props.legacyFooter === undefined} fallback={props.legacyFooter}>
        <Show when={props.footer}>
          {(footer) => (
            <DialogFooter actions={footer().actions} inset={footer().inset}>
              {footer().children}
            </DialogFooter>
          )}
        </Show>
      </Show>
    </box>
  )
}

/** Stretches a raised band inside a `DialogLayout` across the side padding; its content re-applies `DIALOG_INSET`. */
export function DialogBleed(props: ParentProps) {
  return (
    <box marginLeft={-DIALOG_INSET} marginRight={-DIALOG_INSET}>
      {props.children}
    </box>
  )
}

export type DialogFooterAction = {
  title: string
  /** Literal key label, e.g. "enter". */
  key?: string
  /** Keymap command id whose first shortcut is shown when `key` is not set. The action hides when it has no shortcut. */
  command?: string
  onTrigger?: () => void
  disabled?: boolean
  /** Overrides the title and key color, e.g. for a "copied ✓" confirmation. */
  color?: RGBA
}

/**
 * Alignment separates scope: `secondary` holds dialog-level actions on the left, `primary` holds actions
 * on the selected item (or the dialog's main action) on the right.
 */
export type DialogFooterActions = {
  secondary?: DialogFooterAction[]
  primary?: DialogFooterAction[]
}

export type DialogFooterProps = ParentProps<{
  actions?: DialogFooterActions
  /** Side padding in cells, e.g. DIALOG_INSET or DIALOG_LIST_INSET. Omit when the parent already pads. */
  inset?: number
}>

export function DialogFooter(props: DialogFooterProps) {
  const dimensions = useTerminalDimensions()
  const shortcuts = Keymap.useShortcuts()
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  const narrow = () => dimensions().width < 60
  const resolve = (actions: DialogFooterAction[] = []) =>
    actions.flatMap((action) => {
      if (action.key !== undefined || action.command === undefined) return [action]
      const key = shortcuts.get(action.command)
      return key ? [{ ...action, key }] : []
    })
  const secondary = () => resolve(props.actions?.secondary)
  const primary = () => resolve(props.actions?.primary)
  const content = children(() => props.children)
  // The raised band bleeds across the parent's DIALOG_INSET padding and the layout's bottom row,
  // so it spans the dialog edge to edge and sits flush with its bottom.
  const band = () => newDesigns() && (secondary().length > 0 || primary().length > 0 || content.toArray().length > 0)
  // Hoverable actions carry one cell of padding on each side; the band gives that cell back so labels keep their column.
  const bandInset = () => DIALOG_INSET + (props.inset ?? 0) - 1
  return (
    <box
      marginLeft={band() ? -DIALOG_INSET : undefined}
      marginRight={band() ? -DIALOG_INSET : undefined}
      marginBottom={band() ? -1 : undefined}
      paddingLeft={band() ? bandInset() : props.inset}
      paddingRight={band() ? bandInset() : props.inset}
      paddingTop={band() ? 1 : undefined}
      paddingBottom={band() ? 1 : undefined}
      backgroundColor={band() ? theme.background.raised.high : undefined}
      flexDirection="row"
      justifyContent="space-between"
      gap={newDesigns() ? 2 : undefined}
      flexShrink={0}
    >
      <box
        flexDirection={narrow() ? "column" : "row"}
        gap={narrow() || newDesigns() ? 0 : 2}
        columnGap={newDesigns() && !narrow() ? 1 : undefined}
        // Under new designs the primary group keeps its width and the secondary group wraps instead of overlapping.
        flexWrap={newDesigns() ? "wrap" : undefined}
        flexShrink={newDesigns() ? 1 : undefined}
        minWidth={newDesigns() ? 0 : undefined}
      >
        {content()}
        <For each={secondary()}>{(action) => <DialogFooterItem action={action} variant="secondary" />}</For>
      </box>
      <box flexDirection="row" gap={newDesigns() ? 1 : 2} flexShrink={newDesigns() ? 0 : undefined}>
        <For each={primary()}>{(action) => <DialogFooterItem action={action} variant="primary" />}</For>
      </box>
    </box>
  )
}

function DialogFooterItem(props: { action: DialogFooterAction; variant: "primary" | "secondary" }) {
  const theme = useTheme().surface("dialog")
  const newDesigns = useNewDesigns()
  const [hovered, setHovered] = createSignal(false)
  const trigger = () => {
    if (props.action.disabled) return
    props.action.onTrigger?.()
  }
  const label = (key: RGBA) => (
    <>
      <span
        style={{
          fg: props.action.disabled ? theme.text.action.primary.disabled : (props.action.color ?? theme.text.base),
        }}
      >
        {props.action.title}
      </span>
      <Show when={props.action.key}>
        <span style={{ fg: props.action.disabled ? theme.text.action.primary.disabled : (props.action.color ?? key) }}>
          {" " + props.action.key}
        </span>
      </Show>
    </>
  )
  return (
    <Show when={newDesigns()} fallback={<text onMouseUp={trigger}>{label(theme.text.muted)}</text>}>
      <box
        paddingLeft={1}
        paddingRight={1}
        flexShrink={0}
        backgroundColor={
          hovered() && !props.action.disabled ? theme.background.action[props.variant].hovered : undefined
        }
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        onMouseUp={trigger}
      >
        <text>{label(theme.text.muted)}</text>
      </box>
    </Show>
  )
}

function init() {
  const [store, setStore] = createStore({
    stack: [] as {
      element: () => JSX.Element
      onClose?: () => void
      key?: unknown
      tone?: DialogTone
      backdrop?: DialogBackdrop
      /** ADR-0008 ownership claim, pushed in the same call that adds the entry. */
      frame?: OwnerFrame
    }[],
    size: "medium" as DialogSize,
    centered: false,
  })

  const renderer = useRenderer()
  const keymap = Keymap.use()
  // Optional: the vendored app tree and FT harnesses mount DialogProvider
  // without an ownership provider; the layer then keeps its pre-ADR gate.
  const ownership = useInputOwnershipOptional()

  createEffect(() => {
    if (store.stack.length === 0) return
    const popMode = keymap.mode.push("modal")
    onCleanup(popMode)
  })

  let focus: Renderable | null
  function refocus() {
    setTimeout(() => {
      if (store.stack.length > 0) return
      if (!focus) return
      if (focus.isDestroyed) return
      function find(item: Renderable) {
        for (const child of item.getChildren()) {
          if (child === focus) return true
          if (find(child)) return true
        }
        return false
      }
      const found = find(renderer.root)
      if (!found) return
      focus.focus()
    }, 1)
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    // ADR-R4 FocusRouter: the dialog lane is the `modal` capture tier. The
    // claim frame is re-read from the stack so a dialog above a panel wins by
    // token identity, not by registration order.
    capture: "modal",
    captureFrame: () => store.stack.at(-1)?.frame,
    // ADR-0008: the dialog lane is only enabled while the top ownership frame
    // is the top dialog entry — a panel/dock frame above it wins, even though
    // both layers sit at priority 0.
    enabled:
      store.stack.length > 0 && (ownership === undefined || ownership.owns(store.stack.at(-1)?.frame)),
    commands: [
      {
        bind: "escape",
        title: "Close dialog",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          const current = store.stack.at(-1)
          current?.onClose?.()
          ownership?.pop(current?.frame)
          setStore("stack", store.stack.slice(0, -1))
          refocus()
        },
      },
      {
        bind: "ctrl+c",
        title: "Close dialog",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          const editor = renderer.currentFocusedEditor
          if (editor?.plainText) {
            if (editor instanceof InputRenderable) editor.value = ""
            else editor.setText("")
            return
          }
          const current = store.stack.at(-1)
          current?.onClose?.()
          ownership?.pop(current?.frame)
          setStore("stack", store.stack.slice(0, -1))
          refocus()
        },
      },
    ],
  }))

  return {
    clear() {
      for (const item of store.stack) {
        if (item.onClose) item.onClose()
        ownership?.pop(item.frame)
      }
      batch(() => {
        setStore("size", "medium")
        setStore("centered", false)
        setStore("stack", [])
      })
      refocus()
    },
    replace(
      input: () => JSX.Element,
      onClose?: () => void,
      options?: { key?: unknown; size?: DialogSize; tone?: DialogTone; backdrop?: DialogBackdrop },
    ) {
      if (store.stack.length === 0) {
        focus = renderer.currentFocusedRenderable
        focus?.blur()
      }
      for (const item of store.stack) {
        if (item.onClose) item.onClose()
        // `replace` discards the whole stack, so its ownership frames go too
        // before the single replacement entry pushes its own.
        ownership?.pop(item.frame)
      }
      batch(() => {
        setStore("size", options?.size ?? "medium")
        setStore("centered", false)
        setStore("stack", [
          {
            element: input,
            onClose,
            key: options?.key,
            tone: options?.tone,
            backdrop: options?.backdrop,
            frame: ownership?.push("dialog"),
          },
        ])
      })
    },
    get stack() {
      return store.stack
    },
    get size() {
      return store.size
    },
    get centered() {
      return store.centered
    },
    get key() {
      return store.stack.at(-1)?.key
    },
    /** Skin frame tone of the top stack entry (approval/ask = warning). */
    get tone(): DialogTone {
      return store.stack.at(-1)?.tone ?? "accent"
    },
    /** Backdrop mode of the top stack entry; defaults to the #837-safe opaque fill. */
    get backdrop(): DialogBackdrop {
      return store.stack.at(-1)?.backdrop ?? "opaque"
    },
    setSize(size: "medium" | "large" | "xlarge") {
      setStore("size", size)
    },
    setCentered(centered: boolean) {
      setStore("centered", centered)
    },
  }
}

export type DialogContext = ReturnType<typeof init>

const ctx = createContext<DialogContext>()

export function DialogProvider(props: ParentProps) {
  const value = init()
  const renderer = useRenderer()
  const toast = useToast()
  const clipboard = useClipboard()
  const config = useConfig()
  const copyOnSelect = () => copyOnSelectEnabled(config.data.terminal)

  return (
    <ctx.Provider value={value}>
      {props.children}
      <box
        position="absolute"
        zIndex={3100}
        onMouseDown={(evt: { button: number; preventDefault(): void; stopPropagation(): void }) => {
          if (copyOnSelect()) return
          if (evt.button !== MouseButton.RIGHT) return

          if (!copy(renderer, toast, clipboard)) return
          evt.preventDefault()
          evt.stopPropagation()
        }}
        onMouseUp={
          copyOnSelect() ? (event) => copyOnSelectRelease(event, renderer, toast, clipboard) : undefined
        }
      >
        <Show when={value.stack.length}>
          <Dialog
            onClose={() => value.clear()}
            size={value.size}
            centered={value.centered}
            tone={value.tone}
            backdrop={value.backdrop}
          >
            {/* Render each entry once: inserting the element function directly would re-run it, remounting
                the dialog with fresh state, whenever a signal it reads at its root (e.g. a top-level <Show>) changes. */}
            <Show when={value.stack.at(-1)} keyed>
              {(item) => item.element()}
            </Show>
          </Dialog>
        </Show>
      </box>
    </ctx.Provider>
  )
}

export function useDialog() {
  const value = useContext(ctx)
  if (!value) {
    throw new Error("useDialog must be used within a DialogProvider")
  }
  return value
}
