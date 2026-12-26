import { BigDecimal, Result, Schema } from 'effect'

import {
  baseTradeAnchoredEntryPolicyForProtocol,
  equityAlphaFilterPolicyForProtocol,
  equityRiskParityMode,
  fundedRiskParityQuantity,
  protectiveStopLimitSlippageBps,
  rewardRiskStopLimitSlippageBps,
} from './v47-equity-policy'
import { isJevProtocolV57, usesTimedAlphaFilter } from './protocol-features'
import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { cryptoTakerFeeBps } from '../broker/crypto-fees'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { parseUtcMillis } from '../time'
import { quantityScale } from '../quantity'
import { PositiveIntegerSchema, Sha256Schema, SymbolSchema, UtcInstantSchema } from '../schemas'
import { calculateSessionFees, receivedCryptoFee } from '../strategy/execution-model/fees'
import { MAX_LEVERAGED_TARGET_WEIGHT, numberToMicros, scaledNumber } from '../strategy/execution-model/fixed-point'
import { WEIGHT_SCALE } from '../strategy/execution-model/model'
import type { NativeChartEvidence } from './chart-evidence'
import type { ChartAssessmentsMaterial } from './/chart-assessments'
import { JevContractError } from './contract'
import type { JevEntryEconomics } from './entry-economics'
import { maximumAllocatedBuyQuantities } from './entry-sizing'
import { chartPresenceIsAbsent } from './judgment-policy'
import { jevExitLimitValue } from './liquidation-economics'
import {
  evaluateModeledRewardRiskDeadZoneGate,
  IntradayAlphaFilterRejectionReason,
  IntradayAlphaSetup,
  IntradayAlphaSide,
  prepareIntradayAlphaFilterEvaluator,
} from './intraday-alpha-filter'
import type { JevProtocolMaterial } from './protocol'
import {
  defaultEntrySizingMode,
  defaultRiskParitySizingPolicy,
  evaluatePreparedRiskParityStopSizing,
  RiskParityRejectionReason,
  RiskParitySide,
  type EntrySizingMode,
} from './risk-parity-sizing'
import {
  prepareTradeAnchoredBracketEvaluator,
  TradeAnchoredEntryRejectionReason,
  TradeAnchoredEntrySide,
  type TradeAnchoredBracketEvaluation,
  type TradeAnchoredProposalContext,
} from './trade-anchored-entry'

export enum EntrySetup {
  SupportRecovery = 'SUPPORT_RECOVERY',
  BaseBreakout = 'BASE_BREAKOUT',
}

const Price = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/))
const ProposalMaterial = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.entry-proposal.v1'),
  symbol: SymbolSchema,
  source: Schema.Union([
    Schema.Struct({
      setup: Schema.Literal(EntrySetup.SupportRecovery),
      supportBarId: Schema.NonEmptyString,
      resistanceBarId: Schema.NonEmptyString,
      targetBasis: Schema.Literal('OBSERVED_RESISTANCE'),
    }),
    Schema.Struct({
      setup: Schema.Literal(EntrySetup.BaseBreakout),
      firstBarId: Schema.NonEmptyString,
      lastBarId: Schema.NonEmptyString,
      targetBasis: Schema.Literal('PROJECTED_MEASURED_BASE_RANGE'),
    }),
  ]),
  barsHash: Sha256Schema,
  chartAssessmentsHash: Sha256Schema,
  sourceStartAt: UtcInstantSchema,
  sourceEndAt: UtcInstantSchema,
  maximumHoldingMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  maximumEntryPriceMicros: Price,
  stopPriceMicros: Price,
  stopLimitPriceMicros: Price,
  profitLimitPriceMicros: Price,
  funding: Schema.Struct({
    maximumQuantityAtoms: Price,
    receivedQuantityAtoms: Price,
    maximumTargetWeight: Schema.Finite.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(MAX_LEVERAGED_TARGET_WEIGHT),
    ),
    acquisitionCostMicros: Price,
    estimatedStopNetMicros: Price,
    estimatedTargetNetMicros: Price,
  }),
})
export const EntryProposalSchema = Schema.Struct({ ...ProposalMaterial.fields, proposalId: Sha256Schema }).check(
  Schema.makeFilter((proposal) => {
    const { proposalId, ...material } = proposal
    const hash = canonicalHashV1Result(material)
    const sourceStartMs = parseUtcMillis(proposal.sourceStartAt)
    const sourceEndMs = parseUtcMillis(proposal.sourceEndAt)
    return sourceStartMs !== undefined &&
      sourceEndMs !== undefined &&
      sourceStartMs < sourceEndMs &&
      BigInt(proposal.stopLimitPriceMicros) <= BigInt(proposal.stopPriceMicros) &&
      BigInt(proposal.stopPriceMicros) < BigInt(proposal.maximumEntryPriceMicros) &&
      BigInt(proposal.maximumEntryPriceMicros) < BigInt(proposal.profitLimitPriceMicros) &&
      BigInt(proposal.funding.estimatedStopNetMicros) < BigInt(proposal.funding.acquisitionCostMicros) &&
      BigInt(proposal.funding.acquisitionCostMicros) < BigInt(proposal.funding.estimatedTargetNetMicros) &&
      BigInt(proposal.funding.receivedQuantityAtoms) <= BigInt(proposal.funding.maximumQuantityAtoms) &&
      Result.isSuccess(hash) &&
      hash.success === proposalId
      ? []
      : [{ path: [], issue: 'proposal prices, funding, source interval and identity must agree' }]
  }),
)
export type EntryProposal = typeof EntryProposalSchema.Type

export enum ProposalRejection {
  NoQuantity = 'NO_BUY_QUANTITY',
  ChartRefused = 'CHART_EVIDENCE_REFUSED',
  NoStructure = 'STRUCTURE_NOT_IDENTIFIED',
  IncoherentStructure = 'SOURCE_STRUCTURE_INCOHERENT',
  InvalidPrices = 'INVALID_PROTECTIVE_PRICES',
  Unfunded = 'TARGET_DOES_NOT_COVER_COSTS',
  PostStopCooldown = 'POST_STOP_SESSION_COOLDOWN',
}

const sourcePrice = (value: number) =>
  Result.gen(function* () {
    yield* numberToMicros(value, 'proposal source price')
    const rounded = BigDecimal.round(BigDecimal.fromNumberUnsafe(value), { scale: 6, mode: 'floor' })
    return yield* scaledNumber(Number(BigDecimal.scale(rounded, 6).value), 'proposal source price', 1)
  })

type ProposalFundingInput = {
  readonly chart: NativeChartEvidence
  readonly symbol: string
  readonly economics: JevEntryEconomics
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  readonly stop: bigint
  readonly target: bigint
}

export const minimumProtectiveStopDistanceBps = (protocol: Pick<JevProtocolMaterial, 'schemaVersion'>): bigint =>
  protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v44' ||
  protocol.schemaVersion === 'bayn.jev.protocol.v45' ||
  usesTimedAlphaFilter(protocol)
    ? 15n
    : 0n

