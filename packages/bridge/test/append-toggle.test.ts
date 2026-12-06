/**
 * appendSystem host toggle — APPEND_SYSTEM.md injection on/off via profile config.
 *
 * Covers the pure resolver (default/true/false/invalid) and the real
 * `apply()` wire path: with `appendSystem: false`, the agent-scoped `setup`
 * callback must NOT register a systemPrompt section and must log an info line,
 * while default/true still register with order 200. The fake host is structural
 * only (no @deepseek-ai import) — same discipline as append-setup.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { Config, apply, resolveAppendSystemEnabled } from '../src/index'
import type { SystemPromptSectionLike } from '../src/index'

const STDIO_SWITCH = 'DSH_OPENTUI_BRIDGE_STDIO'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

describe('resolveAppendSystemEnabled', () => {
  test('defaults to true for missing/invalid config', () => {
    expect(resolveAppendSystemEnabled(undefined)).toBe(true)
    expect(resolveAppendSystemEnabled(null)).toBe(true)
    expect(resolveAppendSystemEnabled('nope')).toBe(true)
    expect(resolveAppendSystemEnabled({})).toBe(true)
  })
  test('true and false are honored; string "false" is not', () => {
    expect(resolveAppendSystemEnabled({ appendSystem: true })).toBe(true)
    expect(resolveAppendSystemEnabled({ appendSystem: false })).toBe(false)
    expect(resolveAppendSystemEnabled({ appendSystem: 'false' })).toBe(true)
  })
  test('unwraps schemastery Volatile refs from Config(...) and preserves strict !== false', () => {
    expect(resolveAppendSystemEnabled(Config({ appendSystem: false }))).toBe(false)
    expect(resolveAppendSystemEnabled(Config({ appendSystem: true }))).toBe(true)
    expect(resolveAppendSystemEnabled(Config({}))).toBe(true)
    expect(resolveAppendSystemEnabled({ appendSystem: { get: () => 'false' } })).toBe(true)
  })
})

describe('Config (the host-facing config schema)', () => {
  // dsh-settings only lets the /settings surface write to a plugin whose
  // entry exposes `runtime.Config`, and only to a `.volatile()` path. Without
  // this export the real client answered every toggle with
  // `✘ No configurable plugin entry "dsh-opentui-bridge"`.
  //
  // NOTE on shape: `Config.toJSON()` is NOT the object tree — it is a
  // `{uid, refs}` table where `refs[uuid].dict.appendSystem` is an INDEX into
  // `refs`, not the field object. So the assertions read `Config.dict`
  // directly, which is what dsh-settings' own `schema.ts` does
  // (`schema.dict[key]` in `volatileForm` / `isVolatilePath`).
  test('declares exactly one field, appendSystem, as a volatile boolean', () => {
    expect(Config).toBeDefined()
    // dsh-settings' private `schema()` gate: `'toJSON' in schema`
    expect(typeof (Config as unknown as { toJSON: unknown }).toJSON).toBe('function')

    const node = Config as unknown as {
      type: string
      dict: Record<string, { type: string; meta?: { volatile?: boolean; default?: unknown } }>
    }
    expect(node.type).toBe('object')
    expect(Object.keys(node.dict).sort()).toEqual(['appendSystem'])
    expect(node.dict.appendSystem?.type).toBe('boolean')
    // `.volatile()` is what makes the path writable live; without it
    // dsh-settings throws `Plugin entry "…" has no volatile fields`.
    expect(node.dict.appendSystem?.meta?.volatile).toBe(true)
  })
  test('appendSystem defaults to true (same as the resolver reading an absent value)', () => {
    const node = Config as unknown as { dict: Record<string, { meta?: { default?: unknown } }> }
    expect(node.dict.appendSystem?.meta?.default).toBe(true)
  })
})

interface Harness {
  sections: SystemPromptSectionLike[]
  infos: unknown[][]
  waitFor(id: number): Promise<Record<string, any>>
  send(frame: unknown): void
}

function makeHarness(config: unknown): Harness {
  const previousSwitch = process.env[STDIO_SWITCH]
  process.env[STDIO_SWITCH] = '1'
  const originalWrite = process.stdout.write.bind(process.stdout)
  const frames: string[] = []
  process.stdout.write = function (this: unknown, chunk: any, ...rest: any[]) {
    frames.push(String(chunk))
    return originalWrite(chunk, ...rest)
  } as typeof process.stdout.write
  const stdinListeners: Record<string, Array<(...args: any[]) => void>> = {}
  const fakeStdin = {
    setEncoding() {},
    on(name: string, fn: (...args: any[]) => void) { (stdinListeners[name] ||= []).push(fn); return fakeStdin },
    off(name: string, fn: (...args: any[]) => void) { stdinListeners[name] = (stdinListeners[name] || []).filter((f) => f !== fn); return fakeStdin },
    once(name: string, fn: (...args: any[]) => void) { (stdinListeners[name] ||= []).push(fn); return fakeStdin },
    pause() { return fakeStdin },
    resume() { return fakeStdin },
  }
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, 'stdin')
  Object.defineProperty(process, 'stdin', { value: fakeStdin, configurable: true })

  const sections: SystemPromptSectionLike[] = []
  const infos: unknown[][] = []
  const agentSp = { section(spec: SystemPromptSectionLike) { sections.push(spec); return () => {} } }
  const agentCtx: any = {
    logger: { info(...a: unknown[]) { infos.push(a) }, warn() {}, error() {}, debug() {} },
    effect() { return {} },
    get(name: string) { return name === 'systemPrompt' ? agentSp : undefined },
  }
  const agent = { status: 'idle', session: { seq: 0 }, followup() {}, steer() {}, cancel() {}, whenIdle() { return new Promise<void>(() => {}) } }
  const agents = {
    async create(options: Record<string, any>) {
      if (typeof options.setup === 'function') await options.setup(agentCtx, agent)
      return { agent, dispose: async () => {} }
    },
    async resume(options: Record<string, any>) {
      if (typeof options.setup === 'function') await options.setup(agentCtx, agent)
      return { agent, dispose: async () => {} }
    },
    get() { return undefined },
  }
  let disposeBridge: (() => void) | undefined
  const ctx: any = {
    logger: { info(...a: unknown[]) { infos.push(a) }, warn() {}, error() {}, debug() {} },
    effect(execute: () => () => void) { disposeBridge = execute(); return { dispose: () => disposeBridge?.() } },
    on() { return () => {} },
    get(name: string) { return name === 'agents' ? agents : undefined },
    agents,
  }
  apply(ctx, config)
  cleanups.push(() => {
    try { disposeBridge?.() } catch { /* torn down */ }
    process.stdout.write = originalWrite
    if (stdinDescriptor) Object.defineProperty(process, 'stdin', stdinDescriptor)
    else delete (process as any).stdin
    if (previousSwitch === undefined) delete process.env[STDIO_SWITCH]
    else process.env[STDIO_SWITCH] = previousSwitch
  })
  const latest = (id: number): Record<string, any> | undefined => {
    for (let i = frames.length - 1; i >= 0; i--) {
      try { const f = JSON.parse(frames[i]); if (f?.id === id) return f } catch { /* noise */ }
    }
    return undefined
  }
  return {
    sections,
    infos,
    send(frame: unknown) { for (const fn of stdinListeners['data'] || []) fn(`${JSON.stringify(frame)}\n`) },
    async waitFor(id: number) {
      const deadline = Date.now() + 2000
      for (;;) {
        const f = latest(id)
        if (f !== undefined) return f
        if (Date.now() > deadline) throw new Error(`no reply for id=${id}`)
        await sleep(1)
      }
    },
  }
}

