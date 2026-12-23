/**
 * S1 /model — additive unit coverage for the three model W methods wired into
 * createCapHostInvoke. Every case drives the bridge's REAL host adapter with a
 * stub sessionController service (same ctx.get seam used in production); no
 * generated source is copied. Existing assertions are untouched.
 */
import { describe, expect, test } from "bun:test"
import { createCapHostInvoke, CAP_HOST_WIRED_IDS } from "../src/index"
import type { CapMethodId } from "../../../capcontract/types"

const ID = {
  list: "@deepseek-ai/dsh-api-session-controller#session/list",
  catalog: "@deepseek-ai/dsh-api-session-controller#session/modelCatalog",
  select: "@deepseek-ai/dsh-api-session-controller#session/selectModel",
  init: "@deepseek-ai/dsh-api-session-controller#session/initializeDefaultModel",
  // W2-1 round log — OLD unwired sentinel was session/create (verbatim):
  //   unwired: "@deepseek-ai/dsh-api-session-controller#session/create",
  // W2-1 releases session/create into the generic set, so use a genuinely
  // un-wired CapIR id (same sentinel s4 uses) for the NOT_WIRED negative test.
  unwired: "@deepseek-ai/dsh-cordis-host-runner#dynamicCordisRunner/resolveInspectQuery",
} as const

const CATALOG = {
  default: { provider: "p1", model: "m1" },
  routableProviders: ["p1"],
  groups: [{ id: "p1", models: [{ id: "m1", name: "M1" }] }],
  failures: [],
}

function ctxWith(controller: Record<string, unknown> | undefined): never {
  const calls: string[] = []
  const ctx = {
    get: (key: string) => (key === "sessionController" ? controller : undefined),
    __calls: calls,
  }
  return ctx as never
}

function stubController(): Record<string, unknown> {
  return {
    list: async () => ({ items: [] }),
    modelCatalog: async () => CATALOG,
    selectModel: async (r: Record<string, unknown>) => ({
      selected: { provider: r.provider, model: r.model },
    }),
    initializeDefaultModel: async () => undefined,
  }
}

