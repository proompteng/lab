import { Data, Result, Schema } from 'effect'

import { canonicalHashV1Result } from '../hash'
import {
  IsoDateSchema,
  NonNegativeIntegerSchema,
  PositiveMicrosSchema,
  SignedMicrosSchema,
  StrictNonEmptyStringSchema,
  SymbolSchema,
  UnsignedMicrosSchema,
} from '../schemas'
import {
  E_PROCESS_INITIAL_WEALTH,
  advanceEProcessState,
  defaultSequentialEProcessConfig,
  eProcessDecayed,
  floorDiv,
  initialEProcessState,
  type EProcessState,
} from '../system-assessment/sequential-confidence'
import {
  COMPOUNDING_SCALE as SCALE,
  cppiCostReservedLeverageMicros,
  drawdownBarrierFloor,
  stepMultiplicativeWealthNet,
} from './kernel'
import { allocateMetaPortfolio, updateSleeveScoreLogGradientMicros } from './meta-allocator'

export enum ShadowSleeveLifecycle {
  PaperShadow = 'PaperShadow',
  AuthorizedMicro = 'AuthorizedMicro',
  Qualified = 'Qualified',
  CapitalAuthorized = 'CapitalAuthorized',
  Draining = 'Draining',
  Retired = 'Retired',
}

const Sleeve = ShadowSleeveLifecycle
const sleeveId = StrictNonEmptyStringSchema
const generation = NonNegativeIntegerSchema
const sleeveIdentity = { sleeveId }
const epochFence = { killEpoch: generation }

const ShadowGateActionSchema = Schema.TaggedUnion({
  ApplyEvidence: { ...sleeveIdentity, evidenceGen: generation },
  AuthorizeMicroExperiment: { ...sleeveIdentity, ...epochFence },
  QualifyPaper: sleeveIdentity,
  PromoteShadow: { ...sleeveIdentity, ...epochFence },
  MutatePolicy: { ...sleeveIdentity, manifestGen: generation },
  TriggerGlobalKill: {},
  ClearGlobalKill: epochFence,
})
type ShadowGateAction = typeof ShadowGateActionSchema.Type

const ShadowSleeveConfigSchema = Schema.Struct({
  sleeveId,
  manifestGen: generation,
  initialScoreMicros: PositiveMicrosSchema,
  maxWeightMicros: UnsignedMicrosSchema,
  ownedSymbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1)),
})

export const ShadowAdvisorConfigSchema = Schema.Struct({
  initialWealthMicros: PositiveMicrosSchema,
  initialPeakMicros: PositiveMicrosSchema,
  maxDrawdownMicros: PositiveMicrosSchema,
  maxStepLossMicros: PositiveMicrosSchema,
  maxLeverageMicros: PositiveMicrosSchema,
  maxStepCostMicros: UnsignedMicrosSchema,
  aggregateExperimentCapMicros: UnsignedMicrosSchema,
  shadowMicroCapMicros: UnsignedMicrosSchema,
  floorScoreMicros: PositiveMicrosSchema,
  learningRateMicros: UnsignedMicrosSchema,
  decay: Schema.Struct({
    returnBoundMicros: PositiveMicrosSchema,
    betMicros: PositiveMicrosSchema,
    thresholdMultiplier: PositiveMicrosSchema,
  }),
  sleeves: Schema.Array(ShadowSleeveConfigSchema).check(Schema.isMinLength(1)),
})
export type ShadowAdvisorConfig = typeof ShadowAdvisorConfigSchema.Type

const ShadowObservationSchema = Schema.Struct({
  sleeveId,
  manifestGen: generation,
  returnMicros: SignedMicrosSchema,
  decayDiffMicros: SignedMicrosSchema,
  hasPendingExposure: Schema.Boolean,
})
type ShadowObservation = typeof ShadowObservationSchema.Type

export const ShadowSessionSchema = Schema.Struct({
  sessionDate: IsoDateSchema,
  actions: Schema.optionalKey(Schema.Array(ShadowGateActionSchema)),
  observations: Schema.Array(ShadowObservationSchema),
  marketAvailable: Schema.Boolean,
  carryReturnMicros: SignedMicrosSchema,
  realizedCostMicros: UnsignedMicrosSchema,
})
export type ShadowSession = typeof ShadowSessionSchema.Type

export class ShadowAdvisorError extends Data.TaggedError('ShadowAdvisorError')<{
  readonly message: string
  readonly cause?: unknown
}> {}

