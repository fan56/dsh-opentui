/**
 * issue #62 — admission-layer assembly test (offline; stub providers, dummy
 * credentials, no network I/O).
 *
 * Registration is only the first door. The real dsh-tool-web `web_search`
 * definition carries a per-model-step gate
 * `when: ({ modelSelection }) => ctx.web.searchReady(modelSelection.provider)`
 * (lib/index.js:351 in 0.2.2-rc.5). This file drives the REAL gate against the
 * REAL dsh-web WebRuntime with stub search/fetch providers (dummy keys), env
 * pinned via DSH_WEB_SEARCH_PROVIDER exactly like the comp-l2-b2 legs:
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

/** Register the real tool-web plugin with the fixed restore-row config; return the registered defs. */
function registerWebTools() {
  const resolved = ToolWebConfig['~standard'].validate({
    fetch: true, search: true, searchTimeoutMs: 60000,
  }).value
  const registered: Array<{ name: string; def: any; meta: any }> = []
  const ctx: any = {
    tools: { register: (def: any, meta: any) => registered.push({ name: def.name, def, meta }), get: () => undefined },
    systemPrompt: { section: () => {}, getSectionOrder: () => 0 },
    // the `when` closures read ctx.web lazily; assign the real runtime below
  }
  apply(ctx, resolved)
  return { ctx, registered }
}

/** Fresh real dsh-web runtime; env is read at construction, so set it before calling. */
function makeWebRuntime(): WebRuntime {
  return new WebRuntime(new Context(), {
    searchProvider: { get: () => undefined },
    fetchProvider: { get: () => undefined },
  })
}

/** Evaluate the real `when` gate for a model step routed to the stub LLM provider. */
async function gate(meta: any, ctx: any, web: WebRuntime): Promise<boolean> {
  ctx.web = web
  return await meta.when({ modelSelection: { provider: STUB_LLM_ROUTE } })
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

    const { ctx, registered } = registerWebTools()
    const search = registered.find((r) => r.name === 'web_search')!
    const fetchTool = registered.find((r) => r.name === 'web_fetch')!
    expect(await gate(search.meta, ctx, web)).toBe(true)
    expect(await gate(fetchTool.meta, ctx, web)).toBe(true)
  })

  test('pinned stub provider that cannot authenticate: web_search filtered from the model step, still in the registry; web_fetch stays (the issue #62 signature)', async () => {
    pinEnv(DUMMY_KEY_ENV, 'issue62-dummy')
    pinEnv('DSH_WEB_SEARCH_PROVIDER', 'issue62-stub-search')
    pinEnv('DSH_WEB_FETCH_PROVIDER', undefined)

    const web = makeWebRuntime()
    web.registerSearchProvider({ id: 'issue62-stub-search', available: () => true, ready: async () => false })
    web.registerFetchProvider({ id: 'issue62-stub-fetch', available: () => true, ready: async () => true })

    const { ctx, registered } = registerWebTools()
    const search = registered.find((r) => r.name === 'web_search')!
    const fetchTool = registered.find((r) => r.name === 'web_fetch')!
    // registered (first door passed — the fix under test) …
    expect(registered.map((r) => r.name)).toContain('web_search')
    // … but the model step does not admit it (second door, searchReady false)
    expect(await gate(search.meta, ctx, web)).toBe(false)
    // web_fetch is admitted for the same step — the observed "only web_fetch" shape
    expect(await gate(fetchTool.meta, ctx, web)).toBe(true)
  })

  test('no provider configured, none registered: the gate stays open (search() fails as a structured error at call time, not at admission)', async () => {
    pinEnv('DSH_WEB_SEARCH_PROVIDER', undefined)
    pinEnv('DSH_WEB_FETCH_PROVIDER', undefined)
    const web = makeWebRuntime()
    const { ctx, registered } = registerWebTools()
    const search = registered.find((r) => r.name === 'web_search')!
    expect(await gate(search.meta, ctx, web)).toBe(true)
  })
})
