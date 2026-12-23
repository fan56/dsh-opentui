/**
 * surface-hosts.tsx — dock and modal panel hosts for Tier-A declarative
 * plugin UI surfaces (ADR-0015).
 */
import { createEffect, For, Show, type Accessor, type JSX } from "solid-js"
import { SURFACE_MAX_DOCK_LINES } from "../../../ui-protocol/src/index.ts"
import { ScrollView } from "../components/scroll-view"
import { PanelActions, PanelBody } from "../slots"
import { usePanels } from "../stack"
import type { PanelHandle } from "../contracts"
import { usePanelTheme } from "../theme"
import { SurfaceBlockRenderer } from "./block-renderer"
import type { SurfaceStore } from "./surface-store"

export interface SurfaceDockHostProps {
  store: SurfaceStore
  sessionId: Accessor<string | undefined>
  width?: Accessor<number>
}

export function SurfaceDockHost(props: SurfaceDockHostProps): JSX.Element {
  const theme = usePanelTheme()
  const docks = () => props.store.docksForSession(props.sessionId())

  return (
    <Show when={docks().length > 0}>
      <box flexDirection="column" maxHeight={SURFACE_MAX_DOCK_LINES + 2} flexShrink={0}>
        <For each={docks()}>
          {(entry) => (
            <box
              flexDirection="column"
              border={true}
              borderStyle="rounded"
              borderColor={theme().border.base.color}
              backgroundColor={theme().background.content}
              paddingX={1}
              maxHeight={Math.min(SURFACE_MAX_DOCK_LINES, entry.data.maxLines ?? 4) + 2}
              flexShrink={0}
            >
              <Show when={entry.data.title}>
                <text fg={theme().text.heading} attributes={theme().attributes.group} wrapMode="none">
                  {entry.data.title}
                </text>
              </Show>
              <For each={entry.data.blocks}>
                {(block) => (
                  <SurfaceBlockRenderer
                    block={block}
                    width={props.width?.()}
                    onAction={(actionId, payload) => {
                      void props.store.dispatchAction({
                        pluginId: entry.pluginId,
                        kind: "dock",
                        id: entry.id,
                        actionId,
                        payload,
                        sessionId: props.sessionId(),
                      })
                    }}
                  />
                )}
              </For>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

export interface SurfacePanelHostProps {
  store: SurfaceStore
  sessionId?: Accessor<string | undefined>
}

export function SurfacePanelHost(props: SurfacePanelHostProps): JSX.Element {
  const panels = usePanels()
  let activeHandle: PanelHandle | undefined
  let activeKey: string | undefined

  createEffect(() => {
    const key = props.store.openPanelKey()
    const entry = key !== undefined ? props.store.getPanel(key) : undefined

    if (!entry) {
      if (activeHandle) {
        const h = activeHandle
        activeHandle = undefined
        activeKey = undefined
        h.close()
      }
      return
    }

    if (activeKey === key && activeHandle) return

    if (activeHandle) {
      const prev = activeHandle
      activeHandle = undefined
      prev.close()
    }

    activeKey = key
    activeHandle = panels.open(
      () => {
        const live = () => props.store.getPanel(key!) ?? entry
        return (
          <box flexDirection="column" flexGrow={1}>
            <PanelBody>
              <ScrollView flexGrow={1}>
                <For each={live().data.blocks}>
                  {(block) => (
                    <SurfaceBlockRenderer
                      block={block}
                      onAction={(actionId, payload) => {
                        void props.store.dispatchAction({
                          pluginId: live().pluginId,
                          kind: "panel",
                          id: live().id,
                          actionId,
                          payload,
                          sessionId: props.sessionId?.(),
                        })
                      }}
                    />
                  )}
                </For>
              </ScrollView>
            </PanelBody>
            <PanelActions hint="Esc close" />
          </box>
        )
      },
      {
        id: `surface:${entry.pluginId}:${entry.id}`,
        title: entry.data.title,
        size: entry.data.size ?? "large",
        layered: true,
        onClose: () => {
          activeHandle = undefined
          activeKey = undefined
          props.store.closePanel(entry.pluginId, entry.id)
        },
      },
    )
  })

  return <box height={0} flexShrink={0} />
}
