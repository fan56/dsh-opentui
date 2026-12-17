import { TextareaRenderable } from "@opentui/core"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { DialogFooter, DialogHeader, DialogLayout, useDialog, type DialogSize } from "./dialog"
import { For, Show, createEffect, createSignal, onMount, type JSX } from "solid-js"
import { Spinner } from "../component/spinner"
import { useCursorStyle } from "../config"
import { useRenderer } from "@opentui/solid"
import { warningColor } from "../skin/semantic"

export type DialogPromptAction = {
  title: string
  /** Keymap command id, bound while the prompt input is focused and shown in the footer. */
  command: string
  /** Keymap command title, e.g. for help listings. Defaults to `title`. */
  commandTitle?: string
  onTrigger: (prompt: { setValue: (value: string) => void }) => void
}

/** One candidate row of a confirmation preview (pure data; no JSX at callers). */
export type DialogPromptDetailsItem = {
  /** Stable identifier, never truncated above the row width budget. */
  id: string
  /** Short meta columns (age / size), already width-budgeted by the caller. */
  meta: string
  /** Optional display title, already width-truncated by the caller. */
  title?: string
  /** Render id on its own line and meta below (narrow dialog: id wins the row). */
  stacked?: boolean
  /** Id does not fit one dialog row (dialog inner width < id width): wrap it whole. */
  wrapId?: boolean
}

/**
 * Pure-data description block rendered above the prompt input so destructive
 * confirmations stay self-contained under the opaque backdrop. `items` are
 * pre-sorted/pre-truncated by the command's pure builder; no scrolling and no
 * keyboard focus (the textarea keeps the keyboard).
 */
export type DialogPromptDetails = {
  summary?: string
  warning?: string
  items: readonly DialogPromptDetailsItem[]
  overflow?: string
  note?: string
}

export type DialogPromptProps = {
  title: string
  size?: DialogSize
  /** Muted line below the title, under the "new-designs" experiment. */
  subtitle?: string
  description?: () => JSX.Element
  /** Structured confirmation preview rendered in the description area. */
  details?: DialogPromptDetails
  placeholder?: string
  mask?: boolean
  value?: string
  busy?: boolean
  busyText?: string
  actions?: DialogPromptAction[]
  onConfirm?: (value: string) => void
  onCancel?: () => void
}

function DialogPromptDetailsView(props: { details: DialogPromptDetails }) {
  const theme = useTheme().surface("dialog")
  return (
    <box flexDirection="column">
      <Show when={props.details.warning}>
        <text fg={theme.text.feedback.error.base} wrapMode="word">
          {props.details.warning}
        </text>
      </Show>
      <Show when={props.details.summary}>
        <text fg={theme.text.base} wrapMode="word">
          {props.details.summary}
        </text>
      </Show>
      <For each={props.details.items}>
        {(item) => (
          <Show
            when={item.stacked || item.wrapId}
            fallback={
              <text wrapMode="none">
                <span style={{ fg: theme.text.base }}>{item.id}</span>
                <span style={{ fg: theme.text.muted }}>
                  {"  " + item.meta + (item.title ? "  " + item.title : "")}
                </span>
              </text>
            }
          >
            <box flexDirection="column">
              <text wrapMode={item.wrapId ? "char" : "none"}>
                <span style={{ fg: theme.text.base }}>{item.id}</span>
              </text>
              <text wrapMode="none">
                <span style={{ fg: theme.text.muted }}>{item.meta}</span>
              </text>
            </box>
          </Show>
        )}
      </For>
      <Show when={props.details.overflow}>
        <text fg={theme.text.muted} wrapMode="word">
          {props.details.overflow}
        </text>
      </Show>
      <Show when={props.details.note}>
        <text fg={theme.text.muted} wrapMode="word">
          {props.details.note}
        </text>
      </Show>
    </box>
  )
}

