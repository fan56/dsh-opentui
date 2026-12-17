/**
 * ADR-0011 T7 — host seam for the ask decision journal.
 *
 * dsh 0.3.0-rc.1 moved `appendPluginRecord` out of `@deepseek-ai/dsh-session`
 * into `@deepseek-ai/dsh-session-store` (verified against the installed rc.1
 * closure). Probe the 0.3 owner first; keep `@deepseek-ai/dsh-session` as a
 * fallback for hosts in the supported window that still export it there.
 * (0.2.x is outside the host-compat window and is rejected at provisioning.)
 */
import { createRequire } from 'node:module'
import { askPluginRecordType, type AskJournalEvent } from './ask-journal'

export type AppendPluginRecordFn = (session: unknown, type: string, data: unknown) => unknown

export const APPEND_PLUGIN_RECORD_PACKAGES = [
  '@deepseek-ai/dsh-session-store',
  '@deepseek-ai/dsh-session',
] as const

export type ModuleLoader = (specifier: string) => unknown
export type RequireForRoot = (root: string) => ModuleLoader

/**
 * Resolve the writer across host resolution roots (bundle first, then the
 * running `dsh` bin). Package-first order: a new-owner export always beats a
 * legacy package found in an earlier root.
 */
export function resolveAppendPluginRecordFromRoots(
  roots: readonly string[],
  requireForRoot: RequireForRoot = (root) => createRequire(root),
): AppendPluginRecordFn | undefined {
  for (const specifier of APPEND_PLUGIN_RECORD_PACKAGES) {
    for (const root of roots) {
      let mod: Record<string, unknown> | undefined
      try {
        mod = requireForRoot(root)(specifier) as Record<string, unknown> | undefined
      } catch {
        /* package absent or unloadable in this root: try the next */
        continue
      }
      if (mod !== null && typeof mod === 'object' && typeof mod.appendPluginRecord === 'function') {
        return mod.appendPluginRecord as AppendPluginRecordFn
      }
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

export interface AskJournalWriterLogger extends MissingWriterLogger {
  info(format: unknown, ...params: unknown[]): void
}

export interface AskJournalWriterDeps {
  resolveWriter: () => AppendPluginRecordFn | undefined
  warnMissing: (eventId: string) => void
  logger: AskJournalWriterLogger
  currentSession: () => unknown
}

/**
 * `writeAskJournal` body: resolve the host writer, then append one redacted
 * event as an ignorable `plugin:` record. A journal failure is a warning,
 * never a changed verdict.
 */
export function createAskJournalWriter(deps: AskJournalWriterDeps): (event: AskJournalEvent) => void {
  return (event) => {
    const session = deps.currentSession()
    if (session === undefined) return
    const append = deps.resolveWriter()
    if (append === undefined) {
      deps.warnMissing(event.eventId)
      return
    }
    const type = askPluginRecordType(event.kind)
    try {
      append(session, type, event)
      const bytes = Buffer.byteLength(JSON.stringify(event), 'utf8')
      deps.logger.info(
        '[dsh-opentui-bridge] ask journal append type=%s eventId=%s bytes=%d session=%s',
        type, event.eventId, bytes, event.sessionId,
      )
    } catch (err) {
      deps.logger.warn('[dsh-opentui-bridge] ask journal append failed (decision unchanged): %s', err)
    }
  }
}
