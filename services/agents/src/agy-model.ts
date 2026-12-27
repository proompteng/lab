export const AGY_ORCHESTRATOR_NEON_MODEL = 'gemini-pro-orchestrator-neon'
export const AGY_ORCHESTRATOR_CARBON_MODEL = 'gemini-pro-orchestrator'
export const AGY_ORCHESTRATOR_ARGON_MODEL = 'gemini-pro-orchestrator-argon'

export const DEFAULT_AGY_CLI_MODEL = AGY_ORCHESTRATOR_NEON_MODEL
export const DEFAULT_AGY_CLI_EFFORT: AgyEffort = 'xhigh'
export const DEFAULT_AGY_ADC_MODEL = 'gemini-4-neon'
export const DEFAULT_AGY_ADC_EFFORT: AgyEffort = 'high'

export type AgyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const AGY_EFFORT_VALUES: readonly AgyEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'] as const

const EFFORT_LABELS: Record<AgyEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

type AgyModelFamilySpec = {
  readonly family: string
  readonly displayPrefix: string
  readonly efforts: readonly AgyEffort[]
  readonly defaultPlannerEffort: AgyEffort
  readonly defaultExecutorEffort: AgyEffort
  readonly plannerEligible: boolean
  readonly executorEligible: boolean
}

const AGY_MODEL_FAMILIES: readonly AgyModelFamilySpec[] = [
  {
    family: 'gemini-4-neon',
    displayPrefix: 'Gemini 4 Neon',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultPlannerEffort: 'high',
    defaultExecutorEffort: 'high',
    plannerEligible: true,
    executorEligible: true,
  },
  {
    family: 'gemini-4-carbon',
    displayPrefix: 'Gemini 4 Carbon',
    efforts: ['low', 'medium', 'high'],
    defaultPlannerEffort: 'high',
    defaultExecutorEffort: 'high',
    plannerEligible: true,
    executorEligible: false,
  },
  {
    family: 'gemini-4-hydrogen',
    displayPrefix: 'Gemini 4 Hydrogen',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultPlannerEffort: 'high',
    defaultExecutorEffort: 'high',
    plannerEligible: false,
    executorEligible: true,
  },
  {
    family: 'gemini-4-argon',
    displayPrefix: 'Gemini 4 Argon',
    efforts: ['medium', 'high'],
    defaultPlannerEffort: 'high',
    defaultExecutorEffort: 'high',
    plannerEligible: true,
    executorEligible: false,
  },
  {
    family: 'claude-opus-5-5',
    displayPrefix: 'Claude Opus 5.5',
    efforts: ['low', 'medium', 'high'],
    defaultPlannerEffort: 'high',
    defaultExecutorEffort: 'high',
    plannerEligible: true,
    executorEligible: false,
  },
  {
    family: 'claude-sonnet-5-5',
    displayPrefix: 'Claude Sonnet 5.5',
    efforts: ['low', 'medium', 'high'],
    defaultPlannerEffort: 'high',
    defaultExecutorEffort: 'high',
    plannerEligible: false,
    executorEligible: true,
  },
] as const

type AgyOrchestratorModelSpec = {
  readonly slug: string
  readonly displayName: string
  readonly defaultPlannerFamily: string
}

const AGY_ORCHESTRATOR_MODELS: readonly AgyOrchestratorModelSpec[] = [
  {
    slug: AGY_ORCHESTRATOR_NEON_MODEL,
    displayName: 'Orchestrator (Neon)',
    defaultPlannerFamily: 'gemini-4-neon',
  },
  {
    slug: AGY_ORCHESTRATOR_CARBON_MODEL,
    displayName: 'Orchestrator (Carbon)',
    defaultPlannerFamily: 'gemini-4-carbon',
  },
  {
    slug: AGY_ORCHESTRATOR_ARGON_MODEL,
    displayName: 'Orchestrator (Argon)',
    defaultPlannerFamily: 'gemini-4-argon',
  },
] as const

export type AgyOrchestratorSettings = {
  planner?: string
  executor?: string
}