export const meetsMinimumProtectiveStopDistance = (input: {
  readonly protocol: Pick<JevProtocolMaterial, 'schemaVersion'>
  readonly side: 'long' | 'short'
  readonly referenceMicros: bigint
  readonly stopPriceMicros: bigint
}): boolean => {
  const minimumBps = minimumProtectiveStopDistanceBps(input.protocol)
  if (minimumBps === 0n) return true
  if (input.referenceMicros <= 0n) return false
  const distanceMicros =
    input.side === 'long'
      ? input.referenceMicros - input.stopPriceMicros
      : input.stopPriceMicros - input.referenceMicros
  return distanceMicros > 0n && distanceMicros * 10_000n >= input.referenceMicros * minimumBps
}

export const hasRequiredRewardRiskRatio = (
  protocol: Pick<JevProtocolMaterial, 'schemaVersion'>,
  market: MarketKind,
  modeledGainMicros: bigint,
  modeledLossMicros: bigint,
  side: 'long' | 'short' = 'long',
  geometry?: {
    readonly referencePriceMicros: bigint
    readonly stopDistanceMicros: bigint
    readonly targetDistanceMicros: bigint
  },
): boolean => {
  if (usesTimedAlphaFilter(protocol)) {
    if (market === MarketKind.Crypto) return modeledGainMicros * 5n >= modeledLossMicros * 6n
    const filterPolicy = equityAlphaFilterPolicyForProtocol(protocol)
    return evaluateModeledRewardRiskDeadZoneGate({
      modeledGainMicros,
      modeledLossMicros,
      ...(filterPolicy.minimumModeledRewardRiskBps === undefined
        ? {}
        : { minimumModeledRewardRiskBps: filterPolicy.minimumModeledRewardRiskBps }),
      ...(filterPolicy.minimumTargetDistanceBps === undefined
        ? {}
        : { minimumTargetDistanceBps: filterPolicy.minimumTargetDistanceBps }),
      ...(filterPolicy.wideStopMinimumRewardRiskGate === undefined
        ? {}
        : { wideStopMinimumRewardRiskGate: filterPolicy.wideStopMinimumRewardRiskGate }),
      ...(geometry === undefined ? {} : geometry),
      excludedMinInclusiveBps: filterPolicy.excludedModeledRewardRiskMinInclusiveBps,
      excludedMaxExclusiveBps: filterPolicy.excludedModeledRewardRiskMaxExclusiveBps,
    }).admitted
  }
  if (
    protocol.schemaVersion === 'bayn.jev.protocol.v43' ||
    (protocol.schemaVersion === 'bayn.jev.protocol.v44' && market === MarketKind.Crypto) ||
    (protocol.schemaVersion === 'bayn.jev.protocol.v45' && (market === MarketKind.Crypto || side === 'short'))
  )
    return modeledGainMicros * 5n >= modeledLossMicros * 6n
  if (protocol.schemaVersion === 'bayn.jev.protocol.v42') return modeledGainMicros >= modeledLossMicros
  return true
}

const fundProposalPrices = (input: ProposalFundingInput) =>
  Result.gen(function* () {
    const { symbol, economics, protocol, bidMicros, stop, target } = input
    const stopSlippageBps = protectiveStopLimitSlippageBps(protocol)
    const stopLimit = quantizeInstrumentPriceMicros(
      symbol,
      (stop * BigInt(10_000 - stopSlippageBps) + 9_999n) / 10_000n,
      'UP',
    )
    if (
      stopLimit <= 0n ||
      stopLimit > stop ||
      stop >= bidMicros ||
      target <= BigInt(economics.maximumEntryPriceMicros) ||
      !meetsMinimumProtectiveStopDistance({ protocol, side: 'long', referenceMicros: bidMicros, stopPriceMicros: stop })
    )
      return { status: 'REJECTED', reason: ProposalRejection.InvalidPrices } as const
    const liquidation = {
      protocol,
      feeAt: input.chart.windowEndAt,
      symbol,
      quantityAtoms: BigInt(economics.receivedQuantityAtoms),
    }
    const stopValue = yield* jevExitLimitValue({ ...liquidation, limitPriceMicros: stopLimit })
    const targetValue = yield* jevExitLimitValue({ ...liquidation, limitPriceMicros: target })
    const acquisition = BigInt(economics.acquisitionCostMicros)
    const modeledLoss = acquisition - stopValue.conservativeNetMicros
    const rrSlippageBps = rewardRiskStopLimitSlippageBps(protocol)
    const rrStopLimit =
      rrSlippageBps === stopSlippageBps
        ? stopLimit
        : quantizeInstrumentPriceMicros(symbol, (stop * BigInt(10_000 - rrSlippageBps) + 9_999n) / 10_000n, 'UP')
    const rrStopValue =
      rrStopLimit === stopLimit
        ? stopValue
        : yield* jevExitLimitValue({ ...liquidation, limitPriceMicros: rrStopLimit })
    const rewardRiskModeledLoss = acquisition - rrStopValue.conservativeNetMicros
    const modeledGain = targetValue.conservativeNetMicros - acquisition
    if (
      stopValue.conservativeNetMicros <= 0n ||
      modeledLoss <= 0n ||
      rrStopValue.conservativeNetMicros <= 0n ||
      rewardRiskModeledLoss <= 0n ||
      modeledGain <= 0n ||
      !hasRequiredRewardRiskRatio(protocol, instrumentMarket(symbol), modeledGain, rewardRiskModeledLoss, 'long', {
        referencePriceMicros: bidMicros,
        stopDistanceMicros: bidMicros - stop,
        targetDistanceMicros: target - bidMicros,
      })
    )
      return { status: 'REJECTED', reason: ProposalRejection.Unfunded } as const
    return {
      status: 'FUNDED',
      stopLimit,
      stopNet: stopValue.conservativeNetMicros,
      targetNet: targetValue.conservativeNetMicros,
    } as const
  })

// Reproduce the preflight of immutable v2 and v3 financial evidence.
export const mayHaveRetainedFundableSourceProposal = (input: {
  readonly chart: NativeChartEvidence
  readonly economics: JevEntryEconomics
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
}) =>
  Result.gen(function* () {
    const { chart, economics, protocol, bidMicros } = input
    const sourcePrices = chart.bars.map((bar) => Result.all({ high: sourcePrice(bar.high), low: sourcePrice(bar.low) }))
    // An unselected, unrepresentable bar cannot prove that every selectable proposal is unfundable.
    if (sourcePrices.some(Result.isFailure)) return true
    const prices = yield* Result.all(sourcePrices)
    const highest = prices.reduce((maximum, price) => (price.high > maximum ? price.high : maximum), 0n)
    const target = quantizeInstrumentPriceMicros(chart.symbol, highest - 1n, 'DOWN')
    for (const price of prices) {
      const funding = yield* fundProposalPrices({
        chart,
        symbol: chart.symbol,
        economics,
        protocol,
        bidMicros,
        stop: quantizeInstrumentPriceMicros(chart.symbol, price.low - 1n, 'DOWN'),
        target,
      })
      if (funding.status === 'FUNDED') return true
    }
    for (const [first, initial] of prices.entries()) {
      let high = initial.high
      let low = initial.low
      for (let last = first + 1; last < prices.length - 1; last++) {
        const previousBar = chart.bars[last - 1]
        const lastBar = chart.bars[last]
        const price = prices[last]
        if (previousBar === undefined || lastBar === undefined || price === undefined)
          return yield* Result.fail(new JevContractError({ message: 'Source feasibility window is inconsistent' }))
        if (previousBar.minuteBeforeWindowEnd !== lastBar.minuteBeforeWindowEnd + 1) break
        high = price.high > high ? price.high : high
        low = price.low < low ? price.low : low
        if (high <= low || bidMicros <= high) continue
        const funding = yield* fundProposalPrices({
          chart,
          symbol: chart.symbol,
          economics,
          protocol,
          bidMicros,
          stop: quantizeInstrumentPriceMicros(chart.symbol, low - 1n, 'DOWN'),
          target: quantizeInstrumentPriceMicros(chart.symbol, high + high - low, 'DOWN'),
        })
        if (funding.status === 'FUNDED') return true
      }
    }
    return false
  })

