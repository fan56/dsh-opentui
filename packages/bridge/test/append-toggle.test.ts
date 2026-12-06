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
import { apply, resolveAppendSystemEnabled } from '../src/index'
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
})