export type AgyOrchestratorStatus = {
  planner?: string
  executor?: string
  observedPlanner?: string
  observedExecutor?: string
  handoffObserved?: boolean
}

export type ResolvedAgyRoleModel = {
  readonly family: string
  readonly effort: AgyEffort
  readonly slug: string
  readonly displayName: string
  readonly plannerEligible: boolean
  readonly executorEligible: boolean
}

export type ResolvedAgyExecutionConfig = {
  readonly model?: string
  readonly effort?: AgyEffort
  readonly cliEffort?: AgyEffort
  readonly isOrchestrator: boolean
  readonly orchestrator?: AgyOrchestratorSettings
  readonly settings?: Record<string, unknown>
}

const normalizeLookupKey = (value: string): string => value.trim().toLowerCase().replace(/\s+/g, ' ')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

const familyByKey = new Map<string, AgyModelFamilySpec>()
const variantByKey = new Map<string, ResolvedAgyRoleModel>()
const orchestratorByKey = new Map<string, AgyOrchestratorModelSpec>()

for (const spec of AGY_MODEL_FAMILIES) {
  familyByKey.set(normalizeLookupKey(spec.family), spec)
  familyByKey.set(normalizeLookupKey(spec.displayPrefix), spec)
  for (const effort of spec.efforts) {
    const slug = `${spec.family}-${effort}`
    const displayName = `${spec.displayPrefix} (${EFFORT_LABELS[effort]})`
    const resolved: ResolvedAgyRoleModel = {
      family: spec.family,
      effort,
      slug,
      displayName,
      plannerEligible: spec.plannerEligible,
      executorEligible: spec.executorEligible,
    }
    variantByKey.set(normalizeLookupKey(slug), resolved)
    variantByKey.set(normalizeLookupKey(displayName), resolved)
    variantByKey.set(normalizeLookupKey(`${spec.displayPrefix} ${EFFORT_LABELS[effort]}`), resolved)
  }
}

for (const orch of AGY_ORCHESTRATOR_MODELS) {
  orchestratorByKey.set(normalizeLookupKey(orch.slug), orch)
  orchestratorByKey.set(normalizeLookupKey(orch.displayName), orch)
}

export const parseAgyEffort = (value: string | null | undefined, label = 'effort'): AgyEffort | undefined => {
  const trimmed = nonEmptyString(value)
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if ((AGY_EFFORT_VALUES as readonly string[]).includes(lower)) {
    return lower as AgyEffort
  }
  throw new Error(`Invalid AGY ${label} "${trimmed}"; expected one of: ${AGY_EFFORT_VALUES.join(', ')}`)
}

export const lookupAgyOrchestratorSpec = (model: string | null | undefined): AgyOrchestratorModelSpec | null => {
  const trimmed = nonEmptyString(model)
  if (!trimmed) return null
  return orchestratorByKey.get(normalizeLookupKey(trimmed)) ?? null
}

export const isAgyOrchestratorModel = (model: string | null | undefined): boolean =>
  lookupAgyOrchestratorSpec(model) !== null

export const canonicalizeAgyModelIdentifier = (model: string | null | undefined): string | undefined => {
  const trimmed = nonEmptyString(model)
  if (!trimmed) return undefined
  const key = normalizeLookupKey(trimmed)
  const orch = orchestratorByKey.get(key)
  if (orch) return orch.slug
  const variant = variantByKey.get(key)
  if (variant) return variant.slug
  const family = familyByKey.get(key)
  if (family) return family.family
  return trimmed
}

