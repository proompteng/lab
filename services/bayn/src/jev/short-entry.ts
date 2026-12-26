import { Result, Schema } from 'effect'

import { parseUtcMillis } from '../time'

import {
  baseTradeAnchoredEntryPolicyForProtocol,
  equityAlphaFilterPolicyForProtocol,
  equityRiskParityMode,
  fundedRiskParityQuantity,
  protectiveStopLimitSlippageBps,
  rewardRiskStopLimitSlippageBps,
  shortLiquidityGatePolicyForProtocol,
} from './v47-equity-policy'
import {
  hasShortBidDepthGateProtocol,
  hasCompositeEntryProtocol,
  isJevProtocolV56OrNewer,
  isJevProtocolV57,
  usesTimedAlphaFilter,
} from './protocol-features'
import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { OrderSide, OrderType } from '../execution/contracts'
import { deriveExecutionIntentPricing } from '../execution/intent-pricing'
import { cashSpotLimitTimeInForce } from '../execution/order-terms'
import { canonicalHashV1Result } from '../hash'
import { instrumentMarket, MarketKind } from '../instruments'
import { quantityScale } from '../quantity'
import {
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SymbolSchema,
  UtcInstantSchema,
  SignedMicrosSchema,
} from '../schemas'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import {
  desiredQuantityAtoms,
  MAX_LEVERAGED_TARGET_WEIGHT,
  priceNumberToMicros,
} from '../strategy/execution-model/fixed-point'
import { WEIGHT_SCALE } from '../strategy/execution-model/model'
import { AlphaGateSide, evaluateShortDisplayedBidDepthGate } from './alpha-gates'
import type { NativeChartEvidence } from './chart-evidence'
import type { ChartAssessmentsMaterial } from './chart-assessments'
import { JevContractError } from './contract'
import { jevEntryPriceAllowances } from './entry-economics'
import { hasRequiredRewardRiskRatio, meetsMinimumProtectiveStopDistance } from './entry-proposals'
import {
  IntradayAlphaFilterRejectionReason,
  IntradayAlphaSetup,
  IntradayAlphaSide,
  prepareIntradayAlphaFilterEvaluator,
  type PreparedIntradayAlphaFilterResult,
} from './intraday-alpha-filter'
import { chartPresenceIsAbsent } from './judgment-policy'
import type { JevProtocolMaterial } from './protocol'
import {
  defaultEntrySizingMode,
  defaultRiskParitySizingPolicy,
  evaluatePreparedRiskParityStopSizing,
  RiskParitySide,
  type EntrySizingMode,
} from './risk-parity-sizing'
import {
  evaluateShortLiquidityGateV2,
  isMegaCapShortLiquidityTierSymbol,
  maxShortSharesForAdvCap,
  maxShortSharesForMegaCapLiquidity,
} from './short-liquidity-gate'
import {
  prepareTradeAnchoredBracketEvaluator,
  TradeAnchoredEntrySide,
  type TradeAnchoredBracketEvaluation,
  type TradeAnchoredProposalContext,
} from './trade-anchored-entry'

const prior1mBarVolumeWholeShares = (volume: number | undefined): bigint =>
  volume !== undefined && Number.isFinite(volume) && volume > 0 ? BigInt(Math.floor(volume)) : 0n

export enum ShortEntrySetup {
  ResistanceRejection = 'RESISTANCE_REJECTION',
  BaseBreakdown = 'BASE_BREAKDOWN',
}

export const ShortEntrySourceSchema = Schema.Union([
  Schema.Struct({
    setup: Schema.Literal(ShortEntrySetup.ResistanceRejection),
    resistanceBarId: Schema.NonEmptyString,
    supportBarId: Schema.NonEmptyString,
    targetBasis: Schema.Literal('OBSERVED_SUPPORT'),
  }),
  Schema.Struct({
    setup: Schema.Literal(ShortEntrySetup.BaseBreakdown),
    firstBarId: Schema.NonEmptyString,
    lastBarId: Schema.NonEmptyString,
    targetBasis: Schema.Literal('PROJECTED_MEASURED_BASE_RANGE'),
  }),
])

const ShortProposalMaterial = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.equity-short-entry-proposal.v1'),
  positionSide: Schema.Literal('SHORT'),
  symbol: SymbolSchema,
  source: ShortEntrySourceSchema,
  barsHash: Sha256Schema,
  chartAssessmentsHash: Sha256Schema,
  sourceStartAt: UtcInstantSchema,
  sourceEndAt: UtcInstantSchema,
  maximumHoldingMinutes: PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390)),
  minimumEntryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  stopLimitPriceMicros: PositiveMicrosSchema,
  profitLimitPriceMicros: PositiveMicrosSchema,
  funding: Schema.Struct({
    maximumQuantityAtoms: PositiveMicrosSchema,
    maximumTargetWeight: Schema.Finite.check(
      Schema.isGreaterThan(0),
      Schema.isLessThanOrEqualTo(MAX_LEVERAGED_TARGET_WEIGHT),
    ),
    saleNetProceedsMicros: PositiveMicrosSchema,
    collateralMicros: PositiveMicrosSchema,
    estimatedStopPnlMicros: SignedMicrosSchema,
    estimatedTargetPnlMicros: SignedMicrosSchema,
  }),
})

