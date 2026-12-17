/**
 * Ask journal writer resolution — host 0.3.0-rc.1 compatibility.
 *
 * 0.3.0-rc.1 moved `appendPluginRecord` from `@deepseek-ai/dsh-session` to
 * `@deepseek-ai/dsh-session-store`. The resolver must prefer the new package,
 * fall back to the old one for pre-0.3 hosts, and warn (once) when neither
 * exists so a silent journal loss cannot recur.
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import {
  APPEND_PLUGIN_RECORD_PACKAGES,
  createMissingAppendPluginRecordWarn,
  resolveAppendPluginRecordFrom,
} from '../src/append-plugin-record'

const NEW_PKG = '@deepseek-ai/dsh-session-store'
const OLD_PKG = '@deepseek-ai/dsh-session'
const newWriter = () => 'store-writer'
const oldWriter = () => 'session-writer'

describe('resolveAppendPluginRecordFrom', () => {
  test('prefers the 0.3.0 owner when both packages export the writer', () => {
    const load = (specifier: string) =>
      specifier === NEW_PKG ? { appendPluginRecord: newWriter } : { appendPluginRecord: oldWriter }
    expect(APPEND_PLUGIN_RECORD_PACKAGES[0]).toBe(NEW_PKG)
    expect(resolveAppendPluginRecordFrom(load)).toBe(newWriter)
  })

  test('falls back to @deepseek-ai/dsh-session when the new package is absent', () => {
    const load = (specifier: string) => {
      if (specifier === NEW_PKG) throw new Error('module not found')
      if (specifier === OLD_PKG) return { appendPluginRecord: oldWriter }
      throw new Error('unexpected package')
    }
    expect(resolveAppendPluginRecordFrom(load)).toBe(oldWriter)
  })

  test('returns undefined when neither package exports the writer', () => {
    const load = () => ({})
    expect(resolveAppendPluginRecordFrom(load)).toBeUndefined()
    expect(resolveAppendPluginRecordFrom(() => { throw new Error('missing') })).toBeUndefined()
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
    const req = createRequire(dshBin!)
    expect(typeof resolveAppendPluginRecordFrom((specifier) => req(specifier))).toBe('function')
    // rc.1 fact: the export moved out of the legacy package.
    const old = req(OLD_PKG) as Record<string, unknown>
    expect(old.appendPluginRecord).toBeUndefined()
    const store = req(NEW_PKG) as Record<string, unknown>
    expect(typeof store.appendPluginRecord).toBe('function')
  })
})