interface ShadowSleeve {
  readonly config: typeof ShadowSleeveConfigSchema.Type
  readonly lifecycle: ShadowSleeveLifecycle
  readonly manifestGen: number
  readonly evidenceGen: number | null
  readonly hasPendingExposure: boolean
  readonly scoreMicros: bigint
  readonly eProcess: EProcessState
}

export interface ShadowAdvisorState {
  readonly grantsLiveCapitalAuthority: false
  readonly config: ShadowAdvisorConfig
  readonly configSha256: string
  readonly sleeves: readonly ShadowSleeve[]
  readonly wealthMicros: bigint
  readonly peakMicros: bigint
  readonly killEpoch: number
  readonly globalKilled: boolean
  readonly lastSessionDate: ShadowSession['sessionDate'] | null
  readonly previousReceiptSha256: string | null
}

const reject = (message: string) => Result.fail(new ShadowAdvisorError({ message }))
const digest = (value: unknown) =>
  canonicalHashV1Result(value).pipe(
    Result.mapError((cause) => new ShadowAdvisorError({ message: 'Cannot hash shadow evidence', cause })),
  )

export const initializeShadowCompounding = (
  config: ShadowAdvisorConfig,
): Result.Result<ShadowAdvisorState, ShadowAdvisorError> =>
  Result.gen(function* () {
    const wealthMicros = BigInt(config.initialWealthMicros)
    const peakMicros = BigInt(config.initialPeakMicros)
    if (wealthMicros > peakMicros) return yield* reject('Initial wealth exceeds the opening peak')
    if (BigInt(config.maxDrawdownMicros) >= SCALE) return yield* reject('Maximum drawdown must be below 100%')
    if (
      BigInt(config.decay.thresholdMultiplier) <= 1n ||
      BigInt(config.decay.betMicros) * BigInt(config.decay.returnBoundMicros) >= SCALE * SCALE
    ) {
      return yield* reject('Decay threshold must exceed one and the registered bet must be strictly inside support')
    }

    const ids = new Set<string>()
    const sleeves: ShadowSleeve[] = []
    for (const definition of config.sleeves) {
      const { sleeveId, ownedSymbols, manifestGen, initialScoreMicros } = definition
      if (ids.has(sleeveId)) return yield* reject(`Duplicate sleeve: ${sleeveId}`)
      if (new Set(ownedSymbols).size !== ownedSymbols.length) return yield* reject(`Duplicate symbol in ${sleeveId}`)
      ids.add(sleeveId)
      sleeves.push({
        config: definition,
        lifecycle: Sleeve.PaperShadow,
        manifestGen,
        evidenceGen: null,
        hasPendingExposure: false,
        scoreMicros: BigInt(initialScoreMicros),
        eProcess: initialEProcessState(E_PROCESS_INITIAL_WEALTH),
      })
    }
    return {
      grantsLiveCapitalAuthority: false as const,
      config,
      configSha256: yield* digest(config),
      sleeves,
      wealthMicros,
      peakMicros,
      killEpoch: 0,
      globalKilled: false,
      lastSessionDate: null,
      previousReceiptSha256: null,
    }
  })

const canAllocate = ({ lifecycle }: ShadowSleeve) =>
  lifecycle === Sleeve.AuthorizedMicro || lifecycle === Sleeve.CapitalAuthorized

const stopSleeve = (sleeve: ShadowSleeve): ShadowSleeve =>
  canAllocate(sleeve) || sleeve.lifecycle === Sleeve.Qualified
    ? { ...sleeve, lifecycle: sleeve.hasPendingExposure ? Sleeve.Draining : Sleeve.Retired }
    : sleeve

const decayAlarm = (config: ShadowAdvisorConfig, sleeve: ShadowSleeve) =>
  eProcessDecayed(E_PROCESS_INITIAL_WEALTH, BigInt(config.decay.thresholdMultiplier), sleeve.eProcess)

const symbolOwners = (sleeves: Iterable<ShadowSleeve>) => {
  const owners = new Map<string, string>()
  for (const sleeve of sleeves) {
    if (!canAllocate(sleeve) && !sleeve.hasPendingExposure && sleeve.lifecycle !== Sleeve.Draining) continue
    for (const symbol of sleeve.config.ownedSymbols) {
      const owner = owners.get(symbol)
      if (owner !== undefined) {
        return reject(`Symbol ${symbol} already owned by ${owner}; cannot also assign ${sleeve.config.sleeveId}`)
      }
      owners.set(symbol, sleeve.config.sleeveId)
    }
  }
  return Result.succeed(Array.from(owners, ([symbol, sleeveId]) => ({ symbol, sleeveId })))
}