describe('appendSystem wire-level toggle', () => {
  test('default config and explicit true still register the append section (order 200)', async () => {
    for (const config of [{}, { appendSystem: true }]) {
      const h = makeHarness(config)
      h.send({ id: 1, method: 'session.open', params: { mode: 'new' } })
      expect((await h.waitFor(1)).ok).toBe(true)
      expect(h.sections).toHaveLength(1)
      expect(h.sections[0]!.order).toBe(200)
    }
  })
  test('appendSystem:false registers no section, throws nothing, and logs the reason', async () => {
    const h = makeHarness({ appendSystem: false })
    h.send({ id: 2, method: 'session.open', params: { mode: 'new' } })
    expect((await h.waitFor(2)).ok).toBe(true)
    expect(h.sections).toHaveLength(0)
    expect(h.infos.some((a) => a.join(' ').includes('appendSystem disabled'))).toBe(true)
  })
  test('appendSystem:false also suppresses the resume path', async () => {
    const h = makeHarness({ appendSystem: false })
    h.send({ id: 3, method: 'session.open', params: { mode: 'resume', id: 'existing-session' } })
    expect((await h.waitFor(3)).ok).toBe(true)
    expect(h.sections).toHaveLength(0)
  })
  test('Config({ appendSystem: false }) volatile wrapper suppresses registration on session.open', async () => {
    const h = makeHarness(Config({ appendSystem: false }))
    h.send({ id: 4, method: 'session.open', params: { mode: 'new' } })
    expect((await h.waitFor(4)).ok).toBe(true)
    expect(h.sections).toHaveLength(0)
    expect(h.infos.some((a) => a.join(' ').includes('appendSystem disabled'))).toBe(true)
  })
  test('volatile ref flips dynamically across session.open calls without remounting', async () => {
    let enabled = true
    const h = makeHarness({ appendSystem: { get: () => enabled } })
    h.send({ id: 5, method: 'session.open', params: { mode: 'new' } })
    expect((await h.waitFor(5)).ok).toBe(true)
    expect(h.sections).toHaveLength(1)

    h.send({ id: 6, method: 'session.close', params: {} })
    expect((await h.waitFor(6)).ok).toBe(true)

    enabled = false
    h.send({ id: 7, method: 'session.open', params: { mode: 'new' } })
    expect((await h.waitFor(7)).ok).toBe(true)
    expect(h.sections).toHaveLength(1)
    expect(h.infos.some((a) => a.join(' ').includes('appendSystem disabled'))).toBe(true)
  })
})
