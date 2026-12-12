// issue #68 — function-level assertions for the comp-L1 surface inventory.
//
// The inventory's commands face previously called `commands.list` with NO
// agentId (BAD_PARAMS "agentId required" -> 0 rows) because it hunted an
// `agentId` field that session.list/session.open never carry. The fix rides
// the L2-proven shape (comp-l2-b1 openSession / comp-l2-b4 openAgentSession):
// agentId = SESSION id. These tests pin the pure helpers behind that shape.
//
// Offline by construction: no host boot, wire replies are fixtures captured
// from live probes (see .proof/issue68/00-preregistered-expected.md BEFORE
// section and comp-l2-b4.mjs openAgentSession).
import { describe, expect, test } from 'bun:test'
import { extractSessionId, groupCommandRows } from './comp-surface.mjs'

const FLOORS = [
  { pkg: '@aiwayds/dsh-llm-stats', short: 'llm-stats', floor: '0.10.5' },
  { pkg: '@aiwayds/dsh-feishu', short: 'feishu', floor: '0.23.0' },
]

describe('comp-surface extractSessionId (issue #68 L2 call shape)', () => {
  test('U1a: session.open bare result {sessionId} -> [sessionId, true]', () => {
    const open = { id: 4, ok: true, result: { sessionId: 's-open-1', journalCursor: 3 } }
    expect(extractSessionId(open, undefined)).toEqual(['s-open-1', true])
  })

  test('U1b: value-wrapped result -> [sessionId, true]', () => {
    const open = { id: 4, ok: true, result: { value: { sessionId: 's-open-2' } } }
    expect(extractSessionId(open, undefined)).toEqual(['s-open-2', true])
  })

  test('U1c: nested {session:{id}} -> [sessionId, true]', () => {
    const open = { id: 4, ok: true, result: { session: { id: 's-open-3' } } }
    expect(extractSessionId(open, undefined)).toEqual(['s-open-3', true])
  })

  test('U2a: open has no id -> session.list {items:[...]} fallback, openedNew=false', () => {
    const open = { id: 4, ok: false, error: { code: 'ALREADY_OPEN' } }
    const list = { id: 3, ok: true, result: { items: [{ sessionId: 's-list-1', running: false }] } }
    expect(extractSessionId(open, list)).toEqual(['s-list-1', false])
  })

  test('U2b: session.list bare array fallback', () => {
    const open = { id: 4, ok: true, result: {} }
    const list = { id: 3, ok: true, result: [{ id: 's-list-2' }] }
    expect(extractSessionId(open, list)).toEqual(['s-list-2', false])
  })

  test('U3: both replies without ids -> [undefined, false]', () => {
    expect(extractSessionId({ ok: true, result: {} }, { ok: true, result: { items: [{}] } })).toEqual([undefined, false])
    expect(extractSessionId(undefined, undefined)).toEqual([undefined, false])
  })

  test('regression: open replies NEVER carry agentId — the id must come from sessionId', () => {
    // issue #68 observed shape: the dead code path looked for r.agentId here.
    const open = { ok: true, result: { sessionId: 's-x' } }
    expect(open.result.agentId).toBeUndefined()
    expect(extractSessionId(open, undefined)[0]).toBe('s-x')
  })
})