const advanceGate = (prior: ShadowAdvisorState, actions: readonly ShadowGateAction[]) =>
  Result.gen(function* () {
    const sleeves = new Map(prior.sleeves.map((sleeve) => [sleeve.config.sleeveId, sleeve]))
    let { killEpoch, globalKilled } = prior
    for (const action of actions) {
      if ('killEpoch' in action && action.killEpoch !== killEpoch) {
        return yield* reject(`${action._tag}: stale killEpoch ${action.killEpoch}; current epoch is ${killEpoch}`)
      }
      if (action._tag === 'TriggerGlobalKill') {
        if (globalKilled || !Number.isSafeInteger(killEpoch + 1)) return yield* reject('Cannot advance global kill')
        killEpoch += 1
        globalKilled = true
        for (const [id, sleeve] of sleeves) sleeves.set(id, stopSleeve(sleeve))
        continue
      }
      if (action._tag === 'ClearGlobalKill') {
        if (!globalKilled || Array.from(sleeves.values()).some(({ hasPendingExposure }) => hasPendingExposure)) {
          return yield* reject('Global kill can clear only when active and no pending exposure remains')
        }
        globalKilled = false
        continue
      }
      const sleeve = sleeves.get(action.sleeveId)
      if (sleeve === undefined) return yield* reject(`Unknown sleeve: ${action.sleeveId}`)
      const { lifecycle, manifestGen, evidenceGen } = sleeve
      const paperOrMicro = lifecycle === Sleeve.PaperShadow || lifecycle === Sleeve.AuthorizedMicro
      const invalid = () => reject(`${action._tag} is not allowed for ${action.sleeveId} in ${lifecycle}`)
      const staleEvidence = () =>
        reject(`${action.sleeveId}: evidenceGen ${evidenceGen} does not match manifestGen ${manifestGen}`)
      switch (action._tag) {
        case 'ApplyEvidence':
          if (!paperOrMicro || evidenceGen === manifestGen) return yield* invalid()
          if (action.evidenceGen !== manifestGen) {
            return yield* reject(
              `${action.sleeveId}: evidenceGen ${action.evidenceGen} does not match manifestGen ${manifestGen}`,
            )
          }
          sleeves.set(action.sleeveId, { ...sleeve, evidenceGen: action.evidenceGen })
          break
        case 'AuthorizeMicroExperiment':
          if (globalKilled || lifecycle !== Sleeve.PaperShadow) return yield* invalid()
          sleeves.set(action.sleeveId, { ...sleeve, lifecycle: Sleeve.AuthorizedMicro })
          yield* symbolOwners(sleeves.values())
          break
        case 'QualifyPaper':
          if (!paperOrMicro) return yield* invalid()
          if (evidenceGen !== manifestGen) return yield* staleEvidence()
          sleeves.set(action.sleeveId, { ...sleeve, lifecycle: Sleeve.Qualified })
          break
        case 'PromoteShadow':
          if (globalKilled || lifecycle !== Sleeve.Qualified) return yield* invalid()
          if (evidenceGen !== manifestGen) return yield* staleEvidence()
          sleeves.set(action.sleeveId, { ...sleeve, lifecycle: Sleeve.CapitalAuthorized })
          yield* symbolOwners(sleeves.values())
          break
        case 'MutatePolicy':
          if (action.manifestGen !== manifestGen + 1) return yield* reject('Manifest generation must advance by one')
          sleeves.set(action.sleeveId, {
            ...sleeve,
            lifecycle: sleeve.hasPendingExposure ? Sleeve.Draining : Sleeve.PaperShadow,
            manifestGen: action.manifestGen,
            scoreMicros: BigInt(sleeve.config.initialScoreMicros),
            eProcess: initialEProcessState(E_PROCESS_INITIAL_WEALTH),
          })
          break
      }
    }
    return { sleeves: Array.from(sleeves.values()), killEpoch, globalKilled }
  })