export const ShortEntryProposalSchema = Schema.Struct({
  ...ShortProposalMaterial.fields,
  proposalId: Sha256Schema,
}).check(
  Schema.makeFilter((proposal) => {
    const { proposalId, ...material } = proposal
    const hash = canonicalHashV1Result(material)
    const sourceStartMs = parseUtcMillis(proposal.sourceStartAt)
    const sourceEndMs = parseUtcMillis(proposal.sourceEndAt)
    return instrumentMarket(proposal.symbol) === MarketKind.Equity &&
      sourceStartMs !== undefined &&
      sourceEndMs !== undefined &&
      sourceStartMs < sourceEndMs &&
      BigInt(proposal.profitLimitPriceMicros) < BigInt(proposal.minimumEntryPriceMicros) &&
      BigInt(proposal.minimumEntryPriceMicros) < BigInt(proposal.stopPriceMicros) &&
      BigInt(proposal.stopPriceMicros) <= BigInt(proposal.stopLimitPriceMicros) &&
      BigInt(proposal.funding.maximumQuantityAtoms) % quantityScale === 0n &&
      BigInt(proposal.funding.estimatedStopPnlMicros) < 0n &&
      BigInt(proposal.funding.estimatedTargetPnlMicros) > 0n &&
      Result.isSuccess(hash) &&
      hash.success === proposalId
      ? []
      : [
          {
            path: [],
            issue:
              'short proposal must bind whole equity shares, ordered cover prices, funded loss/profit and exact source identity',
          },
        ]
  }),
)
export type ShortEntryProposal = typeof ShortEntryProposalSchema.Type

export const allowsShortBaseBreakdown = (protocol: Pick<JevProtocolMaterial, 'schemaVersion'>): boolean =>
  !hasShortBidDepthGateProtocol(protocol)

export const isShortPayoffFunded = (
  protocol: Pick<JevProtocolMaterial, 'schemaVersion'>,
  targetPnlMicros: bigint,
  stopPnlMicros: bigint,
  geometry?: {
    readonly referencePriceMicros: bigint
    readonly stopDistanceMicros: bigint
    readonly targetDistanceMicros: bigint
  },
): boolean =>
  stopPnlMicros < 0n &&
  targetPnlMicros > 0n &&
  hasRequiredRewardRiskRatio(protocol, MarketKind.Equity, targetPnlMicros, -stopPnlMicros, 'short', geometry)

export const jevShortEntryEconomics = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly feeAt: string
  readonly bidMicros: bigint
  readonly capitalMicros: string
  readonly displayedBidQuantityAtoms?: bigint
  readonly collateralCapitalMicros?: string
}) =>
  Result.gen(function* () {
    if (instrumentMarket(input.symbol) !== MarketKind.Equity || input.bidMicros <= 0n)
      return yield* Result.fail(
        new JevContractError({ message: 'Native short funding requires a positive equity bid' }),
      )
    const entryAllowances = jevEntryPriceAllowances(input.protocol, input.symbol)
    const minimumEntryPrice =
      entryAllowances.quoteDriftBps === 0 && entryAllowances.limitSlippageBps === 0
        ? quantizeInstrumentPriceMicros(input.symbol, input.bidMicros, 'DOWN')
        : (yield* deriveExecutionIntentPricing({
            symbol: input.symbol,
            side: OrderSide.Sell,
            orderType: OrderType.Limit,
            timeInForce: cashSpotLimitTimeInForce(MarketKind.Equity),
            quantityAtoms: quantityScale,
            referencePriceMicros: quantizeInstrumentPriceMicros(
              input.symbol,
              (input.bidMicros * BigInt(10_000 - entryAllowances.quoteDriftBps) + 9_999n) / 10_000n,
              'DOWN',
            ),
            limitSlippageBps: BigInt(entryAllowances.limitSlippageBps),
          })).expectedExecutionPriceMicros
    if (minimumEntryPrice <= 0n) return null
    const weight = Math.min(input.protocol.maximumGrossWeight, input.protocol.maximumSymbolWeight)
    // Sale proceeds never increase the allocation budget. Reserve 150% initial collateral from existing capital.
    const sharesByGross =
      (yield* desiredQuantityAtoms(
        BigInt(input.capitalMicros),
        weight,
        minimumEntryPrice,
        {
          precision: { ...input.protocol.executionModel.precision, quantityIncrementAtoms: quantityScale.toString() },
        },
        weight > 1 ? { maximumWeight: weight } : undefined,
      )) / quantityScale
    const sharesByCollateral =
      input.collateralCapitalMicros !== undefined
        ? (BigInt(input.collateralCapitalMicros) * 2n) / (minimumEntryPrice * 3n)
        : isJevProtocolV56OrNewer(input.protocol)
          ? (BigInt(input.capitalMicros) * 8n) / (minimumEntryPrice * 3n)
          : (BigInt(input.capitalMicros) * 2n) / (minimumEntryPrice * 3n)
    let shares = sharesByGross < sharesByCollateral ? sharesByGross : sharesByCollateral
    const shortLiquidityGate = shortLiquidityGatePolicyForProtocol(input.protocol)
    const isMegaCapShortV2 =
      shortLiquidityGate !== undefined && isMegaCapShortLiquidityTierSymbol(input.symbol, shortLiquidityGate)
    if (isMegaCapShortV2 && shortLiquidityGate !== undefined) {
      const advMaxShares = maxShortSharesForAdvCap(input.symbol, minimumEntryPrice, shortLiquidityGate)
      if (advMaxShares === null || advMaxShares <= 0n) return null
      if (advMaxShares < shares) shares = advMaxShares
    }
    if (shares <= 0n) return null
    const quantityAtoms = shares * quantityScale
    if (hasShortBidDepthGateProtocol(input.protocol) && !isMegaCapShortV2) {
      const bidDepthGate = evaluateShortDisplayedBidDepthGate({
        side: AlphaGateSide.Short,
        plannedTargetQuantityAtoms: quantityAtoms,
        displayedBidQuantityAtoms: input.displayedBidQuantityAtoms ?? -1n,
      })
      if (!bidDepthGate.admitted) return null
    }
    const notional = shares * minimumEntryPrice
    const fees = yield* calculateSessionFees(
      [{ symbol: input.symbol, side: 'sell', quantityAtoms, notionalMicros: notional }],
      input.protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      input.feeAt,
    )
    const proceeds = notional - fees.cashMicros
    if (proceeds <= 0n) return null
    return {
      minimumEntryPriceMicros: minimumEntryPrice.toString(),
      maximumQuantityAtoms: quantityAtoms.toString(),
      maximumTargetWeight: weight,
      saleNetProceedsMicros: proceeds.toString(),
      collateralMicros: ((notional * 3n + 1n) / 2n).toString(),
    }
  })

