/**
 * S3/S4 — owned stream abort wrapper, session push relay, and account watch relay.
 *
 * Extracted from `packages/bridge/src/index.ts`. Zero host-package imports.
 */

export interface PushFrameLike {
  readonly type?: string
  readonly seq?: number
}

/** Release a controller WE created when the consumer stops. */
export function withOwnedAbort<T>(source: AsyncIterable<T>, owned?: AbortController): AsyncIterable<T> {
  if (owned === undefined) return source
  return {
    async *[Symbol.asyncIterator]() {
      try {
        for await (const item of source) yield item
      } finally {
        owned.abort()
      }
    },
  }
}

/** Shipped-bundle self-check for deterministic owned-controller release. */
export async function probeOwnedAbortRelease(): Promise<boolean> {
  const owned = new AbortController()
  const source: AsyncIterable<number> = {
    async *[Symbol.asyncIterator]() {
      yield 1
      yield 2
    },
  }
  const iterator = withOwnedAbort(source, owned)[Symbol.asyncIterator]()
  await iterator.next()
  await iterator.return?.(undefined)
  return owned.signal.aborted
}

export const PUSH_RELAY_METHOD_IDS = [
  '@deepseek-ai/dsh-api-session-controller#session/observeEvent',
  '@deepseek-ai/dsh-api-session-controller#session/observeState',
  '@deepseek-ai/dsh-api-session-controller#session/observeProjections',
] as const

export interface PushRelayDeps {
  invoke(frame: { methodId: never; params: unknown }): Promise<unknown>
  emit(type: string, payload: Record<string, unknown>): void
  isClosing?(): boolean
}
export interface PushRelayHandle {
  start(sessionId: string): void
  stop(sessionId: string): void
  stopAll(): void
  activeCount(): number
}

/** Classify a failed push-stream error into a bounded, whitelisted code for `cap.end`. */
export function classifyPushErrorCode(err: unknown): 'NOT_WIRED' | 'BAD_PARAMS' | 'BAD_KIND' | 'HOST_ERROR' {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (message.startsWith('NOT_WIRED')) return 'NOT_WIRED'
  if (message.startsWith('BAD_PARAMS')) return 'BAD_PARAMS'
  if (message.startsWith('BAD_KIND')) return 'BAD_KIND'
  return 'HOST_ERROR'
}

export function createPushRelay(deps: PushRelayDeps): PushRelayHandle {
  interface PushSubscription {
    readonly controller: AbortController
    seq: number
    task?: Promise<void>
  }
  const subs = new Map<string, PushSubscription>()
  const pushKey = (sessionId: string, methodId: string): string => `${sessionId}|${methodId}`
  const isClosing = (): boolean => deps.isClosing?.() === true

  async function run(sessionId: string, methodId: string, sub: PushSubscription): Promise<void> {
    try {
      const value = await deps.invoke({
        methodId: methodId as never,
        params: { sessionId, address: { kind: 'session', sessionId }, signal: sub.controller.signal },
      })
      const iterable = value as AsyncIterable<PushFrameLike> | undefined
      if (iterable === null || typeof iterable !== 'object' || typeof iterable[Symbol.asyncIterator] !== 'function') {
        throw new Error('NOT_WIRED: push stream did not return an AsyncIterable')
      }
      for await (const item of iterable) {
        if (isClosing() || sub.controller.signal.aborted) break
        sub.seq += 1
        deps.emit('cap.event', {
          methodId,
          sessionId,
          seq: sub.seq,
          eventType: typeof item?.type === 'string' ? item.type.slice(0, 64) : 'event',
        })
      }
      if (!sub.controller.signal.aborted && !isClosing()) {
        deps.emit('cap.end', { methodId, sessionId, reason: 'stream-end' })
      }
    } catch (err: unknown) {
      if (!sub.controller.signal.aborted && !isClosing()) {
        deps.emit('cap.end', { methodId, sessionId, reason: 'unavailable', code: classifyPushErrorCode(err) })
      }
    } finally {
      const key = pushKey(sessionId, methodId)
      if (subs.get(key) === sub) subs.delete(key)
    }
  }

  return {
    start(sessionId: string): void {
      if (isClosing() || sessionId === '') return
      for (const methodId of PUSH_RELAY_METHOD_IDS) {
        const key = pushKey(sessionId, methodId)
        if (subs.has(key)) continue
        const sub: PushSubscription = { controller: new AbortController(), seq: 0 }
        subs.set(key, sub)
        sub.task = run(sessionId, methodId, sub)
      }
    },
    stop(sessionId: string): void {
      for (const [key, sub] of [...subs]) {
        if (!key.startsWith(`${sessionId}|`)) continue
        sub.controller.abort()
        subs.delete(key)
      }
    },
    stopAll(): void {
      for (const sub of subs.values()) sub.controller.abort()
      subs.clear()
    },
    activeCount(): number {
      return subs.size
    },
  }
}