export const parseAgyRoleModel = (
  value: string,
  role: 'planner' | 'executor',
  fallbackEffort?: AgyEffort,
): ResolvedAgyRoleModel => {
  const trimmed = nonEmptyString(value)
  if (!trimmed) {
    throw new Error(`AGY orchestrator ${role} must be a non-empty model name`)
  }
  const key = normalizeLookupKey(trimmed)
  const exactVariant = variantByKey.get(key)
  if (exactVariant) {
    if (role === 'planner' && !exactVariant.plannerEligible) {
      throw new Error(`Model "${exactVariant.slug}" is not a supported AGY orchestrator planner`)
    }
    if (role === 'executor' && !exactVariant.executorEligible) {
      throw new Error(`Model "${exactVariant.slug}" is not a supported AGY orchestrator executor`)
    }
    return exactVariant
  }

  const family = familyByKey.get(key)
  if (family) {
    if (role === 'planner' && !family.plannerEligible) {
      throw new Error(`Model "${family.family}" is not a supported AGY orchestrator planner`)
    }
    if (role === 'executor' && !family.executorEligible) {
      throw new Error(`Model "${family.family}" is not a supported AGY orchestrator executor`)
    }
    const chosenEffort =
      fallbackEffort ?? (role === 'planner' ? family.defaultPlannerEffort : family.defaultExecutorEffort)
    if (!family.efforts.includes(chosenEffort)) {
      throw new Error(
        `Effort "${chosenEffort}" is not supported for AGY ${role} model "${family.family}" (supported: ${family.efforts.join(', ')})`,
      )
    }
    const resolved = variantByKey.get(normalizeLookupKey(`${family.family}-${chosenEffort}`))
    if (!resolved) {
      throw new Error(`Unable to resolve AGY ${role} model "${family.family}" with effort "${chosenEffort}"`)
    }
    return resolved
  }

  throw new Error(
    `Unsupported AGY orchestrator ${role} "${trimmed}"; pass a supported model slug or display name (for example "gemini-4-neon-xhigh" or "Gemini 4 Neon (XHigh)")`,
  )
}

export const isEffortSupportedForAgyModel = (model: string | null | undefined, effort: AgyEffort): boolean => {
  const trimmed = nonEmptyString(model)
  if (!trimmed) return true
  const key = normalizeLookupKey(trimmed)
  const orch = orchestratorByKey.get(key)
  if (orch) {
    const family = familyByKey.get(normalizeLookupKey(orch.defaultPlannerFamily))
    return family ? family.efforts.includes(effort) : true
  }
  const variant = variantByKey.get(key)
  if (variant) return variant.effort === effort
  const family = familyByKey.get(key)
  if (family) return family.efforts.includes(effort)
  return true
}

export const extractAgyStandaloneModelEffort = (model: string | null | undefined): AgyEffort | undefined => {
  const trimmed = nonEmptyString(model)
  if (!trimmed) return undefined
  return variantByKey.get(normalizeLookupKey(trimmed))?.effort
}

const stripOrchestratorFromSettings = (
  settings: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (!settings) return undefined
  if (!('orchestrator' in settings)) return { ...settings }
  const { orchestrator: _ignored, ...rest } = settings
  return Object.keys(rest).length > 0 ? rest : undefined
}

/**
 * Resolves the exact headless CLI flags and `--settings` payload for an `agy-cli` invocation.
 *
 * Verified against `/usr/local/bin/agy` 1.5.18:
 * - Standalone `--effort` is rejected on Orchestrator models (`--effort is not supported for model ...`).
 * - `--settings '{"orchestrator":{"planner":"<Display Name>"}}'` controls planner model & effort;
 *   slug IDs inside `--settings.orchestrator` are silently ignored by `agy` 1.5.18 and fall back to High.
 * - Omitting `orchestrator.executor` keeps AGY's native distinct default executor (`gemini-4-hydrogen-high`)
 *   and real planner/executor handoff.
 */
