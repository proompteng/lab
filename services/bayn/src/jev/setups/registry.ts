import { Result } from 'effect'

import { canonicalHashV1Result } from '../../hash'
import { JevContractError } from '../contract'
import { lookupVerifiedSetupBuilderRevisionForSetup } from './builder-identity'
import { attachPolicyScheduleVariants } from './schedule'
import type {
  AnySetupDefinition,
  CompiledServingPolicy,
  DerivedHistoryRequirements,
  ProposalBatch,
  ProposalLeg,
  SetupGroupConflictAbstention,
  SetupGroupConflictResolution,
} from './types'

export interface CompileServingPolicyOptions {
  readonly requiredTags?: readonly string[]
  readonly maxAdmittedGroupsPerBatch?: number
  readonly maxAdmittedLegsPerBatch?: number
}

const DEFAULT_MAX_ADMITTED_GROUPS = 4
const DEFAULT_MAX_ADMITTED_LEGS = 12

const fail = (message: string): Result.Result<never, JevContractError> => Result.fail(new JevContractError({ message }))

const deriveRequiredHistory = (setups: readonly AnySetupDefinition[]): DerivedHistoryRequirements => {
  let maxPriorSessions = 0
  let maxLookbackMinutes = 0
  let requiresOpeningHistory = false
  let requiresObservedQuotes = false
  let requiresOrderFlow = false
  for (const setup of setups) {
    maxPriorSessions = Math.max(maxPriorSessions, setup.inputs.requiredPriorSessions)
    maxLookbackMinutes = Math.max(maxLookbackMinutes, setup.inputs.requiredLookbackMinutes)
    requiresOpeningHistory = requiresOpeningHistory || setup.inputs.requiresOpeningHistory
    requiresObservedQuotes = requiresObservedQuotes || setup.inputs.requiresObservedQuotes
    requiresOrderFlow = requiresOrderFlow || setup.inputs.requiresOrderFlow
  }
  return Object.freeze({
    maxPriorSessions,
    maxLookbackMinutes,
    requiresOpeningHistory,
    requiresObservedQuotes,
    requiresOrderFlow,
  })
}

export const deriveRequiredHistoryFromPolicy = (policy: CompiledServingPolicy): DerivedHistoryRequirements =>
  policy.requiredHistory

