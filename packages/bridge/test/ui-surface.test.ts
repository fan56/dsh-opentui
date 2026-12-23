/**
 * Bridge host-side Tier-A `ctx.uiSurface` registry and Tier-B manifest
 * discovery tests (Phase 2, ADR-0015).
 */
import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUiSurfaceRegistry, discoverProfileUiPlugins } from '../src/ui-surface.ts'
import { SURFACE_MAX_DOCK_LINES, SURFACE_PROTOCOL_VERSION } from '../../ui-protocol/src/index.ts'

describe('createUiSurfaceRegistry (Tier A)', () => {
  test('registers status, dock, panel, card, settings, command and returns full snapshot', async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = []
    const warns: string[] = []
    const reg = createUiSurfaceRegistry({
      emitEvent: (type, payload) => events.push({ type, payload }),
      logger: { warn: (m) => warns.push(String(m)) },
      coalesceMs: 0,
    })
    const plugin = reg.forPlugin('@aiwayds/dsh-llm-stats')

    const statusDisp = plugin.registerStatus({ id: 'cache', text: 'CH 92%', tone: 'success', priority: 10 })
    plugin.upsertDock({
      id: 'stats',
      title: 'Stats',
      maxLines: 99, // must be clamped to SURFACE_MAX_DOCK_LINES
      blocks: [{ type: 'text', text: 'hello' }],
    })
    const panelDisp = plugin.registerPanel({
      id: 'overview',
      title: 'Overview',
      blocks: [{ type: 'kv', rows: [{ key: 'hit', value: '92%' }] }],
      onAction: (actionId, payload) => ({ handled: actionId, payload }),
    })
    plugin.upsertTranscriptCard('s-1', {
      id: 'c-1',
      title: 'Summary',
      blocks: [{ type: 'progress', done: 2, total: 3 }],
    })
    plugin.registerSettingsSection({
      id: 'sec',
      title: 'Stats',
      blocks: [{ type: 'divider' }],
      onAction: () => 'saved',
    })
    plugin.registerCommand({
      id: 'cmd',
      command: 'stats',
      description: 'show stats',
      onExecute: (args) => `ran:${args}`,
    })

    const snap = (await reg.handleRpc('surface.snapshot')) as Record<string, any>
    expect(snap.protocolVersion).toBe(SURFACE_PROTOCOL_VERSION)
    expect(snap.statuses).toHaveLength(1)
    expect(snap.docks[0].data.maxLines).toBe(SURFACE_MAX_DOCK_LINES)
    expect(snap.panels).toHaveLength(1)
    expect(snap.transcriptCards).toHaveLength(1)
    expect(snap.settingsSections).toHaveLength(1)
    expect(snap.commands).toHaveLength(1)

    expect(
      await reg.handleRpc('surface.action', {
        pluginId: '@aiwayds/dsh-llm-stats',
        kind: 'panel',
        id: 'overview',
        actionId: 'refresh',
        payload: { force: true },
      }),
    ).toEqual({ ok: true, result: { handled: 'refresh', payload: { force: true } } })

    expect(
      await reg.handleRpc('surface.action', {
        pluginId: '@aiwayds/dsh-llm-stats',
        kind: 'command',
        id: 'cmd',
        actionId: 'exec',
        payload: 'today',
      }),
    ).toEqual({ ok: true, result: 'ran:today' })

    statusDisp.dispose()
    panelDisp.dispose()
    expect(events.some((e) => e.type === 'surface.remove' && e.payload.kind === 'status')).toBe(true)
    expect(events.some((e) => e.type === 'surface.remove' && e.payload.kind === 'panel')).toBe(true)
    expect(warns).toHaveLength(0)
    reg.dispose()
  })

  test('enforces payload byte quota and isolates throwing plugin callbacks', async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = []
    const warns: string[] = []
    const reg = createUiSurfaceRegistry({
      emitEvent: (type, payload) => events.push({ type, payload }),
      logger: { warn: (m) => warns.push(String(m)) },
      coalesceMs: 0,
      maxPayloadBytes: 256,
    })
    const plugin = reg.forPlugin('noisy')
    plugin.upsertDock({
      id: 'big',
      blocks: [{ type: 'text', text: 'x'.repeat(500) }],
    })
    expect(events).toHaveLength(0)
    expect(warns.length).toBe(1)

    plugin.registerPanel({
      id: 'boom',
      title: 'Boom',
      onAction: () => {
        throw new Error('plugin exploded')
      },
    })
    const res = await reg.handleRpc('surface.action', {
      pluginId: 'noisy',
      kind: 'panel',
      id: 'boom',
      actionId: 'go',
    })
    expect(res).toEqual({ ok: false, error: 'plugin exploded' })

    plugin.onSessionReplay(['plugin:noisy/'], () => {
      throw new Error('replay boom')
    })
    const replay = await reg.handleRpc('surface.replay', {
      sessionId: 's-1',
      records: [{ type: 'plugin:noisy/tick', data: {} }],
    })
    expect(replay).toEqual({ cards: [], docks: [] })
    reg.dispose()
  })

  test('coalesces rapid upserts and cancels pending upsert on remove', async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = []
    const reg = createUiSurfaceRegistry({
      emitEvent: (type, payload) => events.push({ type, payload }),
      logger: { warn: () => {} },
      coalesceMs: 25,
    })
    const plugin = reg.forPlugin('fast')
    plugin.upsertDock({ id: 'd', blocks: [{ type: 'text', text: 'v1' }] })
    plugin.upsertDock({ id: 'd', blocks: [{ type: 'text', text: 'v2' }] })
    plugin.upsertDock({ id: 'd', blocks: [{ type: 'text', text: 'v3' }] })
    expect(events).toHaveLength(0)
    await new Promise((r) => setTimeout(r, 60))
    expect(events).toHaveLength(1)
    expect((events[0]!.payload.data as any).blocks[0].text).toBe('v3')

    plugin.upsertDock({ id: 'd', blocks: [{ type: 'text', text: 'stale' }] })
    plugin.removeDock('d')
    await new Promise((r) => setTimeout(r, 60))
    expect(events.map((e) => e.type)).toEqual(['surface.upsert', 'surface.remove'])
    reg.dispose()
  })

  test('exposes forPlugin on service instances and dispatches global and scoped dock actions', async () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = []
    const reg = createUiSurfaceRegistry({
      emitEvent: (type, payload) => events.push({ type, payload }),
      logger: { warn: () => {} },
      coalesceMs: 0,
    })

    const scoped = reg.service.forPlugin!('@aiwayds/dsh-orchestrator')
    scoped.upsertDock({
      id: 'status',
      scope: { sessionId: 's-42' },
      blocks: [{ type: 'text', text: 'Planner' }],
      actions: [{ id: 'inspect', label: 'Inspect' }],
      onAction: (actionId, payload, sessionId) => ({ actionId, payload, sessionId }),
    })
    scoped.upsertDock({
      id: 'global-dock',
      blocks: [{ type: 'text', text: 'Global' }],
      actions: [{ id: 'ping', label: 'Ping' }],
      onAction: (actionId) => ({ actionId }),
    })

    const snap = (await reg.handleRpc('surface.snapshot')) as Record<string, any>
    expect(snap.docks.every((d: any) => d.pluginId === '@aiwayds/dsh-orchestrator')).toBe(true)
    expect(snap.docks.every((d: any) => !('onAction' in d.data))).toBe(true)

    expect(
      await reg.handleRpc('surface.action', {
        pluginId: '@aiwayds/dsh-orchestrator',
        kind: 'dock',
        id: 'status',
        actionId: 'inspect',
        payload: { tab: 'tasks' },
        sessionId: 's-42',
      }),
    ).toEqual({ ok: true, result: { actionId: 'inspect', payload: { tab: 'tasks' }, sessionId: 's-42' } })

    expect(
      await reg.handleRpc('surface.action', {
        pluginId: '@aiwayds/dsh-orchestrator',
        kind: 'dock',
        id: 'global-dock',
        actionId: 'ping',
      }),
    ).toEqual({ ok: true, result: { actionId: 'ping' } })

    scoped.removeDock('status', { sessionId: 's-42' })
    expect(
      await reg.handleRpc('surface.action', {
        pluginId: '@aiwayds/dsh-orchestrator',
        kind: 'dock',
        id: 'status',
        actionId: 'inspect',
        sessionId: 's-42',
      }),
    ).toEqual({ ok: false, error: 'no dock action handler for @aiwayds/dsh-orchestrator/status' })

    reg.dispose()
  })
})