export interface EntrySourceCandidates {
  readonly supportBarIds: readonly string[]
  readonly resistanceBarIds: readonly string[]
  readonly baseWindows: readonly {
    readonly firstBarId: string
    readonly lastBarId: string
  }[]
}

export const makeEntrySourceCandidates = (input: {
  readonly chart: NativeChartEvidence
  readonly economics: JevEntryEconomics
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  readonly capitalMicros?: string
  readonly sizingMode?: EntrySizingMode
  readonly tradeAnchoredContext?: TradeAnchoredProposalContext
  readonly evaluatedAt?: string
  readonly lastSameSideStopAt?: string | null
}) =>
  Result.gen(function* () {
    const {
      chart,
      economics,
      protocol,
      bidMicros,
      capitalMicros,
      tradeAnchoredContext,
      evaluatedAt,
      lastSameSideStopAt,
    } = input
    const isEquity = instrumentMarket(chart.symbol) === MarketKind.Equity
    const usesEquityFunding = usesTimedAlphaFilter(protocol) && isEquity
    const effectiveSizingMode: EntrySizingMode =
      input.sizingMode ?? (usesEquityFunding ? equityRiskParityMode(protocol) : defaultEntrySizingMode)
    const useTradeAnchored = usesEquityFunding && tradeAnchoredContext !== undefined
    const useOptInFunding = usesEquityFunding || effectiveSizingMode.mode === 'risk-parity'
    const optInFunder = makeOptInProposalFunder({
      chart,
      symbol: chart.symbol,
      economics,
      protocol,
      bidMicros,
      ...(capitalMicros === undefined ? {} : { capitalMicros }),
      sizingMode: effectiveSizingMode,
      useTradeAnchored,
      ...(tradeAnchoredContext === undefined ? {} : { tradeAnchoredContext }),
      ...(evaluatedAt === undefined ? {} : { evaluatedAt }),
      ...(lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt }),
    })
    const baseFundedCache = new Map<string, boolean>()
    const evaluateCandidateFunding = (setup: EntrySetup, stop: bigint, target: bigint) =>
      useOptInFunding
        ? optInFunder.fund(setup, stop, target)
        : fundProposalPrices({ chart, symbol: chart.symbol, economics, protocol, bidMicros, stop, target })
    const breakoutReferenceMicros =
      useTradeAnchored && /^[1-9][0-9]*$/.test(tradeAnchoredContext.freshTrade.priceMicros)
        ? BigInt(tradeAnchoredContext.freshTrade.priceMicros)
        : bidMicros
    const prices = chart.bars.map((bar) => ({ high: sourcePrice(bar.high), low: sourcePrice(bar.low) }))
    let highest = 0n
    for (const price of prices)
      if (Result.isSuccess(price.high) && price.high.success > highest) highest = price.high.success
    const supportBarIds: string[] = []
    const resistanceBarIds: string[] = []
    const baseWindows: { firstBarId: string; lastBarId: string }[] = []
    if (highest === 0n) return { supportBarIds, resistanceBarIds, baseWindows } satisfies EntrySourceCandidates
    if (usesEquityFunding) {
      // v46 IntradayAlphaFilter excludes the non-monotonic [0.25, 0.50) modeled_rr dead-zone, so a
      // support bar can pair with a non-maximum target even when greatestTarget falls in the dead-zone.
      const barStops: (bigint | undefined)[] = []
      const barTargets: (bigint | undefined)[] = []
      const uniqueStopSet = new Set<bigint>()
      const uniqueTargetSet = new Set<bigint>()
      for (const [index, price] of prices.entries()) {
        const bar = chart.bars[index]
        if (bar === undefined) continue
        if (Result.isSuccess(price.low)) {
          const stop = quantizeInstrumentPriceMicros(chart.symbol, price.low.success - 1n, 'DOWN')
          barStops[index] = stop
          uniqueStopSet.add(stop)
        }
        if (Result.isSuccess(price.high)) {
          const target = quantizeInstrumentPriceMicros(chart.symbol, price.high.success - 1n, 'DOWN')
          barTargets[index] = target
          uniqueTargetSet.add(target)
        }
      }
      const uniqueTargets = [...uniqueTargetSet].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
      const admittedStops = new Set<bigint>()
      const admittedTargets = new Set<bigint>()
      for (const stop of uniqueStopSet) {
        if (optInFunder.isCallExhausted()) break
        for (const target of uniqueTargets) {
          if (admittedStops.has(stop) && admittedTargets.has(target)) continue
          const funding = yield* optInFunder.fund(EntrySetup.SupportRecovery, stop, target)
          if (funding.status === 'FUNDED') {
            admittedStops.add(stop)
            admittedTargets.add(target)
          } else if (funding.stopRejected || funding.targetTooLow) {
            break
          }
        }
      }
      for (const [index, bar] of chart.bars.entries()) {
        const stop = barStops[index]
        if (stop !== undefined && admittedStops.has(stop)) supportBarIds.push(bar.id)
        const target = barTargets[index]
        if (target !== undefined && admittedTargets.has(target)) resistanceBarIds.push(bar.id)
      }
    } else {
      let admittedStop: bigint | undefined
      const greatestTarget = quantizeInstrumentPriceMicros(chart.symbol, highest - 1n, 'DOWN')
      for (const [index, price] of prices.entries()) {
        const bar = chart.bars[index]
        if (bar === undefined || Result.isFailure(price.low)) continue
        const stop = quantizeInstrumentPriceMicros(chart.symbol, price.low.success - 1n, 'DOWN')
        const funding = yield* evaluateCandidateFunding(EntrySetup.SupportRecovery, stop, greatestTarget)
        if (funding.status === 'FUNDED') {
          supportBarIds.push(bar.id)
          admittedStop =
            minimumProtectiveStopDistanceBps(protocol) > 0n && admittedStop !== undefined
              ? stop > admittedStop
                ? stop
                : admittedStop
              : (admittedStop ?? stop)
        }
      }
      if (admittedStop !== undefined)
        for (const [index, price] of prices.entries()) {
          const bar = chart.bars[index]
          if (bar === undefined || Result.isFailure(price.high)) continue
          const target = quantizeInstrumentPriceMicros(chart.symbol, price.high.success - 1n, 'DOWN')
          const funding = yield* evaluateCandidateFunding(EntrySetup.SupportRecovery, admittedStop, target)
          if (funding.status === 'FUNDED') resistanceBarIds.push(bar.id)
        }
    }
    for (const [first, initial] of prices.entries()) {
      const firstBar = chart.bars[first]
      if (firstBar === undefined || Result.isFailure(initial.high) || Result.isFailure(initial.low)) continue
      let high = initial.high.success
      let low = initial.low.success
      for (let last = first + 1; last < prices.length - 1; last++) {
        const previousBar = chart.bars[last - 1]
        const lastBar = chart.bars[last]
        const price = prices[last]
        if (
          previousBar === undefined ||
          lastBar === undefined ||
          price === undefined ||
          Result.isFailure(price.high) ||
          Result.isFailure(price.low) ||
          previousBar.minuteBeforeWindowEnd !== lastBar.minuteBeforeWindowEnd + 1
        )
          break
        high = price.high.success > high ? price.high.success : high
        low = price.low.success < low ? price.low.success : low
        if (high <= low || breakoutReferenceMicros <= high) continue
        const stop = quantizeInstrumentPriceMicros(chart.symbol, low - 1n, 'DOWN')
        const target = quantizeInstrumentPriceMicros(chart.symbol, high + high - low, 'DOWN')
        if (useOptInFunding) {
          const baseKey = `${stop}:${target}`
          let funded = baseFundedCache.get(baseKey)
          if (funded === undefined) {
            funded = (yield* optInFunder.fund(EntrySetup.BaseBreakout, stop, target)).status === 'FUNDED'
            baseFundedCache.set(baseKey, funded)
          }
          if (funded) baseWindows.push({ firstBarId: firstBar.id, lastBarId: lastBar.id })
        } else {
          const funding = yield* evaluateCandidateFunding(EntrySetup.BaseBreakout, stop, target)
          if (funding.status === 'FUNDED') baseWindows.push({ firstBarId: firstBar.id, lastBarId: lastBar.id })
        }
      }
    }
    return { supportBarIds, resistanceBarIds, baseWindows } satisfies EntrySourceCandidates
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof JevContractError
        ? cause
        : new JevContractError({ message: 'Source entry candidates could not be evaluated', cause }),
    ),
  )