describe('comp-surface groupCommandRows (issue #68 per-plugin command lists)', () => {
  const rows = (defs) => ({ id: 5, ok: true, result: defs.map(([name, owner]) => ({ name, plugin: owner, description: 'd' })) })

  test('U4a: owner full pkg name groups under the pinned companion', () => {
    const raw = rows([['llm-stats', '@aiwayds/dsh-llm-stats'], ['llm-stats day', '@aiwayds/dsh-llm-stats']])
    const grouped = groupCommandRows(raw, FLOORS)
    expect(grouped.get('@aiwayds/dsh-llm-stats')).toEqual(['llm-stats', 'llm-stats day'])
    expect(grouped.get('@aiwayds/dsh-feishu')).toEqual([])
  })

  test('U4b: owner short and dsh-<short> aliases group too', () => {
    const raw = rows([['feishu', 'feishu'], ['feishu-onboard', 'dsh-feishu']])
    const grouped = groupCommandRows(raw, FLOORS)
    expect(grouped.get('@aiwayds/dsh-feishu')).toEqual(['feishu', 'feishu-onboard'])
  })

  test('U4c: nameless rows filtered; unknown owner dropped (kept in probes upstream)', () => {
    const raw = { id: 5, ok: true, result: [{ plugin: '@aiwayds/dsh-llm-stats' }, { name: 'x', plugin: '@aiwayds/dsh-not-pinned' }] }
    const grouped = groupCommandRows(raw, FLOORS)
    expect(grouped.get('@aiwayds/dsh-llm-stats')).toEqual([])
    expect(grouped.get('@aiwayds/dsh-feishu')).toEqual([])
  })

  test('U4d: value-wrapped rows unwrapped; undefined floors tolerated', () => {
    const raw = { id: 5, ok: true, result: { value: [{ name: 'llm-stats', plugin: '@aiwayds/dsh-llm-stats' }] } }
    expect(groupCommandRows(raw, FLOORS).get('@aiwayds/dsh-llm-stats')).toEqual(['llm-stats'])
    expect([...groupCommandRows(raw, undefined).values()].flat()).toEqual([])
  })

  test('U4e: observed 2026-12-12 wire rows have NO owner — name conventions attribute them', () => {
    // live rows: plugin rows {name,description}; built-ins add definitionId
    const raw = { id: 5, ok: true, result: [
      { name: 'llm-stats', description: 'Show LLM usage statistics' },
      { name: 'feishu-onboard', description: '配置飞书机器人' },
      { definitionId: '@aiwayds/dsh-orchestrator', name: 'orchestrator', description: 'Planner → executor loop' },
      { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact', description: 'Compact older conversation history' },
    ] }
    const grouped = groupCommandRows(raw, [
      ...FLOORS,
      { pkg: '@aiwayds/dsh-orchestrator', short: 'orchestrator', floor: '0.1.0' },
    ])
    expect(grouped.get('@aiwayds/dsh-llm-stats')).toEqual(['llm-stats'])
    expect(grouped.get('@aiwayds/dsh-feishu')).toEqual(['feishu-onboard'])
    expect(grouped.get('@aiwayds/dsh-orchestrator')).toEqual(['orchestrator'])
    // non-pinned built-ins (deepseek-ai bundles) stay unattributed
    expect([...grouped.values()].flat()).toEqual(['llm-stats', 'feishu-onboard', 'orchestrator'])
  })

  test('U4f: reverse convention short startsWith name- (observed topics/mcp shapes)', () => {
    const raw = { id: 5, ok: true, result: [
      { name: 'topics', description: 'OKF topic 记忆' },
      { name: 'mcp', description: 'Show MCP status' },
      { name: 'llm-statsx', description: 'boundary guard: must NOT match llm-stats' },
    ] }
    const grouped = groupCommandRows(raw, [
      ...FLOORS,
      { pkg: '@aiwayds/dsh-topics-memory', short: 'topics-memory', floor: '0.1.0' },
      { pkg: '@aiwayds/dsh-mcp-adapter', short: 'mcp-adapter', floor: '0.1.0' },
    ])
    expect(grouped.get('@aiwayds/dsh-topics-memory')).toEqual(['topics'])
    expect(grouped.get('@aiwayds/dsh-mcp-adapter')).toEqual(['mcp'])
    expect(grouped.get('@aiwayds/dsh-llm-stats')).toEqual([])
  })

  test('U4g: explicit owner keys still win over name conventions (strongest evidence first)', () => {
    const raw = { id: 5, ok: true, result: [{ name: 'feishu-onboard', plugin: '@aiwayds/dsh-feishu' }] }
    const grouped = groupCommandRows(raw, FLOORS)
    expect(grouped.get('@aiwayds/dsh-feishu')).toEqual(['feishu-onboard'])
  })

  test('U4h: cross-floor prefix pairs resolve to the LONGEST short, order-independent (review P2)', () => {
    // web-search-tavily-sync startsWith BOTH "web-search-" and
    // "web-search-tavily-" — the genuine ambiguity the old first-hit find
    // resolved by table order.
    const raw = { id: 5, ok: true, result: [
      { name: 'web-search-tavily-sync', description: 'x' },
      { name: 'web-search', description: 'x' },
      { name: 'topics-memory-config', description: 'x' },
    ] }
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
