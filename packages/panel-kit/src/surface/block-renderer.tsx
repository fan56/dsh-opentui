/**
 * block-renderer.tsx — maps declarative Tier-A `UiBlock` schemas 1:1 onto
 * OpenTUI 0.8.1 native panel-kit components (ADR-0015).
 *
 * Interactive state for tabs, collapsible cards, and form inputs stays LOCAL
 * in Solid signals (zero stdio roundtrip per keystroke); only explicit actions
 * and form submits invoke `props.onAction`.
 */
import { SyntaxStyle } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, createSignal, For, onCleanup, Show, Switch, Match, type JSX } from "solid-js"
import type { FormFieldSpec, SurfaceTone, UiBlock } from "../../../ui-protocol/src/index.ts"
import { CodeView } from "../components/code-view"
import { DataTable } from "../components/data-table"
import { DiffView } from "../components/diff-view"
import {
  Badge,
  Card,
  Divider,
  KeyValueRow,
  ProgressBar,
  type BadgeTone,
} from "../components/layout"
import { SelectList } from "../components/select-list"
import { TabBar } from "../components/tab-bar"
import { Button } from "../controls/button"
import { Check } from "../controls/check"
import { usePanelTheme } from "../theme"

export interface SurfaceBlockRendererProps {
  block: UiBlock
  onAction?: (actionId: string, payload?: unknown) => void
  width?: number
  syntaxStyle?: SyntaxStyle
}

function toBadgeTone(tone?: SurfaceTone): BadgeTone {
  if (
    tone === "success" ||
    tone === "warning" ||
    tone === "danger" ||
    tone === "muted" ||
    tone === "code"
  ) {
    return tone
  }
  return "accent"
}

function toKvTone(tone?: SurfaceTone): BadgeTone | "base" {
  if (!tone || tone === "base") return "base"
  return toBadgeTone(tone)
}

function FormBlockView(props: {
  fields: readonly FormFieldSpec[]
  submitActionId: string
  submitLabel?: string
  onAction?: (actionId: string, payload?: unknown) => void
}): JSX.Element {
  const theme = usePanelTheme()
  const initial: Record<string, string | number | boolean> = {}
  for (const field of props.fields) initial[field.name] = field.value
  const [values, setValues] = createSignal<Record<string, string | number | boolean>>(initial)

  const setValue = (name: string, value: string | number | boolean) => {
    setValues((prev) => ({ ...prev, [name]: value }))
  }

  return (
    <box flexDirection="column" gap={0} flexShrink={0}>
      <For each={props.fields}>
        {(field) => (
          <Switch>
            <Match when={field.kind === "toggle" && field}>
              {(f) => (
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <Check
                    label={f().label}
                    checked={Boolean(values()[f().name])}
                    onChange={(next) => setValue(f().name, next)}
                  />
                </box>
              )}
            </Match>
            <Match when={field.kind === "text" && field}>
              {(f) => (
                <KeyValueRow
                  label={f().label}
                  value={String(values()[f().name] ?? "") || (f().placeholder ?? "")}
                  labelWidth={16}
                  tone="base"
                />
              )}
            </Match>
            <Match when={field.kind === "number" && field}>
              {(f) => (
                <KeyValueRow
                  label={f().label}
                  value={String(values()[f().name] ?? f().value)}
                  labelWidth={16}
                  tone="code"
                />
              )}
            </Match>
            <Match when={field.kind === "select" && field}>
              {(f) => {
                const current = () => String(values()[f().name] ?? f().value)
                const label = () => f().options.find((o) => o.value === current())?.label ?? current()
                return (
                  <box flexDirection="row" gap={1} flexShrink={0}>
                    <text fg={theme().text.muted} width={16} wrapMode="none">
                      {f().label}
                    </text>
                    <text fg={theme().text.code} wrapMode="none">
                      {label()}
                    </text>
                  </box>
                )
              }}
            </Match>
          </Switch>
        )}
      </For>
      <box flexDirection="row" marginTop={1} flexShrink={0}>
        <Button
          label={props.submitLabel ?? "Submit"}
          variant="primary"
          onPress={() => props.onAction?.(props.submitActionId, values())}
        />
      </box>
    </box>
  )
}