export const makeChartSourceCandidates = (input: {
  readonly chart: NativeChartEvidence
  readonly bidMicros: bigint
  readonly allowShort?: boolean
}) => {
  const { chart, bidMicros } = input
  const prices = chart.bars.map((bar) => ({ high: sourcePrice(bar.high), low: sourcePrice(bar.low) }))
  const supportBarIds: string[] = []
  const resistanceBarIds: string[] = []
  const baseWindows: { firstBarId: string; lastBarId: string }[] = []
  for (const [index, price] of prices.entries()) {
    const bar = chart.bars[index]
    if (bar === undefined) continue
    if (Result.isSuccess(price.low)) {
      const stop = quantizeInstrumentPriceMicros(chart.symbol, price.low.success - 1n, 'DOWN')
      if (stop > 0n && stop < bidMicros) supportBarIds.push(bar.id)
    }
    if (BigDecimal.isGreaterThan(BigDecimal.fromNumberUnsafe(bar.high), BigDecimal.make(bidMicros, 6)))
      resistanceBarIds.push(bar.id)
  }
  for (const [first, initial] of prices.entries()) {
    const firstBar = chart.bars[first]
    if (firstBar === undefined || Result.isFailure(initial.high) || Result.isFailure(initial.low)) continue
    let high = initial.high.success
    let low = initial.low.success
    for (let last = first + 1; last < prices.length - 1; last++) {
      const previousBar = chart.bars[last - 1]
      const lastBar = chart.bars[last]
      const price = prices[last]
      if (
        previousBar === undefined ||
        lastBar === undefined ||
        price === undefined ||
        Result.isFailure(price.high) ||
        Result.isFailure(price.low) ||
        previousBar.minuteBeforeWindowEnd !== lastBar.minuteBeforeWindowEnd + 1
      )
        break
      high = price.high.success > high ? price.high.success : high
      low = price.low.success < low ? price.low.success : low
      if (
        high > low &&
        (bidMicros > high || (input.allowShort === true && bidMicros < low)) &&
        quantizeInstrumentPriceMicros(chart.symbol, low - 1n, 'DOWN') > 0n
      )
        baseWindows.push({ firstBarId: firstBar.id, lastBarId: lastBar.id })
    }
  }
  return { supportBarIds, resistanceBarIds, baseWindows } satisfies EntrySourceCandidates
}

interface OptInFundingContext {
  readonly chart: NativeChartEvidence
  readonly symbol: string
  readonly economics: JevEntryEconomics
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  readonly capitalMicros?: string
  readonly sizingMode?: EntrySizingMode
  readonly useTradeAnchored: boolean
  readonly tradeAnchoredContext?: TradeAnchoredProposalContext
  readonly evaluatedAt?: string
  readonly lastSameSideStopAt?: string | null
}

type OptInStopFundingReady = {
  readonly status: 'READY'
  readonly plannedEntryMicros: bigint
  readonly stopPriceMicros: bigint
  readonly maximumEntryPriceMicros: bigint
  readonly maximumQuantityAtoms: bigint
  readonly receivedQuantityAtoms: bigint
  readonly maximumTargetWeight: number
  readonly acquisitionCostMicros: bigint
  readonly stopLimit: bigint
  readonly stopNet: bigint
  readonly modeledLoss: bigint
  readonly rewardRiskModeledLoss: bigint
}

type OptInStopFundingResult =
  | OptInStopFundingReady
  | { readonly status: 'REJECTED'; readonly reason: ProposalRejection }