export const shortCoverCostMicros = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly feeAt: string
  readonly quantityAtoms: bigint
  readonly priceMicros: bigint
}) =>
  Result.gen(function* () {
    const notionalMicros = (input.quantityAtoms * input.priceMicros + quantityScale - 1n) / quantityScale
    const fees = yield* calculateSessionFees(
      [{ symbol: input.symbol, side: 'buy', quantityAtoms: input.quantityAtoms, notionalMicros }],
      input.protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      input.feeAt,
    )
    return notionalMicros + fees.cashMicros
  })

const evaluateShortProposalFunding = (input: {
  readonly protocol: JevProtocolMaterial
  readonly symbol: string
  readonly feeAt: string
  readonly askMicros: bigint
  readonly economics: {
    readonly minimumEntryPriceMicros: string
    readonly maximumQuantityAtoms: string
    readonly saleNetProceedsMicros: string
  }
  readonly stop: bigint
  readonly target: bigint
}) =>
  Result.gen(function* () {
    const { protocol, symbol, feeAt, askMicros, economics, stop, target } = input
    const stopSlippageBps = protectiveStopLimitSlippageBps(protocol)
    const stopLimit = quantizeInstrumentPriceMicros(symbol, (stop * BigInt(10_000 + stopSlippageBps)) / 10_000n, 'DOWN')
    if (
      target <= 0n ||
      target >= BigInt(economics.minimumEntryPriceMicros) ||
      stop <= askMicros ||
      stopLimit < stop ||
      !meetsMinimumProtectiveStopDistance({
        protocol,
        side: 'short',
        referenceMicros: askMicros,
        stopPriceMicros: stop,
      })
    )
      return null
    const common = {
      protocol,
      symbol,
      feeAt,
      quantityAtoms: BigInt(economics.maximumQuantityAtoms),
    }
    const proceeds = BigInt(economics.saleNetProceedsMicros)
    const stopPnl = proceeds - (yield* shortCoverCostMicros({ ...common, priceMicros: stopLimit }))
    const rrSlippageBps = rewardRiskStopLimitSlippageBps(protocol)
    const rrStopLimit =
      rrSlippageBps === stopSlippageBps
        ? stopLimit
        : quantizeInstrumentPriceMicros(symbol, (stop * BigInt(10_000 + rrSlippageBps)) / 10_000n, 'DOWN')
    const rrStopPnl =
      rrStopLimit === stopLimit
        ? stopPnl
        : proceeds - (yield* shortCoverCostMicros({ ...common, priceMicros: rrStopLimit }))
    const targetPnl = proceeds - (yield* shortCoverCostMicros({ ...common, priceMicros: target }))
    if (
      stopPnl >= 0n ||
      !isShortPayoffFunded(protocol, targetPnl, rrStopPnl, {
        referencePriceMicros: askMicros,
        stopDistanceMicros: stop - askMicros,
        targetDistanceMicros: askMicros - target,
      })
    )
      return null
    return { stopLimit, stopPnl, targetPnl } as const
  })

const rewardRiskDeadZone = IntradayAlphaFilterRejectionReason.ModeledRewardRiskInDeadZone

