// CI anchor for the comp-L1 surface inventory helpers (issue #68, review
// P1-2): verify/lib/comp-surface.mjs lives outside packages/*, so the
// parallel runner never scans it and the .mjs test beside it can silently
// rot. This file re-hosts the core assertions inside the shell domain, where
// CI (unit+ft) actually runs — same borrow-into-domain pattern as
// comp-base-predicate.test.ts (PR #79).
//
// Fixtures mirror the LIVE wire shapes observed 2026-12-12 on the pinned
// comp-base (see .proof/issue68/00-preregistered-expected.md): plugin command
// rows are {name, description}; host built-ins add definitionId
// (@deepseek-ai/dsh-command-* / @aiwayds/dsh-<short>); session.open replies
// carry sessionId only (no agentId anywhere on the session face).
import { describe, expect, test } from 'bun:test'
import { extractSessionId, groupCommandRows } from '../../../verify/lib/comp-surface.mjs'

const FLOORS = [
  { pkg: '@aiwayds/dsh-llm-stats', short: 'llm-stats', floor: '0.10.5' },
  { pkg: '@aiwayds/dsh-feishu', short: 'feishu', floor: '0.23.0' },
]

const rows = (defs: Array<Record<string, unknown>>) => ({ id: 5, ok: true, result: defs })

describe('comp-surface extractSessionId (issue #68 L2 call shape)', () => {
  test('session.open bare result {sessionId} -> [sessionId, true]', () => {
    const open = { id: 4, ok: true, result: { sessionId: 's-open-1', journalCursor: 3 } }
    expect(extractSessionId(open, undefined)).toEqual(['s-open-1', true])
  })

  test('value-wrapped result and nested {session:{id}} -> [sessionId, true]', () => {
    expect(extractSessionId({ ok: true, result: { value: { sessionId: 's2' } } }, undefined)).toEqual(['s2', true])
    expect(extractSessionId({ ok: true, result: { session: { id: 's3' } } }, undefined)).toEqual(['s3', true])
  })

  test('open has no id -> session.list {items:[...]} fallback, openedNew=false', () => {
    const open = { id: 4, ok: false, error: { code: 'ALREADY_OPEN' } }
    const list = { id: 3, ok: true, result: { items: [{ sessionId: 's-list-1', running: false }] } }
    expect(extractSessionId(open, list)).toEqual(['s-list-1', false])
  })

  test('both replies without ids -> [undefined, false]', () => {
    expect(extractSessionId({ ok: true, result: {} }, { ok: true, result: { items: [{}] } })).toEqual([undefined, false])
    expect(extractSessionId(undefined, undefined)).toEqual([undefined, false])
  })

  test('regression: open replies NEVER carry agentId — id must come from sessionId', () => {
    const open = { ok: true, result: { sessionId: 's-x' } }
    expect((open.result as Record<string, unknown>).agentId).toBeUndefined()
    expect(extractSessionId(open, undefined)[0]).toBe('s-x')
  })
})

describe('comp-surface groupCommandRows (issue #68 per-plugin command lists)', () => {
  test('live wire rows have NO owner — name conventions attribute them', () => {
    const raw = rows([
      { name: 'llm-stats', description: 'Show LLM usage statistics' },
      { name: 'feishu-onboard', description: '配置飞书机器人' },
      { definitionId: '@aiwayds/dsh-orchestrator', name: 'orchestrator', description: 'Planner → executor loop' },
      { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact', description: 'Compact older conversation history' },
    ])
    const grouped = groupCommandRows(raw, [
      ...FLOORS,
      { pkg: '@aiwayds/dsh-orchestrator', short: 'orchestrator', floor: '0.1.0' },
    ])
    expect(grouped.get('@aiwayds/dsh-llm-stats')).toEqual(['llm-stats'])
    expect(grouped.get('@aiwayds/dsh-feishu')).toEqual(['feishu-onboard'])
    expect(grouped.get('@aiwayds/dsh-orchestrator')).toEqual(['orchestrator'])
    // non-pinned host built-ins stay unattributed
    expect([...grouped.values()].flat()).toEqual(['llm-stats', 'feishu-onboard', 'orchestrator'])
  })

  test('prefix boundary: llm-statsx must NOT match llm-stats; reverse convention topics->topics-memory', () => {
    const raw = rows([
      { name: 'llm-statsx', description: 'boundary guard' },
      { name: 'topics', description: 'OKF topic 记忆' },
      { name: 'mcp', description: 'Show MCP status' },
    ])
    const grouped = groupCommandRows(raw, [
      ...FLOORS,
      { pkg: '@aiwayds/dsh-topics-memory', short: 'topics-memory', floor: '0.1.0' },
      { pkg: '@aiwayds/dsh-mcp-adapter', short: 'mcp-adapter', floor: '0.1.0' },
    ])
    expect(grouped.get('@aiwayds/dsh-llm-stats')).toEqual([])
    expect(grouped.get('@aiwayds/dsh-topics-memory')).toEqual(['topics'])
    expect(grouped.get('@aiwayds/dsh-mcp-adapter')).toEqual(['mcp'])
  })

  test('explicit owner keys win over name conventions (strongest evidence first)', () => {
    const raw = rows([{ name: 'feishu-onboard', plugin: '@aiwayds/dsh-feishu' }])
    expect(groupCommandRows(raw, FLOORS).get('@aiwayds/dsh-feishu')).toEqual(['feishu-onboard'])
  })

  test('cross-floor prefix pairs resolve to the LONGEST short, order-independent (review P2)', () => {
    // web-search-tavily-sync startsWith BOTH "web-search-" and
    // "web-search-tavily-" — the genuine ambiguity the old first-hit find
    // resolved by table order.
    const raw = rows([
      { name: 'web-search-tavily-sync', description: 'x' },
      { name: 'web-search', description: 'x' },
      { name: 'topics-memory-config', description: 'x' },
    ])
    const grouped = groupCommandRows(raw, [
      // tavily FIRST on purpose: resolution must not depend on table order
      { pkg: '@aiwayds/dsh-web-search-tavily', short: 'web-search-tavily', floor: '0.1.0' },
      { pkg: '@aiwayds/dsh-web-search', short: 'web-search', floor: '0.1.0' },
      { pkg: '@aiwayds/dsh-topics', short: 'topics', floor: '0.1.0' },
      { pkg: '@aiwayds/dsh-topics-memory', short: 'topics-memory', floor: '0.1.0' },
    ])
    expect(grouped.get('@aiwayds/dsh-web-search-tavily')).toEqual(['web-search-tavily-sync'])
    expect(grouped.get('@aiwayds/dsh-web-search')).toEqual(['web-search'])
    expect(grouped.get('@aiwayds/dsh-topics-memory')).toEqual(['topics-memory-config'])
    expect(grouped.get('@aiwayds/dsh-topics')).toEqual([])
  })
})