export const resolveAgyExecutionConfig = (input: {
  readonly model?: string | null
  readonly effort?: string | null
  readonly settings?: Record<string, unknown>
  readonly adcAuth?: boolean
}): ResolvedAgyExecutionConfig => {
  const rawModel = nonEmptyString(input.model)
  const canonicalModel = canonicalizeAgyModelIdentifier(rawModel)
  const requestedEffort = parseAgyEffort(input.effort, 'effort')
  const baseSettings = input.settings ? { ...input.settings } : undefined

  const rawOrchestrator = baseSettings?.orchestrator
  if (rawOrchestrator !== undefined && !isRecord(rawOrchestrator)) {
    throw new Error('agy-cli adapter.settings.orchestrator must be a JSON object when provided')
  }
  const orchestratorRecord = rawOrchestrator && isRecord(rawOrchestrator) ? rawOrchestrator : undefined
  const rawPlanner = orchestratorRecord?.planner
  const rawExecutor = orchestratorRecord?.executor
  if (rawPlanner !== undefined && typeof rawPlanner !== 'string') {
    throw new Error('agy-cli adapter.settings.orchestrator.planner must be a string when provided')
  }
  if (rawExecutor !== undefined && typeof rawExecutor !== 'string') {
    throw new Error('agy-cli adapter.settings.orchestrator.executor must be a string when provided')
  }

  const orchSpec = lookupAgyOrchestratorSpec(canonicalModel)
  if (!orchSpec) {
    if (canonicalModel) {
      const exactVariant = variantByKey.get(normalizeLookupKey(canonicalModel))
      if (exactVariant) {
        if (requestedEffort && requestedEffort !== exactVariant.effort) {
          throw new Error(
            `AGY model "${exactVariant.slug}" conflicts with effort "${requestedEffort}" (model fixes effort "${exactVariant.effort}")`,
          )
        }
        return {
          model: exactVariant.slug,
          effort: exactVariant.effort,
          cliEffort: undefined,
          isOrchestrator: false,
          settings: baseSettings,
        }
      }
      const family = familyByKey.get(normalizeLookupKey(canonicalModel))
      if (family && requestedEffort && !family.efforts.includes(requestedEffort)) {
        throw new Error(
          `Effort "${requestedEffort}" is not supported for AGY model "${family.family}" (supported: ${family.efforts.join(', ')})`,
        )
      }
    }
    return {
      model: canonicalModel,
      effort: requestedEffort,
      cliEffort: requestedEffort,
      isOrchestrator: false,
      settings: baseSettings,
    }
  }

  const defaultFamily = familyByKey.get(normalizeLookupKey(orchSpec.defaultPlannerFamily))!
  const explicitPlannerText = nonEmptyString(rawPlanner)
  const explicitExecutorText = nonEmptyString(rawExecutor)

  let resolvedPlanner: ResolvedAgyRoleModel | undefined
  if (explicitPlannerText) {
    const parsedPlanner = parseAgyRoleModel(explicitPlannerText, 'planner', requestedEffort)
    if (requestedEffort && parsedPlanner.effort !== requestedEffort) {
      throw new Error(
        `AGY orchestrator planner "${parsedPlanner.displayName}" conflicts with effort "${requestedEffort}"`,
      )
    }
    resolvedPlanner = parsedPlanner
  } else if (requestedEffort) {
    resolvedPlanner = parseAgyRoleModel(defaultFamily.family, 'planner', requestedEffort)
  } else if (input.adcAuth !== true) {
    resolvedPlanner = parseAgyRoleModel(defaultFamily.family, 'planner', defaultFamily.defaultPlannerEffort)
  }

  const resolvedExecutor = explicitExecutorText ? parseAgyRoleModel(explicitExecutorText, 'executor') : undefined

  const orchestratorSettings: AgyOrchestratorSettings = {
    ...(resolvedPlanner ? { planner: resolvedPlanner.displayName } : {}),
    ...(resolvedExecutor ? { executor: resolvedExecutor.displayName } : {}),
  }

  const nextSettings: Record<string, unknown> | undefined =
    Object.keys(orchestratorSettings).length > 0
      ? {
          ...(baseSettings ?? {}),
          orchestrator: {
            ...(orchestratorRecord ?? {}),
            ...orchestratorSettings,
          },
        }
      : baseSettings

  return {
    model: orchSpec.slug,
    effort: resolvedPlanner?.effort ?? requestedEffort,
    cliEffort: undefined,
    isOrchestrator: true,
    ...(Object.keys(orchestratorSettings).length > 0 ? { orchestrator: orchestratorSettings } : {}),
    settings: nextSettings,
  }
}

