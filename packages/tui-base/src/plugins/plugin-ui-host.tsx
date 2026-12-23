/**
 * plugin-ui-host.tsx — typed Solid wrapper combining Tier-A declarative
 * surfaces (`SurfaceDockHost`, `SurfacePanelHost`) and Tier-B `Slot` mounts so
 * `examples/v2-entry.tsx` integrates with minimal `createComponent` calls.
 */
import { createSignal, Show, type Accessor, type JSX } from "solid-js"
import { SurfaceDockHost, SurfacePanelHost, type SurfaceStore } from "@aiwayds/dsh-opentui-kit"
import { useDshSlotRegistry } from "./slot-registry"

export interface PluginSurfaceDockProps {
  store: SurfaceStore
  sessionId: Accessor<string | undefined>
  width: Accessor<number>
  busy: Accessor<boolean>
}

export function PluginSurfaceDock(props: PluginSurfaceDockProps): JSX.Element {
  const slots = useDshSlotRegistry()
  return (
    <box flexDirection="column" flexShrink={0}>
      <SurfaceDockHost store={props.store} sessionId={props.sessionId} width={props.width} />
      <Show when={slots}>
        {(bundle) => {
          const Slot = bundle().Slot
          return <Slot name="session.dock" sessionId={props.sessionId} width={props.width} busy={props.busy} />
        }}
      </Show>
    </box>
  )
}

export interface PluginSurfacePanelHostProps {
  store: SurfaceStore
  sessionId?: Accessor<string | undefined>
}

export function PluginSurfacePanelHost(props: PluginSurfacePanelHostProps): JSX.Element {
  const [dummy] = createSignal(undefined)
  return <SurfacePanelHost store={props.store} sessionId={props.sessionId ?? dummy} />
}
