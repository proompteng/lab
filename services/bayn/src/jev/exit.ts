import { hasCompositeEntryProtocol, hasVerifiedStopProtocol, isXenonProtocol } from './protocol-features'
import { BrokerEnvironment } from '../broker/identity'
import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { exchangeSessions, regularEquitySessions, type MarketHours } from '../market-hours'
import { defaultXenonIntradayCorePolicy } from '../strategy/xenon-intraday-core/policy'
import { xenonOrders } from './xenon-signals'
import { xenonEntryWindow } from './xenon-window'
import { jevSignalDueAtMs, jevSignalIntervalMs } from './observation-query'
import { usesReconciledXenonBaskets } from './protocol-schema'
import { OrderStatus, OrderType } from '../execution/contracts'
import { jevMarketForSymbol } from './markets'
import { isContinuousMarket } from '../market-hours'
import { Result, Schema } from 'effect'

import { canonicalJsonEqualV1 } from '../hash'
import { maximumBrokerObservationAgeMs } from '../broker/alpaca/observed-snapshot'
import { resolveAlphaRegularSession, noiseAreaBands } from '../strategy/intraday-alpha/signals'
import { pureEtfCheckpointMinutes } from '../market-data/intraday/trailing-baseline'
import { IntradaySnapshotPurpose } from '../market-data/intraday/model'
import type { IntradayQuote } from '../market-data/intraday/model'
import { intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'
import { parseUtcMillis } from '../time'
import { reproduceStrategySnapshot } from '../market-data/streaming/replay'
import { IsoDateSchema, Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { JevContractError } from './contract'
import {
  evaluateXenonMatureGivebackExit,
  evaluateXenonWinnerHoldExtension,
  isXenonDirectionalWinnerHoldTag,
  xenonDirectionalWinnerHoldPolicy,
  xenonMatureGivebackPolicy,
} from './exit-economics'
import { jevPositionExitPolicy } from './exit-policy'
import { jevProfitTargetCrossed } from './profit-target'
import { JevObservationSchema } from './observation-contract'
import {
  isTerminalJevOrder,
  type JevManagedPortfolio,
  JevPortfolioSchema,
  JevPurpose,
  jevManagedExitPlan,
} from './portfolio'
import type { JevStrategyExitPlan } from './strategy-exit-plan'
import { JevProtocolSchema } from './protocol'
import { jevProtocolDescriptor } from './protocol-registry'
import { isIntradayAlphaExitPlan, isShortExitPlan, type FundedEntryExitPlan } from '../strategy/funded-exit-plan'
import { intradayAlphaCandidateSymbols } from '../strategy/intraday-alpha/constants'
import { evaluateIntradayRegimeFlipExit, IntradayRegimeSide } from './intraday-regime-policy'
import { intradayRegimePolicyForProtocol } from './v47-equity-policy'
import { computeSnapshotBreadth } from './v55-gates'

export enum JevExitReason {
  ProfitTarget = 'PROFIT_TARGET',
  MaximumHold = 'MAXIMUM_HOLD',
  ProtectiveStop = 'PROTECTIVE_STOP',
  ProtectionReleased = 'PROTECTION_RELEASED',
  OppositeBandExit = 'OPPOSITE_BAND_EXIT',
  RegimeFlipExit = 'REGIME_FLIP_EXIT',
  XenonRebalance = 'F3_W1B_DROP',
  XenonUnmatchedOpening = 'XENON_UNMATCHED_OPENING',
  XenonPhaseClose = 'P2_EXIT',
  XenonMatureGiveback = 'XENON_MATURE_GIVEBACK',
}

/**
 * Structural compatibility type allowing exit paths to compile against both the current
 * #17811 Flipt catalog and the expanded #17802 catalog (`codex/bayn3-1229-flagkeys`).
 */
export type BaynExitFeatureFlags = Partial<BaynFeatureFlags> & {
  readonly xenonWinnerHoldExtension?: boolean
  readonly xenonMatureGivebackExit?: boolean
}

export const RecordedExitFeatureFlagsSchema = Schema.Struct({
  xenonWinnerHoldExtension: Schema.Boolean,
  xenonMatureGivebackExit: Schema.Boolean,
})
export type RecordedExitFeatureFlags = typeof RecordedExitFeatureFlagsSchema.Type

export const XenonWinnerHoldExtensionEvidenceSchema = Schema.Struct({
  alreadyExtended: Schema.Literal(true),
  extendedMaximumHoldDueAt: UtcInstantSchema,
  manifest: JevObservationSchema.fields.manifest,
  rows: JevObservationSchema.fields.rows,
})
export type XenonWinnerHoldExtensionEvidence = typeof XenonWinnerHoldExtensionEvidenceSchema.Type

const TriggerSchema = Schema.Union([
  Schema.Struct({ reason: Schema.Literals([JevExitReason.MaximumHold, JevExitReason.ProtectionReleased]) }),
  Schema.Struct({
    reason: Schema.Literals([
      JevExitReason.ProtectiveStop,
      JevExitReason.ProfitTarget,
      JevExitReason.OppositeBandExit,
      JevExitReason.RegimeFlipExit,
      JevExitReason.XenonRebalance,
      JevExitReason.XenonUnmatchedOpening,
      JevExitReason.XenonPhaseClose,
      JevExitReason.XenonMatureGiveback,
    ]),
    manifest: JevObservationSchema.fields.manifest,
    rows: JevObservationSchema.fields.rows,
  }),
])

export const JevPositionEvidenceSchema = Schema.Struct({
  cycleId: Sha256Schema,
  sessionDate: IsoDateSchema,
  protocol: JevProtocolSchema,
  portfolio: JevPortfolioSchema,
  observedAt: UtcInstantSchema,
  symbol: Schema.optionalKey(SymbolSchema),
  maximumHoldExitAt: Schema.optionalKey(UtcInstantSchema),
  exitFeatureFlags: Schema.optionalKey(RecordedExitFeatureFlagsSchema),
  winnerHoldExtension: Schema.optionalKey(XenonWinnerHoldExtensionEvidenceSchema),
})
export const JevExitEvidenceSchema = Schema.Struct({
  ...JevPositionEvidenceSchema.fields,
  trigger: TriggerSchema,
})
export type JevExitEvidence = typeof JevExitEvidenceSchema.Type

/** Pure exit arithmetic needs these policy facts; admission still decodes the complete current protocol. */
export type JevExitEvidenceMaterial = Omit<JevExitEvidence, 'protocol'> & {
  readonly protocol: Pick<
    JevExitEvidence['protocol'],
    'candidateSymbols' | 'maximumHoldingMinutes' | 'maximumQuoteAgeMs'
  > &
    Partial<
      Pick<
        JevExitEvidence['protocol'],
        | 'marketProfiles'
        | 'equityPolicyHash'
        | 'decisionDelaySeconds'
        | 'inferenceValidityMs'
        | 'flattenBeforeCloseMinutes'
      >
    > & { readonly schemaVersion?: string }
}

const disabledExitFeatureFlags: RecordedExitFeatureFlags = Object.freeze({
  xenonWinnerHoldExtension: false,
  xenonMatureGivebackExit: false,
})

/**
 * Exit feature flags apply strictly to sandbox/PAPER Xenon v59+ protocols (e.g. v59 and its
 * upcoming v60 successor). v58, non-Xenon protocols, and LIVE always evaluate as disabled.
 */
export const isXenonPaperFlagEligibleProtocol = (protocol: { readonly schemaVersion?: string }): boolean => {
  if (protocol.schemaVersion === undefined) return false
  const descriptor = jevProtocolDescriptor({ schemaVersion: protocol.schemaVersion })
  return (
    descriptor !== undefined &&
    descriptor.capabilities.xenon &&
    descriptor.sandboxOnly &&
    descriptor.versionNumber >= 59
  )
}

export const resolveEffectiveExitFeatureFlags = (
  flags: BaynExitFeatureFlags | undefined,
  context: {
    readonly protocol: { readonly schemaVersion?: string }
    readonly brokerEnvironment?: BrokerEnvironment
  },
): RecordedExitFeatureFlags => {
  if (
    context.brokerEnvironment === BrokerEnvironment.Live ||
    !isXenonPaperFlagEligibleProtocol(context.protocol) ||
    flags === undefined
  ) {
    return disabledExitFeatureFlags
  }
  return Object.freeze({
    xenonWinnerHoldExtension: flags.xenonWinnerHoldExtension === true,
    xenonMatureGivebackExit: flags.xenonMatureGivebackExit === true,
  })
}

const invalid = (message: string) => Result.fail(new JevContractError({ message }))
export const jevProtectiveQuoteIsFresh = (
  quote: Pick<IntradayQuote, 'eventAt'>,
  observedAt: string,
  maximumAgeMs: number,
): boolean => {
  const age = intradayAgeNanos(observedAt, quote.eventAt)
  return age >= 0n && age <= millisecondsAsNanos(maximumAgeMs)
}

export const jevProtectiveStopCrossed = (
  bidMicros: bigint,
  plan: Pick<JevStrategyExitPlan, 'stopPriceMicros'> & { readonly positionSide?: 'SHORT' },
  portfolio?: JevManagedPortfolio,
): boolean => {
  const stop = BigInt(portfolio?.be30Command?.stopPriceMicros ?? plan.stopPriceMicros)
  return plan.positionSide === 'SHORT' ? bidMicros >= stop : bidMicros <= stop
}
export const jevMaximumHoldDueAt = (firstFillAt: string, maximumHoldingMinutes: number): string =>
  new Date(Date.parse(firstFillAt) + maximumHoldingMinutes * 60_000).toISOString()

const xenonRebalanceMinutes = 30

export const xenonOpeningStartAt = (plan: FundedEntryExitPlan, observedAt: string) => {
  const { source, sourceStartAt } = plan.levels
  if (
    !('setup' in source) ||
    source.setup !== 'XENON_V2D' ||
    !(source.tag.startsWith('F3_W1A_') || source.tag.startsWith('F1_')) ||
    Date.parse(observedAt) >= Date.parse(sourceStartAt) + xenonRebalanceMinutes * jevSignalIntervalMs
  )
    return undefined
  return sourceStartAt
}

const isolatedOpeningLeg = (portfolio: JevManagedPortfolio, symbol: string, deadlineMs: number) => {
  const state = portfolio.brokerState
  if (
    portfolio.xenonOpeningEntryOnly !== true ||
    portfolio.exitRequestedAt !== null ||
    Date.parse(state.positionsObservedAt) < deadlineMs ||
    Date.parse(state.ordersObservedAt) < deadlineMs ||
    !portfolio.entryFills.every((fill) => fill.symbol === symbol)
  )
    return false
  const held = state.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n)
  const position = held[0]
  if (held.length !== 1 || position?.symbol !== symbol) return false
  const quantity = BigInt(position.quantityAtoms)
  // The portfolio decoder binds live protection to the entry plan, intent and exact exit side.
  const open = state.orders.filter((order) => !isTerminalJevOrder(order.status))
  if (open.some((order) => order.symbol !== symbol || order.status === OrderStatus.PartiallyFilled)) return false
  const stops = open.filter((order) => order.orderType === OrderType.StopLimit)
  return stops.length === 1 && BigInt(stops[0]?.quantityAtoms ?? '0') === (quantity < 0n ? -quantity : quantity)
}

export interface XenonWinnerHoldContext {
  readonly calendar: MarketHours
  readonly sessionDate: string
  readonly observedAt: string
  readonly entryPriceMicros: bigint
  readonly completedBarCloseMicros: bigint
  readonly alreadyExtended?: boolean
}

export interface XenonExitCheckpointOptions {
  readonly winnerHoldExtended?: boolean
  readonly featureFlags?: BaynExitFeatureFlags
  readonly entryPriceMicros?: bigint
  readonly completedBarCloseMicros?: bigint
  readonly alreadyExtended?: boolean
}

/** The frozen planner observes zero-based, completed bars and acts at the next minute open. */
export const xenonExitCheckpoint = (
  protocol: Partial<JevExitEvidenceMaterial['protocol']>,
  plan: FundedEntryExitPlan,
  calendar: MarketHours,
  sessionDate: string,
  observedAt: string,
  portfolio?: JevManagedPortfolio,
  options?: XenonExitCheckpointOptions,
) => {
  const source = plan.levels.source
  if (
    protocol.schemaVersion === undefined ||
    !isXenonProtocol({ schemaVersion: protocol.schemaVersion }) ||
    !('setup' in source) ||
    source.setup !== 'XENON_V2D' ||
    isContinuousMarket(calendar)
  )
    return undefined
  const session = regularEquitySessions(calendar).find(({ date }) => date === sessionDate)
  if (session === undefined || observedAt >= session.closeAt) return undefined
  const open = Date.parse(session.openAt)
  const minute = Math.floor((Date.parse(observedAt) - open) / 60_000) - 1
  if (
    portfolio !== undefined &&
    xenonOpeningStartAt(plan, observedAt) === session.openAt &&
    protocol.decisionDelaySeconds !== undefined &&
    protocol.inferenceValidityMs !== undefined &&
    protocol.maximumQuoteAgeMs !== undefined &&
    usesReconciledXenonBaskets({ ...protocol, schemaVersion: protocol.schemaVersion })
  ) {
    const window = xenonEntryWindow(session, { schemaVersion: protocol.schemaVersion }, plan.levels.sourceEndAt)
    if (window !== null && Date.parse(window.startAt) < open + xenonRebalanceMinutes * jevSignalIntervalMs) {
      // A final grace observation can still finish inference and submit against its execution quote.
      const deadline =
        jevSignalDueAtMs(Date.parse(window.lastRangeEndAt) + jevSignalIntervalMs, {
          decisionDelaySeconds: protocol.decisionDelaySeconds,
        }) +
        protocol.inferenceValidityMs +
        protocol.maximumQuoteAgeMs
      if (Date.parse(observedAt) >= deadline && isolatedOpeningLeg(portfolio, plan.levels.symbol, deadline))
        return JevExitReason.XenonUnmatchedOpening
    }
  }
  if (source.tag.startsWith('F3_W1A_') && minute + 1 >= xenonRebalanceMinutes) return JevExitReason.XenonRebalance
  const flatten =
    (Date.parse(session.closeAt) - open) / 60_000 - defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes
  if (source.tag.startsWith('P2_') && minute >= Math.min(defaultXenonIntradayCorePolicy.p2MidExitMinute, flatten - 5)) {
    if (minute < flatten && isXenonPaperFlagEligibleProtocol(protocol) && isXenonDirectionalWinnerHoldTag(source.tag)) {
      if (options?.winnerHoldExtended === true) return undefined
      if (
        options?.featureFlags?.xenonWinnerHoldExtension === true &&
        options.entryPriceMicros !== undefined &&
        options.completedBarCloseMicros !== undefined
      ) {
        const extension = evaluateXenonWinnerHoldExtension(
          {
            tag: source.tag,
            side: isShortExitPlan(plan) ? 'SHORT' : 'LONG',
            entryPriceMicros: options.entryPriceMicros,
            completedBarCloseMicros: options.completedBarCloseMicros,
            currentMinute: minute,
            flattenMinute: flatten,
            alreadyExtended: options.alreadyExtended === true,
          },
          xenonDirectionalWinnerHoldPolicy,
        )
        if (extension.extendToFlatten) return undefined
      }
    }
    return JevExitReason.XenonPhaseClose
  }
  return undefined
}

export const jevBasketExitReason = (
  protocol: JevExitEvidenceMaterial['protocol'],
  plan: FundedEntryExitPlan,
  portfolio: JevManagedPortfolio,
  snapshot: import('../market-data/streaming/snapshot').StrategyMarketSnapshot,
) =>
  Result.gen(function* () {
    const { manifest } = snapshot
    if (
      xenonExitCheckpoint(protocol, plan, manifest.calendar, manifest.sessionDate, manifest.observedAt) ===
      JevExitReason.XenonRebalance
    ) {
      if (portfolio.xenonHistory === undefined)
        return yield* invalid('Xenon rebalance requires the original entry history')
      const rangeEndAt = new Date(Date.parse(manifest.rangeStartAt) + xenonRebalanceMinutes * 60_000).toISOString()
      if (
        manifest.rangeEndAt < rangeEndAt ||
        !portfolio.entryFills.some((fill) => fill.symbol === plan.levels.symbol && fill.occurredAt < rangeEndAt)
      )
        return undefined
      // Keep current reconciled inventory and replay only the opening half hour, even after recovery.
      const orders = yield* xenonOrders({
        snapshot: {
          manifest: { ...manifest, rangeEndAt },
          bars: snapshot.bars.filter((bar) => bar.eventAt < rangeEndAt),
        },
        portfolio,
        xenonHistory: portfolio.xenonHistory,
      })
      return orders.some(
        (order) =>
          order.action === 'EXIT' && order.tag === JevExitReason.XenonRebalance && order.symbol === plan.levels.symbol,
      )
        ? JevExitReason.XenonRebalance
        : undefined
    }
    if (protocol.schemaVersion === undefined || isIntradayAlphaExitPlan(plan)) return undefined
    const policy = intradayRegimePolicyForProtocol({ schemaVersion: protocol.schemaVersion })
    if (policy === undefined) return undefined
    const breadth = yield* computeSnapshotBreadth({
      bars: snapshot.bars,
      allowedSymbols: [...protocol.candidateSymbols].sort(),
      sessionOpenAt: manifest.rangeStartAt,
      observedAt: manifest.rangeEndAt,
      policy,
    })
    const flip = yield* evaluateIntradayRegimeFlipExit({
      side: isShortExitPlan(plan) ? IntradayRegimeSide.Short : IntradayRegimeSide.Long,
      snapshot: breadth,
      policy,
    })
    return flip.shouldExit ? JevExitReason.RegimeFlipExit : undefined
  })

const maximumHoldExecutionLeadMs = 30_000
export const jevMaximumHoldSchedule = (
  firstFillAt: string,
  plan: FundedEntryExitPlan,
  protocol: { readonly schemaVersion?: string },
): { readonly maximumHoldDueAt: string; readonly maximumHoldExitAt?: string } => {
  const maximumHoldDueAt = jevMaximumHoldDueAt(firstFillAt, plan.levels.maximumHoldingMinutes)
  if (
    protocol.schemaVersion === undefined ||
    !hasVerifiedStopProtocol({ schemaVersion: protocol.schemaVersion }) ||
    (plan.schemaVersion !== 'bayn.jev-funded-exit-plan.v4' &&
      plan.schemaVersion !== 'bayn.jev-short-funded-exit-plan.v1')
  )
    return { maximumHoldDueAt }
  return {
    maximumHoldDueAt,
    maximumHoldExitAt: new Date(Date.parse(maximumHoldDueAt) - maximumHoldExecutionLeadMs).toISOString(),
  }
}

export interface XenonWinnerHoldWindow {
  readonly openAt: string
  readonly closeAt: string
  readonly flattenMinute: number
  readonly flattenDueMs: number
  readonly flattenDueAt: string
  readonly flattenExitAt?: string
  readonly nominalDeadlineMs: number
  readonly checkpointBarStartMs: number
  readonly checkpointBarEndMs: number
  readonly checkpointMinute: number
  readonly extendedSchedule: { readonly maximumHoldDueAt: string; readonly maximumHoldExitAt?: string }
}

/**
 * Computes the single bounded winner-hold extension window for an eligible PAPER Xenon v59+
 * directional position (`F1_DIR_*`, `P2_MID_*`), capping strictly at session flatten (`close - 5m`
 * or protocol `flattenBeforeCloseMinutes`, whichever is earlier).
 */
export const xenonWinnerHoldWindow = (
  protocol: Omit<Partial<JevExitEvidenceMaterial['protocol']>, 'flattenBeforeCloseMinutes'> & {
    readonly flattenBeforeCloseMinutes?: number
  },
  plan: FundedEntryExitPlan,
  firstFillOccurredAt: string,
  calendar: MarketHours,
  sessionDate: string,
): XenonWinnerHoldWindow | undefined => {
  const source = plan.levels.source
  if (
    !isXenonPaperFlagEligibleProtocol(protocol) ||
    !('setup' in source) ||
    source.setup !== 'XENON_V2D' ||
    !isXenonDirectionalWinnerHoldTag(source.tag) ||
    isContinuousMarket(calendar)
  )
    return undefined
  const session = regularEquitySessions(calendar).find(({ date }) => date === sessionDate)
  if (session === undefined) return undefined
  const openMs = Date.parse(session.openAt)
  const closeMs = Date.parse(session.closeAt)
  const totalMinutes = (closeMs - openMs) / 60_000
  if (!Number.isSafeInteger(totalMinutes) || totalMinutes <= 0) return undefined
  const policyFlattenDueMs =
    openMs + (totalMinutes - xenonDirectionalWinnerHoldPolicy.flattenBeforeCloseMinutes) * 60_000
  const protocolFlattenLeadMinutes =
    protocol.flattenBeforeCloseMinutes ?? xenonDirectionalWinnerHoldPolicy.flattenBeforeCloseMinutes
  const protocolFlattenDueMs = closeMs - protocolFlattenLeadMinutes * 60_000
  const flattenDueMs = Math.min(policyFlattenDueMs, protocolFlattenDueMs)
  const flattenMinute = Math.floor((flattenDueMs - openMs) / 60_000)
  if (!Number.isSafeInteger(flattenMinute) || flattenMinute <= 0 || flattenDueMs <= openMs) return undefined
  const baseSchedule = jevMaximumHoldSchedule(firstFillOccurredAt, plan, protocol)
  const baseDueMs = Date.parse(baseSchedule.maximumHoldDueAt)
  const baseExitMs = Date.parse(baseSchedule.maximumHoldExitAt ?? baseSchedule.maximumHoldDueAt)
  const firstFillMs = Date.parse(firstFillOccurredAt)
  if (
    !Number.isFinite(baseDueMs) ||
    !Number.isFinite(baseExitMs) ||
    !Number.isFinite(firstFillMs) ||
    flattenDueMs <= baseDueMs
  )
    return undefined
  const phaseCloseMinute = Math.min(defaultXenonIntradayCorePolicy.p2MidExitMinute, flattenMinute - 5)
  const phaseCloseMs = openMs + (phaseCloseMinute + 1) * 60_000
  const nominalDeadlineMs = source.tag.startsWith('P2_') ? Math.min(baseExitMs, phaseCloseMs) : baseExitMs
  const checkpointBarEndMs = Math.floor(nominalDeadlineMs / 60_000) * 60_000
  const checkpointBarStartMs = checkpointBarEndMs - 60_000
  const checkpointMinute = Math.floor((checkpointBarEndMs - openMs) / 60_000) - 1
  if (checkpointBarEndMs <= firstFillMs || checkpointMinute < 0 || checkpointMinute >= flattenMinute) return undefined
  const flattenDueAt = new Date(flattenDueMs).toISOString()
  const flattenExitAt =
    baseSchedule.maximumHoldExitAt === undefined
      ? undefined
      : new Date(flattenDueMs - maximumHoldExecutionLeadMs).toISOString()
  const extendedSchedule =
    flattenExitAt === undefined
      ? { maximumHoldDueAt: flattenDueAt }
      : { maximumHoldDueAt: flattenDueAt, maximumHoldExitAt: flattenExitAt }
  return {
    openAt: session.openAt,
    closeAt: session.closeAt,
    flattenMinute,
    flattenDueMs,
    flattenDueAt,
    ...(flattenExitAt === undefined ? {} : { flattenExitAt }),
    nominalDeadlineMs,
    checkpointBarStartMs,
    checkpointBarEndMs,
    checkpointMinute,
    extendedSchedule,
  }
}

/**
 * Shared verifier for IEX `BreadthRegime` snapshots used by basket exits, mature giveback exits,
 * and winner-hold checkpoint bar evidence.
 */
export const verifyBreadthRegimeSnapshot = (input: {
  readonly protocol: JevExitEvidenceMaterial['protocol']
  readonly symbol: string
  readonly sessionDate: string
  readonly observedAt: string
  readonly nowMs: number
  readonly firstFillMs: number
  readonly snapshot: import('../market-data/streaming/snapshot').StrategyMarketSnapshot
  readonly mode: 'full' | 'winner-hold'
  readonly checkpointBarEndMs?: number
}): boolean => {
  const m = input.snapshot.manifest
  const market = jevMarketForSymbol(
    input.symbol,
    input.protocol.marketProfiles?.find((profile) => profile.feed === m.feed)?.universeId ?? m.universeId,
  )
  const regularSession = isContinuousMarket(m.calendar)
    ? undefined
    : regularEquitySessions(m.calendar).find(({ date }) => date === input.sessionDate)
  if (
    regularSession === undefined ||
    m.purpose !== IntradaySnapshotPurpose.BreadthRegime ||
    m.sessionDate !== input.sessionDate ||
    m.feed !== 'iex' ||
    m.feed !== market.feed ||
    m.delayClass !== market.delayClass ||
    m.universeId !== market.universeId ||
    m.universeSymbolHash !== market.universeSymbolHash ||
    !equal(m.universe, market.universe) ||
    !equal(m.sourceTopics, market.sourceTopics) ||
    m.rangeStartAt !== regularSession.openAt ||
    input.observedAt >= regularSession.closeAt
  ) {
    return false
  }
  const expectedSymbols = [...input.protocol.candidateSymbols].sort()
  const rangeEndMs = parseUtcMillis(m.rangeEndAt)
  if (rangeEndMs === undefined) return false
  if (input.mode === 'full') {
    const minuteEnd = Math.floor(input.nowMs / 60_000) * 60_000
    return (
      m.observedAt === input.observedAt &&
      equal(m.symbols, expectedSymbols) &&
      rangeEndMs === minuteEnd &&
      rangeEndMs > input.firstFillMs
    )
  }
  const checkpointBarEndMs = input.checkpointBarEndMs
  const snapObservedMs = parseUtcMillis(m.observedAt)
  return (
    checkpointBarEndMs !== undefined &&
    snapObservedMs !== undefined &&
    (equal(m.symbols, [input.symbol]) || equal(m.symbols, expectedSymbols)) &&
    snapObservedMs >= checkpointBarEndMs &&
    snapObservedMs <= input.nowMs &&
    m.observedAt < regularSession.closeAt &&
    rangeEndMs >= checkpointBarEndMs &&
    rangeEndMs <= Math.floor(snapObservedMs / 60_000) * 60_000
  )
}

/**
 * Verifies the immutable completed checkpoint bar in a `BreadthRegime` snapshot and decides whether
 * the directional Xenon position qualifies for its single bounded winner-hold extension to flatten.
 */
export const evaluateXenonWinnerHoldFromSnapshot = (input: {
  readonly protocol: JevExitEvidenceMaterial['protocol']
  readonly plan: FundedEntryExitPlan
  readonly symbol: string
  readonly entryPriceMicros: bigint
  readonly firstFillOccurredAt: string
  readonly sessionDate: string
  readonly observedAt: string
  readonly snapshot: import('../market-data/streaming/snapshot').StrategyMarketSnapshot
}): Result.Result<{ readonly extended: boolean; readonly window: XenonWinnerHoldWindow }, JevContractError> =>
  Result.gen(function* () {
    const { protocol, plan, symbol, entryPriceMicros, firstFillOccurredAt, sessionDate, observedAt, snapshot } = input
    const window = xenonWinnerHoldWindow(protocol, plan, firstFillOccurredAt, snapshot.manifest.calendar, sessionDate)
    if (window === undefined) {
      return yield* invalid('Winner hold requires an eligible PAPER Xenon v59+ directional plan')
    }
    const nowMs = parseUtcMillis(observedAt)
    const firstFillMs = parseUtcMillis(firstFillOccurredAt)
    if (nowMs === undefined || firstFillMs === undefined) {
      return yield* invalid('Winner hold requires valid observedAt and first fill timestamps')
    }
    if (
      !verifyBreadthRegimeSnapshot({
        protocol,
        symbol,
        sessionDate,
        observedAt,
        nowMs,
        firstFillMs,
        snapshot,
        mode: 'winner-hold',
        checkpointBarEndMs: window.checkpointBarEndMs,
      })
    ) {
      return yield* invalid('Winner hold requires a verified post-checkpoint IEX bar snapshot')
    }
    const source = plan.levels.source
    if (!('setup' in source) || source.setup !== 'XENON_V2D') {
      return { extended: false, window }
    }
    const checkpointBar = snapshot.bars.find((bar) => {
      if (bar.symbol !== symbol || !bar.final || !Number.isFinite(bar.close) || bar.close <= 0) return false
      const barStartMs = parseUtcMillis(bar.eventAt)
      if (barStartMs !== window.checkpointBarStartMs) return false
      return (
        intradayAgeNanos(snapshot.manifest.observedAt, bar.ingestedAt) >= 0n &&
        intradayAgeNanos(bar.ingestedAt, bar.eventAt) >= 0n
      )
    })
    if (checkpointBar === undefined) {
      return { extended: false, window }
    }
    const short = isShortExitPlan(plan)
    const completedBarCloseMicros = yield* priceNumberToMicros(
      checkpointBar.close,
      `bar close for ${symbol}`,
      short ? 'UP' : 'DOWN',
    ).pipe(Result.mapError((cause) => new JevContractError({ message: `Invalid bar close for ${symbol}`, cause })))
    const decision = evaluateXenonWinnerHoldExtension(
      {
        tag: source.tag,
        side: short ? 'SHORT' : 'LONG',
        entryPriceMicros,
        completedBarCloseMicros,
        currentMinute: window.checkpointMinute,
        flattenMinute: window.flattenMinute,
        alreadyExtended: false,
      },
      xenonDirectionalWinnerHoldPolicy,
    )
    return { extended: decision.extendToFlatten, window }
  })

/**
 * Evaluates flag-gated (`xenonWinnerHoldExtension`) hold extension for profitable directional
 * Xenon v59+ PAPER positions (`F1_DIR_*`, `P2_MID_*`) to session flatten while preserving the
 * original protective stop. Returns the exact baseline schedule when ineligible or disabled.
 */
export const jevEffectiveMaximumHoldSchedule = (
  firstFillAt: string,
  plan: FundedEntryExitPlan,
  protocol: { readonly schemaVersion?: string; readonly flattenBeforeCloseMinutes?: number },
  options?: {
    readonly featureFlags?: BaynExitFeatureFlags
    readonly winnerHoldContext?: XenonWinnerHoldContext
  },
): { readonly maximumHoldDueAt: string; readonly maximumHoldExitAt?: string; readonly extendedToFlatten: boolean } => {
  const base = jevMaximumHoldSchedule(firstFillAt, plan, protocol)
  const ctx = options?.winnerHoldContext
  if (options?.featureFlags?.xenonWinnerHoldExtension !== true || ctx === undefined || ctx.alreadyExtended === true) {
    return { ...base, extendedToFlatten: false }
  }
  const window = xenonWinnerHoldWindow(protocol, plan, firstFillAt, ctx.calendar, ctx.sessionDate)
  if (window === undefined || ctx.observedAt >= window.closeAt) {
    return { ...base, extendedToFlatten: false }
  }
  const source = plan.levels.source
  if (!('setup' in source) || source.setup !== 'XENON_V2D') {
    return { ...base, extendedToFlatten: false }
  }
  const openMs = Date.parse(window.openAt)
  const currentMinute = Math.floor((Date.parse(ctx.observedAt) - openMs) / 60_000) - 1
  const decision = evaluateXenonWinnerHoldExtension(
    {
      tag: source.tag,
      side: isShortExitPlan(plan) ? 'SHORT' : 'LONG',
      entryPriceMicros: ctx.entryPriceMicros,
      completedBarCloseMicros: ctx.completedBarCloseMicros,
      currentMinute,
      flattenMinute: window.flattenMinute,
      alreadyExtended: false,
    },
    xenonDirectionalWinnerHoldPolicy,
  )
  if (!decision.extendToFlatten) {
    return { ...base, extendedToFlatten: false }
  }
  return {
    ...window.extendedSchedule,
    extendedToFlatten: true,
  }
}

export const effectiveMaximumHoldScheduleFromEvidence = (
  evidence: { readonly winnerHoldExtension?: XenonWinnerHoldExtensionEvidence },
  firstFillAt: string,
  plan: FundedEntryExitPlan,
  protocol: { readonly schemaVersion?: string },
): { readonly maximumHoldDueAt: string; readonly maximumHoldExitAt?: string } => {
  const base = jevMaximumHoldSchedule(firstFillAt, plan, protocol)
  const ext = evidence.winnerHoldExtension
  if (ext === undefined) return base
  if (base.maximumHoldExitAt === undefined) return { maximumHoldDueAt: ext.extendedMaximumHoldDueAt }
  return {
    maximumHoldDueAt: ext.extendedMaximumHoldDueAt,
    maximumHoldExitAt: new Date(Date.parse(ext.extendedMaximumHoldDueAt) - maximumHoldExecutionLeadMs).toISOString(),
  }
}

/**
 * Evaluates flag-gated (`xenonMatureGivebackExit`) mature peak giveback exit on eligible PAPER
 * Xenon v59+ directional positions using strictly causal, fresh completed post-fill 1m bar closes.
 */
export const xenonMatureGivebackCrossed = (input: {
  readonly protocol: Partial<JevExitEvidenceMaterial['protocol']>
  readonly plan: FundedEntryExitPlan
  readonly portfolio: JevManagedPortfolio
  readonly snapshot: import('../market-data/streaming/snapshot').StrategyMarketSnapshot
  readonly observedAt: string
  readonly featureFlags?: BaynExitFeatureFlags
}): Result.Result<boolean, JevContractError> =>
  Result.gen(function* () {
    if (input.featureFlags?.xenonMatureGivebackExit !== true) return false
    const { protocol, plan, portfolio, snapshot, observedAt } = input
    const source = plan.levels.source
    if (
      !isXenonPaperFlagEligibleProtocol(protocol) ||
      !('setup' in source) ||
      source.setup !== 'XENON_V2D' ||
      !isXenonDirectionalWinnerHoldTag(source.tag) ||
      isContinuousMarket(snapshot.manifest.calendar)
    )
      return false
    const session = regularEquitySessions(snapshot.manifest.calendar).find(
      ({ date }) => date === snapshot.manifest.sessionDate,
    )
    if (session === undefined || observedAt >= session.closeAt) return false
    const openMs = Date.parse(session.openAt)
    const totalMinutes = (Date.parse(session.closeAt) - openMs) / 60_000
    const flattenMinute = totalMinutes - defaultXenonIntradayCorePolicy.hardFlatBeforeCloseMinutes
    const observedMs = parseUtcMillis(observedAt)
    const symbol = plan.levels.symbol
    const position = portfolio.brokerState.positions.find(
      (entry) => entry.symbol === symbol && BigInt(entry.quantityAtoms) !== 0n,
    )
    const firstFill = portfolio.entryFills.find((fill) => fill.symbol === symbol) ?? portfolio.entryFills[0]
    if (observedMs === undefined || position === undefined || firstFill === undefined) return false
    const firstFillMs = parseUtcMillis(firstFill.occurredAt)
    if (firstFillMs === undefined) return false
    const minuteEndMs = Math.floor(observedMs / 60_000) * 60_000
    const completedHoldMinutes = Math.floor((minuteEndMs - firstFillMs) / 60_000)
    if (completedHoldMinutes < xenonMatureGivebackPolicy.minimumHoldMinutes) return false
    const currentMinute = Math.floor((minuteEndMs - openMs) / 60_000) - 1
    if (currentMinute < 0 || currentMinute >= flattenMinute) return false
    const firstFullBarStartMs = Math.ceil(firstFillMs / 60_000) * 60_000
    const latestBarStartMs = minuteEndMs - 60_000
    const symbolBars = snapshot.bars
      .filter((bar) => {
        if (bar.symbol !== symbol || !bar.final || !Number.isFinite(bar.close) || bar.close <= 0) return false
        const barStartMs = parseUtcMillis(bar.eventAt)
        if (barStartMs === undefined || barStartMs < firstFullBarStartMs || barStartMs >= minuteEndMs) return false
        return intradayAgeNanos(observedAt, bar.ingestedAt) >= 0n && intradayAgeNanos(bar.ingestedAt, bar.eventAt) >= 0n
      })
      .toSorted((left, right) => Date.parse(left.eventAt) - Date.parse(right.eventAt))
    const latestBar = symbolBars.at(-1)
    if (latestBar === undefined || parseUtcMillis(latestBar.eventAt) !== latestBarStartMs) return false
    const short = isShortExitPlan(plan)
    let peakCompletedCloseMicros: bigint | undefined
    for (const bar of symbolBars) {
      const peakCandidate = yield* priceNumberToMicros(
        bar.close,
        `bar close for ${symbol}`,
        short ? 'UP' : 'DOWN',
      ).pipe(Result.mapError((cause) => new JevContractError({ message: `Invalid bar close for ${symbol}`, cause })))
      if (
        peakCompletedCloseMicros === undefined ||
        (short ? peakCandidate < peakCompletedCloseMicros : peakCandidate > peakCompletedCloseMicros)
      ) {
        peakCompletedCloseMicros = peakCandidate
      }
    }
    const latestCloseMicros = yield* priceNumberToMicros(
      latestBar.close,
      `bar close for ${symbol}`,
      short ? 'DOWN' : 'UP',
    ).pipe(Result.mapError((cause) => new JevContractError({ message: `Invalid bar close for ${symbol}`, cause })))
    if (peakCompletedCloseMicros === undefined) return false
    const entryPriceMicros = BigInt(position.averageEntryPriceMicros)
    const decision = evaluateXenonMatureGivebackExit(
      {
        tag: source.tag,
        side: short ? 'SHORT' : 'LONG',
        entryPriceMicros,
        peakCompletedCloseMicros,
        completedBarCloseMicros: latestCloseMicros,
        holdMinutes: completedHoldMinutes,
        currentMinute,
        flattenMinute,
      },
      xenonMatureGivebackPolicy,
    )
    return decision.shouldExit
  })

export const jevBrokerEvidenceFreshUntilMs = (state: {
  readonly account: { readonly observedAt: string }
  readonly positionsObservedAt: string
  readonly ordersObservedAt: string
  readonly reconciliation: { readonly reconciledAt: string }
}): number =>
  Math.min(
    Date.parse(state.account.observedAt),
    Date.parse(state.positionsObservedAt),
    Date.parse(state.ordersObservedAt),
    Date.parse(state.reconciliation.reconciledAt),
  ) + maximumBrokerObservationAgeMs
const equal = canonicalJsonEqualV1

type PriceExitSource = {
  readonly manifest: unknown
  readonly rows: typeof JevObservationSchema.fields.rows.Type
}

/** Reproduce source identity and prices without treating transient quote availability as a contract failure. */
export const reproducePositionQuote = (
  input: Pick<JevExitEvidenceMaterial, 'protocol' | 'sessionDate' | 'observedAt'> & {
    readonly symbol: string
    readonly positionSide?: 'SHORT'
    readonly checkpoint?: true
  },
  source: PriceExitSource,
) =>
  Result.gen(function* () {
    const snapshot = yield* reproduceStrategySnapshot(source.manifest, source.rows)
    const { protocol, sessionDate, observedAt, symbol } = input
    const m = snapshot.manifest
    const market = jevMarketForSymbol(
      symbol,
      protocol.marketProfiles?.find((profile) => profile.feed === m.feed)?.universeId ?? m.universeId,
    )
    const end = Math.floor(Date.parse(observedAt) / 60_000) * 60_000
    const session = isContinuousMarket(m.calendar)
      ? undefined
      : exchangeSessions(m.calendar).find(({ date }) => date === sessionDate)
    if (
      m.purpose !==
        (input.checkpoint === true
          ? IntradaySnapshotPurpose.PositionCheckpoint
          : IntradaySnapshotPurpose.Liquidation) ||
      m.observedAt !== observedAt ||
      m.sessionDate !== sessionDate ||
      m.symbols.length !== 1 ||
      m.symbols[0] !== symbol ||
      m.universeId !== market.universeId ||
      m.universeSymbolHash !== market.universeSymbolHash ||
      !equal(m.universe, market.universe) ||
      m.feed !== market.feed ||
      m.delayClass !== market.delayClass ||
      !equal(m.sourceTopics, market.sourceTopics) ||
      m.maximumQuoteAgeMs !== protocol.maximumQuoteAgeMs ||
      Date.parse(m.rangeEndAt) !== end ||
      Date.parse(m.rangeStartAt) !== end - 60_000 ||
      (!isContinuousMarket(m.calendar) &&
        (session === undefined || m.rangeStartAt < session.openAt || observedAt >= session.closeAt))
    )
      return yield* invalid('Price exit requires a fresh reproduced liquidation quote from the exact market source')
    const quote = snapshot.latestQuotes[symbol]
    if (quote === undefined) return yield* invalid('Price exit has no fresh executable bid')
    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    return { bid, ask, quote, snapshot }
  })

export const verifiedPositionQuote = (input: Parameters<typeof reproducePositionQuote>[0], source: PriceExitSource) =>
  Result.gen(function* () {
    const evidence = yield* reproducePositionQuote(input, source)
    const { quote } = evidence
    if (
      (input.positionSide === 'SHORT' ? quote.askSize <= 0 : quote.bidSize <= 0) ||
      !jevProtectiveQuoteIsFresh(quote, input.observedAt, input.protocol.maximumQuoteAgeMs)
    )
      return yield* invalid('Price exit has no fresh executable bid')
    return evidence
  })

export const validateJevPositionEvidence = (
  evidence: Omit<JevExitEvidenceMaterial, 'trigger'>,
  options?: { readonly featureFlags?: BaynExitFeatureFlags },
) =>
  Result.gen(function* () {
    const { portfolio, protocol } = evidence
    if (portfolio.purpose !== JevPurpose.Manage) return yield* invalid('Exit requires an accounted held position')
    if (
      portfolio.be30Command !== undefined &&
      (protocol.schemaVersion === undefined ||
        !hasCompositeEntryProtocol({ schemaVersion: protocol.schemaVersion }) ||
        portfolio.be30Command.cycleId !== evidence.cycleId)
    )
      return yield* invalid('BE30 protection requires the bound composite cycle')
    if (portfolio.managedSymbol !== undefined && portfolio.managedSymbol !== evidence.symbol)
      return yield* invalid('Position evidence must manage the exact bound ETF leg')
    const state = portfolio.brokerState
    const position =
      evidence.symbol === undefined
        ? (state.positions.find(
            (entry) => BigInt(entry.quantityAtoms) !== 0n && entry.symbol in portfolio.exitPolicy.plans,
          ) ?? state.positions.find(({ quantityAtoms }) => BigInt(quantityAtoms) !== 0n))
        : state.positions.find((entry) => entry.symbol === evidence.symbol && BigInt(entry.quantityAtoms) !== 0n)
    const entryPlan = yield* jevManagedExitPlan(portfolio, evidence.symbol ?? position?.symbol)
    const alphaPlan = isIntradayAlphaExitPlan(entryPlan)
    if (!alphaPlan && !equal(portfolio.exitPolicy, jevPositionExitPolicy(protocol, portfolio.exitPolicy.plans)))
      return yield* invalid('Exit policy differs from the policy sealed into the entry decision')
    const symbolFills =
      position === undefined ? [] : portfolio.entryFills.filter((fill) => fill.symbol === position.symbol)
    const firstFill = symbolFills[0] ?? portfolio.entryFills[0]
    if (position === undefined || firstFill === undefined)
      return yield* invalid('Exit requires a long position with cost basis and its first fill')
    const market = jevMarketForSymbol(position.symbol)
    const now = parseUtcMillis(evidence.observedAt)
    if (now === undefined) return yield* invalid('Exit requires current position evidence for its strategy session')
    const symbolAllowed = alphaPlan
      ? intradayAlphaCandidateSymbols.some((candidate) => candidate === position.symbol)
      : protocol.candidateSymbols.includes(position.symbol)
    if (
      !symbolAllowed ||
      (market.feed !== 'us' &&
        (firstFill.occurredAt.slice(0, 10) !== evidence.sessionDate ||
          evidence.observedAt.slice(0, 10) !== evidence.sessionDate)) ||
      [
        state.account.observedAt,
        state.positionsObservedAt,
        state.ordersObservedAt,
        state.reconciliation.reconciledAt,
      ].some((at) => {
        const atMs = parseUtcMillis(at)
        return atMs === undefined || atMs > now
      }) ||
      now >= jevBrokerEvidenceFreshUntilMs(state)
    )
      return yield* invalid('Exit requires current position evidence for its strategy session')
    let schedule = jevMaximumHoldSchedule(firstFill.occurredAt, entryPlan, protocol)
    const ext = evidence.winnerHoldExtension
    if (ext !== undefined) {
      if (
        evidence.exitFeatureFlags?.xenonWinnerHoldExtension !== true ||
        (options?.featureFlags !== undefined && options.featureFlags.xenonWinnerHoldExtension !== true)
      ) {
        return yield* invalid('Winner hold extension requires the xenonWinnerHoldExtension feature flag')
      }
      const extSnapshot = yield* reproduceStrategySnapshot(ext.manifest, ext.rows)
      const verified = yield* evaluateXenonWinnerHoldFromSnapshot({
        protocol,
        plan: entryPlan,
        symbol: position.symbol,
        entryPriceMicros: BigInt(position.averageEntryPriceMicros),
        firstFillOccurredAt: firstFill.occurredAt,
        sessionDate: evidence.sessionDate,
        observedAt: evidence.observedAt,
        snapshot: extSnapshot,
      })
      if (
        !verified.extended ||
        now < verified.window.nominalDeadlineMs ||
        ext.extendedMaximumHoldDueAt !== verified.window.flattenDueAt
      ) {
        return yield* invalid('Winner hold extension evidence does not reproduce a valid extension to flatten')
      }
      schedule = verified.window.extendedSchedule
    }
    if (
      evidence.maximumHoldExitAt !== undefined &&
      (evidence.maximumHoldExitAt !== schedule.maximumHoldExitAt ||
        evidence.observedAt >= schedule.maximumHoldDueAt ||
        portfolio.exitRequestedAt !== null)
    )
      return yield* invalid('The timed exit must match the first fill and the original entry plan')
    const exitAt = evidence.maximumHoldExitAt ?? schedule.maximumHoldDueAt
    return { portfolio, position, entryPlan, now, exitAt, schedule }
  })

/** A zero width is a real observation: the gap-aware open and prior close remain the bands. */
export const oppositeAlphaBandCrossed = (
  snapshot: import('../market-data/streaming/snapshot').StrategyMarketSnapshot,
  plan: import('../strategy/intraday-alpha/exit-plan').IntradayAlphaFundedExitPlan,
) =>
  Result.gen(function* () {
    const { fillAnchored, symbol } = plan.levels
    if (fillAnchored === undefined) return false
    const { calendar, sessionDate, rangeEndAt } = snapshot.manifest
    const regular = yield* resolveAlphaRegularSession(calendar, sessionDate)
    const end = Date.parse(rangeEndAt)
    const minute = (end - regular.openMs) / 60_000
    if (
      !pureEtfCheckpointMinutes.some((cp) => cp === minute) ||
      end > regular.closeMs - 30 * 60_000 ||
      rangeEndAt <= plan.levels.sourceEndAt
    )
      return false
    const width = fillAnchored.checkpointSwings[String(minute)]
    if (width === undefined) return false
    const bar = snapshot.bars.find((record) => record.symbol === symbol && Date.parse(record.eventAt) === end - 60_000)
    if (bar === undefined || intradayAgeNanos(bar.ingestedAt, bar.eventAt) < millisecondsAsNanos(60_000))
      return yield* invalid('Opposite-band exit requires the completed checkpoint bar')
    const { upperBand, lowerBand } = noiseAreaBands(
      fillAnchored.sessionOpen,
      fillAnchored.previousClose,
      width,
      fillAnchored.bandMultiplier,
    )
    return isShortExitPlan(plan) ? bar.close > upperBand : bar.close < lowerBand
  })

export const deriveJevExitTargetMaterial = <Evidence extends JevExitEvidenceMaterial>(
  evidence: Evidence,
  options?: { readonly featureFlags?: BaynExitFeatureFlags },
) =>
  Result.gen(function* () {
    const { protocol, trigger } = evidence
    const { portfolio, position, entryPlan, now, exitAt } = yield* validateJevPositionEvidence(evidence, options)
    if (evidence.maximumHoldExitAt !== undefined && trigger.reason !== JevExitReason.MaximumHold)
      return yield* invalid('Only a timed exit can carry a holding execution window')
    let commitDeadlineAt = new Date(now + protocol.maximumQuoteAgeMs).toISOString()
    switch (trigger.reason) {
      case JevExitReason.ProtectionReleased:
        if (portfolio.exitRequestedAt === null || portfolio.exitRequestedAt > evidence.observedAt)
          return yield* invalid('Protection release requires a durable exit request or an accounted protective fill')
        break
      case JevExitReason.MaximumHold: {
        const exitAtMs = parseUtcMillis(exitAt)
        if (exitAtMs === undefined || now < exitAtMs) return yield* invalid('The entry-bound timed exit is not due')
        break
      }
      case JevExitReason.XenonMatureGiveback: {
        if (
          evidence.exitFeatureFlags?.xenonMatureGivebackExit !== true ||
          (options?.featureFlags !== undefined && options.featureFlags.xenonMatureGivebackExit !== true)
        ) {
          return yield* invalid('Mature giveback exit requires the xenonMatureGivebackExit feature flag')
        }
        const snapshot = yield* reproduceStrategySnapshot(trigger.manifest, trigger.rows)
        const symbolFills = portfolio.entryFills.filter((fill) => fill.symbol === position.symbol)
        const firstFill = symbolFills[0] ?? portfolio.entryFills[0]
        const firstFillOccurredMs = firstFill === undefined ? undefined : parseUtcMillis(firstFill.occurredAt)
        if (
          firstFill === undefined ||
          firstFillOccurredMs === undefined ||
          !verifyBreadthRegimeSnapshot({
            protocol,
            symbol: position.symbol,
            sessionDate: evidence.sessionDate,
            observedAt: evidence.observedAt,
            nowMs: now,
            firstFillMs: firstFillOccurredMs,
            snapshot,
            mode: 'full',
          })
        ) {
          return yield* invalid('Mature giveback exit requires a fresh post-fill full-session IEX breadth snapshot')
        }
        const crossed = yield* xenonMatureGivebackCrossed({
          protocol,
          plan: entryPlan,
          portfolio,
          snapshot,
          observedAt: evidence.observedAt,
          featureFlags: evidence.exitFeatureFlags,
        })
        if (!crossed) return yield* invalid('Mature giveback exit threshold has not been crossed')
        break
      }
      case JevExitReason.XenonRebalance:
      case JevExitReason.RegimeFlipExit: {
        const snapshot = yield* reproduceStrategySnapshot(trigger.manifest, trigger.rows)
        const symbolFills = portfolio.entryFills.filter((fill) => fill.symbol === position.symbol)
        const firstFill = symbolFills[0] ?? portfolio.entryFills[0]
        const firstFillOccurredMs = firstFill === undefined ? undefined : parseUtcMillis(firstFill.occurredAt)
        if (
          firstFill === undefined ||
          firstFillOccurredMs === undefined ||
          !verifyBreadthRegimeSnapshot({
            protocol,
            symbol: position.symbol,
            sessionDate: evidence.sessionDate,
            observedAt: evidence.observedAt,
            nowMs: now,
            firstFillMs: firstFillOccurredMs,
            snapshot,
            mode: 'full',
          })
        )
          return yield* invalid('Basket exit requires a fresh post-fill full-session IEX breadth snapshot')
        const reason = yield* jevBasketExitReason(protocol, entryPlan, portfolio, snapshot)
        if (reason !== trigger.reason)
          return yield* invalid('The basket exit decision does not reproduce for this held symbol')
        break
      }
      case JevExitReason.ProtectiveStop:
      case JevExitReason.ProfitTarget:
      case JevExitReason.XenonPhaseClose:
      case JevExitReason.XenonUnmatchedOpening:
      case JevExitReason.OppositeBandExit: {
        const short = isShortExitPlan(entryPlan)
        const { bid, ask, quote, snapshot } = yield* verifiedPositionQuote(
          {
            ...evidence,
            symbol: position.symbol,
            ...(short ? { positionSide: 'SHORT' as const } : {}),
            ...(trigger.reason === JevExitReason.OppositeBandExit ? { checkpoint: true as const } : {}),
          },
          trigger,
        )
        const exitPrice = short ? ask : bid
        const crossed =
          trigger.reason === JevExitReason.XenonPhaseClose || trigger.reason === JevExitReason.XenonUnmatchedOpening
            ? xenonExitCheckpoint(
                protocol,
                entryPlan,
                snapshot.manifest.calendar,
                evidence.sessionDate,
                evidence.observedAt,
                portfolio,
              ) === trigger.reason
            : trigger.reason === JevExitReason.ProtectiveStop
              ? jevProtectiveStopCrossed(exitPrice, entryPlan.levels, portfolio)
              : trigger.reason === JevExitReason.OppositeBandExit
                ? portfolio.managedSymbol === position.symbol &&
                  isIntradayAlphaExitPlan(entryPlan) &&
                  (yield* oppositeAlphaBandCrossed(snapshot, entryPlan))
                : yield* jevProfitTargetCrossed(portfolio, exitPrice, position.symbol)
        if (!crossed) return yield* invalid('The verified bid has not crossed its entry-bound exit threshold')
        commitDeadlineAt = new Date(Date.parse(quote.eventAt) + protocol.maximumQuoteAgeMs).toISOString()
        break
      }
    }
    return {
      schemaVersion: 'bayn.jev-exit-target.v5' as const,
      strategyName: 'jev' as const,
      cycleId: evidence.cycleId,
      entryDecisionHash: portfolio.entryDecisionHash,
      sessionDate: evidence.sessionDate,
      symbols: [position.symbol],
      targetWeights: { [position.symbol]: 0 as const },
      reason: trigger.reason,
      observedAt: evidence.observedAt,
      commitDeadlineAt,
      evidence,
    }
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev exit evidence does not reproduce', cause })))

export const decideJevExit = (input: unknown, options?: { readonly featureFlags?: BaynExitFeatureFlags }) =>
  Schema.decodeUnknownResult(
    JevExitEvidenceSchema,
    strictParseOptions,
  )(input).pipe(
    Result.flatMap((evidence) => deriveJevExitTargetMaterial(evidence, options)),
    Result.mapError((cause) => new JevContractError({ message: 'Jev exit evidence does not reproduce', cause })),
  )

export const JevExitTargetSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-exit-target.v5'),
  strategyName: Schema.Literal('jev'),
  cycleId: Sha256Schema,
  entryDecisionHash: Sha256Schema,
  sessionDate: IsoDateSchema,
  symbols: Schema.Array(SymbolSchema).check(Schema.isMinLength(1), Schema.isMaxLength(1)),
  targetWeights: Schema.Record(SymbolSchema, Schema.Literal(0)),
  reason: Schema.Enum(JevExitReason),
  observedAt: UtcInstantSchema,
  commitDeadlineAt: UtcInstantSchema,
  evidence: JevExitEvidenceSchema,
}).check(
  Schema.makeFilter((target) => {
    const reproduced = decideJevExit(target.evidence)
    return Result.isSuccess(reproduced) && equal(reproduced.success, target)
      ? []
      : [{ path: ['evidence'], issue: 'the complete exit evidence must reproduce the exact flat target' }]
  }),
)
export type JevExitTarget = typeof JevExitTargetSchema.Type
export type JevExitTargetMaterial = Omit<JevExitTarget, 'evidence'> & { readonly evidence: JevExitEvidenceMaterial }

const isProfitExit = (target: JevExitTargetMaterial | undefined): target is JevExitTargetMaterial =>
  target !== undefined &&
  (target.reason === JevExitReason.ProfitTarget ||
    (target.reason === JevExitReason.ProtectionReleased &&
      target.evidence.portfolio.purpose === JevPurpose.Manage &&
      target.evidence.portfolio.profitExitRequested))

export const jevProfitTargetStopCrossed = (
  target: JevExitTargetMaterial,
  observedAt: string,
  evaluatedAt: string,
  source: PriceExitSource,
) =>
  Result.gen(function* () {
    if (!isProfitExit(target)) return false
    const portfolio = target.evidence.portfolio
    if (portfolio.purpose !== JevPurpose.Manage)
      return yield* invalid('A profit limit requires the entry-bound managed portfolio')
    const plan = yield* jevManagedExitPlan(portfolio, target.symbols[0])
    const short = isShortExitPlan(plan)
    const { bid, ask, quote } = yield* verifiedPositionQuote(
      {
        protocol: target.evidence.protocol,
        sessionDate: target.sessionDate,
        observedAt,
        symbol: plan.levels.symbol,
        ...(short ? { positionSide: 'SHORT' as const } : {}),
      },
      source,
    )
    if (
      evaluatedAt < observedAt ||
      !jevProtectiveQuoteIsFresh(quote, evaluatedAt, target.evidence.protocol.maximumQuoteAgeMs)
    )
      return yield* invalid('Profit cancellation quote expired before its decision')
    return jevProtectiveStopCrossed(short ? ask : bid, plan.levels, portfolio)
  })

export const jevProfitTargetLimitFloors = (
  target: JevExitTargetMaterial | undefined,
  observedAt: string,
  references: readonly { readonly symbol: string; readonly referencePriceMicros: string }[],
): Result.Result<Readonly<Record<string, bigint>>, JevContractError> =>
  Result.gen(function* () {
    if (!isProfitExit(target)) return {}
    const portfolio = target.evidence.portfolio
    if (portfolio.purpose !== JevPurpose.Manage)
      return yield* invalid('A profit limit requires the entry-bound managed portfolio')
    const plan = yield* jevManagedExitPlan(portfolio, target.symbols[0])
    if (isShortExitPlan(plan)) return {}
    const firstFill = portfolio.entryFills.find((fill) => fill.symbol === plan.levels.symbol) ?? portfolio.entryFills[0]
    const reference = references.find(({ symbol }) => symbol === plan.levels.symbol)
    if (firstFill === undefined || reference === undefined)
      return yield* invalid('A profit limit requires its first fill and current close reference')
    if (
      observedAt >=
        (target.evidence.winnerHoldExtension?.extendedMaximumHoldDueAt ??
          jevMaximumHoldDueAt(firstFill.occurredAt, plan.levels.maximumHoldingMinutes)) ||
      jevProtectiveStopCrossed(BigInt(reference.referencePriceMicros), plan.levels, portfolio)
    )
      return {}
    return { [plan.levels.symbol]: BigInt(plan.levels.profitLimitPriceMicros) }
  })

export const jevProfitTargetHoldingDeadlineAt = (
  target: JevExitTargetMaterial | undefined,
): Result.Result<string | undefined, JevContractError> => {
  if (!isProfitExit(target)) return Result.succeed(undefined)
  const portfolio = target.evidence.portfolio
  if (portfolio.purpose !== JevPurpose.Manage) return invalid('A profit limit requires the entry-bound first fill')
  const plan = jevManagedExitPlan(portfolio, target.symbols[0])
  if (Result.isFailure(plan)) return Result.fail(plan.failure)
  const firstFill =
    portfolio.entryFills.find((fill) => fill.symbol === plan.success.levels.symbol) ?? portfolio.entryFills[0]
  if (firstFill === undefined) return invalid('A profit limit requires the entry-bound first fill')
  return Result.succeed(
    target.evidence.winnerHoldExtension?.extendedMaximumHoldDueAt ??
      jevMaximumHoldDueAt(firstFill.occurredAt, plan.success.levels.maximumHoldingMinutes),
  )
}

export const jevProfitTargetLimitCeilings = (
  target: JevExitTargetMaterial | undefined,
  observedAt: string,
  references: readonly { readonly symbol: string; readonly referencePriceMicros: string }[],
): Result.Result<Readonly<Record<string, bigint>>, JevContractError> =>
  Result.gen(function* () {
    if (!isProfitExit(target)) return {}
    const portfolio = target.evidence.portfolio
    if (portfolio.purpose !== JevPurpose.Manage)
      return yield* invalid('A profit cover requires the entry-bound short portfolio')
    const plan = yield* jevManagedExitPlan(portfolio, target.symbols[0])
    if (!isShortExitPlan(plan)) return {}
    const firstFill = portfolio.entryFills.find((fill) => fill.symbol === plan.levels.symbol) ?? portfolio.entryFills[0]
    const reference = references.find((value) => value.symbol === plan.levels.symbol)
    if (firstFill === undefined || reference === undefined)
      return yield* invalid('A profit cover requires its first fill and current ask reference')
    if (
      observedAt >=
        (target.evidence.winnerHoldExtension?.extendedMaximumHoldDueAt ??
          jevMaximumHoldDueAt(firstFill.occurredAt, plan.levels.maximumHoldingMinutes)) ||
      jevProtectiveStopCrossed(BigInt(reference.referencePriceMicros), plan.levels, portfolio)
    )
      return {}
    return { [plan.levels.symbol]: BigInt(plan.levels.profitLimitPriceMicros) }
  })