function TabsBlockView(props: {
  block: Extract<UiBlock, { type: "tabs" }>
  onAction?: (actionId: string, payload?: unknown) => void
  width?: number
  syntaxStyle?: SyntaxStyle
}): JSX.Element {
  const initialId = props.block.activeId ?? props.block.tabs[0]?.id ?? ""
  const [activeId, setActiveId] = createSignal(initialId)
  const currentTab = createMemo(
    () => props.block.tabs.find((t) => t.id === activeId()) ?? props.block.tabs[0],
  )
  return (
    <box flexDirection="column" gap={0} flexShrink={0}>
      <TabBar
        tabs={props.block.tabs.map((t) => ({ id: t.id, name: t.title }))}
        activeId={activeId()}
        onChange={(id) => setActiveId(id)}
      />
      <Show when={currentTab()}>
        {(tab) => (
          <box flexDirection="column" gap={0} flexShrink={0}>
            <For each={tab().body}>
              {(child) => (
                <SurfaceBlockRenderer
                  block={child}
                  onAction={props.onAction}
                  width={props.width}
                  syntaxStyle={props.syntaxStyle}
                />
              )}
            </For>
          </box>
        )}
      </Show>
    </box>
  )
}

function CardBlockView(props: {
  block: Extract<UiBlock, { type: "card" }>
  onAction?: (actionId: string, payload?: unknown) => void
  width?: number
  syntaxStyle?: SyntaxStyle
}): JSX.Element {
  const [collapsed, setCollapsed] = createSignal(Boolean(props.block.collapsed))
  return (
    <Card
      title={props.block.title}
      tone={props.block.tone}
      badge={props.block.collapsible ? (collapsed() ? "+" : "−") : undefined}
      footer={
        props.block.actions && props.block.actions.length > 0 ? (
          <box flexDirection="row" gap={1} flexShrink={0}>
            <For each={props.block.actions}>
              {(act) => (
                <Button
                  label={act.label}
                  variant={act.tone ?? "ghost"}
                  onPress={() => props.onAction?.(act.id)}
                />
              )}
            </For>
            <Show when={props.block.collapsible}>
              <Button
                label={collapsed() ? "Expand" : "Collapse"}
                variant="ghost"
                onPress={() => setCollapsed((v) => !v)}
              />
            </Show>
          </box>
        ) : undefined
      }
    >
      <Show when={!collapsed()}>
        <box flexDirection="column" gap={0} flexShrink={0}>
          <For each={props.block.body}>
            {(child) => (
              <SurfaceBlockRenderer
                block={child}
                onAction={props.onAction}
                width={props.width}
                syntaxStyle={props.syntaxStyle}
              />
            )}
          </For>
        </box>
      </Show>
    </Card>
  )
}

function MarkdownBlockView(props: { content: string; syntaxStyle?: SyntaxStyle }): JSX.Element {
  const theme = usePanelTheme()
  const renderer = useRenderer()
  const fallback = createMemo(() => {
    if (props.syntaxStyle) return undefined
    const style = SyntaxStyle.fromStyles({}, renderer.nativeScene)
    onCleanup(() => style.destroy())
    return style
  })
  return (
    <markdown
      content={props.content}
      streaming={false}
      syntaxStyle={props.syntaxStyle ?? fallback()!}
      fg={theme().text.base}
    />
  )
}