export const compileServingPolicyResult = <TSetup extends AnySetupDefinition = AnySetupDefinition>(
  setups: readonly TSetup[],
  options?: CompileServingPolicyOptions,
): Result.Result<CompiledServingPolicy<TSetup>, JevContractError> =>
  Result.gen(function* () {
    if (setups.length === 0) return yield* fail('Serving policy requires at least one setup definition')

    const maxAdmittedGroupsPerBatch = options?.maxAdmittedGroupsPerBatch ?? DEFAULT_MAX_ADMITTED_GROUPS
    const maxAdmittedLegsPerBatch = options?.maxAdmittedLegsPerBatch ?? DEFAULT_MAX_ADMITTED_LEGS
    if (!Number.isInteger(maxAdmittedGroupsPerBatch) || maxAdmittedGroupsPerBatch <= 0) {
      return yield* fail('Serving policy maxAdmittedGroupsPerBatch must be a positive integer')
    }
    if (!Number.isInteger(maxAdmittedLegsPerBatch) || maxAdmittedLegsPerBatch <= 0) {
      return yield* fail('Serving policy maxAdmittedLegsPerBatch must be a positive integer')
    }

    const setupById = new Map<string, TSetup>()
    const setupByTag = new Map<string, TSetup>()
    const symbols = new Set<string>()

    for (const setup of setups) {
      const { setupId, family, version, versionHash } = setup.ref
      if (setupId.trim().length === 0 || family.trim().length === 0 || version.trim().length === 0) {
        return yield* fail('Setup ref requires non-empty setupId, family, and version')
      }
      if (versionHash.trim().length === 0) {
        return yield* fail(`Setup ${setupId} requires a non-empty versionHash`)
      }
      if (setupById.has(setupId)) {
        return yield* fail(`Duplicate setupId in serving policy: ${setupId}`)
      }
      if (!Number.isInteger(setup.priority)) {
        return yield* fail(`Setup ${setupId} priority must be an integer`)
      }
      if (setup.schedule.fixedMinutes.length === 0 && setup.schedule.rolling === null) {
        return yield* fail(`Setup ${setupId} must declare at least one fixed or rolling schedule rule`)
      }
      if (
        !Number.isInteger(setup.schedule.hardFlatBeforeCloseMinutes) ||
        setup.schedule.hardFlatBeforeCloseMinutes < 0
      ) {
        return yield* fail(`Setup ${setupId} hardFlatBeforeCloseMinutes must be a non-negative integer`)
      }
      for (const fixed of setup.schedule.fixedMinutes) {
        if (!Number.isInteger(fixed.minute) || fixed.minute < 0) {
          return yield* fail(`Setup ${setupId} has invalid fixed schedule minute: ${String(fixed.minute)}`)
        }
      }
      if (setup.schedule.rolling !== null) {
        const { firstMinute, intervalMinutes, lookbackMinutes, minimumMinutesBeforeFlatten, latestExitMinute } =
          setup.schedule.rolling
        if (
          !Number.isInteger(firstMinute) ||
          firstMinute < 0 ||
          !Number.isInteger(intervalMinutes) ||
          intervalMinutes <= 0 ||
          !Number.isInteger(lookbackMinutes) ||
          lookbackMinutes <= 0 ||
          !Number.isInteger(minimumMinutesBeforeFlatten) ||
          minimumMinutesBeforeFlatten < 0 ||
          !Number.isInteger(latestExitMinute) ||
          latestExitMinute <= firstMinute
        ) {
          return yield* fail(`Setup ${setupId} has invalid rolling schedule parameters`)
        }
      }
      if (
        !Number.isInteger(setup.inputs.requiredPriorSessions) ||
        setup.inputs.requiredPriorSessions < 0 ||
        !Number.isInteger(setup.inputs.requiredLookbackMinutes) ||
        setup.inputs.requiredLookbackMinutes < 0
      ) {
        return yield* fail(`Setup ${setupId} has invalid history input requirements`)
      }
      if (setup.inputs.symbols.length === 0) {
        return yield* fail(`Setup ${setupId} must declare at least one symbol`)
      }
      if (setup.builderIdentity !== undefined || setup.workflow !== undefined) {
        yield* lookupVerifiedSetupBuilderRevisionForSetup(setup)
      }

      setupById.set(setupId, setup)
      for (const symbol of setup.inputs.symbols) symbols.add(symbol)
      for (const tag of setup.tags ?? []) {
        if (tag.trim().length === 0) {
          return yield* fail(`Setup ${setupId} has an empty tag`)
        }
        if (setupByTag.has(tag)) {
          return yield* fail(`Duplicate tag mapping in serving policy: ${tag}`)
        }
        setupByTag.set(tag, setup)
      }
    }

    if (options?.requiredTags !== undefined) {
      for (const requiredTag of options.requiredTags) {
        if (!setupByTag.has(requiredTag)) {
          return yield* fail(`Missing required tag mapping: ${requiredTag}`)
        }
      }
    }

    const hashMaterial = {
      schemaVersion: 'bayn.jev-serving-policy.v1' as const,
      setups: setups.map((setup) => ({
        setupId: setup.ref.setupId,
        family: setup.ref.family,
        version: setup.ref.version,
        versionHash: setup.ref.versionHash,
        priority: setup.priority,
        tags: [...(setup.tags ?? [])],
        entryQuestionSetId: setup.entry.questions.questionSetId,
        exitQuestionSetId: setup.exit.questions.questionSetId,
      })),
      maxAdmittedGroupsPerBatch,
      maxAdmittedLegsPerBatch,
    }
    const policyVersionHash = yield* canonicalHashV1Result(hashMaterial).pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Unable to hash serving policy', cause })),
    )

    const workflowSetups = Object.freeze(setups.filter((setup) => setup.workflow !== undefined))
    const compiledPolicy: CompiledServingPolicy<TSetup> = {
      policyVersionHash,
      setups: Object.freeze([...setups]),
      workflowSetups,
      hasWorkflowSetups: workflowSetups.length > 0,
      setupById,
      setupByTag,
      symbols,
      requiredHistory: deriveRequiredHistory(setups),
      maxAdmittedGroupsPerBatch,
      maxAdmittedLegsPerBatch,
    }
    attachPolicyScheduleVariants(compiledPolicy)
    return Object.freeze(compiledPolicy)
  })

export const compileServingPolicy = <TSetup extends AnySetupDefinition = AnySetupDefinition>(
  setups: readonly TSetup[],
  options?: CompileServingPolicyOptions,
): CompiledServingPolicy<TSetup> => {
  const result = compileServingPolicyResult(setups, options)
  if (Result.isFailure(result)) throw result.failure
  return result.success
}

export const lookupSetupById = <TSetup extends AnySetupDefinition>(
  policy: CompiledServingPolicy<TSetup>,
  setupId: string,
): Result.Result<TSetup, JevContractError> => {
  const resolved = policy.setupById.get(setupId)
  if (resolved === undefined) {
    return fail(`Unknown Jev setup id: ${setupId}`)
  }
  return Result.succeed(resolved)
}

export const requireSetupById = <TSetup extends AnySetupDefinition>(
  policy: CompiledServingPolicy<TSetup>,
  setupId: string,
): TSetup => {
  const resolved = policy.setupById.get(setupId)
  if (resolved === undefined) {
    throw new JevContractError({ message: `Unknown Jev setup id: ${setupId}` })
  }
  return resolved
}

