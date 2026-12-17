/**
 * ADR-0011 T7 — host seam for the ask decision journal.
 *
 * dsh 0.3.0-rc.1 moved `appendPluginRecord` out of `@deepseek-ai/dsh-session`
 * into `@deepseek-ai/dsh-session-store` (verified against the installed rc.1
 * closure). Probe the 0.3 owner first and keep the old package as a fallback
 * so pre-0.3 hosts continue to persist ask journal lines.
 */
export type AppendPluginRecordFn = (session: unknown, type: string, data: unknown) => unknown

export const APPEND_PLUGIN_RECORD_PACKAGES = [
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session',
] as const

export type ModuleLoader = (specifier: string) => unknown

/** Pick the writer from the candidate host packages, newest owner first. */
export function resolveAppendPluginRecordFrom(load: ModuleLoader): AppendPluginRecordFn | undefined {
  for (const specifier of APPEND_PLUGIN_RECORD_PACKAGES) {
    try {
      const mod = load(specifier) as Record<string, unknown> | undefined
      if (mod !== null && typeof mod === 'object' && typeof mod.appendPluginRecord === 'function') {
        return mod.appendPluginRecord as AppendPluginRecordFn
      }
    } catch {
      /* package absent or unloadable: try the next owner */
    }
  }
  return undefined
}

export interface MissingWriterLogger {
  warn(format: unknown, ...params: unknown[]): void
  debug(format: unknown, ...params: unknown[]): void
}

/**
 * Missing-writer warning is once per bridge: every ask emits two journal events,
 * so a per-call warn would flood the host log. Later events stay at debug.
 */
export function createMissingAppendPluginRecordWarn(logger: MissingWriterLogger): (eventId: string) => void {
  let warned = false
  return (eventId) => {
    if (warned) {
      logger.debug('[dsh-opentui-bridge] ask journal writer unavailable; event %s not persisted', eventId)
      return
    }
    warned = true
    logger.warn(
      '[dsh-opentui-bridge] ask journal writer unavailable (host exports no appendPluginRecord); ask events will not be persisted, e.g. event %s',
      eventId,
    )
  }
}