export function SurfaceBlockRenderer(props: SurfaceBlockRendererProps): JSX.Element {
  const theme = usePanelTheme()
  const b = () => props.block

  return (
    <Switch
      fallback={
        <text fg={theme().text.muted} wrapMode="word">
          {typeof (b() as { fallbackText?: unknown }).fallbackText === "string"
            ? String((b() as { fallbackText: string }).fallbackText)
            : `[unsupported block: ${b().type}]`}
        </text>
      }
    >
      <Match when={b().type === "text" && (b() as Extract<UiBlock, { type: "text" }>)}>
        {(block) => {
          const fg = () => {
            const t = theme()
            const tone = block().tone
            if (tone === "muted") return t.text.muted
            if (tone === "accent") return t.text.accent
            if (tone === "success") return t.text.success
            if (tone === "warning") return t.text.warning
            if (tone === "danger") return t.text.danger
            if (tone === "code") return t.text.code
            return t.text.base
          }
          return (
            <text
              fg={fg()}
              attributes={block().bold ? theme().attributes.title : undefined}
              wrapMode={block().wrap === false ? "none" : "word"}
            >
              {block().text}
            </text>
          )
        }}
      </Match>
      <Match when={b().type === "badges" && (b() as Extract<UiBlock, { type: "badges" }>)}>
        {(block) => (
          <box flexDirection="row" gap={1} flexWrap="wrap" flexShrink={0}>
            <For each={block().items}>
              {(item) => <Badge label={item.label} tone={toBadgeTone(item.tone)} />}
            </For>
          </box>
        )}
      </Match>
      <Match when={b().type === "kv" && (b() as Extract<UiBlock, { type: "kv" }>)}>
        {(block) => (
          <box flexDirection="column" flexShrink={0}>
            <For each={block().rows}>
              {(row) => (
                <KeyValueRow label={row.key} value={row.value} tone={toKvTone(row.tone)} />
              )}
            </For>
          </box>
        )}
      </Match>
      <Match when={b().type === "progress" && (b() as Extract<UiBlock, { type: "progress" }>)}>
        {(block) => (
          <box flexDirection="row" gap={1} flexShrink={0}>
            <ProgressBar label={block().label} done={block().done} total={block().total} />
            <Show when={block().detail}>
              <text fg={theme().text.muted} wrapMode="none">
                {block().detail}
              </text>
            </Show>
          </box>
        )}
      </Match>
      <Match when={b().type === "markdown" && (b() as Extract<UiBlock, { type: "markdown" }>)}>
        {(block) => <MarkdownBlockView content={block().content} syntaxStyle={props.syntaxStyle} />}
      </Match>
      <Match when={b().type === "code" && (b() as Extract<UiBlock, { type: "code" }>)}>
        {(block) => (
          <CodeView
            code={block().code}
            filetype={block().lang}
            title={block().title}
            lineNumbers={block().lineNumbers}
            syntaxStyle={props.syntaxStyle}
          />
        )}
      </Match>
      <Match when={b().type === "diff" && (b() as Extract<UiBlock, { type: "diff" }>)}>
        {(block) => (
          <DiffView
            diff={block().diff}
            view={block().mode}
            filetype={block().lang}
            syntaxStyle={props.syntaxStyle}
          />
        )}
      </Match>
      <Match when={b().type === "table" && (b() as Extract<UiBlock, { type: "table" }>)}>
        {(block) => <DataTable headers={block().columns} rows={block().rows} />}
      </Match>
      <Match when={b().type === "list" && (b() as Extract<UiBlock, { type: "list" }>)}>
        {(block) => (
          <SelectList
            height={Math.min(8, Math.max(2, block().items.length))}
            options={block().items.map((item) => ({
              name: item.label,
              description: item.description ?? "",
              value: item.value ?? item.id,
            }))}
            onSelect={(_idx, opt) => {
              if (opt) props.onAction?.(block().actionId, opt.value)
            }}
          />
        )}
      </Match>
      <Match when={b().type === "tabs" && (b() as Extract<UiBlock, { type: "tabs" }>)}>
        {(block) => (
          <TabsBlockView
            block={block()}
            onAction={props.onAction}
            width={props.width}
            syntaxStyle={props.syntaxStyle}
          />
        )}
      </Match>
      <Match when={b().type === "form" && (b() as Extract<UiBlock, { type: "form" }>)}>
        {(block) => (
          <FormBlockView
            fields={block().fields}
            submitActionId={block().submitActionId}
            submitLabel={block().submitLabel}
            onAction={props.onAction}
          />
        )}
      </Match>
      <Match when={b().type === "card" && (b() as Extract<UiBlock, { type: "card" }>)}>
        {(block) => (
          <CardBlockView
            block={block()}
            onAction={props.onAction}
            width={props.width}
            syntaxStyle={props.syntaxStyle}
          />
        )}
      </Match>
      <Match when={b().type === "divider"}>
        <Divider width={props.width} />
      </Match>
    </Switch>
  )
}