/**
 * Merges `AgentProvider.spec.adapter.agy` defaults with explicit `AgentRun.spec.parameters` overrides
 * (`model`, `effort` / `reasoningEffort`, `orchestratorPlanner`, `orchestratorExecutor`) without
 * leaking incompatible provider defaults across model switches.
 */
export const resolveAgyProviderAdapterConfig = (input: {
  readonly providerModel?: string | null
  readonly providerEffort?: string | null
  readonly providerSettings?: Record<string, unknown>
  readonly adcAuth?: boolean
  readonly parameters?: Readonly<Record<string, string | undefined>>
}): ResolvedAgyExecutionConfig => {
  const params = input.parameters ?? {}
  const explicitModel = nonEmptyString(params.model)
  const effortParamKey = params.reasoningEffort !== undefined ? 'reasoningEffort' : 'effort'
  const explicitEffortRaw = nonEmptyString(params[effortParamKey])
  const explicitEffort = explicitEffortRaw
    ? parseAgyEffort(explicitEffortRaw, `parameters.${effortParamKey}`)
    : undefined
  const explicitPlanner = nonEmptyString(params.orchestratorPlanner)
  const explicitExecutor = nonEmptyString(params.orchestratorExecutor)

  const defaultModel = input.adcAuth === true ? DEFAULT_AGY_ADC_MODEL : DEFAULT_AGY_CLI_MODEL
  const defaultEffort = input.adcAuth === true ? DEFAULT_AGY_ADC_EFFORT : DEFAULT_AGY_CLI_EFFORT
  const providerCanonicalModel = canonicalizeAgyModelIdentifier(input.providerModel) ?? defaultModel
  const providerEffort = parseAgyEffort(input.providerEffort, 'provider effort') ?? defaultEffort

  const targetModel = canonicalizeAgyModelIdentifier(explicitModel) ?? providerCanonicalModel
  const modelChanged = Boolean(explicitModel && targetModel !== providerCanonicalModel)

  let effectiveSettings = modelChanged
    ? stripOrchestratorFromSettings(input.providerSettings)
    : input.providerSettings
      ? { ...input.providerSettings }
      : undefined

  const isTargetOrchestrator = isAgyOrchestratorModel(targetModel)
  if (!isTargetOrchestrator) {
    if (explicitPlanner || explicitExecutor) {
      throw new Error(
        `parameters.orchestratorPlanner and parameters.orchestratorExecutor require an Orchestrator model, got "${targetModel}"`,
      )
    }
    const suffixedEffort = extractAgyStandaloneModelEffort(targetModel)
    let effectiveEffort: AgyEffort | undefined
    if (explicitEffort) {
      effectiveEffort = explicitEffort
    } else if (suffixedEffort) {
      effectiveEffort = suffixedEffort
    } else if (!modelChanged || isEffortSupportedForAgyModel(targetModel, providerEffort)) {
      effectiveEffort = providerEffort
    } else {
      effectiveEffort = undefined
    }
    return resolveAgyExecutionConfig({
      model: targetModel,
      effort: effectiveEffort,
      settings: effectiveSettings,
      adcAuth: input.adcAuth,
    })
  }

  // Target is an Orchestrator model.
  const baseOrch = isRecord(effectiveSettings?.orchestrator) ? { ...effectiveSettings.orchestrator } : {}
  let effectiveEffort: AgyEffort | undefined

  if (explicitPlanner) {
    const parsedPlanner = parseAgyRoleModel(explicitPlanner, 'planner', explicitEffort)
    if (explicitEffort && parsedPlanner.effort !== explicitEffort) {
      throw new Error(
        `parameters.orchestratorPlanner "${explicitPlanner}" conflicts with parameters.${effortParamKey} "${explicitEffort}"`,
      )
    }
    baseOrch.planner = parsedPlanner.displayName
    effectiveEffort = parsedPlanner.effort
  } else if (explicitEffort) {
    const existingPlannerText = nonEmptyString(baseOrch.planner)
    if (existingPlannerText && !modelChanged) {
      const existing = parseAgyRoleModel(existingPlannerText, 'planner')
      const updated = parseAgyRoleModel(existing.family, 'planner', explicitEffort)
      baseOrch.planner = updated.displayName
      effectiveEffort = updated.effort
    } else {
      delete baseOrch.planner
      effectiveEffort = explicitEffort
    }
  } else if (modelChanged) {
    delete baseOrch.planner
    effectiveEffort = isEffortSupportedForAgyModel(targetModel, providerEffort) ? providerEffort : undefined
  } else {
    const existingPlannerText = nonEmptyString(baseOrch.planner)
    if (existingPlannerText) {
      const existing = parseAgyRoleModel(existingPlannerText, 'planner')
      baseOrch.planner = existing.displayName
      effectiveEffort = existing.effort
    } else {
      effectiveEffort = isEffortSupportedForAgyModel(targetModel, providerEffort) ? providerEffort : undefined
    }
  }

  if (explicitExecutor) {
    baseOrch.executor = parseAgyRoleModel(explicitExecutor, 'executor').displayName
  }

  if (Object.keys(baseOrch).length > 0) {
    effectiveSettings = {
      ...(effectiveSettings ?? {}),
      orchestrator: baseOrch,
    }
  }

  return resolveAgyExecutionConfig({
    model: targetModel,
    effort: effectiveEffort,
    settings: effectiveSettings,
    adcAuth: input.adcAuth,
  })
}

