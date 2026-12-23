/**
 * DiffView — themed wrapper around OpenTUI 0.8.1's native `<diff>`.
 */
import "../primitives/register-opentui"
import type { SyntaxStyle } from "@opentui/core"
import type { JSX } from "solid-js"
import { usePanelTheme } from "../theme"

export interface DiffViewProps {
  diff: string
  view?: "unified" | "split"
  filetype?: string
  syntaxStyle?: SyntaxStyle
  showLineNumbers?: boolean
  wrapMode?: "word" | "char" | "none"
  width?: number | `${number}%` | "auto"
}

export function DiffView(props: DiffViewProps): JSX.Element {
  const theme = usePanelTheme()
  return (
    <diff
      diff={props.diff}
      view={props.view ?? "unified"}
      filetype={props.filetype}
      syntaxStyle={props.syntaxStyle}
      showLineNumbers={props.showLineNumbers ?? true}
      wrapMode={props.wrapMode ?? "word"}
      width={props.width ?? "100%"}
      fg={theme().text.base}
      lineNumberFg={theme().text.muted}
      addedSignColor={theme().text.success}
      removedSignColor={theme().text.danger}
    />
  )
}
