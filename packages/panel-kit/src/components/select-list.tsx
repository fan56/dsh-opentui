/**
 * SelectList — themed wrapper around OpenTUI 0.8.1's native `<select>`.
 */
import type { SelectOption } from "@opentui/core"
import type { JSX } from "solid-js"
import { usePanelTheme } from "../theme"

export interface SelectListProps {
  options: readonly SelectOption[]
  selectedIndex?: number
  focused?: boolean
  height?: number
  width?: number | `${number}%` | "auto"
  showDescription?: boolean
  showScrollIndicator?: boolean
  wrapSelection?: boolean
  onChange?: (index: number, option: SelectOption | null) => void
  onSelect?: (index: number, option: SelectOption | null) => void
}

export function SelectList(props: SelectListProps): JSX.Element {
  const theme = usePanelTheme()
  return (
    <select
      options={[...props.options]}
      selectedIndex={props.selectedIndex}
      focused={props.focused}
      height={props.height}
      width={props.width}
      showDescription={props.showDescription ?? true}
      showScrollIndicator={props.showScrollIndicator ?? true}
      wrapSelection={props.wrapSelection ?? true}
      backgroundColor={theme().background.content}
      textColor={theme().text.base}
      focusedBackgroundColor={theme().background.content}
      focusedTextColor={theme().text.base}
      selectedBackgroundColor={theme().row.activeBg}
      selectedTextColor={theme().row.activeFg}
      descriptionColor={theme().text.muted}
      selectedDescriptionColor={theme().row.activeFg}
      onChange={props.onChange}
      onSelect={props.onSelect}
    />
  )
}