/**
 * Adjusts an AGY provider adapter config when a Swarm member overrides the model so stale
 * provider effort or orchestrator settings cannot break or silently misroute the member.
 */
export const projectAgySwarmModelOverride = (
  base: Record<string, unknown>,
  swarmModel: string | null | undefined,
): Record<string, unknown> => {
  const explicit = nonEmptyString(swarmModel)
  if (!explicit) return base
  const canonicalTarget = canonicalizeAgyModelIdentifier(explicit) ?? explicit
  const canonicalBase = canonicalizeAgyModelIdentifier(nonEmptyString(base.model))
  if (canonicalBase && canonicalTarget === canonicalBase) {
    return { ...base, model: canonicalTarget }
  }

  const next: Record<string, unknown> = { ...base, model: canonicalTarget }
  if (isRecord(base.settings)) {
    const cleanedSettings = stripOrchestratorFromSettings(base.settings)
    if (cleanedSettings) next.settings = cleanedSettings
    else delete next.settings
  }

  const baseEffort = nonEmptyString(base.effort)
  const suffixedEffort = extractAgyStandaloneModelEffort(canonicalTarget)
  if (suffixedEffort) {
    next.effort = suffixedEffort
  } else if (baseEffort) {
    try {
      const parsed = parseAgyEffort(baseEffort)
      if (parsed && !isEffortSupportedForAgyModel(canonicalTarget, parsed)) {
        delete next.effort
      }
    } catch {
      delete next.effort
    }
  }
  return next
}

export const parseAgyOrchestratorStatus = (value: unknown): AgyOrchestratorStatus | undefined => {
  if (!isRecord(value)) return undefined
  const planner = nonEmptyString(value.planner) ?? undefined
  const executor = nonEmptyString(value.executor) ?? undefined
  const observedPlanner = nonEmptyString(value.observedPlanner) ?? undefined
  const observedExecutor = nonEmptyString(value.observedExecutor) ?? undefined
  const handoffObserved = typeof value.handoffObserved === 'boolean' ? value.handoffObserved : undefined
  if (!planner && !executor && !observedPlanner && !observedExecutor && handoffObserved === undefined) {
    return undefined
  }
  return {
    ...(planner ? { planner } : {}),
    ...(executor ? { executor } : {}),
    ...(observedPlanner ? { observedPlanner } : {}),
    ...(observedExecutor ? { observedExecutor } : {}),
    ...(handoffObserved !== undefined ? { handoffObserved } : {}),
  }
}