const prepareOptInStopFunding = (
  input: OptInFundingContext,
  plannedEntryMicros: bigint,
  effectiveEntryMicros: bigint,
  stop: bigint,
) =>
  Result.gen(function* () {
    const { chart, symbol, economics, protocol, capitalMicros, sizingMode } = input
    const useRiskParity = sizingMode?.mode === 'risk-parity'
    const stopSlippageBps = protectiveStopLimitSlippageBps(protocol)
    const stopLimit = quantizeInstrumentPriceMicros(
      symbol,
      (stop * BigInt(10_000 - stopSlippageBps) + 9_999n) / 10_000n,
      'UP',
    )
    if (stopLimit <= 0n || stopLimit > stop || stop >= effectiveEntryMicros) {
      return { status: 'REJECTED', reason: ProposalRejection.InvalidPrices } as const
    }

    let quantityAtoms: bigint
    let maximumTargetWeight: number

    if (useRiskParity) {
      if (capitalMicros === undefined) {
        return yield* Result.fail(
          new JevContractError({ message: 'Risk-parity proposal sizing requires explicit capitalMicros' }),
        )
      }
      const policy = sizingMode.policy ?? defaultRiskParitySizingPolicy
      const quantityIncrementAtoms =
        instrumentMarket(symbol) === MarketKind.Equity
          ? quantityScale
          : BigInt(protocol.executionModel.precision.quantityIncrementAtoms)
      const decision = yield* evaluatePreparedRiskParityStopSizing(
        {
          side: RiskParitySide.Long,
          equityMicros: BigInt(capitalMicros),
          plannedEntryPriceMicros: plannedEntryMicros,
          effectiveEntryPriceMicros: effectiveEntryMicros,
          stopPriceMicros: stop,
          quantityIncrementAtoms,
        },
        policy,
      )
      if (!decision.admitted) {
        return {
          status: 'REJECTED',
          reason: decision.rejectionReasons.includes(RiskParityRejectionReason.ZeroAllocatedQuantity)
            ? ProposalRejection.NoQuantity
            : ProposalRejection.InvalidPrices,
        } as const
      }
      quantityAtoms = fundedRiskParityQuantity(
        protocol,
        sizingMode,
        decision.targetQuantityAtoms,
        quantityIncrementAtoms,
      )
      const weightCap = Math.min(
        protocol.maximumGrossWeight,
        protocol.maximumSymbolWeight,
        policy.maximumWeightBps / 10_000,
      )
      const weightCapUnits = BigInt(Math.floor(weightCap * Number(WEIGHT_SCALE)))
      const capital = BigInt(capitalMicros)
      const targetNotional = (quantityAtoms * effectiveEntryMicros) / quantityScale
      const rawWeightUnits = (targetNotional * WEIGHT_SCALE + capital - 1n) / capital
      const clampedWeightUnits = rawWeightUnits > weightCapUnits ? weightCapUnits : rawWeightUnits
      if (clampedWeightUnits <= 0n) {
        return { status: 'REJECTED', reason: ProposalRejection.NoQuantity } as const
      }
      maximumTargetWeight = Number(clampedWeightUnits) / Number(WEIGHT_SCALE)
    } else {
      maximumTargetWeight = economics.maximumTargetWeight
      if (capitalMicros !== undefined) {
        const allocated = yield* maximumAllocatedBuyQuantities({
          askPriceMicros: { [symbol]: effectiveEntryMicros.toString() },
          targetWeights: { [symbol]: maximumTargetWeight },
          capitalMicros,
          precision: protocol.executionModel.precision,
          ...(maximumTargetWeight > 1 ? { maximumWeight: maximumTargetWeight } : {}),
        })
        quantityAtoms = BigInt(allocated[symbol] ?? '0')
        if (quantityAtoms <= 0n) {
          return { status: 'REJECTED', reason: ProposalRejection.NoQuantity } as const
        }
      } else {
        quantityAtoms = BigInt(economics.maximumQuantityAtoms)
      }
    }

    const buy = {
      symbol,
      side: 'buy' as const,
      quantityAtoms,
      notionalMicros: (effectiveEntryMicros * quantityAtoms + quantityScale - 1n) / quantityScale,
    }
    const crypto = instrumentMarket(symbol) === MarketKind.Crypto
    const entryTakerFeeBps = cryptoTakerFeeBps(crypto ? economics.entryCryptoFeeTier : null)
    const fees = yield* calculateSessionFees(
      [buy],
      protocol.executionModel,
      1_000_000n,
      entryTakerFeeBps,
      chart.windowEndAt,
    )
    const receivedQuantityAtoms = quantityAtoms - receivedCryptoFee(buy, 1_000_000n, entryTakerFeeBps).quantityAtoms
    if (receivedQuantityAtoms <= 0n) {
      return { status: 'REJECTED', reason: ProposalRejection.NoQuantity } as const
    }
    const acquisitionCostMicros = buy.notionalMicros + fees.cashMicros
    const stopValue = yield* jevExitLimitValue({
      protocol,
      feeAt: chart.windowEndAt,
      symbol,
      quantityAtoms: receivedQuantityAtoms,
      limitPriceMicros: stopLimit,
    })
    const modeledLoss = acquisitionCostMicros - stopValue.conservativeNetMicros
    const rrSlippageBps = rewardRiskStopLimitSlippageBps(protocol)
    const rrStopLimit =
      rrSlippageBps === stopSlippageBps
        ? stopLimit
        : quantizeInstrumentPriceMicros(symbol, (stop * BigInt(10_000 - rrSlippageBps) + 9_999n) / 10_000n, 'UP')
    const rrStopValue =
      rrStopLimit === stopLimit
        ? stopValue
        : yield* jevExitLimitValue({
            protocol,
            feeAt: chart.windowEndAt,
            symbol,
            quantityAtoms: receivedQuantityAtoms,
            limitPriceMicros: rrStopLimit,
          })
    const rewardRiskModeledLoss = acquisitionCostMicros - rrStopValue.conservativeNetMicros
    if (
      stopValue.conservativeNetMicros <= 0n ||
      modeledLoss <= 0n ||
      rrStopValue.conservativeNetMicros <= 0n ||
      rewardRiskModeledLoss <= 0n
    ) {
      return { status: 'REJECTED', reason: ProposalRejection.Unfunded } as const
    }
    return {
      status: 'READY',
      plannedEntryMicros,
      stopPriceMicros: stop,
      maximumEntryPriceMicros: effectiveEntryMicros,
      maximumQuantityAtoms: quantityAtoms,
      receivedQuantityAtoms,
      maximumTargetWeight,
      acquisitionCostMicros,
      stopLimit,
      stopNet: stopValue.conservativeNetMicros,
      modeledLoss,
      rewardRiskModeledLoss,
    } as const
  })

const completeOptInTargetFunding = (
  input: OptInFundingContext,
  stopFunding: OptInStopFundingReady,
  setup: EntrySetup,
  target: bigint,
  targetNetCache?: Map<string, bigint>,
  alphaEvaluator?: (candidate: {
    readonly modeledGainMicros: bigint
    readonly modeledLossMicros: bigint
    readonly plannedTargetQuantityAtoms: bigint
    readonly displayedBidQuantityAtoms: bigint
    readonly referencePriceMicros?: bigint | undefined
    readonly stopDistanceMicros?: bigint | undefined
    readonly targetDistanceMicros?: bigint | undefined
  }) => Result.Result<
    { readonly admitted: boolean; readonly rejectionReasons: readonly IntradayAlphaFilterRejectionReason[] },
    JevContractError
  >,
) =>
  Result.gen(function* () {
    const { chart, symbol, protocol } = input
    const targetNetKey = `${stopFunding.receivedQuantityAtoms}:${target}`
    let targetNet = targetNetCache?.get(targetNetKey)
    if (targetNet === undefined) {
      const targetValue = yield* jevExitLimitValue({
        protocol,
        feeAt: chart.windowEndAt,
        symbol,
        quantityAtoms: stopFunding.receivedQuantityAtoms,
        limitPriceMicros: target,
      })
      targetNet = targetValue.conservativeNetMicros
      targetNetCache?.set(targetNetKey, targetNet)
    }
    const modeledGain = targetNet - stopFunding.acquisitionCostMicros
    if (modeledGain <= 0n) {
      return { status: 'REJECTED', reason: ProposalRejection.Unfunded, targetTooLow: true } as const
    }
    const stopDistanceMicros = stopFunding.plannedEntryMicros - stopFunding.stopPriceMicros
    const targetDistanceMicros = target - stopFunding.plannedEntryMicros
    const crypto = instrumentMarket(symbol) === MarketKind.Crypto
    if (usesTimedAlphaFilter(protocol) && !crypto) {
      const evaluateAlpha =
        alphaEvaluator ??
        (yield* prepareIntradayAlphaFilterEvaluator(
          {
            symbol,
            side: IntradayAlphaSide.Long,
            setup:
              setup === EntrySetup.BaseBreakout ? IntradayAlphaSetup.BaseBreakout : IntradayAlphaSetup.SupportRecovery,
            evaluatedAt: input.evaluatedAt ?? input.tradeAnchoredContext?.observedAt ?? chart.windowEndAt,
            ...(input.lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt: input.lastSameSideStopAt }),
          },
          equityAlphaFilterPolicyForProtocol(protocol),
        ))
      const alphaDecision = yield* evaluateAlpha({
        modeledGainMicros: modeledGain,
        modeledLossMicros: stopFunding.rewardRiskModeledLoss,
        plannedTargetQuantityAtoms: stopFunding.maximumQuantityAtoms,
        displayedBidQuantityAtoms: 0n,
        referencePriceMicros: stopFunding.plannedEntryMicros,
        stopDistanceMicros,
        targetDistanceMicros,
      })
      if (!alphaDecision.admitted) {
        const cooldownRejected =
          alphaDecision.rejectionReasons.includes(IntradayAlphaFilterRejectionReason.PostStopCooldownActive) ||
          alphaDecision.rejectionReasons.includes(IntradayAlphaFilterRejectionReason.InvalidCooldownTimestamp)
        const targetTooLow =
          alphaDecision.rejectionReasons.includes(IntradayAlphaFilterRejectionReason.TargetDistanceBelowMinimum) ||
          alphaDecision.rejectionReasons.includes(IntradayAlphaFilterRejectionReason.WideStopRewardRiskTooLow) ||
          alphaDecision.rejectionReasons.includes(IntradayAlphaFilterRejectionReason.ModeledRewardRiskBelowMinimum)
        return {
          status: 'REJECTED',
          reason: cooldownRejected ? ProposalRejection.PostStopCooldown : ProposalRejection.Unfunded,
          targetTooLow,
        } as const
      }
    } else if (
      !hasRequiredRewardRiskRatio(protocol, instrumentMarket(symbol), modeledGain, stopFunding.rewardRiskModeledLoss)
    ) {
      return { status: 'REJECTED', reason: ProposalRejection.Unfunded, targetTooLow: false } as const
    }
    return {
      status: 'FUNDED',
      maximumEntryPriceMicros: stopFunding.maximumEntryPriceMicros,
      maximumQuantityAtoms: stopFunding.maximumQuantityAtoms,
      receivedQuantityAtoms: stopFunding.receivedQuantityAtoms,
      maximumTargetWeight: stopFunding.maximumTargetWeight,
      acquisitionCostMicros: stopFunding.acquisitionCostMicros,
      stopLimit: stopFunding.stopLimit,
      stopNet: stopFunding.stopNet,
      targetNet,
    } as const
  })