export function DialogPrompt(props: DialogPromptProps) {
  const dialog = useDialog()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const cursorStyle = useCursorStyle()
  const [textareaTarget, setTextareaTarget] = createSignal<TextareaRenderable>()
  const [maskedLen, setMaskedLen] = createSignal((props.value ?? "").length)
  let textarea: TextareaRenderable

  function confirm() {
    if (props.busy) return
    props.onConfirm?.(textarea.plainText)
  }

  const handle = {
    setValue(value: string) {
      textarea.setText(value)
      textarea.gotoLineEnd()
      setMaskedLen(value.length)
    },
  }

  const extraActions = () =>
    (props.actions ?? []).map((action) => ({
      title: action.title,
      command: action.command,
      disabled: props.busy,
      onTrigger: () => action.onTrigger(handle),
    }))

  Keymap.createLayer(() => ({
    mode: "modal",
    target: textareaTarget,
    enabled: textareaTarget() !== undefined && !props.busy,
    // Dialog form semantics must win over the global managed textarea input layer.
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.submit",
        title: "Submit dialog prompt",
        group: "Dialog",
        run: confirm,
      },
      ...(props.actions ?? []).map((action) => ({
        id: action.command,
        title: action.commandTitle ?? action.title,
        group: "Dialog",
        run: () => action.onTrigger(handle),
      })),
    ],
  }))

  Keymap.createLayer(() => ({
    mode: "modal",
    enabled: props.onCancel !== undefined,
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Back",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          if (!props.busy) props.onCancel?.()
        },
      },
    ],
  }))

  onMount(() => {
    dialog.setSize(props.size ?? "medium")
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      if (props.busy) return
      textarea.focus()
    }, 1)
    textarea.gotoLineEnd()
  })

  createEffect(() => {
    if (!textarea || textarea.isDestroyed) return
    const traits = props.busy
      ? {
          suspend: true,
          status: "BUSY",
        }
      : {}
    textarea.traits = traits
    if (props.busy) {
      textarea.blur()
      return
    }
    textarea.focus()
  })

  return (
    <DialogLayout
      footerGap={2}
      header={
        <DialogHeader
          title={props.title}
          description={props.subtitle}
          onClose={() => {
            if (!props.busy) (props.onCancel ?? dialog.clear)()
          }}
        />
      }
      footer={{
        actions: {
          primary: [
            ...extraActions(),
            { title: "submit", command: "dialog.prompt.submit", disabled: props.busy, onTrigger: confirm },
          ],
        },
      }}
      legacyFooter={
        <Show when={!props.busy} fallback={<text fg={theme.text.muted}>processing…</text>}>
          <DialogFooter
            actions={{
              secondary: [{ title: "submit", command: "dialog.prompt.submit", onTrigger: confirm }, ...extraActions()],
            }}
          />
        </Show>
      }
    >
      <box gap={1}>
        {props.description?.()}
        <Show when={props.details}>
          <DialogPromptDetailsView details={props.details!} />
        </Show>
        <Show
          when={props.mask}
          fallback={
            <textarea
              height={1}
              wrapMode="none"
              ref={(val: TextareaRenderable) => {
                textarea = val
                setTextareaTarget(val)
              }}
              initialValue={props.value}
              placeholder={props.placeholder ?? "Enter text"}
              placeholderColor={theme.text.muted}
              textColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
              focusedTextColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
              // Skin cursor rule (same as the composer): color rides cursorColor
              // ONLY; busy swaps it to the warning tier (instant, never animated).
              cursorColor={props.busy ? warningColor(theme) : theme.text.base}
              cursorStyle={cursorStyle()}
            />
          }
        >
          <box position="relative" height={1} width="100%">
            <textarea
              height={1}
              width="100%"
              wrapMode="none"
              selectable={false}
              showCursor={false}
              ref={(val: TextareaRenderable) => {
                textarea = val
                setTextareaTarget(val)
                setMaskedLen(val.plainText.length)
              }}
              initialValue={props.value}
              placeholder=""
              textColor="transparent"
              focusedTextColor="transparent"
              onContentChange={() => setMaskedLen(textarea?.plainText.length ?? 0)}
            />
            <box position="absolute" top={0} left={0} width="100%" height={1} backgroundColor={theme.background.base}>
              <text
                fg={
                  maskedLen() === 0
                    ? theme.text.muted
                    : props.busy
                      ? theme.text.formfield.disabled
                      : theme.text.formfield.base
                }
                wrapMode="none"
              >
                {maskedLen() === 0
                  ? (props.placeholder ?? "Enter text")
                  : `${"•".repeat(maskedLen())}${props.busy ? "" : "▎"}`}
              </text>
            </box>
          </box>
        </Show>
        <Show when={props.busy}>
          <Spinner color={theme.text.muted}>{props.busyText ?? "Working…"}</Spinner>
        </Show>
      </box>
    </DialogLayout>
  )
}
