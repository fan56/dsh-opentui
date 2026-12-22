/**
 * layout.tsx — themed design-system layout & feedback primitives for panel-kit.
 */
import { useTerminalDimensions } from "@opentui/solid"
import { Show, type JSX } from "solid-js"
import type { PanelBorderStyle, PanelTone } from "../contracts"
import { usePanelTheme } from "../theme"

export type BadgeTone = "accent" | "success" | "warning" | "danger" | "muted" | "code"

function resolveToneColor(theme: ReturnType<ReturnType<typeof usePanelTheme> extends () => infer T ? () => T : never>, tone: BadgeTone | "base") {
  if (tone === "base") return theme.text.base
  if (tone === "muted") return theme.text.muted
  if (tone === "code") return theme.text.code
  if (tone === "success") return theme.text.success
  if (tone === "warning") return theme.text.warning
  if (tone === "danger") return theme.text.danger
  return theme.text.accent
}

export interface BadgeProps {
  label: string
  tone?: BadgeTone
}

export function Badge(props: BadgeProps): JSX.Element {
  const theme = usePanelTheme()
  const fg = () => resolveToneColor(theme(), props.tone ?? "accent")
  return (
    <text fg={fg()} attributes={theme().attributes.group} flexShrink={0} wrapMode="none">
      {`[${props.label}]`}
    </text>
  )
}

export interface CardProps {
  title?: string
  tone?: PanelTone
  badge?: string
  borderStyle?: PanelBorderStyle
  paddingX?: number
  paddingY?: number
  footer?: JSX.Element
  children?: JSX.Element
}

export function Card(props: CardProps): JSX.Element {
  const theme = usePanelTheme()
  const borderColor = () => {
    const t = theme()
    if (props.tone === "danger") return t.text.danger
    if (props.tone === "warning") return t.border.warning.color
    if (props.tone === "accent") return t.border.focused.color
    return t.border.base.color
  }

  return (
    <box
      flexDirection="column"
      border={true}
      borderStyle={props.borderStyle ?? "rounded"}
      borderColor={borderColor()}
      backgroundColor={theme().background.content}
      paddingX={props.paddingX ?? 1}
      paddingY={props.paddingY ?? 0}
      flexShrink={0}
    >
      <Show when={props.title || props.badge}>
        <box flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
          <Show when={props.title}>
            <text fg={theme().text.heading} attributes={theme().attributes.title} wrapMode="none">
              {props.title}
            </text>
          </Show>
          <Show when={props.badge}>
            <Badge label={props.badge!} tone={props.tone ?? "accent"} />
          </Show>
        </box>
      </Show>
      {props.children}
      <Show when={props.footer}>
        <box flexDirection="row" flexShrink={0}>
          {props.footer}
        </box>
      </Show>
    </box>
  )
}

export interface SectionProps {
  title: string
  badge?: string
  children?: JSX.Element
}

export function Section(props: SectionProps): JSX.Element {
  const theme = usePanelTheme()
  return (
    <box flexDirection="column" gap={0} flexShrink={0}>
      <box flexDirection="row" gap={1} flexShrink={0}>
        <text fg={theme().text.heading} attributes={theme().attributes.group} wrapMode="none">
          {props.title}
        </text>
        <Show when={props.badge}>
          <Badge label={props.badge!} tone="muted" />
        </Show>
      </box>
      {props.children}
    </box>
  )
}

export interface KeyValueRowProps {
  label: string
  value: string
  labelWidth?: number
  tone?: BadgeTone | "base"
}

export function KeyValueRow(props: KeyValueRowProps): JSX.Element {
  const theme = usePanelTheme()
  const valueFg = () => resolveToneColor(theme(), props.tone ?? "base")
  return (
    <box flexDirection="row" gap={1} flexShrink={0}>
      <text fg={theme().text.muted} width={props.labelWidth} wrapMode="none" flexShrink={0}>
        {props.label}
      </text>
      <text fg={valueFg()} wrapMode="word" flexShrink={1}>
        {props.value}
      </text>
    </box>
  )
}

export interface ProgressBarProps {
  done: number
  total: number
  width?: number
  label?: string
  showCount?: boolean
}

export function ProgressBar(props: ProgressBarProps): JSX.Element {
  const theme = usePanelTheme()
  const barWidth = () => Math.max(4, props.width ?? 16)
  const ratio = () => (props.total <= 0 ? 0 : Math.min(1, Math.max(0, props.done / props.total)))
  const filled = () => Math.round(ratio() * barWidth())
  const bar = () => `${"▓".repeat(filled())}${"░".repeat(barWidth() - filled())}`

  return (
    <box flexDirection="row" gap={1} flexShrink={0}>
      <Show when={props.label}>
        <text fg={theme().text.muted} wrapMode="none">
          {props.label}
        </text>
      </Show>
      <text fg={theme().text.accent} wrapMode="none">
        {bar()}
      </text>
      <Show when={props.showCount ?? true}>
        <text fg={theme().text.muted} wrapMode="none">
          {`${props.done}/${props.total}`}
        </text>
      </Show>
    </box>
  )
}

export interface SplitPaneProps {
  left: JSX.Element
  right: JSX.Element
  breakpoint?: number
  leftWidth?: number | `${number}%`
  gap?: number
}

export function SplitPane(props: SplitPaneProps): JSX.Element {
  const dimensions = useTerminalDimensions()
  const wide = () => dimensions().width >= (props.breakpoint ?? 90)
  return (
    <box
      flexDirection={wide() ? "row" : "column"}
      gap={props.gap ?? 1}
      width="100%"
      flexGrow={1}
    >
      <box
        flexDirection="column"
        width={wide() ? (props.leftWidth ?? "40%") : "100%"}
        flexShrink={0}
      >
        {props.left}
      </box>
      <box flexDirection="column" flexGrow={1} flexShrink={1}>
        {props.right}
      </box>
    </box>
  )
}

export interface DividerProps {
  width?: number
  char?: string
}

export function Divider(props: DividerProps): JSX.Element {
  const theme = usePanelTheme()
  const dimensions = useTerminalDimensions()
  const line = () => {
    const glyph = props.char ?? "─"
    const count = Math.max(1, props.width ?? Math.max(1, dimensions().width - 4))
    return glyph.repeat(count)
  }
  return (
    <text fg={theme().border.base.color} wrapMode="none" flexShrink={0}>
      {line()}
    </text>
  )
}

export interface EmptyStateProps {
  message: string
  hint?: string
}

export function EmptyState(props: EmptyStateProps): JSX.Element {
  const theme = usePanelTheme()
  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={theme().text.muted} wrapMode="word">
        {props.message}
      </text>
      <Show when={props.hint}>
        <text fg={theme().text.faint} wrapMode="word">
          {props.hint}
        </text>
      </Show>
    </box>
  )
}
