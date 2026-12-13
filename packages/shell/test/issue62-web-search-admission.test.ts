/**
 * issue #62 — admission-layer assembly test (offline; stub providers, dummy
 * credentials, no network I/O).
 *
 * Registration is only the first door. In 0.3.0-rc.1 the per-model-step gate is
 * no longer a `when` closure on the definition: each tool lives in an
 * `AgentToolRegistry` that the plugin `include()`s into `ctx.tools`, and the
 * plugin drives `ctx.web.searchReady(provider)` / `ctx.web.fetchReady()`
 * itself, calling `registry.set(agent, [...])` per Agent. This file drives that
 * REAL gate against the REAL dsh-web WebRuntime with stub search/fetch
 * providers (dummy keys), env pinned via DSH_WEB_SEARCH_PROVIDER exactly like
 * the comp-l2-b2 legs:
 *   - gate open  → web_search stays in the model-step tool table;
 *   - provider cannot authenticate → web_search is filtered OUT of the model
 *     step while STILL present in the registry, and web_fetch (fetchReady)
 *     stays admitted — the exact "only web_fetch" signature of issue #62.
 *
 * Boundary: the host's per-step filter call shape and real provider readiness
 * live outside this repo and outside these assertions — this file pins only
 * the mechanical conclusions above (gate wiring + searchReady semantics).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { Context } from '@deepseek-ai/cordis'
import { apply, Config as ToolWebConfig } from '@deepseek-ai/dsh-tool-web'
import { WebRuntime } from '@deepseek-ai/dsh-web'

const STUB_LLM_ROUTE = 'b2-stub-gw' // model route id of the stubbed model step
const DUMMY_KEY_ENV = 'DSH_ISSUE62_DUMMY_KEY' // dummy value only; never a real credential

/** One Agent standing for the model step under test; its route is the stub gateway. */
const STUB_AGENT = { id: 'S1', model: { current: () => ({ provider: STUB_LLM_ROUTE }) } }

/** Register the real tool-web plugin over `web`; return the registries it included. */
function registerWebTools(web: WebRuntime) {
  const resolved = ToolWebConfig['~standard'].validate({
    fetch: true, search: true, searchTimeoutMs: 60000,
  }).value
  const included: any[] = []
  const ctx: any = {
    // 0.3.0-rc.1: registrations happen inside fiber effects and reach `ctx.tools`
    // through `include(registry)`; run the effect body eagerly so the tool
    // definitions exist by the time apply() returns.
    effect: (fn: () => unknown) => { const dispose = fn(); return () => { try { (dispose as any)?.() } catch {} } },
    tools: { include: (registry: any) => included.push(registry), get: () => undefined },
    systemPrompt: { section: () => {}, getSectionOrder: () => 0 },
    agents: { list: () => [STUB_AGENT], get: () => STUB_AGENT },
    on: () => {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    web,
  }
  apply(ctx, resolved)
  return { included }
}

/** Fresh real dsh-web runtime; env is read at construction, so set it before calling. */
function makeWebRuntime(): WebRuntime {
  return new WebRuntime(new Context(), {
    searchProvider: { get: () => undefined },
    fetchProvider: { get: () => undefined },
  })
}

/** Names the registries hold unscoped (the first door: registration). */
function registeredNames(registries: any[]): string[] {
  return registries.flatMap((registry) => registry.getAll().map((tool: any) => tool.name))
}

/**
 * Whether the model step for STUB_AGENT admits `name`. The plugin's readiness
 * check runs in the background (checkAll + agent/created), so settle first.
 */
async function admits(registries: any[], name: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5))
  const registry = registries.find((r) => r.getAll().some((tool: any) => tool.name === name))
  return registry.get(name, STUB_AGENT) !== undefined
}

const savedEnv: Record<string, string | undefined> = {}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
})

function pinEnv(key: string, value: string | undefined) {
  savedEnv[key] = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

describe('issue #62 — the per-model-step admission gate over the real dsh-web seam', () => {
  test('pinned stub provider that can authenticate: web_search stays in the model-step tool table', async () => {
    pinEnv(DUMMY_KEY_ENV, 'issue62-dummy') // dummy credential env for the stub provider
    pinEnv('DSH_WEB_SEARCH_PROVIDER', 'issue62-stub-search')
    pinEnv('DSH_WEB_FETCH_PROVIDER', undefined)

    const web = makeWebRuntime()
    web.registerSearchProvider({ id: 'issue62-stub-search', available: () => true, ready: async () => true })
    web.registerFetchProvider({ id: 'issue62-stub-fetch', available: () => true, ready: async () => true })

    const { included } = registerWebTools(web)
    expect(await admits(included, 'web_search')).toBe(true)
    expect(await admits(included, 'web_fetch')).toBe(true)
  })

  test('pinned stub provider that cannot authenticate: web_search filtered from the model step, still in the registry; web_fetch stays (the issue #62 signature)', async () => {
    pinEnv(DUMMY_KEY_ENV, 'issue62-dummy')
    pinEnv('DSH_WEB_SEARCH_PROVIDER', 'issue62-stub-search')
    pinEnv('DSH_WEB_FETCH_PROVIDER', undefined)

    const web = makeWebRuntime()
    web.registerSearchProvider({ id: 'issue62-stub-search', available: () => true, ready: async () => false })
    web.registerFetchProvider({ id: 'issue62-stub-fetch', available: () => true, ready: async () => true })

    const { included } = registerWebTools(web)
    // registered (first door passed — the fix under test) …
    expect(registeredNames(included)).toContain('web_search')
    // … but the model step does not admit it (second door, searchReady false)
    expect(await admits(included, 'web_search')).toBe(false)
    // web_fetch is admitted for the same step — the observed "only web_fetch" shape
    expect(await admits(included, 'web_fetch')).toBe(true)
  })

  test('no provider configured, none registered: the gate stays open (search() fails as a structured error at call time, not at admission)', async () => {
    pinEnv('DSH_WEB_SEARCH_PROVIDER', undefined)
    pinEnv('DSH_WEB_FETCH_PROVIDER', undefined)
    const web = makeWebRuntime()
    const { included } = registerWebTools(web)
    expect(await admits(included, 'web_search')).toBe(true)
  })
})
