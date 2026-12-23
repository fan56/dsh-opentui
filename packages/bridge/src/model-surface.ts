/**
 * dsh 0.3.0-rc.1 model catalog / default-model resolution surface.
 *
 * 0.3.0 moved `modelCatalog` and `initializeDefaultModel` out of
 * `@deepseek-ai/dsh-api-session-controller` into `ModelController`
 * (`@deepseek-ai/dsh-api-settings-controller`). Stock `opentui-monday`
 * in-process profiles mount `dsh-base` (`llm`, `agentDefaultModel`,
 * `settings`, `credentials`) without `dsh-api-settings-controller`, so this
 * module resolves `ctx.modelController` first, keeps legacy
 * `sessionController` methods for older hosts/tests, and falls back to
 * `dsh-base`'s `llm` + `agentDefaultModel` (with redacted `settings` +
 * `credentials` checks — no secret value is ever read).
 */

export interface ModelSelectionLike {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ModelReasoningEffortLike {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export interface ModelReasoningLike {
  readonly efforts: readonly ModelReasoningEffortLike[]
  readonly defaultEffort?: string
}

export interface ModelCatalogModelLike {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoningLike
  readonly badge?: unknown
}

export interface ModelProviderGroupLike {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModelLike[]
}

export interface BuiltModelCatalogLike {
  default: ModelSelectionLike
  routableProviders: readonly string[]
  groups: readonly ModelProviderGroupLike[]
  failures: readonly { readonly id: string; readonly name: string; readonly message: string }[]
}

export interface ModelCatalogLike {
  default: ModelSelectionLike
  routableProviders?: readonly string[]
  groups?: readonly { id?: unknown; name?: unknown; models?: readonly unknown[] }[]
  failures?: readonly unknown[]
}

export interface ModelControllerLike {
  catalog?(): Promise<ModelCatalogLike>
  initializeDefaultModel?(): Promise<void>
}

export interface DefaultModelSurfaceLike {
  currentSelection(): ModelSelectionLike
  saveSelection?(selection: ModelSelectionLike): Promise<void>
}

export interface LlmCatalogServiceLike {
  listProviders(): readonly { readonly id: string; readonly name: string }[]
  listModels(providerId: string): Promise<readonly {
    readonly id: string
    readonly name: string
    readonly description?: string
    readonly badge?: unknown
  }[]>
  resolveModelInfo?(providerId: string, modelId: string): Promise<{
    readonly reasoning?: {
      readonly efforts: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
      readonly defaultEffort?: string
    }
  }>
  listConfigurableProviders?(): readonly {
    readonly provider: string
    readonly settingsNs: string
    readonly settingsPath: readonly string[]
  }[]
}

export interface ModelSurfaceContextLike {
  get?(name: string, strict?: boolean): unknown
  modelController?: ModelControllerLike
  llm?: LlmCatalogServiceLike
}

export interface ModelSurfaceDeps {
  resolveSessionController: () => {
    modelCatalog?(): Promise<ModelCatalogLike>
    initializeDefaultModel?(): Promise<void>
  } | undefined
  resolveDefaultModel: () => DefaultModelSurfaceLike | undefined
  resolveSettingsSurface: () => { describe?(): { namespaces?: unknown[] } | Promise<{ namespaces?: unknown[] }> } | undefined
  resolveCredentialsSurface: () => {
    describe?(refs: string[]): Promise<Record<string, { configured?: boolean }>>
  } | undefined
}

function resolveOptionalService(ctx: ModelSurfaceContextLike, key: 'modelController' | 'llm'): unknown {
  try {
    const svc = typeof ctx.get === 'function' ? ctx.get(key) : undefined
    return svc !== undefined ? svc : ctx[key]
  } catch {
    return undefined
  }
}

export function resolveModelController(ctx: ModelSurfaceContextLike): ModelControllerLike | undefined {
  const svc = resolveOptionalService(ctx, 'modelController')
  return svc !== undefined && typeof svc === 'object' ? (svc as ModelControllerLike) : undefined
}

export function resolveLlmService(ctx: ModelSurfaceContextLike): LlmCatalogServiceLike | undefined {
  const svc = resolveOptionalService(ctx, 'llm')
  return svc !== undefined
    && typeof svc === 'object'
    && typeof (svc as LlmCatalogServiceLike).listProviders === 'function'
    && typeof (svc as LlmCatalogServiceLike).listModels === 'function'
    ? (svc as LlmCatalogServiceLike)
    : undefined
}

export async function buildModelCatalogFromHost(
  llm: LlmCatalogServiceLike,
  defaults: DefaultModelSurfaceLike,
): Promise<BuiltModelCatalogLike> {
  const defaultSelection = defaults.currentSelection()
  const providers = llm.listProviders()
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await llm.listModels(provider.id)
      const entries: ModelCatalogModelLike[] = await Promise.all(models.map(async (model) => {
        const resolved = typeof llm.resolveModelInfo === 'function'
          ? await llm.resolveModelInfo(provider.id, model.id)
          : undefined
        let reasoning: ModelReasoningLike | undefined
        if (resolved?.reasoning !== undefined) {
          reasoning = {
            efforts: resolved.reasoning.efforts.map((effort) => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
        }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog
    .flatMap((item) => (item.kind === 'group' ? [item.group] : []))
    .filter((group) => group.models.length > 0)
  return {
    default: { ...defaultSelection },
    routableProviders: groups.map((group) => group.id),
    groups,
    failures: catalog.flatMap((item) => (item.kind === 'failure' ? [item.failure] : [])),
  }
}

async function hasProviderApiKeyFromHost(
  deps: ModelSurfaceDeps,
  llm: LlmCatalogServiceLike,
): Promise<boolean> {
  const settings = deps.resolveSettingsSurface()
  const credentials = deps.resolveCredentialsSurface()
  if (settings === undefined || typeof settings.describe !== 'function'
    || credentials === undefined || typeof credentials.describe !== 'function') {
    throw new Error('models/provider-credentials-unavailable: provider credentials are unavailable')
  }
  const described = await settings.describe()
  const namespaces = Array.isArray(described?.namespaces) ? described.namespaces : []
  const configurable = typeof llm.listConfigurableProviders === 'function'
    ? llm.listConfigurableProviders()
    : []
  for (const provider of configurable) {
    if (provider.provider === 'deepseek-account') continue
    const nsEntry = namespaces.find(
      (entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object'
        && (entry as { ns?: unknown }).ns === provider.settingsNs,
    )
    let profile: unknown = nsEntry?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0) {
      const info = await credentials.describe([ref])
      if (info[ref]?.configured === true) return true
    }
  }
  return false
}

export async function initializeDefaultModelFromHost(
  deps: ModelSurfaceDeps,
  llm: LlmCatalogServiceLike,
  defaults: DefaultModelSurfaceLike,
  saveSelection: (selection: ModelSelectionLike) => Promise<void>,
): Promise<void> {
  const provider = 'deepseek-account'
  if (await hasProviderApiKeyFromHost(deps, llm)) return
  const catalog = await buildModelCatalogFromHost(llm, defaults)
  const models = catalog.groups?.find((group) => group.id === provider)?.models ?? []
  const first = models[0]
  if (first === undefined) {
    throw new Error(`models/provider-models-unavailable: provider "${provider}" has no available models`)
  }
  const saved = defaults.currentSelection()
  if (saved.provider === provider && models.some((listed) => listed.id === saved.model)) {
    return
  }
  const defaultEffort = first.reasoning?.defaultEffort
  await saveSelection({
    provider,
    model: first.id,
    ...(defaultEffort === undefined ? {} : { reasoningEffort: defaultEffort }),
  })
}

export function invokeModelCatalogFromSurface(
  ctx: ModelSurfaceContextLike,
  methodId: string,
  deps: ModelSurfaceDeps,
): Promise<ModelCatalogLike> {
  const modelCtrl = resolveModelController(ctx)
  if (typeof modelCtrl?.catalog === 'function') return modelCtrl.catalog()
  const sessionCtrl = deps.resolveSessionController()
  if (typeof sessionCtrl?.modelCatalog === 'function') return sessionCtrl.modelCatalog()
  const llm = resolveLlmService(ctx)
  const defaults = deps.resolveDefaultModel()
  if (llm !== undefined && defaults !== undefined) {
    return buildModelCatalogFromHost(llm, defaults)
  }
  return Promise.reject(new Error(`NOT_WIRED: modelCatalog unavailable for ${methodId}`))
}

export function invokeInitializeDefaultModelFromSurface(
  ctx: ModelSurfaceContextLike,
  methodId: string,
  deps: ModelSurfaceDeps,
): Promise<void> {
  const modelCtrl = resolveModelController(ctx)
  if (typeof modelCtrl?.initializeDefaultModel === 'function') return modelCtrl.initializeDefaultModel()
  const sessionCtrl = deps.resolveSessionController()
  if (typeof sessionCtrl?.initializeDefaultModel === 'function') return sessionCtrl.initializeDefaultModel()
  const llm = resolveLlmService(ctx)
  const defaults = deps.resolveDefaultModel()
  const saveSelection = defaults?.saveSelection
  if (llm !== undefined && defaults !== undefined && typeof saveSelection === 'function') {
    return initializeDefaultModelFromHost(deps, llm, defaults, saveSelection.bind(defaults))
  }
  return Promise.reject(new Error(`NOT_WIRED: initializeDefaultModel unavailable for ${methodId}`))
}
