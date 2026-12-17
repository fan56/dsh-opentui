/**
 * Ask journal writer resolution — host 0.3.0-rc.1 compatibility.
 *
 * 0.3.0-rc.1 moved `appendPluginRecord` from `@deepseek-ai/dsh-session` to
 * `@deepseek-ai/dsh-session-store`. The resolver must prefer the new package,
 * fall back to the legacy package when it still exports the writer, and warn
 * (once) when neither exists so a silent journal loss cannot recur.
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import {
  APPEND_PLUGIN_RECORD_PACKAGES,
  createAskJournalWriter,
  createMissingAppendPluginRecordWarn,
  resolveAppendPluginRecordFromRoots,
  type AppendPluginRecordFn,
} from '../src/append-plugin-record'
import type { AskJournalEvent } from '../src/ask-journal'

const NEW_PKG = '@deepseek-ai/dsh-session-store'
const OLD_PKG = '@deepseek-ai/dsh-session'
// Same arity/return as the host export: appendPluginRecord(session, type, data): SessionSeq.
const newWriter: AppendPluginRecordFn = (_session, _type, _data) => 1
const oldWriter: AppendPluginRecordFn = (_session, _type, _data) => 2

const singleRoot = (load: (specifier: string) => unknown) => () => load

describe('resolveAppendPluginRecordFromRoots', () => {
  test('prefers the 0.3.0 owner when both packages export the writer', () => {
    const load = (specifier: string) =>
      specifier === NEW_PKG ? { appendPluginRecord: newWriter } : { appendPluginRecord: oldWriter }
    expect(APPEND_PLUGIN_RECORD_PACKAGES[0]).toBe(NEW_PKG)
    expect(resolveAppendPluginRecordFromRoots(['/root'], singleRoot(load))).toBe(newWriter)
  })

  test('prefers the new package even when an earlier root only has the legacy one', () => {
    const requireForRoot = (root: string) => (specifier: string) => {
      if (root === '/bundle' && specifier === OLD_PKG) return { appendPluginRecord: oldWriter }
      if (root === '/dsh-bin' && specifier === NEW_PKG) return { appendPluginRecord: newWriter }
      throw new Error('module not found')
    }
    expect(resolveAppendPluginRecordFromRoots(['/bundle', '/dsh-bin'], requireForRoot)).toBe(newWriter)
  })

  test('falls back to @deepseek-ai/dsh-session when the new package loads without the export', () => {
    const load = (specifier: string) => {
      if (specifier === NEW_PKG) return {}
      if (specifier === OLD_PKG) return { appendPluginRecord: oldWriter }
      throw new Error('unexpected package')
    }
    expect(resolveAppendPluginRecordFromRoots(['/root'], singleRoot(load))).toBe(oldWriter)
  })

  test('falls back to @deepseek-ai/dsh-session when the new package is absent', () => {
    const load = (specifier: string) => {
      if (specifier === NEW_PKG) throw new Error('module not found')
      if (specifier === OLD_PKG) return { appendPluginRecord: oldWriter }
      throw new Error('unexpected package')
    }
    expect(resolveAppendPluginRecordFromRoots(['/root'], singleRoot(load))).toBe(oldWriter)
  })

  test('returns undefined when neither package exports the writer', () => {
    expect(resolveAppendPluginRecordFromRoots(['/root'], singleRoot(() => ({})))).toBeUndefined()
    expect(resolveAppendPluginRecordFromRoots(['/root'], singleRoot(() => { throw new Error('missing') }))).toBeUndefined()
  })
})

describe('createAskJournalWriter — writeAskJournal wiring', () => {
  test('resolves the writer and appends the event with its plugin record type', () => {
    const session = { id: 's1' }
    const calls: Array<{ session: unknown; type: string; data: unknown }> = []
    const storeWriter: AppendPluginRecordFn = (s, type, data) => {
      calls.push({ session: s, type, data })
      return 3
    }
    const requireForRoot = () => (specifier: string) =>
      specifier === NEW_PKG ? { appendPluginRecord: storeWriter } : { appendPluginRecord: oldWriter }
    const infos: unknown[][] = []
    const warnings: unknown[][] = []
    const write = createAskJournalWriter({
      resolveWriter: () => resolveAppendPluginRecordFromRoots(['/dsh-bin'], requireForRoot),
      warnMissing: () => {},
      logger: {
        info: (...args: unknown[]) => infos.push(args),
        warn: (...args: unknown[]) => warnings.push(args),
        debug: () => {},
      },
      currentSession: () => session,
    })
    const event = {
      kind: 'ask.requested',
      eventId: 't1:ask-1',
      askKind: 'approval',
      sessionId: 's1',
      turnId: 't1',
      source: 'request',
      at: 1,
    } as AskJournalEvent

    write(event)

    expect(calls).toEqual([{ session, type: 'plugin:opentui/ask/requested', data: event }])
    expect(infos).toHaveLength(1)
    expect(warnings).toHaveLength(0)
  })

  test('warns once and skips append when no writer resolves', () => {
    const warnings: unknown[][] = []
    const write = createAskJournalWriter({
      resolveWriter: () => undefined,
      warnMissing: createMissingAppendPluginRecordWarn({
        warn: (...args: unknown[]) => warnings.push(args),
        debug: () => {},
      }),
      logger: { info: () => {}, warn: () => {}, debug: () => {} },
      currentSession: () => ({ id: 's1' }),
    })
    const event = { kind: 'ask.responded', eventId: 't1:ask-1', sessionId: 's1', at: 1 } as AskJournalEvent
    write(event)
    write(event)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('t1:ask-1')
  })
})

describe('createMissingAppendPluginRecordWarn', () => {
  test('warns once across repeated events, later events only log at debug', () => {
    const warnings: unknown[][] = []
    const debugs: unknown[][] = []
    const warn = createMissingAppendPluginRecordWarn({
      warn: (...args: unknown[]) => warnings.push(args),
      debug: (...args: unknown[]) => debugs.push(args),
    })
    warn('event-1')
    warn('event-2')
    warn('event-3')
    expect(warnings).toHaveLength(1)
    expect(String(warnings[0][0])).toContain('ask journal writer unavailable')
    expect(warnings[0]).toContain('event-1')
    expect(debugs).toHaveLength(2)
  })
})

describe('installed host closure', () => {
  const resolveDshBin = (): string | undefined => {
    try {
      const bin = execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()
      return bin ? realpathSync(bin) : undefined
    } catch {
      return undefined
    }
  }
  const dshBin = resolveDshBin()
  test.skipIf(dshBin === undefined)('resolves a writer from the running dsh bin path', () => {
    expect(typeof resolveAppendPluginRecordFromRoots([dshBin!])).toBe('function')
  })
})