describe("S1 /model — createCapHostInvoke model arms", () => {
  // Slice-local count snapshot (not a frozen base assertion). Old criteria
  // (verbatim): S1 `expect(CAP_HOST_WIRED_IDS).toEqual([ID.list, ID.catalog,
  // ID.select, ID.init])` + `size.toBe(4)`; S2 19 ids (4 + 12 account + 3 creds).
  // S3 expands to 22 (S2 19 + 3 session push streams); S5 adds 2 settings
  // document ids (settings/describe + mutate) → 24; 025-w1b adds 4 ids
  // (session/search + session/fork + subagents/prompt + interruptByUser) → 28. OLD criterion (verbatim):
  // "CAP_HOST_WIRED_IDS = 24 (S1 4 + S2 15 + S3 3 + S5 2), no duplicates" and
  // exact 24-id equality. Kept strict via exact equality — a superset check
  // would be weaker, not stronger.
  test("CAP_HOST_WIRED_IDS = 28 (S1 4 + S2 15 + S3 3 + S5 2 + w1b 4), no duplicates", () => {
    expect(CAP_HOST_WIRED_IDS).toEqual([
      ID.list, ID.catalog, ID.select, ID.init,
      "@deepseek-ai/dsh-api-session-controller#session/search",
      "@deepseek-ai/dsh-api-session-controller#session/fork",
      "@deepseek-ai/dsh-subagent#subagents/prompt",
      "@deepseek-ai/dsh-subagent#subagents/interruptByUser",
      "@deepseek-ai/dsh-api-session-controller#session/observeEvent",
      "@deepseek-ai/dsh-api-session-controller#session/observeState",
      "@deepseek-ai/dsh-api-session-controller#session/observeProjections",
      "@deepseek-ai/dsh-deepseek-account#account/cancelSignIn",
      "@deepseek-ai/dsh-deepseek-account#account/getBalance",
      "@deepseek-ai/dsh-deepseek-account#account/getNotificationContent",
      "@deepseek-ai/dsh-deepseek-account#account/getNotifications",
      "@deepseek-ai/dsh-deepseek-account#account/getProfile",
      "@deepseek-ai/dsh-deepseek-account#account/getState",
      "@deepseek-ai/dsh-deepseek-account#account/hasRunningAccountTasks",
      "@deepseek-ai/dsh-deepseek-account#account/reportNotificationEvent",
      "@deepseek-ai/dsh-deepseek-account#account/signOut",
      "@deepseek-ai/dsh-deepseek-account#account/startSignIn",
      "@deepseek-ai/dsh-deepseek-account#account/watch",
      "@deepseek-ai/dsh-deepseek-account#account/watchExpiry",
      "@deepseek-ai/dsh-api-settings-controller#credentials/describe",
      "@deepseek-ai/dsh-api-settings-controller#credentials/set",
      "@deepseek-ai/dsh-api-settings-controller#credentials/unset",
      "@deepseek-ai/dsh-api-settings-controller#settings/describe",
      "@deepseek-ai/dsh-api-settings-controller#settings/mutate",
    ])
    expect(new Set(CAP_HOST_WIRED_IDS).size).toBe(28)
  })

  test("modelCatalog returns the host catalog verbatim", async () => {
    const invoke = createCapHostInvoke(ctxWith(stubController()))
    expect(await invoke(ID.catalog as CapMethodId, "unary", {})).toEqual(CATALOG)
  })

  test("selectModel forwards a validated request and returns the host selection", async () => {
    const seen: Record<string, unknown>[] = []
    const controller = {
      ...stubController(),
      selectModel: async (r: Record<string, unknown>) => {
        seen.push(r)
        return { selected: { provider: r.provider, model: r.model } }
      },
    }
    const invoke = createCapHostInvoke(ctxWith(controller))
    const out = await invoke(ID.select as CapMethodId, "unary", {
      sessionId: "s-1",
      provider: "p2",
      model: "m2",
      reasoningEffort: "high",
    })
    expect(seen).toEqual([{ sessionId: "s-1", provider: "p2", model: "m2", reasoningEffort: "high" }])
    expect(out).toEqual({ selected: { provider: "p2", model: "m2" } })
  })

  test("selectModel rejects BAD_PARAMS for a missing/empty field (no host call)", async () => {
    let reached = false
    const controller = {
      ...stubController(),
      selectModel: async () => { reached = true; return {} },
    }
    const invoke = createCapHostInvoke(ctxWith(controller))
    for (const params of [{ provider: "p", model: "m" }, { sessionId: "s", model: "m" }, { sessionId: "s", provider: "p", model: "" }]) {
      await expect(invoke(ID.select as CapMethodId, "unary", params)).rejects.toThrow("BAD_PARAMS:")
    }
    expect(reached).toBe(false)
  })

  test("initializeDefaultModel resolves void through the host service", async () => {
    const invoke = createCapHostInvoke(ctxWith(stubController()))
    await expect(invoke(ID.init as CapMethodId, "unary", {})).resolves.toBeUndefined()
  })

  test("wired model id with no sessionController -> NOT_WIRED (no false success)", async () => {
    const invoke = createCapHostInvoke(ctxWith(undefined))
    for (const id of [ID.catalog, ID.select, ID.init]) {
      await expect(invoke(id as CapMethodId, "unary", {})).rejects.toThrow("NOT_WIRED:")
    }
  })

  test("non-wired CapIR id stays NOT_WIRED (膨胀期望面 negative)", async () => {
    // Old criteria (verbatim): S1 /ledger in_wired=4\/257/; S2 /ledger in_wired=19\/257/.
    // S3: 22/257; S5: 24/257; 025-w1b: 28/257 (exact count, still checks the explicit NOT_WIRED text).
    // W2-1 round log — OLD W2-0 base criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=28\/257/
    // W2-1 releases 3 generic ids -> union count 28 + 3 = 31.
    // W2-2 round log — OLD W2-1 criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=31\/257/
    // W2-2 releases 7 pluginManager read ids -> union count 28 + 10 = 38.
    // W2-3 round log — OLD W2-2 criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=38\/257/
    // W2-3 releases 8 pluginManager write ids -> union count 28 + 18 = 46.
    // W2-4 round log — OLD W2-3 criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=46\/257/
    // W2-4 releases 5 directory ids (llm x3 / web / permissionPresets) -> 28 + 23 = 51.
    // W2-5 round log — OLD W2-4 criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=51\/257/
    // W2-5 releases 7 goals ids -> union count 28 + 30 = 58.
    // 026 round log — OLD W2-5 criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=58\/257/
    // 026 releases 1 commands id -> union count 28 + 31 = 59.
    // host-palette round log — OLD 026 criterion kept VERBATIM (do not delete):
    //   /NOT_WIRED:.*ledger in_wired=59\/257/
    // host palette releases commands/list -> union count 28 + 32 = 60.
    const invoke = createCapHostInvoke(ctxWith(stubController()))
    await expect(invoke(ID.unwired as CapMethodId, "unary", {})).rejects.toThrow(
      /NOT_WIRED:.*ledger in_wired=60\/257/,
    )
  })
})