describe('discoverProfileUiPlugins (Tier B trust & path-traversal guard)', () => {
  test('discovers valid manifests and rejects invalid apiVersion, missing entry, and traversal', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-ui-discover-'))
    try {
      const outside = join(root, 'evil.js')
      writeFileSync(outside, 'export default {}')
      const profileDir = join(root, 'profile')
      const nm = join(profileDir, 'node_modules')
      mkdirSync(nm, { recursive: true })

      writeFileSync(
        join(profileDir, 'package.json'),
        JSON.stringify({
          dependencies: {
            'good-plugin': '1.0.0',
            'bad-api': '1.0.0',
            'traversal-plugin': '1.0.0',
            'symlink-escape': '1.0.0',
            'missing-entry': '1.0.0',
          },
        }),
      )

      // good
      mkdirSync(join(nm, 'good-plugin', 'dist'), { recursive: true })
      writeFileSync(join(nm, 'good-plugin', 'dist', 'ui.js'), 'export default {}')
      writeFileSync(
        join(nm, 'good-plugin', 'package.json'),
        JSON.stringify({
          name: 'good-plugin',
          version: '1.2.3',
          dsh: { opentui: { apiVersion: 1, entry: './dist/ui.js', slots: ['session.dock'] } },
        }),
      )

      // bad apiVersion
      mkdirSync(join(nm, 'bad-api'), { recursive: true })
      writeFileSync(join(nm, 'bad-api', 'ui.js'), 'export default {}')
      writeFileSync(
        join(nm, 'bad-api', 'package.json'),
        JSON.stringify({
          name: 'bad-api',
          version: '1.0.0',
          dsh: { opentui: { apiVersion: 0, entry: './ui.js', slots: ['session.dock'] } },
        }),
      )

      // path traversal via ..
      mkdirSync(join(nm, 'traversal-plugin'), { recursive: true })
      writeFileSync(
        join(nm, 'traversal-plugin', 'package.json'),
        JSON.stringify({
          name: 'traversal-plugin',
          version: '1.0.0',
          dsh: { opentui: { apiVersion: 1, entry: '../../evil.js', slots: ['session.dock'] } },
        }),
      )

      // symlink escaping pkgDir
      mkdirSync(join(nm, 'symlink-escape'), { recursive: true })
      symlinkSync(outside, join(nm, 'symlink-escape', 'ui.js'))
      writeFileSync(
        join(nm, 'symlink-escape', 'package.json'),
        JSON.stringify({
          name: 'symlink-escape',
          version: '1.0.0',
          dsh: { opentui: { apiVersion: 1, entry: './ui.js', slots: ['session.dock'] } },
        }),
      )

      // missing entry
      mkdirSync(join(nm, 'missing-entry'), { recursive: true })
      writeFileSync(
        join(nm, 'missing-entry', 'package.json'),
        JSON.stringify({
          name: 'missing-entry',
          version: '1.0.0',
          dsh: { opentui: { apiVersion: 1, entry: './dist/nope.js', slots: ['session.dock'] } },
        }),
      )

      const found = discoverProfileUiPlugins(profileDir)
      expect(found.map((m) => m.pluginId)).toEqual(['good-plugin'])
      expect(found[0]!.version).toBe('1.2.3')
      expect(found[0]!.manifest.slots).toEqual(['session.dock'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