export const mayHaveFundableShortSource = (input: {
  readonly chart: NativeChartEvidence
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly capitalMicros: string
  readonly displayedBidQuantityAtoms?: bigint
  readonly sizingMode?: EntrySizingMode
  readonly tradeAnchoredContext?: TradeAnchoredProposalContext
  readonly evaluatedAt?: string
  readonly lastSameSideStopAt?: string | null
}) =>
  Result.gen(function* () {
    const timedFilter = usesTimedAlphaFilter(input.protocol)
    const effectiveSizingMode: EntrySizingMode =
      input.sizingMode ?? (timedFilter ? equityRiskParityMode(input.protocol) : defaultEntrySizingMode)
    const useTradeAnchored = timedFilter && input.tradeAnchoredContext !== undefined
    const optInActive = timedFilter || effectiveSizingMode.mode === 'risk-parity'
    const economics = optInActive
      ? null
      : yield* jevShortEntryEconomics({
          ...input,
          symbol: input.chart.symbol,
          feeAt: input.chart.windowEndAt,
        })
    if (!optInActive && economics === null) return false
    const composite = hasCompositeEntryProtocol(input.protocol)
    const prices = yield* Result.all(
      input.chart.bars.map((bar) =>
        Result.all({
          high: priceNumberToMicros(bar.high, 'short source high', 'UP'),
          low: priceNumberToMicros(bar.low, 'short source low', composite ? 'UP' : 'DOWN'),
        }),
      ),
    )
    const evaluateShortOptIn = makeShortOptInProposalEvaluator({
      chart: input.chart,
      protocol: input.protocol,
      bidMicros: input.bidMicros,
      askMicros: input.askMicros,
      capitalMicros: input.capitalMicros,
      ...(input.displayedBidQuantityAtoms === undefined
        ? {}
        : { displayedBidQuantityAtoms: input.displayedBidQuantityAtoms }),
      sizingMode: effectiveSizingMode,
      useTradeAnchored,
      ...(input.tradeAnchoredContext === undefined ? {} : { tradeAnchoredContext: input.tradeAnchoredContext }),
      ...(input.evaluatedAt === undefined ? {} : { evaluatedAt: input.evaluatedAt }),
      ...(input.lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt: input.lastSameSideStopAt }),
    })
    const evaluate = (stop: bigint, target: bigint, setup: ShortEntrySetup) => evaluateShortOptIn(setup, stop, target)
    if (composite) {
      const up = (price: bigint) => quantizeInstrumentPriceMicros(input.chart.symbol, price + 1n, 'UP')
      const stops = new Set(prices.map((price) => up(price.high)))
      const targets = [...new Set(prices.map((price) => up(price.low)))].sort((a, b) => Number(a - b))
      for (const stop of stops) {
        // For a fixed stop, net reward falls as the cover price rises. Test the largest reward
        // first. Only a dead-zone rejection can recover at a nearer, still profitable support.
        let first = 0
        let end = targets.length
        let index = 0
        while (first < end) {
          const funded = yield* evaluate(stop, targets[index]!, ShortEntrySetup.ResistanceRejection)
          if (funded === rewardRiskDeadZone) first = index + 1
          else if (funded === null) end = index
          else return true
          // Probe the other extreme next, then bisect between excluded and unprofitable targets.
          index = index === 0 ? end - 1 : Math.floor((first + end) / 2)
        }
      }
      return false
    }
    const fundable = (stop: bigint, target: bigint, setup: ShortEntrySetup) =>
      optInActive
        ? evaluate(stop, target, setup).pipe(Result.map((funded) => funded !== null && funded !== rewardRiskDeadZone))
        : economics === null
          ? Result.succeed(false)
          : evaluateShortProposalFunding({
              protocol: input.protocol,
              symbol: input.chart.symbol,
              feeAt: input.chart.windowEndAt,
              askMicros: input.askMicros,
              economics,
              stop,
              target,
            }).pipe(Result.map((funded) => funded !== null))
    const lowest = prices.reduce<bigint | undefined>((n, p) => (n === undefined || p.low < n ? p.low : n), undefined)
    if (lowest !== undefined) {
      const target = quantizeInstrumentPriceMicros(input.chart.symbol, lowest + 1n, 'UP')
      for (const price of prices) {
        if (
          yield* fundable(
            quantizeInstrumentPriceMicros(input.chart.symbol, price.high + 1n, 'UP'),
            target,
            ShortEntrySetup.ResistanceRejection,
          )
        )
          return true
      }
    }
    if (!allowsShortBaseBreakdown(input.protocol)) return false
    const breakdownReferenceMicros =
      useTradeAnchored &&
      input.tradeAnchoredContext !== undefined &&
      /^[1-9][0-9]*$/.test(input.tradeAnchoredContext.freshTrade.priceMicros)
        ? BigInt(input.tradeAnchoredContext.freshTrade.priceMicros)
        : input.askMicros
    for (let first = 0; first < prices.length - 2; first++) {
      const initial = prices[first]
      if (initial === undefined) continue
      let maximum = initial.high
      let minimum = initial.low
      for (let last = first + 1; last < prices.length - 1; last++) {
        const previousBar = input.chart.bars[last - 1]
        const bar = input.chart.bars[last]
        const price = prices[last]
        if (
          previousBar === undefined ||
          bar === undefined ||
          price === undefined ||
          previousBar.minuteBeforeWindowEnd !== bar.minuteBeforeWindowEnd + 1
        )
          break
        maximum = price.high > maximum ? price.high : maximum
        minimum = price.low < minimum ? price.low : minimum
        if (
          breakdownReferenceMicros < minimum &&
          maximum > minimum &&
          (yield* fundable(
            quantizeInstrumentPriceMicros(input.chart.symbol, maximum + 1n, 'UP'),
            quantizeInstrumentPriceMicros(input.chart.symbol, minimum - (maximum - minimum), 'UP'),
            ShortEntrySetup.BaseBreakdown,
          ))
        )
          return true
      }
    }
    return false
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Native short source feasibility could not be established', cause }),
    ),
  )

type ShortOptInEvaluatorContext = {
  readonly chart: NativeChartEvidence
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly capitalMicros: string
  readonly displayedBidQuantityAtoms?: bigint
  readonly sizingMode?: EntrySizingMode
  readonly useTradeAnchored: boolean
  readonly tradeAnchoredContext?: TradeAnchoredProposalContext
  readonly evaluatedAt?: string
  readonly lastSameSideStopAt?: string | null
}

type ShortAlphaEvaluator = (candidate: {
  readonly modeledGainMicros: bigint
  readonly modeledLossMicros: bigint
  readonly plannedTargetQuantityAtoms: bigint
  readonly displayedBidQuantityAtoms: bigint
  readonly referencePriceMicros?: bigint | undefined
  readonly stopDistanceMicros?: bigint | undefined
  readonly targetDistanceMicros?: bigint | undefined
}) => Result.Result<PreparedIntradayAlphaFilterResult, JevContractError>