const makeOptInProposalFunder = (input: OptInFundingContext) => {
  const { chart, symbol, economics, protocol, bidMicros, useTradeAnchored } = input
  // Strictly per-call local memoization to avoid repeating stop-only sizing/fees across pairs.
  const stopFundingCache = new Map<string, OptInStopFundingResult>()
  const targetNetCache = new Map<string, bigint>()
  const rejectedTradeAnchoredStops = new Set<bigint>()
  const alphaEvaluators = new Map<
    EntrySetup,
    (candidate: {
      readonly modeledGainMicros: bigint
      readonly modeledLossMicros: bigint
      readonly plannedTargetQuantityAtoms: bigint
      readonly displayedBidQuantityAtoms: bigint
      readonly referencePriceMicros?: bigint | undefined
      readonly stopDistanceMicros?: bigint | undefined
      readonly targetDistanceMicros?: bigint | undefined
    }) => Result.Result<
      { readonly admitted: boolean; readonly rejectionReasons: readonly IntradayAlphaFilterRejectionReason[] },
      JevContractError
    >
  >()
  let tradeAnchoredEvaluator: ((stop: bigint, takeProfit: bigint) => TradeAnchoredBracketEvaluation) | undefined
  let completedBarClosePriceMicros: string | undefined
  let anchorRejected = false
  let cooldownRejected = false

  const fund = (setup: EntrySetup, stop: bigint, target: bigint) =>
    Result.gen(function* () {
      if (anchorRejected) {
        return {
          status: 'REJECTED',
          reason: ProposalRejection.InvalidPrices,
          stopRejected: true,
          targetTooLow: true,
        } as const
      }
      if (cooldownRejected) {
        return {
          status: 'REJECTED',
          reason: ProposalRejection.PostStopCooldown,
          stopRejected: true,
          targetTooLow: true,
        } as const
      }

      let effectiveEntryMicros: bigint
      let plannedEntryMicros: bigint

      if (useTradeAnchored) {
        if (rejectedTradeAnchoredStops.has(stop)) {
          return {
            status: 'REJECTED',
            reason: ProposalRejection.InvalidPrices,
            stopRejected: true,
            targetTooLow: false,
          } as const
        }
        if (instrumentMarket(symbol) !== MarketKind.Equity) {
          return yield* Result.fail(
            new JevContractError({ message: `Trade-anchored entry pricing requires equity symbol (got ${symbol})` }),
          )
        }
        const context = input.tradeAnchoredContext
        if (context === undefined) {
          return yield* Result.fail(
            new JevContractError({ message: 'Trade-anchored entry pricing requires tradeAnchoredContext evidence' }),
          )
        }
        if (tradeAnchoredEvaluator === undefined) {
          if (completedBarClosePriceMicros === undefined) {
            const lastBar = chart.bars.at(-1)
            if (lastBar === undefined) {
              return yield* Result.fail(
                new JevContractError({ message: 'Proposal requires completed bars for bar close' }),
              )
            }
            completedBarClosePriceMicros =
              context.completedBarClosePriceMicros ?? (yield* sourcePrice(lastBar.close)).toString()
          }
          const barClose = completedBarClosePriceMicros
          const lastBarForVolume = chart.bars.at(-1)
          const prior1mVolumeShares =
            context.prior1mVolumeShares ??
            (lastBarForVolume !== undefined && Number.isFinite(lastBarForVolume.volume) && lastBarForVolume.volume > 0
              ? BigInt(Math.floor(lastBarForVolume.volume)).toString()
              : '0')
          tradeAnchoredEvaluator = yield* Result.try({
            try: () =>
              prepareTradeAnchoredBracketEvaluator({
                policy: baseTradeAnchoredEntryPolicyForProtocol(protocol),
                side: TradeAnchoredEntrySide.Long,
                observation: {
                  symbol,
                  feed: context.feed,
                  observedAt: context.observedAt,
                  quote: context.quote,
                  freshTrade: context.freshTrade,
                  completedBarClosePriceMicros: barClose,
                  ...(isJevProtocolV57(protocol) ? { prior1mVolumeShares } : {}),
                  ...(isJevProtocolV57(protocol) && context.trailing5sTradeBucket !== undefined
                    ? { trailing5sTradeBucket: context.trailing5sTradeBucket }
                    : {}),
                },
              }),
            catch: (cause) =>
              new JevContractError({
                message: 'Trade-anchored entry price evaluation failed contract decoding',
                cause,
              }),
          })
        }
        const anchored = tradeAnchoredEvaluator(stop, target)
        if (!anchored.admitted || anchored.anchorPriceMicros === null || anchored.entryLimitPriceMicros === null) {
          if (anchored.rejectionReason === TradeAnchoredEntryRejectionReason.InvalidBracketPrices) {
            return {
              status: 'REJECTED',
              reason: ProposalRejection.InvalidPrices,
              stopRejected: stop <= 0n,
              targetTooLow: target <= 0n || stop >= target,
            } as const
          }
          if (anchored.rejectionReason === TradeAnchoredEntryRejectionReason.EntryLimitCrossesTakeProfit) {
            return {
              status: 'REJECTED',
              reason: ProposalRejection.InvalidPrices,
              stopRejected: false,
              targetTooLow: true,
            } as const
          }
          if (
            anchored.rejectionReason === TradeAnchoredEntryRejectionReason.EntryLimitCrossesStop ||
            anchored.rejectionReason === TradeAnchoredEntryRejectionReason.EffectiveStopDistanceBelowMinimum
          ) {
            rejectedTradeAnchoredStops.add(stop)
            return {
              status: 'REJECTED',
              reason: ProposalRejection.InvalidPrices,
              stopRejected: true,
              targetTooLow: false,
            } as const
          }
          anchorRejected = true
          return {
            status: 'REJECTED',
            reason: ProposalRejection.InvalidPrices,
            stopRejected: true,
            targetTooLow: true,
          } as const
        }
        effectiveEntryMicros = BigInt(anchored.entryLimitPriceMicros)
        plannedEntryMicros = BigInt(anchored.anchorPriceMicros)
      } else {
        effectiveEntryMicros = BigInt(economics.maximumEntryPriceMicros)
        plannedEntryMicros = bidMicros
        if (
          stop >= bidMicros ||
          !meetsMinimumProtectiveStopDistance({
            protocol,
            side: 'long',
            referenceMicros: bidMicros,
            stopPriceMicros: stop,
          })
        ) {
          return {
            status: 'REJECTED',
            reason: ProposalRejection.InvalidPrices,
            stopRejected: true,
            targetTooLow: false,
          } as const
        }
        if (target <= effectiveEntryMicros) {
          return {
            status: 'REJECTED',
            reason: ProposalRejection.InvalidPrices,
            stopRejected: false,
            targetTooLow: true,
          } as const
        }
      }

      if (target <= effectiveEntryMicros) {
        return {
          status: 'REJECTED',
          reason: ProposalRejection.InvalidPrices,
          stopRejected: false,
          targetTooLow: true,
        } as const
      }
      const stopKey = `${plannedEntryMicros}:${effectiveEntryMicros}:${stop}`
      let stopFunding = stopFundingCache.get(stopKey)
      if (stopFunding === undefined) {
        stopFunding = yield* prepareOptInStopFunding(input, plannedEntryMicros, effectiveEntryMicros, stop)
        stopFundingCache.set(stopKey, stopFunding)
      }
      if (stopFunding.status === 'REJECTED') {
        return {
          status: 'REJECTED',
          reason: stopFunding.reason,
          stopRejected: true,
          targetTooLow: false,
        } as const
      }
      let alphaEvaluator = alphaEvaluators.get(setup)
      if (
        alphaEvaluator === undefined &&
        usesTimedAlphaFilter(protocol) &&
        instrumentMarket(symbol) !== MarketKind.Crypto
      ) {
        alphaEvaluator = yield* prepareIntradayAlphaFilterEvaluator(
          {
            symbol,
            side: IntradayAlphaSide.Long,
            setup:
              setup === EntrySetup.BaseBreakout ? IntradayAlphaSetup.BaseBreakout : IntradayAlphaSetup.SupportRecovery,
            evaluatedAt: input.evaluatedAt ?? input.tradeAnchoredContext?.observedAt ?? chart.windowEndAt,
            ...(input.lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt: input.lastSameSideStopAt }),
          },
          equityAlphaFilterPolicyForProtocol(protocol),
        )
        alphaEvaluators.set(setup, alphaEvaluator)
      }
      const completed = yield* completeOptInTargetFunding(
        input,
        stopFunding,
        setup,
        target,
        targetNetCache,
        alphaEvaluator,
      )
      if (completed.status === 'FUNDED') return completed
      if (completed.reason === ProposalRejection.PostStopCooldown) {
        cooldownRejected = true
        return {
          status: 'REJECTED',
          reason: completed.reason,
          stopRejected: true,
          targetTooLow: true,
        } as const
      }
      return {
        status: 'REJECTED',
        reason: completed.reason,
        stopRejected: false,
        targetTooLow: completed.targetTooLow,
      } as const
    })

  return {
    fund,
    isCallExhausted: () => anchorRejected || cooldownRejected,
  }
}

