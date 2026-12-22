/**
 * ScrollView — themed wrapper around OpenTUI 0.8.1's native `<scrollbox>`.
 */
import type { ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "solid-js"
import { usePanelTheme } from "../theme"

export interface ScrollViewProps {
  ref?: (el: ScrollBoxRenderable) => void
  width?: number | `${number}%` | "auto"
  height?: number | `${number}%` | "auto"
  maxHeight?: number | `${number}%`
  flexGrow?: number
  flexShrink?: number
  scrollX?: boolean
  scrollY?: boolean
  stickyScroll?: boolean
  stickyStart?: "bottom" | "top" | "left" | "right"
  focused?: boolean
  children?: JSX.Element
}

export function ScrollView(props: ScrollViewProps): JSX.Element {
  const theme = usePanelTheme()
  return (
    <scrollbox
      ref={props.ref}
      width={props.width}
      height={props.height}
      maxHeight={props.maxHeight}
      flexGrow={props.flexGrow}
      flexShrink={props.flexShrink}
      scrollX={props.scrollX}
      scrollY={props.scrollY ?? true}
      stickyScroll={props.stickyScroll}
      stickyStart={props.stickyStart}
      focused={props.focused}
      scrollbarOptions={{
        trackOptions: {
          foregroundColor: theme().text.faint,
          backgroundColor: theme().background.content,
        },
      }}
    >
      {props.children}
    </scrollbox>
  )
}