const makeShortOptInProposalEvaluator = (input: ShortOptInEvaluatorContext) => {
  const { chart, protocol, bidMicros, askMicros, capitalMicros, sizingMode, useTradeAnchored } = input
  const symbol = chart.symbol
  const feeAt = chart.windowEndAt
  const useRiskParity = sizingMode?.mode === 'risk-parity'
  const shortLiquidityGate = shortLiquidityGatePolicyForProtocol(protocol)
  const isMegaCapShortV2 =
    shortLiquidityGate !== undefined && isMegaCapShortLiquidityTierSymbol(symbol, shortLiquidityGate)
  const v57Active = isJevProtocolV57(protocol)
  const alphaEvaluators = new Map<ShortEntrySetup, ShortAlphaEvaluator>()
  let completedBarClosePriceMicros: string | undefined
  let tradeAnchoredEvaluator: ((stop: bigint, takeProfit: bigint) => TradeAnchoredBracketEvaluation) | undefined

  return (setup: ShortEntrySetup, stop: bigint, target: bigint) =>
    Result.gen(function* () {
      if (instrumentMarket(symbol) !== MarketKind.Equity || bidMicros <= 0n) {
        return yield* Result.fail(
          new JevContractError({ message: 'Native short funding requires a positive equity bid' }),
        )
      }

      let minimumEntryPrice: bigint
      let plannedEntryPrice: bigint

      if (useTradeAnchored) {
        const context = input.tradeAnchoredContext
        if (context === undefined) {
          return yield* Result.fail(
            new JevContractError({
              message: 'Trade-anchored short entry pricing requires tradeAnchoredContext evidence',
            }),
          )
        }
        if (tradeAnchoredEvaluator === undefined) {
          if (completedBarClosePriceMicros === undefined) {
            const lastBar = chart.bars.at(-1)
            if (lastBar === undefined) {
              return yield* Result.fail(new JevContractError({ message: 'Short source window is empty' }))
            }
            completedBarClosePriceMicros =
              context.completedBarClosePriceMicros ??
              (yield* priceNumberToMicros(lastBar.close, 'short bar close', 'DOWN')).toString()
          }
          const barClose = completedBarClosePriceMicros
          const lastBarForVolume = chart.bars.at(-1)
          const prior1mVolumeShares =
            context.prior1mVolumeShares ??
            (lastBarForVolume === undefined
              ? undefined
              : prior1mBarVolumeWholeShares(lastBarForVolume.volume).toString())
          tradeAnchoredEvaluator = yield* Result.try({
            try: () =>
              prepareTradeAnchoredBracketEvaluator({
                policy: baseTradeAnchoredEntryPolicyForProtocol(protocol),
                side: TradeAnchoredEntrySide.Short,
                observation: {
                  symbol,
                  feed: context.feed,
                  observedAt: context.observedAt,
                  quote: context.quote,
                  freshTrade: context.freshTrade,
                  completedBarClosePriceMicros: barClose,
                  ...(v57Active && prior1mVolumeShares !== undefined ? { prior1mVolumeShares } : {}),
                  ...(v57Active && context.trailing5sTradeBucket !== undefined
                    ? { trailing5sTradeBucket: context.trailing5sTradeBucket }
                    : {}),
                },
              }),
            catch: (cause) =>
              new JevContractError({
                message: 'Trade-anchored short entry evaluation failed contract decoding',
                cause,
              }),
          })
        }
        const anchored = tradeAnchoredEvaluator(stop, target)
        if (!anchored.admitted || anchored.anchorPriceMicros === null || anchored.entryLimitPriceMicros === null) {
          return null
        }
        minimumEntryPrice = BigInt(anchored.entryLimitPriceMicros)
        plannedEntryPrice = BigInt(anchored.anchorPriceMicros)
      } else {
        const entryAllowances = jevEntryPriceAllowances(protocol, symbol)
        minimumEntryPrice =
          entryAllowances.quoteDriftBps === 0 && entryAllowances.limitSlippageBps === 0
            ? quantizeInstrumentPriceMicros(symbol, bidMicros, 'DOWN')
            : (yield* deriveExecutionIntentPricing({
                symbol,
                side: OrderSide.Sell,
                orderType: OrderType.Limit,
                timeInForce: cashSpotLimitTimeInForce(MarketKind.Equity),
                quantityAtoms: quantityScale,
                referencePriceMicros: quantizeInstrumentPriceMicros(
                  symbol,
                  (bidMicros * BigInt(10_000 - entryAllowances.quoteDriftBps) + 9_999n) / 10_000n,
                  'DOWN',
                ),
                limitSlippageBps: BigInt(entryAllowances.limitSlippageBps),
              })).expectedExecutionPriceMicros
        if (minimumEntryPrice <= 0n) return null
        plannedEntryPrice = askMicros
        if (
          stop <= askMicros ||
          !meetsMinimumProtectiveStopDistance({
            protocol,
            side: 'short',
            referenceMicros: askMicros,
            stopPriceMicros: stop,
          })
        ) {
          return null
        }
      }

      const stopLimit = quantizeInstrumentPriceMicros(
        symbol,
        (stop * BigInt(10_000 + protectiveStopLimitSlippageBps(protocol))) / 10_000n,
        'DOWN',
      )
      if (target <= 0n || target >= minimumEntryPrice || stop <= minimumEntryPrice || stopLimit < stop) {
        return null
      }

      const sharesByCollateral = isJevProtocolV56OrNewer(protocol)
        ? (BigInt(capitalMicros) * 8n) / (minimumEntryPrice * 3n)
        : (BigInt(capitalMicros) * 2n) / (minimumEntryPrice * 3n)
      const protocolWeightCap = Math.min(protocol.maximumGrossWeight, protocol.maximumSymbolWeight)
      let shares: bigint
      let maximumTargetWeight: number

      if (useRiskParity) {
        const policy = sizingMode.policy ?? defaultRiskParitySizingPolicy
        const decision = yield* evaluatePreparedRiskParityStopSizing(
          {
            side: RiskParitySide.Short,
            equityMicros: BigInt(capitalMicros),
            plannedEntryPriceMicros: plannedEntryPrice,
            effectiveEntryPriceMicros: minimumEntryPrice,
            stopPriceMicros: stop,
            quantityIncrementAtoms: quantityScale,
          },
          policy,
        )
        if (!decision.admitted) return null
        const sharesByRisk =
          fundedRiskParityQuantity(protocol, sizingMode, decision.targetQuantityAtoms, quantityScale) / quantityScale
        shares = sharesByRisk < sharesByCollateral ? sharesByRisk : sharesByCollateral
        if (shares <= 0n) return null
        const notionalForWeight = shares * minimumEntryPrice
        const weightCap = Math.min(protocolWeightCap, policy.maximumWeightBps / 10_000)
        const weightCapUnits = BigInt(Math.floor(weightCap * Number(WEIGHT_SCALE)))
        const capital = BigInt(capitalMicros)
        const rawWeightUnits = (notionalForWeight * WEIGHT_SCALE + capital - 1n) / capital
        const clampedWeightUnits = rawWeightUnits > weightCapUnits ? weightCapUnits : rawWeightUnits
        if (clampedWeightUnits <= 0n) return null
        maximumTargetWeight = Number(clampedWeightUnits) / Number(WEIGHT_SCALE)
      } else {
        const sharesByGross =
          (yield* desiredQuantityAtoms(
            BigInt(capitalMicros),
            protocolWeightCap,
            minimumEntryPrice,
            {
              precision: { ...protocol.executionModel.precision, quantityIncrementAtoms: quantityScale.toString() },
            },
            protocolWeightCap > 1 ? { maximumWeight: protocolWeightCap } : undefined,
          )) / quantityScale
        shares = sharesByGross < sharesByCollateral ? sharesByGross : sharesByCollateral
        if (shares <= 0n) return null
        maximumTargetWeight = protocolWeightCap
      }

      let prior1mVolumeSharesForGate: bigint | undefined
      if (isMegaCapShortV2 && shortLiquidityGate !== undefined) {
        const lastBar = chart.bars.at(-1)
        if (lastBar === undefined) {
          return yield* Result.fail(new JevContractError({ message: 'Short source window is empty' }))
        }
        if (completedBarClosePriceMicros === undefined) {
          completedBarClosePriceMicros =
            input.tradeAnchoredContext?.completedBarClosePriceMicros ??
            (yield* priceNumberToMicros(lastBar.close, 'short bar close', 'DOWN')).toString()
        }
        prior1mVolumeSharesForGate =
          input.tradeAnchoredContext?.prior1mVolumeShares !== undefined
            ? BigInt(input.tradeAnchoredContext.prior1mVolumeShares)
            : prior1mBarVolumeWholeShares(lastBar.volume)
        const liquidityMaxShares = maxShortSharesForMegaCapLiquidity({
          symbol,
          entryPriceMicros: minimumEntryPrice,
          prior1mVolumeShares: prior1mVolumeSharesForGate,
          policy: shortLiquidityGate,
        })
        if (liquidityMaxShares < shares) {
          shares = liquidityMaxShares
          if (shares > 0n && useRiskParity) {
            const policy = sizingMode.policy ?? defaultRiskParitySizingPolicy
            const notionalForWeight = shares * minimumEntryPrice
            const weightCap = Math.min(protocolWeightCap, policy.maximumWeightBps / 10_000)
            const weightCapUnits = BigInt(Math.floor(weightCap * Number(WEIGHT_SCALE)))
            const capital = BigInt(capitalMicros)
            const rawWeightUnits = (notionalForWeight * WEIGHT_SCALE + capital - 1n) / capital
            const clampedWeightUnits = rawWeightUnits > weightCapUnits ? weightCapUnits : rawWeightUnits
            if (clampedWeightUnits <= 0n) return null
            maximumTargetWeight = Number(clampedWeightUnits) / Number(WEIGHT_SCALE)
          }
        }
        if (shares <= 0n) return null
        const notionalForCap = shares * minimumEntryPrice
        const tightFreshQuoteConfirmed =
          input.tradeAnchoredContext === undefined &&
          bidMicros > 0n &&
          askMicros > 0n &&
          bidMicros <= askMicros &&
          (input.displayedBidQuantityAtoms ?? 0n) > 0n &&
          (askMicros - bidMicros) * 20_000n <=
            BigInt(shortLiquidityGate.tightQuoteFallbackMaxSpreadBps) * (askMicros + bidMicros)
        const gateDecision = evaluateShortLiquidityGateV2(
          {
            symbol,
            side: 'SHORT',
            plannedQuantityAtoms: shares * quantityScale,
            plannedNotionalMicros: notionalForCap,
            prior1mVolumeShares: prior1mVolumeSharesForGate,
            ...(input.displayedBidQuantityAtoms === undefined
              ? {}
              : { displayedBidQuantityAtoms: input.displayedBidQuantityAtoms }),
            ...(input.tradeAnchoredContext === undefined
              ? { tightFreshQuoteConfirmed }
              : {
                  observedAt: input.tradeAnchoredContext.observedAt,
                  freshTrade: input.tradeAnchoredContext.freshTrade,
                  completedBarClosePriceMicros: BigInt(completedBarClosePriceMicros),
                }),
          },
          shortLiquidityGate,
        )
        if (!gateDecision.admitted) return null
      }

      const quantityAtoms = shares * quantityScale
      if (hasShortBidDepthGateProtocol(protocol) && !isMegaCapShortV2) {
        const bidDepthGate = evaluateShortDisplayedBidDepthGate({
          side: AlphaGateSide.Short,
          plannedTargetQuantityAtoms: quantityAtoms,
          displayedBidQuantityAtoms: input.displayedBidQuantityAtoms ?? -1n,
        })
        if (!bidDepthGate.admitted) return null
      }

      const notional = shares * minimumEntryPrice
      const fees = yield* calculateSessionFees(
        [{ symbol, side: 'sell', quantityAtoms, notionalMicros: notional }],
        protocol.executionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        feeAt,
      )
      const proceeds = notional - fees.cashMicros
      if (proceeds <= 0n) return null

      const common = { protocol, symbol, feeAt, quantityAtoms }
      const stopSlippageBps = protectiveStopLimitSlippageBps(protocol)
      const rrSlippageBps = rewardRiskStopLimitSlippageBps(protocol)
      const rrStopLimit =
        rrSlippageBps === stopSlippageBps
          ? stopLimit
          : quantizeInstrumentPriceMicros(symbol, (stop * BigInt(10_000 + rrSlippageBps)) / 10_000n, 'DOWN')
      const stopPnl = proceeds - (yield* shortCoverCostMicros({ ...common, priceMicros: stopLimit }))
      const rrStopPnl =
        rrStopLimit === stopLimit
          ? stopPnl
          : proceeds - (yield* shortCoverCostMicros({ ...common, priceMicros: rrStopLimit }))
      const targetPnl = proceeds - (yield* shortCoverCostMicros({ ...common, priceMicros: target }))
      if (stopPnl >= 0n || rrStopPnl >= 0n || targetPnl <= 0n) return null
      if (usesTimedAlphaFilter(protocol)) {
        if (input.displayedBidQuantityAtoms === undefined || input.displayedBidQuantityAtoms < 0n) return null
        let evaluateAlpha = alphaEvaluators.get(setup)
        if (evaluateAlpha === undefined) {
          evaluateAlpha = yield* prepareIntradayAlphaFilterEvaluator(
            {
              symbol,
              side: IntradayAlphaSide.Short,
              setup:
                setup === ShortEntrySetup.BaseBreakdown
                  ? IntradayAlphaSetup.BaseBreakdown
                  : IntradayAlphaSetup.ResistanceRejection,
              evaluatedAt: input.evaluatedAt ?? input.tradeAnchoredContext?.observedAt ?? feeAt,
              ...(input.lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt: input.lastSameSideStopAt }),
              ...(isMegaCapShortV2 ? { skipLegacyShortBidDepthGate: true } : {}),
            },
            equityAlphaFilterPolicyForProtocol(protocol),
          )
          alphaEvaluators.set(setup, evaluateAlpha)
        }
        const alphaDecision = yield* evaluateAlpha({
          modeledGainMicros: targetPnl,
          modeledLossMicros: -rrStopPnl,
          plannedTargetQuantityAtoms: quantityAtoms,
          displayedBidQuantityAtoms: input.displayedBidQuantityAtoms,
          referencePriceMicros: plannedEntryPrice,
          stopDistanceMicros: stop - plannedEntryPrice,
          targetDistanceMicros: plannedEntryPrice - target,
        })
        if (!alphaDecision.admitted)
          return alphaDecision.rejectionReasons.length === 1 && alphaDecision.rejectionReasons[0] === rewardRiskDeadZone
            ? rewardRiskDeadZone
            : null
      } else if (!isShortPayoffFunded(protocol, targetPnl, rrStopPnl)) {
        return null
      }

      return {
        minimumEntryPriceMicros: minimumEntryPrice.toString(),
        maximumQuantityAtoms: quantityAtoms.toString(),
        maximumTargetWeight,
        saleNetProceedsMicros: proceeds.toString(),
        collateralMicros: ((notional * 3n + 1n) / 2n).toString(),
        stopLimit,
        stopPnl,
        targetPnl,
      } as const
    })
}