const fundOptInProposalPrices = (
  input: OptInFundingContext & {
    readonly setup: EntrySetup
    readonly stop: bigint
    readonly target: bigint
  },
) => makeOptInProposalFunder(input).fund(input.setup, input.stop, input.target)

export const makeEntryProposals = (input: {
  readonly chart: NativeChartEvidence
  readonly assessments: ChartAssessmentsMaterial
  readonly economics: JevEntryEconomics
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  /** Required when sizing mode resolves to `'risk-parity'` (default for v46/v47 equity); optional otherwise. */
  readonly capitalMicros?: string
  /** Explicit sizing mode. Defaults to `'risk-parity'` for v46/v47 equity and `'equal-notional'` otherwise. */
  readonly sizingMode?: EntrySizingMode
  /** Trade-anchored quote/trade observation used for v46/v47 equity proposals when present. */
  readonly tradeAnchoredContext?: TradeAnchoredProposalContext
  /** Optional evaluation instant for timed post-stop cooldown checks; defaults to observedAt or windowEndAt. */
  readonly evaluatedAt?: string
  /** Optional latest same-session same-side protective stop fill timestamp for timed cooldown. */
  readonly lastSameSideStopAt?: string | null
}) =>
  Result.gen(function* () {
    const {
      chart,
      assessments,
      economics,
      protocol,
      bidMicros,
      capitalMicros,
      tradeAnchoredContext,
      evaluatedAt,
      lastSameSideStopAt,
    } = input
    const usesEquityFunding = usesTimedAlphaFilter(protocol) && instrumentMarket(chart.symbol) === MarketKind.Equity
    const effectiveSizingMode: EntrySizingMode =
      input.sizingMode ?? (usesEquityFunding ? equityRiskParityMode(protocol) : defaultEntrySizingMode)
    const useTradeAnchored = usesEquityFunding && tradeAnchoredContext !== undefined
    const optInActive = usesEquityFunding || effectiveSizingMode.mode === 'risk-parity'
    if (
      assessments.symbol !== chart.symbol ||
      assessments.windowEndAt !== chart.windowEndAt ||
      assessments.barsHash !== chart.barsHash ||
      assessments.pngHash !== chart.pngHash ||
      economics.maximumHoldingMinutes !== protocol.maximumHoldingMinutes
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Proposal source, chart judgments, economics or holding policy differ' }),
      )
    const chartAssessmentsHash = yield* canonicalHashV1Result(assessments)
    const proposals: EntryProposal[] = []
    const rejections: { readonly setup: EntrySetup; readonly reason: ProposalRejection }[] = []
    const reject = (setup: EntrySetup, reason: ProposalRejection) => {
      rejections.push({ setup, reason })
    }
    const barFor = (id: string) => {
      const bar = chart.bars.find((value) => value.id === id)
      return bar === undefined
        ? Result.fail(new JevContractError({ message: 'Chart judgment selected a bar outside its source' }))
        : Result.succeed(bar)
    }
    const firstSource = chart.bars[0]
    if (firstSource === undefined)
      return yield* Result.fail(new JevContractError({ message: 'Proposal requires identified source bars' }))
    const add = (source: typeof ProposalMaterial.fields.source.Type, stop: bigint, target: bigint) =>
      Result.gen(function* () {
        if (optInActive) {
          const funding = yield* fundOptInProposalPrices({
            chart,
            symbol: chart.symbol,
            setup: source.setup,
            economics,
            protocol,
            bidMicros,
            stop,
            target,
            ...(capitalMicros === undefined ? {} : { capitalMicros }),
            sizingMode: effectiveSizingMode,
            useTradeAnchored,
            ...(tradeAnchoredContext === undefined ? {} : { tradeAnchoredContext }),
            ...(evaluatedAt === undefined ? {} : { evaluatedAt }),
            ...(lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt }),
          })
          if (funding.status === 'REJECTED') {
            reject(source.setup, funding.reason)
            return
          }
          const material = yield* Schema.decodeUnknownResult(ProposalMaterial)({
            schemaVersion: 'bayn.entry-proposal.v1',
            symbol: chart.symbol,
            source,
            barsHash: chart.barsHash,
            chartAssessmentsHash,
            sourceStartAt: firstSource.timestamp,
            sourceEndAt: chart.windowEndAt,
            maximumHoldingMinutes: protocol.maximumHoldingMinutes,
            maximumEntryPriceMicros: funding.maximumEntryPriceMicros.toString(),
            stopPriceMicros: stop.toString(),
            stopLimitPriceMicros: funding.stopLimit.toString(),
            profitLimitPriceMicros: target.toString(),
            funding: {
              maximumQuantityAtoms: funding.maximumQuantityAtoms.toString(),
              receivedQuantityAtoms: funding.receivedQuantityAtoms.toString(),
              maximumTargetWeight: funding.maximumTargetWeight,
              acquisitionCostMicros: funding.acquisitionCostMicros.toString(),
              estimatedStopNetMicros: funding.stopNet.toString(),
              estimatedTargetNetMicros: funding.targetNet.toString(),
            },
          })
          proposals.push({ ...material, proposalId: yield* canonicalHashV1Result(material) })
          return
        }
        const funding = yield* fundProposalPrices({
          chart,
          symbol: chart.symbol,
          economics,
          protocol,
          bidMicros,
          stop,
          target,
        })
        if (funding.status === 'REJECTED') {
          reject(source.setup, funding.reason)
          return
        }
        const material = yield* Schema.decodeUnknownResult(ProposalMaterial)({
          schemaVersion: 'bayn.entry-proposal.v1',
          symbol: chart.symbol,
          source,
          barsHash: chart.barsHash,
          chartAssessmentsHash,
          sourceStartAt: firstSource.timestamp,
          sourceEndAt: chart.windowEndAt,
          maximumHoldingMinutes: protocol.maximumHoldingMinutes,
          maximumEntryPriceMicros: economics.maximumEntryPriceMicros,
          stopPriceMicros: stop.toString(),
          stopLimitPriceMicros: funding.stopLimit.toString(),
          profitLimitPriceMicros: target.toString(),
          funding: {
            maximumQuantityAtoms: economics.maximumQuantityAtoms,
            receivedQuantityAtoms: economics.receivedQuantityAtoms,
            maximumTargetWeight: economics.maximumTargetWeight,
            acquisitionCostMicros: economics.acquisitionCostMicros,
            estimatedStopNetMicros: funding.stopNet.toString(),
            estimatedTargetNetMicros: funding.targetNet.toString(),
          },
        })
        proposals.push({ ...material, proposalId: yield* canonicalHashV1Result(material) })
      })

    const { support, resistance, base } = assessments
    if (
      (support.presence.status === 'ASSESSED' && chartPresenceIsAbsent(protocol, support.presence.probability)) ||
      (resistance.presence.status === 'ASSESSED' && chartPresenceIsAbsent(protocol, resistance.presence.probability)) ||
      support.anchor.status === 'NOT_IDENTIFIED' ||
      resistance.anchor.status === 'NOT_IDENTIFIED'
    ) {
      reject(EntrySetup.SupportRecovery, ProposalRejection.NoStructure)
    } else if (
      support.presence.status === 'REFUSED' ||
      resistance.presence.status === 'REFUSED' ||
      support.anchor.status === 'REFUSED' ||
      resistance.anchor.status === 'REFUSED'
    ) {
      reject(EntrySetup.SupportRecovery, ProposalRejection.ChartRefused)
    } else {
      const supportBar = yield* barFor(support.anchor.barId)
      const resistanceBar = yield* barFor(resistance.anchor.barId)
      const low = yield* sourcePrice(supportBar.low)
      const high = yield* sourcePrice(resistanceBar.high)
      yield* add(
        {
          setup: EntrySetup.SupportRecovery,
          supportBarId: supportBar.id,
          resistanceBarId: resistanceBar.id,
          targetBasis: 'OBSERVED_RESISTANCE',
        },
        quantizeInstrumentPriceMicros(chart.symbol, low - 1n, 'DOWN'),
        quantizeInstrumentPriceMicros(chart.symbol, high - 1n, 'DOWN'),
      )
    }
    if (
      (base.presence.status === 'ASSESSED' && chartPresenceIsAbsent(protocol, base.presence.probability)) ||
      base.first.status === 'NOT_IDENTIFIED' ||
      base.last.status === 'NOT_IDENTIFIED'
    ) {
      reject(EntrySetup.BaseBreakout, ProposalRejection.NoStructure)
    } else if (
      base.presence.status === 'REFUSED' ||
      base.first.status === 'REFUSED' ||
      base.last.status === 'REFUSED'
    ) {
      reject(EntrySetup.BaseBreakout, ProposalRejection.ChartRefused)
    } else {
      const first = yield* barFor(base.first.barId)
      const last = yield* barFor(base.last.barId)
      const newest = chart.bars.at(-1)
      const range = chart.bars.filter((bar) => bar.timestamp >= first.timestamp && bar.timestamp <= last.timestamp)
      if (
        first.timestamp >= last.timestamp ||
        newest === undefined ||
        last.timestamp >= newest.timestamp ||
        range.some(
          (bar, index) => index > 0 && range[index - 1]?.minuteBeforeWindowEnd !== bar.minuteBeforeWindowEnd + 1,
        )
      ) {
        reject(EntrySetup.BaseBreakout, ProposalRejection.IncoherentStructure)
      } else {
        const highs = yield* Result.all(range.map((bar) => sourcePrice(bar.high)))
        const lows = yield* Result.all(range.map((bar) => sourcePrice(bar.low)))
        const high = highs.reduce((maximum, value) => (value > maximum ? value : maximum), 0n)
        const low = lows.reduce((minimum, value) => (value < minimum ? value : minimum), high)
        const breakoutReferenceMicros =
          useTradeAnchored &&
          tradeAnchoredContext !== undefined &&
          /^[1-9][0-9]*$/.test(tradeAnchoredContext.freshTrade.priceMicros)
            ? BigInt(tradeAnchoredContext.freshTrade.priceMicros)
            : bidMicros
        if (high <= low || breakoutReferenceMicros <= high)
          reject(EntrySetup.BaseBreakout, ProposalRejection.IncoherentStructure)
        else
          yield* add(
            {
              setup: EntrySetup.BaseBreakout,
              firstBarId: first.id,
              lastBarId: last.id,
              targetBasis: 'PROJECTED_MEASURED_BASE_RANGE',
            },
            quantizeInstrumentPriceMicros(chart.symbol, low - 1n, 'DOWN'),
            quantizeInstrumentPriceMicros(chart.symbol, high + high - low, 'DOWN'),
          )
      }
    }
    return { proposals, rejections }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Source-anchored entry proposals could not be reproduced', cause }),
    ),
  )
