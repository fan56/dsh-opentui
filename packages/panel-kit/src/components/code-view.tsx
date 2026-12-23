/**
 * CodeView — themed wrapper around OpenTUI 0.8.1's native `<code>` + `<line_number>`.
 */
import "../primitives/register-opentui"
import { SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, onCleanup, Show, type JSX } from "solid-js"
import { usePanelTheme } from "../theme"

export interface CodeViewProps {
  code: string
  filetype?: string
  syntaxStyle?: SyntaxStyle
  lineNumbers?: boolean
  title?: string
  conceal?: boolean
  width?: number | `${number}%` | "auto"
}

export function CodeView(props: CodeViewProps): JSX.Element {
  const theme = usePanelTheme()
  const renderer = useRenderer()

  const fallbackStyle = createMemo(() => {
    if (props.syntaxStyle) return undefined
    const style = SyntaxStyle.fromStyles({}, renderer.nativeScene)
    onCleanup(() => style.destroy())
    return style
  })

  const activeStyle = () => props.syntaxStyle ?? fallbackStyle()!

  const codeNode = () => (
    <code
      content={props.code}
      filetype={props.filetype}
      syntaxStyle={activeStyle()}
      conceal={props.conceal ?? false}
      drawUnstyledText={true}
      fg={theme().text.base}
    />
  )

  return (
    <box
      flexDirection="column"
      width={props.width ?? "100%"}
      border={true}
      borderStyle="rounded"
      borderColor={theme().border.base.color}
      backgroundColor={theme().background.content}
      paddingX={1}
    >
      <Show when={props.title || props.filetype}>
        <text fg={theme().text.muted} wrapMode="none">
          {props.title ?? props.filetype ?? ""}
        </text>
      </Show>
      <Show when={props.lineNumbers} fallback={codeNode()}>
        <line_number fg={theme().text.faint} bg={theme().background.content} paddingRight={1}>
          {codeNode()}
        </line_number>
      </Show>
    </box>
  )
}