export const ACCOUNT_WATCH_RELAY_METHOD_IDS = [
  '@deepseek-ai/dsh-deepseek-account#account/watch',
  '@deepseek-ai/dsh-deepseek-account#account/watchExpiry',
] as const

export interface AccountWatchRelayDeps {
  invoke(frame: { methodId: never; params: unknown }): Promise<unknown>
  emit(type: string, payload: Record<string, unknown>): void
  isClosing?(): boolean
}
export interface AccountWatchRelayHandle {
  start(sessionId: string): void
  stop(sessionId: string): void
  stopAll(): void
  activeCount(): number
}

function accountWatchEventType(item: unknown): string {
  if (item === 'session-expired' || (typeof item === 'string' && /expired/i.test(item))) return 'expiry'
  const type = (item as { type?: unknown } | undefined)?.type
  if (type === 'snapshot' || type === 'credentials-changed' || type === 'expiry') return type
  return 'event'
}

export function createAccountWatchRelay(deps: AccountWatchRelayDeps): AccountWatchRelayHandle {
  interface WatchSub {
    readonly controller: AbortController
    seq: number
    task?: Promise<void>
  }
  const subs = new Map<string, WatchSub>()
  const watchKey = (sessionId: string, methodId: string): string => `${sessionId}|${methodId}`
  const isClosing = (): boolean => deps.isClosing?.() === true

  async function run(sessionId: string, methodId: string, sub: WatchSub): Promise<void> {
    try {
      const value = await deps.invoke({
        methodId: methodId as never,
        params: { sessionId, signal: sub.controller.signal },
      })
      const iterable = value as AsyncIterable<unknown> | undefined
      if (iterable === null || typeof iterable !== 'object' || typeof iterable[Symbol.asyncIterator] !== 'function') {
        throw new Error('NOT_WIRED: account watch stream did not return an AsyncIterable')
      }
      for await (const item of iterable) {
        if (isClosing() || sub.controller.signal.aborted) break
        sub.seq += 1
        deps.emit('cap.event', {
          methodId,
          sessionId,
          seq: sub.seq,
          eventType: accountWatchEventType(item),
        })
      }
      if (!sub.controller.signal.aborted && !isClosing()) {
        deps.emit('cap.end', { methodId, sessionId, reason: 'stream-end' })
      }
    } catch (err: unknown) {
      if (!sub.controller.signal.aborted && !isClosing()) {
        deps.emit('cap.end', { methodId, sessionId, reason: 'unavailable', code: classifyPushErrorCode(err) })
      }
    } finally {
      const key = watchKey(sessionId, methodId)
      if (subs.get(key) === sub) subs.delete(key)
    }
  }

  return {
    start(sessionId: string): void {
      if (isClosing() || sessionId === '') return
      for (const methodId of ACCOUNT_WATCH_RELAY_METHOD_IDS) {
        const key = watchKey(sessionId, methodId)
        if (subs.has(key)) continue
        const sub: WatchSub = { controller: new AbortController(), seq: 0 }
        subs.set(key, sub)
        sub.task = run(sessionId, methodId, sub)
      }
    },
    stop(sessionId: string): void {
      for (const methodId of ACCOUNT_WATCH_RELAY_METHOD_IDS) {
        const key = watchKey(sessionId, methodId)
        const sub = subs.get(key)
        if (sub === undefined) continue
        sub.controller.abort()
        subs.delete(key)
      }
    },
    stopAll(): void {
      for (const sub of subs.values()) sub.controller.abort()
      subs.clear()
    },
    activeCount(): number {
      return subs.size
    },
  }
}