const computePlan = (
  config: ShadowAdvisorConfig,
  wealth: bigint,
  peak: bigint,
  globalKilled: boolean,
  sleeves: readonly ShadowSleeve[],
) =>
  Result.gen(function* () {
    const drawdown = BigInt(config.maxDrawdownMicros)
    const ceiling = cppiCostReservedLeverageMicros(
      SCALE,
      wealth,
      peak,
      drawdown,
      BigInt(config.maxStepLossMicros),
      BigInt(config.maxStepCostMicros),
      BigInt(config.maxLeverageMicros),
    )
    const allocation = yield* allocateMetaPortfolio({
      globalKill: globalKilled,
      // Suppress hypothetical SHY exposure as well as sleeve risk during a kill.
      totalCapMicros: globalKilled ? '0' : ceiling.toString(),
      aggregateExperimentCapMicros: config.aggregateExperimentCapMicros,
      shadowMicroCapMicros: config.shadowMicroCapMicros,
      sleeves: sleeves.map((sleeve) => ({
        sleeveId: sleeve.config.sleeveId,
        scoreMicros: sleeve.scoreMicros.toString(),
        promoted: sleeve.lifecycle === Sleeve.CapitalAuthorized,
        killed: !canAllocate(sleeve),
        decayed: decayAlarm(config, sleeve),
        maxWeightMicros: sleeve.config.maxWeightMicros,
        ownedSymbols: sleeve.config.ownedSymbols,
      })),
    }).pipe(Result.mapError((cause) => new ShadowAdvisorError({ message: cause.message, cause })))
    return {
      cppiLeverageCeilingMicros: ceiling.toString(),
      barrierFloorMicros: drawdownBarrierFloor(SCALE, peak, drawdown).toString(),
      effectiveCapMicros: allocation.totalCapMicros,
      experimentWeightMicros: allocation.experimentAllocatedMicros,
      promotedWeightMicros: allocation.promotedAllocatedMicros,
      residualCarryWeightMicros: allocation.residualCarryMicros,
      sleeveWeights: allocation.allocations.map(({ sleeveId, weightMicros }) => ({ sleeveId, weightMicros })),
    }
  })

