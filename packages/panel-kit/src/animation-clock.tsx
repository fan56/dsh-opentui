/**
 * animation-clock.tsx — single shared animation clock for panel-kit and shell.
 *
 * Replaces scattered per-component `onAnimationTick` and `setInterval` loops
 * with one root subscription that automatically pauses (`fps = undefined`)
 * whenever zero active subscribers exist (idle = 0 ticks).
 */
import { onAnimationTick } from "@opentui/solid"
import {
  createContext,
  createEffect,
  createSignal,
  onCleanup,
  useContext,
  type Accessor,
  type JSX,
} from "solid-js"

export interface AnimationClockHandle {
  /** Shared reactive frame counter (advances only when active subscribers > 0). */
  readonly tick: Accessor<number>
  /** Number of currently active subscribers (useful for diagnostics/tests). */
  readonly activeCount: Accessor<number>
  /** Register an active subscriber; returns an idempotent disposer. */
  acquire(): () => void
  /** Subscribe a frame callback invoked while the handle is active. */
  subscribe(listener: (deltaMs: number) => void): () => void
}

const AnimationClockContext = createContext<AnimationClockHandle | undefined>(undefined)

export interface AnimationClockProviderProps {
  /** Desired frame rate when at least one subscriber is active (`undefined` pauses). */
  fps: Accessor<number | undefined>
  children?: JSX.Element
}

export function AnimationClockProvider(props: AnimationClockProviderProps): JSX.Element {
  const [tick, setTick] = createSignal(0)
  const [activeCount, setActiveCount] = createSignal(0)
  const listeners = new Set<(deltaMs: number) => void>()

  const effectiveFps = () => (activeCount() > 0 ? props.fps() : undefined)

  onAnimationTick(effectiveFps, (deltaMs) => {
    setTick((n) => n + 1)
    for (const listener of listeners) {
      listener(deltaMs)
    }
  })

  const handle: AnimationClockHandle = {
    tick,
    activeCount,
    acquire() {
      let released = false
      setActiveCount((n) => n + 1)
      return () => {
        if (released) return
        released = true
        setActiveCount((n) => Math.max(0, n - 1))
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }

  return (
    <AnimationClockContext.Provider value={handle}>
      {props.children}
    </AnimationClockContext.Provider>
  )
}

export function useAnimationClock(): AnimationClockHandle | undefined {
  return useContext(AnimationClockContext)
}

const STATIC_TICK: Accessor<number> = () => 0

/**
 * Subscribe to the shared `AnimationClock` only while `active()` is true.
 * Outside a provider (e.g. standalone unit tests), returns a static `() => 0`.
 */
export function useAnimationTick(
  active: Accessor<boolean>,
  onTick?: (deltaMs: number) => void,
): Accessor<number> {
  const clock = useContext(AnimationClockContext)
  if (!clock) return STATIC_TICK

  createEffect(() => {
    if (!active()) return
    const release = clock.acquire()
    const unsubscribe = onTick ? clock.subscribe(onTick) : undefined
    onCleanup(() => {
      unsubscribe?.()
      release()
    })
  })

  return clock.tick
}
