/**
 * DataTable — themed wrapper around OpenTUI 0.8.1's native `<text_table>`.
 */
import "../primitives/register-opentui"
import {
  TextAttributes,
  type BorderStyle,
  type TextChunk,
  type TextTableColumnWidthMode,
  type TextTableContent,
} from "@opentui/core"
import { createMemo, type JSX } from "solid-js"
import { usePanelTheme } from "../theme"

export interface DataTableProps {
  headers?: readonly string[]
  rows: readonly (readonly string[])[]
  columnWidthMode?: TextTableColumnWidthMode
  wrapMode?: "none" | "char" | "word"
  showBorders?: boolean
  outerBorder?: boolean
  borderStyle?: BorderStyle
  cellPaddingX?: number
  cellPaddingY?: number
  width?: number | `${number}%` | "auto"
}

export function DataTable(props: DataTableProps): JSX.Element {
  const theme = usePanelTheme()
  const content = createMemo<TextTableContent>(() => {
    const t = theme()
    const table: TextTableContent = []
    if (props.headers && props.headers.length > 0) {
      table.push(
        props.headers.map((text): TextChunk[] => [
          {
            __isChunk: true,
            text,
            fg: t.text.heading,
            attributes: TextAttributes.BOLD,
          },
        ]),
      )
    }
    for (const row of props.rows) {
      table.push(
        row.map((text): TextChunk[] => [
          {
            __isChunk: true,
            text,
            fg: t.text.base,
          },
        ]),
      )
    }
    return table
  })

  return (
    <text_table
      content={content()}
      width={props.width}
      columnWidthMode={props.columnWidthMode ?? "content"}
      wrapMode={props.wrapMode ?? "word"}
      showBorders={props.showBorders ?? true}
      outerBorder={props.outerBorder ?? true}
      borderStyle={props.borderStyle ?? "single"}
      cellPaddingX={props.cellPaddingX ?? 1}
      cellPaddingY={props.cellPaddingY ?? 0}
      borderColor={theme().border.base.color}
      fg={theme().text.base}
      backgroundColor={theme().background.content}
    />
  )
}