export const makeShortEntryProposals = (input: {
  readonly chart: NativeChartEvidence
  readonly assessments: ChartAssessmentsMaterial
  readonly protocol: JevProtocolMaterial
  readonly bidMicros: bigint
  readonly askMicros: bigint
  readonly capitalMicros: string
  readonly displayedBidQuantityAtoms?: bigint
  /** Explicit sizing mode. Defaults to `'risk-parity'` for v46/v47 and `'equal-notional'` for v45 and earlier. */
  readonly sizingMode?: EntrySizingMode
  /** Trade-anchored quote/trade observation used for v46/v47 short proposals when present. */
  readonly tradeAnchoredContext?: TradeAnchoredProposalContext
  /** Optional evaluation instant for timed post-stop cooldown checks; defaults to observedAt or windowEndAt. */
  readonly evaluatedAt?: string
  /** Optional latest same-session same-side protective stop fill timestamp for timed cooldown. */
  readonly lastSameSideStopAt?: string | null
}) =>
  Result.gen(function* () {
    const { chart, assessments, protocol, tradeAnchoredContext, evaluatedAt, lastSameSideStopAt } = input
    const timedFilter = usesTimedAlphaFilter(protocol)
    const effectiveSizingMode: EntrySizingMode =
      input.sizingMode ?? (timedFilter ? equityRiskParityMode(protocol) : defaultEntrySizingMode)
    const useTradeAnchored = timedFilter && tradeAnchoredContext !== undefined
    const optInActive = timedFilter || effectiveSizingMode.mode === 'risk-parity'
    if (
      chart.symbol !== assessments.symbol ||
      chart.windowEndAt !== assessments.windowEndAt ||
      chart.barsHash !== assessments.barsHash ||
      chart.pngHash !== assessments.pngHash ||
      input.bidMicros > input.askMicros
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Short source judgments and executable quote must bind the exact chart' }),
      )
    const economics = optInActive
      ? null
      : yield* jevShortEntryEconomics({ ...input, symbol: chart.symbol, feeAt: chart.windowEndAt })
    const proposals: ShortEntryProposal[] = []
    if (!optInActive && economics === null) return proposals
    const first = chart.bars[0]
    if (first === undefined)
      return yield* Result.fail(new JevContractError({ message: 'Short source window is empty' }))
    const chartAssessmentsHash = yield* canonicalHashV1Result(assessments)
    const evaluateShortOptIn = optInActive
      ? makeShortOptInProposalEvaluator({
          chart,
          protocol,
          bidMicros: input.bidMicros,
          askMicros: input.askMicros,
          capitalMicros: input.capitalMicros,
          ...(input.displayedBidQuantityAtoms === undefined
            ? {}
            : { displayedBidQuantityAtoms: input.displayedBidQuantityAtoms }),
          sizingMode: effectiveSizingMode,
          useTradeAnchored,
          ...(tradeAnchoredContext === undefined ? {} : { tradeAnchoredContext }),
          ...(evaluatedAt === undefined ? {} : { evaluatedAt }),
          ...(lastSameSideStopAt === undefined ? {} : { lastSameSideStopAt }),
        })
      : undefined
    const add = (source: typeof ShortEntrySourceSchema.Type, stop: bigint, target: bigint) =>
      Result.gen(function* () {
        if (evaluateShortOptIn !== undefined) {
          const evaluated = yield* evaluateShortOptIn(source.setup, stop, target)
          if (evaluated === null || evaluated === rewardRiskDeadZone) return
          const material = {
            schemaVersion: 'bayn.equity-short-entry-proposal.v1' as const,
            positionSide: 'SHORT' as const,
            symbol: chart.symbol,
            source,
            barsHash: chart.barsHash,
            chartAssessmentsHash,
            sourceStartAt: first.timestamp,
            sourceEndAt: chart.windowEndAt,
            maximumHoldingMinutes: protocol.maximumHoldingMinutes,
            minimumEntryPriceMicros: evaluated.minimumEntryPriceMicros,
            stopPriceMicros: stop.toString(),
            stopLimitPriceMicros: evaluated.stopLimit.toString(),
            profitLimitPriceMicros: target.toString(),
            funding: {
              maximumQuantityAtoms: evaluated.maximumQuantityAtoms,
              maximumTargetWeight: evaluated.maximumTargetWeight,
              saleNetProceedsMicros: evaluated.saleNetProceedsMicros,
              collateralMicros: evaluated.collateralMicros,
              estimatedStopPnlMicros: evaluated.stopPnl.toString(),
              estimatedTargetPnlMicros: evaluated.targetPnl.toString(),
            },
          }
          proposals.push(
            yield* Schema.decodeUnknownResult(ShortEntryProposalSchema)({
              ...material,
              proposalId: yield* canonicalHashV1Result(material),
            }),
          )
          return
        }
        if (economics === null) return
        const funded = yield* evaluateShortProposalFunding({
          protocol,
          symbol: chart.symbol,
          feeAt: chart.windowEndAt,
          askMicros: input.askMicros,
          economics,
          stop,
          target,
        })
        if (funded === null) return
        const { stopLimit, stopPnl, targetPnl } = funded
        const material = {
          schemaVersion: 'bayn.equity-short-entry-proposal.v1' as const,
          positionSide: 'SHORT' as const,
          symbol: chart.symbol,
          source,
          barsHash: chart.barsHash,
          chartAssessmentsHash,
          sourceStartAt: first.timestamp,
          sourceEndAt: chart.windowEndAt,
          maximumHoldingMinutes: protocol.maximumHoldingMinutes,
          minimumEntryPriceMicros: economics.minimumEntryPriceMicros,
          stopPriceMicros: stop.toString(),
          stopLimitPriceMicros: stopLimit.toString(),
          profitLimitPriceMicros: target.toString(),
          funding: {
            maximumQuantityAtoms: economics.maximumQuantityAtoms,
            maximumTargetWeight: economics.maximumTargetWeight,
            saleNetProceedsMicros: economics.saleNetProceedsMicros,
            collateralMicros: economics.collateralMicros,
            estimatedStopPnlMicros: stopPnl.toString(),
            estimatedTargetPnlMicros: targetPnl.toString(),
          },
        }
        proposals.push(
          yield* Schema.decodeUnknownResult(ShortEntryProposalSchema)({
            ...material,
            proposalId: yield* canonicalHashV1Result(material),
          }),
        )
      })
    const present = (structure: typeof assessments.support) =>
      structure.presence.status === 'ASSESSED' &&
      !chartPresenceIsAbsent(protocol, structure.presence.probability) &&
      structure.anchor.status === 'ASSESSED'
    if (
      present(assessments.support) &&
      present(assessments.resistance) &&
      assessments.support.anchor.status === 'ASSESSED' &&
      assessments.resistance.anchor.status === 'ASSESSED'
    ) {
      const supportId = assessments.support.anchor.barId
      const resistanceId = assessments.resistance.anchor.barId
      const support = chart.bars.find((b) => b.id === supportId)
      const resistance = chart.bars.find((b) => b.id === resistanceId)
      if (support === undefined || resistance === undefined)
        return yield* Result.fail(new JevContractError({ message: 'Short anchors must belong to their source chart' }))
      const low = yield* priceNumberToMicros(support.low, 'short support target', 'UP')
      const high = yield* priceNumberToMicros(resistance.high, 'short resistance stop', 'UP')
      yield* add(
        {
          setup: ShortEntrySetup.ResistanceRejection,
          supportBarId: support.id,
          resistanceBarId: resistance.id,
          targetBasis: 'OBSERVED_SUPPORT',
        },
        quantizeInstrumentPriceMicros(chart.symbol, high + 1n, 'UP'),
        quantizeInstrumentPriceMicros(chart.symbol, low + 1n, 'UP'),
      )
    }
    const base = assessments.base
    if (
      allowsShortBaseBreakdown(protocol) &&
      base.presence.status === 'ASSESSED' &&
      !chartPresenceIsAbsent(protocol, base.presence.probability) &&
      base.first.status === 'ASSESSED' &&
      base.last.status === 'ASSESSED'
    ) {
      const firstId = base.first.barId
      const lastId = base.last.barId
      const begin = chart.bars.findIndex((b) => b.id === firstId)
      const end = chart.bars.findIndex((b) => b.id === lastId)
      const range = chart.bars.slice(begin, end + 1)
      if (
        begin >= 0 &&
        end > begin &&
        end < chart.bars.length - 1 &&
        range.every((b, i) => i === 0 || range[i - 1]?.minuteBeforeWindowEnd === b.minuteBeforeWindowEnd + 1)
      ) {
        const high = yield* priceNumberToMicros(Math.max(...range.map((b) => b.high)), 'short base high', 'UP')
        const low = yield* priceNumberToMicros(Math.min(...range.map((b) => b.low)), 'short base low', 'DOWN')
        const breakdownReferenceMicros =
          useTradeAnchored &&
          tradeAnchoredContext !== undefined &&
          /^[1-9][0-9]*$/.test(tradeAnchoredContext.freshTrade.priceMicros)
            ? BigInt(tradeAnchoredContext.freshTrade.priceMicros)
            : input.askMicros
        if (high > low && breakdownReferenceMicros < low)
          yield* add(
            {
              setup: ShortEntrySetup.BaseBreakdown,
              firstBarId: firstId,
              lastBarId: lastId,
              targetBasis: 'PROJECTED_MEASURED_BASE_RANGE',
            },
            quantizeInstrumentPriceMicros(chart.symbol, high + 1n, 'UP'),
            quantizeInstrumentPriceMicros(chart.symbol, low - (high - low), 'UP'),
          )
      }
    }
    return proposals
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Native short proposals could not be funded', cause })),
  )