export const lookupSetupByTag = <TSetup extends AnySetupDefinition>(
  policy: CompiledServingPolicy<TSetup>,
  tag: string,
): Result.Result<TSetup, JevContractError> => {
  const resolved = policy.setupByTag.get(tag)
  if (resolved === undefined) {
    return fail(`Unknown Jev setup leg tag: ${tag}`)
  }
  return Result.succeed(resolved)
}

export const requireSetupByTag = <TSetup extends AnySetupDefinition>(
  policy: CompiledServingPolicy<TSetup>,
  tag: string,
): TSetup => {
  const resolved = policy.setupByTag.get(tag)
  if (resolved === undefined) {
    throw new JevContractError({ message: `Unknown Jev setup leg tag: ${tag}` })
  }
  return resolved
}

const compareLex = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const uniqueSortedStrings = (values: Iterable<string>): readonly string[] =>
  Object.freeze([...new Set(values)].toSorted(compareLex))

/**
 * Resolves overlapping symbol conflicts across proposal groups in descending priority tiers:
 * - Preserves input relative order among admitted groups and never splits a required group.
 * - Eliminates groups blocked by higher resolved tiers before detecting same-tier ties so
 *   discarded groups never block viable proposals on their companion legs.
 * - Abstains tied top-priority contenders (and lower-tier proposals on tied symbols) with
 *   CONFLICT_TIE_ABSTAIN while leaving non-tied companion legs free to compete.
 */
export const resolveSetupGroupConflicts = <Leg extends ProposalLeg = ProposalLeg>(
  groups: readonly ProposalBatch<Leg>[],
): SetupGroupConflictResolution<Leg> => {
  if (groups.length === 0) {
    return {
      admitted: Object.freeze([]),
      abstained: Object.freeze([]),
    }
  }

  const symbolsByIndex = groups.map((group) => uniqueSortedStrings(group.legs.map((leg) => leg.symbol)))
  const indicesByPriority = new Map<number, number[]>()
  for (let index = 0; index < groups.length; index += 1) {
    const priority = groups[index]!.priority
    const bucket = indicesByPriority.get(priority)
    if (bucket === undefined) indicesByPriority.set(priority, [index])
    else bucket.push(index)
  }
  const prioritiesDesc = [...indicesByPriority.keys()].toSorted((a, b) => b - a)

  const admittedIndices = new Set<number>()
  const abstainedByIndex = new Map<number, SetupGroupConflictAbstention>()
  const admittedOwnerBySymbol = new Map<string, ProposalBatch<Leg>>()
  const tiedSetupIdsBySymbol = new Map<string, readonly string[]>()
  const resolvedTierBySymbol = new Map<string, { readonly priority: number; readonly kind: 'ADMITTED' | 'TIED' }>()

  for (const priority of prioritiesDesc) {
    const tierIndices = indicesByPriority.get(priority)!
    const activeTierIndices: number[] = []

    // 1. Filter against already-resolved higher tiers before detecting same-tier conflicts.
    for (const index of tierIndices) {
      const group = groups[index]!
      const symbols = symbolsByIndex[index]!
      let maxBlockerPriority: number | undefined
      for (const symbol of symbols) {
        const resolved = resolvedTierBySymbol.get(symbol)
        if (resolved === undefined) continue
        if (maxBlockerPriority === undefined || resolved.priority > maxBlockerPriority) {
          maxBlockerPriority = resolved.priority
        }
      }
      if (maxBlockerPriority === undefined) {
        activeTierIndices.push(index)
        continue
      }

      const admittedSymbols: string[] = []
      const admittedSetupIds: string[] = []
      const tiedSymbols: string[] = []
      const tiedSetupIds: string[] = []
      for (const symbol of symbols) {
        const resolved = resolvedTierBySymbol.get(symbol)
        if (resolved === undefined || resolved.priority !== maxBlockerPriority) continue
        if (resolved.kind === 'ADMITTED') {
          admittedSymbols.push(symbol)
          admittedSetupIds.push(admittedOwnerBySymbol.get(symbol)!.setupRef.setupId)
        } else {
          tiedSymbols.push(symbol)
          tiedSetupIds.push(...tiedSetupIdsBySymbol.get(symbol)!)
        }
      }

      if (admittedSymbols.length > 0) {
        abstainedByIndex.set(index, {
          groupKey: group.groupKey,
          setupId: group.setupRef.setupId,
          reason: 'OUTRANKED_BY_PRIORITY',
          conflictingSetupIds: uniqueSortedStrings(admittedSetupIds),
          conflictingSymbols: uniqueSortedStrings(admittedSymbols),
        })
      } else {
        abstainedByIndex.set(index, {
          groupKey: group.groupKey,
          setupId: group.setupRef.setupId,
          reason: 'CONFLICT_TIE_ABSTAIN',
          conflictingSetupIds: uniqueSortedStrings(tiedSetupIds),
          conflictingSymbols: uniqueSortedStrings(tiedSymbols),
        })
      }
    }

    // 2. Detect same-tier symbol ties simultaneously across surviving groups.
    const tierOwnersBySymbol = new Map<string, number[]>()
    for (const index of activeTierIndices) {
      for (const symbol of symbolsByIndex[index]!) {
        const owners = tierOwnersBySymbol.get(symbol)
        if (owners === undefined) tierOwnersBySymbol.set(symbol, [index])
        else owners.push(index)
      }
    }
    const tierTiedSymbols = new Map<string, readonly string[]>()
    for (const [symbol, ownerIndices] of tierOwnersBySymbol) {
      if (ownerIndices.length <= 1) continue
      tierTiedSymbols.set(
        symbol,
        uniqueSortedStrings(ownerIndices.map((ownerIndex) => groups[ownerIndex]!.setupRef.setupId)),
      )
    }

    // 3. Commit tier outcomes atomically without marking non-tied companion legs resolved.
    for (const index of activeTierIndices) {
      const group = groups[index]!
      const symbols = symbolsByIndex[index]!
      const hitSymbols = symbols.filter((symbol) => tierTiedSymbols.has(symbol))
      if (hitSymbols.length > 0) {
        const conflictingSetupIds: string[] = []
        for (const symbol of hitSymbols) conflictingSetupIds.push(...tierTiedSymbols.get(symbol)!)
        abstainedByIndex.set(index, {
          groupKey: group.groupKey,
          setupId: group.setupRef.setupId,
          reason: 'CONFLICT_TIE_ABSTAIN',
          conflictingSetupIds: uniqueSortedStrings(conflictingSetupIds),
          conflictingSymbols: uniqueSortedStrings(hitSymbols),
        })
        continue
      }
      admittedIndices.add(index)
      for (const symbol of symbols) {
        admittedOwnerBySymbol.set(symbol, group)
        resolvedTierBySymbol.set(symbol, { priority, kind: 'ADMITTED' })
      }
    }
    for (const [symbol, setupIds] of tierTiedSymbols) {
      tiedSetupIdsBySymbol.set(symbol, setupIds)
      resolvedTierBySymbol.set(symbol, { priority, kind: 'TIED' })
    }
  }

  const admitted: ProposalBatch<Leg>[] = []
  const abstained: SetupGroupConflictAbstention[] = []
  for (let index = 0; index < groups.length; index += 1) {
    if (admittedIndices.has(index)) admitted.push(groups[index]!)
    else abstained.push(abstainedByIndex.get(index)!)
  }
  return {
    admitted: Object.freeze(admitted),
    abstained: Object.freeze(abstained),
  }
}

