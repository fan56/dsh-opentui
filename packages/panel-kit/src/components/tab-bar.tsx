/**
 * TabBar — themed wrapper around OpenTUI 0.8.1's native `<tab_select>`.
 */
import type { TabSelectOption } from "@opentui/core"
import { createMemo, type JSX } from "solid-js"
import { usePanelTheme } from "../theme"

export interface TabBarItem {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface TabBarProps {
  tabs: readonly TabBarItem[]
  activeId?: string
  focused?: boolean
  showUnderline?: boolean
  showDescription?: boolean
  tabWidth?: number
  onChange?: (id: string, index: number) => void
  onSelect?: (id: string, index: number) => void
}

export function TabBar(props: TabBarProps): JSX.Element {
  const theme = usePanelTheme()
  const options = createMemo<TabSelectOption[]>(() =>
    props.tabs.map((tab) => ({
      name: tab.name,
      description: tab.description ?? "",
      value: tab.id,
    })),
  )

  return (
    <tab_select
      options={options()}
      focused={props.focused}
      tabWidth={props.tabWidth}
      showUnderline={props.showUnderline ?? true}
      showDescription={props.showDescription ?? false}
      backgroundColor={theme().background.content}
      textColor={theme().text.muted}
      focusedBackgroundColor={theme().background.raised}
      focusedTextColor={theme().text.base}
      selectedBackgroundColor={theme().row.activeBg}
      selectedTextColor={theme().row.activeFg}
      onChange={(index, option) => {
        const id = typeof option?.value === "string" ? option.value : props.tabs[index]?.id
        if (id !== undefined) props.onChange?.(id, index)
      }}
      onSelect={(index, option) => {
        const id = typeof option?.value === "string" ? option.value : props.tabs[index]?.id
        if (id !== undefined) props.onSelect?.(id, index)
      }}
    />
  )
}