/** Actions and scores size the opening plan before any session return can influence a weight. */
export const evaluateShadowCompoundingStep = (prior: ShadowAdvisorState, session: ShadowSession) =>
  Result.gen(function* () {
    const { config, wealthMicros, peakMicros } = prior
    if (prior.lastSessionDate !== null && session.sessionDate <= prior.lastSessionDate) {
      return yield* reject('Session dates must advance strictly')
    }
    const gate = yield* advanceGate(prior, session.actions ?? [])
    const openingSleeves = gate.sleeves.map((sleeve) => (decayAlarm(config, sleeve) ? stopSleeve(sleeve) : sleeve))
    const observations = new Map<string, ShadowObservation>()
    for (const observation of session.observations) {
      if (observations.has(observation.sleeveId)) return yield* reject(`Duplicate observation: ${observation.sleeveId}`)
      observations.set(observation.sleeveId, observation)
    }
    if (observations.size !== openingSleeves.length) return yield* reject('Expected one observation per sleeve')
    const observedSleeves = []
    for (const sleeve of openingSleeves) {
      const id = sleeve.config.sleeveId
      const observation = observations.get(id)
      if (observation === undefined) return yield* reject(`Missing observation for ${id}`)
      if (observation.manifestGen !== sleeve.manifestGen) return yield* reject(`Stale observation generation for ${id}`)
      const returnMicros = BigInt(observation.returnMicros)
      if (returnMicros < -SCALE) return yield* reject(`Return below -100% for ${id}`)
      observedSleeves.push({ sleeve, observation, returnMicros })
    }
    const carryReturn = BigInt(session.carryReturnMicros)
    if (carryReturn < -SCALE) return yield* reject('Carry return below -100%')

    const openingPlan = yield* computePlan(config, wealthMicros, peakMicros, gate.globalKilled, openingSleeves)
    const leverage = BigInt(openingPlan.effectiveCapMicros)
    let weightedReturn = BigInt(openingPlan.residualCarryWeightMicros) * carryReturn
    for (const { sleeveId, weightMicros } of openingPlan.sleeveWeights) {
      const observation = observations.get(sleeveId)
      if (observation === undefined) return yield* reject(`Missing observation for ${sleeveId}`)
      weightedReturn += BigInt(weightMicros) * BigInt(observation.returnMicros)
    }
    // Round the unlevered blend, not the leveraged return. At the registered shock the CPPI bound is still exact.
    const blendedReturn = leverage === 0n ? 0n : floorDiv(weightedReturn, leverage)
    const cost = BigInt(session.realizedCostMicros)
    const closingWealth = stepMultiplicativeWealthNet(SCALE, wealthMicros, leverage, cost, blendedReturn)
    const closingPeak = closingWealth > peakMicros ? closingWealth : peakMicros
    const portfolioReturn = wealthMicros === 0n ? null : floorDiv((closingWealth - wealthMicros) * SCALE, wealthMicros)

    const eProcessConfig = {
      scale: SCALE,
      initialWealth: E_PROCESS_INITIAL_WEALTH,
      promotionMultiplier: BigInt(defaultSequentialEProcessConfig.promotionMultiplier),
      returnBoundMicros: BigInt(config.decay.returnBoundMicros),
    }
    const sleeves: ShadowSleeve[] = []
    for (const { sleeve, observation, returnMicros } of observedSleeves) {
      const id = sleeve.config.sleeveId
      const { hasPendingExposure } = observation
      if (
        hasPendingExposure &&
        !canAllocate(sleeve) &&
        !sleeve.hasPendingExposure &&
        sleeve.lifecycle !== Sleeve.Draining
      ) {
        return yield* reject(`Unexpected new pending exposure for inactive sleeve ${id}`)
      }
      const eProcess = yield* advanceEProcessState(eProcessConfig, sleeve.eProcess, {
        betMicros: '0',
        diffMicros: observation.decayDiffMicros,
        decayBetMicros: config.decay.betMicros,
        decayDiffMicros: observation.decayDiffMicros,
      }).pipe(Result.mapError((cause) => new ShadowAdvisorError({ message: `${id}: ${cause.message}`, cause })))
      const scoreMicros =
        portfolioReturn === null
          ? sleeve.scoreMicros
          : updateSleeveScoreLogGradientMicros(
              SCALE,
              BigInt(config.floorScoreMicros),
              sleeve.scoreMicros,
              BigInt(config.learningRateMicros),
              returnMicros,
              portfolioReturn,
            )
      const updated = { ...sleeve, hasPendingExposure, scoreMicros, eProcess }
      sleeves.push(
        sleeve.lifecycle === Sleeve.Draining && session.marketAvailable && !hasPendingExposure
          ? { ...updated, lifecycle: Sleeve.Retired }
          : decayAlarm(config, updated)
            ? stopSleeve(updated)
            : updated,
      )
    }

    const maxCost = BigInt(config.maxStepCostMicros)
    const barrierFloor = BigInt(openingPlan.barrierFloorMicros)
    const closingPlan = yield* computePlan(config, closingWealth, closingPeak, gate.globalKilled, sleeves)
    const snapshot = {
      schemaVersion: 'bayn.shadow-compounding-snapshot.v1' as const,
      grantsLiveCapitalAuthority: false as const,
      configSha256: prior.configSha256,
      previousReceiptSha256: prior.previousReceiptSha256,
      sessionSha256: yield* digest(session),
      sessionDate: session.sessionDate,
      killEpoch: gate.killEpoch,
      globalKilled: gate.globalKilled,
      carrySymbol: 'SHY',
      openingPlan,
      closingPlan,
      openingWealthMicros: wealthMicros.toString(),
      closingWealthMicros: closingWealth.toString(),
      closingPeakMicros: closingPeak.toString(),
      portfolioReturnMicros: portfolioReturn?.toString() ?? null,
      barrierPremisesMet:
        wealthMicros >= barrierFloor + maxCost && cost <= maxCost && blendedReturn >= -BigInt(config.maxStepLossMicros),
      survivedBarrier: closingWealth >= barrierFloor,
      symbolOwner: yield* symbolOwners(sleeves),
      sleeves: sleeves.map((sleeve) => ({
        sleeveId: sleeve.config.sleeveId,
        lifecycle: sleeve.lifecycle,
        manifestGen: sleeve.manifestGen,
        evidenceGen: sleeve.evidenceGen,
        hasPendingExposure: sleeve.hasPendingExposure,
        scoreMicros: sleeve.scoreMicros.toString(),
        decayWealth: sleeve.eProcess.decayWealth.toString(),
        peakDecayWealth: sleeve.eProcess.peakDecayWealth.toString(),
        decayAlarm: decayAlarm(config, sleeve),
      })),
    }
    const sha256 = yield* digest(snapshot)
    const state: ShadowAdvisorState = {
      ...prior,
      sleeves,
      wealthMicros: closingWealth,
      peakMicros: closingPeak,
      killEpoch: gate.killEpoch,
      globalKilled: gate.globalKilled,
      lastSessionDate: session.sessionDate,
      previousReceiptSha256: sha256,
    }
    return { state, receipt: { ...snapshot, sha256 } }
  })