/**
 * Bounds admitted proposal groups before sealing/dispatch without ever splitting a required pair.
 */
export const boundAdmittedSetupGroups = <Leg extends ProposalLeg = ProposalLeg>(
  groups: readonly ProposalBatch<Leg>[],
  policy: Pick<CompiledServingPolicy, 'maxAdmittedGroupsPerBatch' | 'maxAdmittedLegsPerBatch'>,
): SetupGroupConflictResolution<Leg> => {
  const ordered = groups
    .map((group, index) => ({ group, index }))
    .toSorted((a, b) => b.group.priority - a.group.priority || a.index - b.index)

  const admittedKeys = new Set<string>()
  const abstained: SetupGroupConflictAbstention[] = []
  let usedLegs = 0

  for (const { group } of ordered) {
    if (admittedKeys.size >= policy.maxAdmittedGroupsPerBatch) {
      abstained.push({
        groupKey: group.groupKey,
        setupId: group.setupRef.setupId,
        reason: 'BATCH_GROUP_LIMIT',
        conflictingSetupIds: [],
        conflictingSymbols: group.legs.map((leg) => leg.symbol),
      })
      continue
    }
    if (usedLegs + group.legs.length > policy.maxAdmittedLegsPerBatch) {
      abstained.push({
        groupKey: group.groupKey,
        setupId: group.setupRef.setupId,
        reason: 'BATCH_LEG_LIMIT',
        conflictingSetupIds: [],
        conflictingSymbols: group.legs.map((leg) => leg.symbol),
      })
      continue
    }
    admittedKeys.add(group.groupKey)
    usedLegs += group.legs.length
  }

  // Preserve original relative order among admitted groups.
  const admitted = groups.filter((group) => admittedKeys.has(group.groupKey))
  return {
    admitted: Object.freeze(admitted),
    abstained: Object.freeze(abstained),
  }
}
