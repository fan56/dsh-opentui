/**
 * issue #62 — registration-layer assembly test (offline, no network, no keys).
 *
 * The provisioner's tool-web restore row used to omit the `search` switch, and
 * the shipped append-system preset carried the same shape. This file pins the
 * REGISTRATION gate only: the patch rows state `search: true` explicitly, the
 * real dsh-tool-web Config schema resolves it to true through the exact host
 * validate path, and the real plugin `apply` registers `web_search` in the
 * tool registry. The per-model-step admission gate (`when: searchReady`) is a
 * DIFFERENT door — asserted in issue62-web-search-admission.test.ts.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parseDocument } from 'yaml'
import { apply, Config as ToolWebConfig } from '@deepseek-ai/dsh-tool-web'
import { appendSystemPresetBlock } from '../src/client/append-system'

/** Extract the real `PATCH_TEMPLATE` literal (no import/exec of the provisioner: it has fs side effects). */
function extractRealTemplate(): string {
  const src = readFileSync(new URL('../scripts/provision-inproc-profile.mjs', import.meta.url), 'utf8')
  const marker = 'const PATCH_TEMPLATE = `'
  const start = src.indexOf(marker)
  if (start < 0) throw new Error('PATCH_TEMPLATE not found in provision-inproc-profile.mjs')
  let i = start + marker.length
  let literal = ''
  while (i < src.length) {
    const ch = src[i]
    if (ch === '\\') { literal += src[i] + src[i + 1]; i += 2; continue }
    if (ch === '`') break
    literal += ch
    i += 1
  }
  return new Function(`return \`${literal}\``)() as string
}

/** All top-level patch rows of a parsed patch template, keyed by row id. */
function rowsById(template: string): Map<string, any> {
  const doc = parseDocument(template, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => ({ $js: value }) }] })
  const rows = new Map<string, any>()
  for (const entry of doc.toJS() ?? []) {
    if (entry && typeof entry === 'object' && typeof entry.id === 'string') rows.set(entry.id, entry)
  }
  return rows
}

describe('issue #62 — tool-web restore row states the search switch explicitly', () => {
  test('provisioner PATCH_TEMPLATE tool-web row: disabled:false + config {fetch,search,searchTimeoutMs}', () => {
    const rows = rowsById(extractRealTemplate())
    const row = rows.get('tool-web')
    expect(row).toBeDefined()
    expect(row.name).toBe('@deepseek-ai/dsh-tool-web')
    expect(row.disabled).toBe(false)
    expect(row.config).toEqual({ fetch: true, search: true, searchTimeoutMs: 60000 })
  })

  test('append-system preset block tool-web row: config carries search:true (issue #62 third supply)', () => {
    const doc = parseDocument(appendSystemPresetBlock())
    const insert = (doc.toJS() as any[]).find((e) => e?.insert)
    const preset = insert.insert[0]
    expect(preset.id).toBe('preset-opentui-append-system')
    const webRow = preset.config.plugins.find((p: any) => p?.id === 'tool-web')
    expect(webRow).toBeDefined()
    expect(webRow.name).toBe('@deepseek-ai/dsh-tool-web')
    expect(webRow.config.search).toBe(true)
    expect(webRow.config.fetch).toBe(true)
    expect(webRow.config.searchTimeoutMs).toBe(60000)
  })

  test('real dsh-tool-web Config schema over the restore-row config resolves search===true (host validate path)', () => {
    const row = rowsById(extractRealTemplate()).get('tool-web')
    const result = ToolWebConfig['~standard'].validate(row.config)
    expect(result.value.search).toBe(true)
    expect(result.value.fetch).toBe(true)
  })

  test('negative control: the pre-fix omitted search key still resolves true via the schema default (pinned probe)', () => {
    // The pre-fix restore-row config. The schema default itself is NOT broken —
    // this turns the manual probe behind the PR narrative into a permanent CI
    // nail: an omitted key resolves search===true, so the fix's explicit
    // search:true is about config-layer determinism, not a broken default.
    const result = ToolWebConfig['~standard'].validate({ fetch: true, searchTimeoutMs: 60000 })
    expect(result.value.search).toBe(true)
    expect(result.value.fetch).toBe(true)
    expect(result.value.searchTimeoutMs).toBe(60000)
  })

  test('real plugin apply() registers web_search AND web_fetch in the tool registry (registration layer)', () => {
    const row = rowsById(extractRealTemplate()).get('tool-web')
    const resolved = ToolWebConfig['~standard'].validate(row.config).value
    // 0.3.0-rc.1 seam: apply() no longer calls `ctx.tools.register(def, meta)`. Each
    // tool is registered into its own `AgentToolRegistry` inside a fiber effect and
    // then handed to `ctx.tools.include(registry)`. The registration door is the
    // same — the tools must reach the registry — so collect what `include` receives.
    const included: any[] = []
    const ctx: any = {
      effect: (fn: () => unknown) => { const dispose = fn(); return () => { try { (dispose as any)?.() } catch {} } },
      tools: { include: (registry: any) => included.push(registry), get: () => undefined },
      systemPrompt: { section: () => {}, getSectionOrder: () => 0 },
      agents: { list: () => [], get: () => undefined },
      on: () => {},
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    }
    apply(ctx, resolved)
    const names = included.flatMap((registry) => registry.getAll().map((tool: any) => tool.name))
    expect(names).toContain('web_search')
    expect(names).toContain('web_fetch')
  })
})