describe("S1 /model — dsh 0.3.0-rc.1 modelController & in-process dsh-base fallback", () => {
  function ctxWithServices(services: Record<string, unknown>): never {
    return {
      get: (key: string) => services[key],
    } as never
  }

  test("modelController.catalog and initializeDefaultModel work when sessionController lacks them (0.3.0-rc.1)", async () => {
    let initCalls = 0
    const rc1SessionController = {
      list: async () => ({ items: [] }),
      selectModel: async (r: Record<string, unknown>) => ({ selected: { provider: r.provider, model: r.model } }),
    }
    const modelController = {
      catalog: async () => CATALOG,
      initializeDefaultModel: async () => { initCalls += 1 },
    }

    for (const services of [
      { sessionController: rc1SessionController, modelController },
      { modelController },
    ]) {
      initCalls = 0
      const invoke = createCapHostInvoke(ctxWithServices(services))
      expect(await invoke(ID.catalog as CapMethodId, "unary", {})).toEqual(CATALOG)
      await expect(invoke(ID.init as CapMethodId, "unary", {})).resolves.toBeUndefined()
      expect(initCalls).toBe(1)
    }
  })

  test("falls back to dsh-base llm + agentDefaultModel when modelController is absent (opentui-monday inproc)", async () => {
    const rc1SessionController = { list: async () => ({ items: [] }) }
    const llm = {
      listProviders: () => [
        { id: "p1", name: "Provider One" },
        { id: "empty", name: "Empty Provider" },
        { id: "broken", name: "Broken Provider" },
      ],
      listModels: async (providerId: string) => {
        if (providerId === "p1") return [{ id: "m1", name: "Model 1", description: "fast" }]
        if (providerId === "empty") return []
        throw new Error("upstream 503")
      },
      resolveModelInfo: async () => ({
        reasoning: {
          efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }],
          defaultEffort: "high",
        },
      }),
    }
    const agentDefaultModel = {
      currentSelection: () => ({ provider: "p1", model: "m1", reasoningEffort: "high" }),
    }

    const invoke = createCapHostInvoke(ctxWithServices({
      sessionController: rc1SessionController,
      llm,
      agentDefaultModel,
    }))
    const out = await invoke(ID.catalog as CapMethodId, "unary", {})
    expect(out).toEqual({
      default: { provider: "p1", model: "m1", reasoningEffort: "high" },
      routableProviders: ["p1"],
      groups: [{
        id: "p1",
        name: "Provider One",
        models: [{
          id: "m1",
          name: "Model 1",
          description: "fast",
          reasoning: {
            efforts: [{ id: "low", name: "Low" }, { id: "high", name: "High" }],
            defaultEffort: "high",
          },
        }],
      }],
      failures: [{ id: "broken", name: "Broken Provider", message: "upstream 503" }],
    })
  })

  test("in-process initializeDefaultModel skips when an API-key provider is configured, otherwise saves deepseek-account default", async () => {
    const saved: Array<Record<string, unknown>> = []
    const makeLlm = () => ({
      listProviders: () => [{ id: "deepseek-account", name: "DeepSeek Account" }],
      listModels: async () => [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
      resolveModelInfo: async () => ({
        reasoning: {
          efforts: [{ id: "medium", name: "Medium" }],
          defaultEffort: "medium",
        },
      }),
      listConfigurableProviders: () => [{
        provider: "deepseek",
        settingsNs: "llm-deepseek",
        settingsPath: [],
      }],
    })
    const makeDefaults = () => ({
      currentSelection: () => ({ provider: "other", model: "x" }),
      saveSelection: async (sel: Record<string, unknown>) => { saved.push(sel) },
    })

    // 1. Configured API key -> no-op
    const invokeConfigured = createCapHostInvoke(ctxWithServices({
      llm: makeLlm(),
      agentDefaultModel: makeDefaults(),
      settings: {
        describe: () => [{ ns: "llm-deepseek", value: { apiKeyEnv: "DEEPSEEK_API_KEY" } }],
      },
      credentials: {
        describe: () => ({ configured: true, writable: true }),
      },
    }))
    await expect(invokeConfigured(ID.init as CapMethodId, "unary", {})).resolves.toBeUndefined()
    expect(saved).toEqual([])

    // 2. Unconfigured API key -> saves first deepseek-account model with defaultEffort
    const invokeAccount = createCapHostInvoke(ctxWithServices({
      llm: makeLlm(),
      agentDefaultModel: makeDefaults(),
      settings: {
        describe: () => [{ ns: "llm-deepseek", value: { apiKeyEnv: "DEEPSEEK_API_KEY" } }],
      },
      credentials: {
        describe: () => ({ configured: false, writable: true }),
      },
    }))
    await expect(invokeAccount(ID.init as CapMethodId, "unary", {})).resolves.toBeUndefined()
    expect(saved).toEqual([{
      provider: "deepseek-account",
      model: "deepseek-chat",
      reasoningEffort: "medium",
    }])
  })

  test("rc.1 sessionController without modelController or llm still fails cleanly with NOT_WIRED", async () => {
    const invoke = createCapHostInvoke(ctxWithServices({
      sessionController: { list: async () => ({ items: [] }) },
    }))
    for (const id of [ID.catalog, ID.init]) {
      await expect(invoke(id as CapMethodId, "unary", {})).rejects.toThrow("NOT_WIRED:")
    }
  })
})
