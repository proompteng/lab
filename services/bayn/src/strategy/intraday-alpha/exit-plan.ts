import { Result, Schema } from 'effect'

import { quantizeInstrumentPriceMicros } from '../../broker/alpaca-price'
import { cryptoMaximumTakerFeeBps } from '../../broker/crypto-fees'
import { OrderSide, OrderType, type Fill } from '../../execution/contracts'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { cashSpotLimitTimeInForce } from '../../execution/order-terms'
import { canonicalHashV1Result } from '../../hash'
import { instrumentMarket, MarketKind } from '../../instruments'
import { JevContractError } from '../../jev/contract'
import { jevExitLimitValue } from '../../jev/liquidation-economics'
import type { reproduceJevCandidateObservation } from '../../jev/observation'
import { compareIntradayInstants } from '../../market-data/intraday/time'
import type { IntradayAlphaTrailingBaseline } from '../../market-data/intraday/trailing-baseline'
import { shortCoverCostMicros } from '../../jev/short-entry'
import { quantityScale } from '../../quantity'
import {
  PositiveIntegerSchema,
  PositiveMicrosSchema,
  Sha256Schema,
  SignedMicrosSchema,
  SymbolSchema,
  UtcInstantSchema,
  strictParseOptions,
} from '../../schemas'
import { calculateSessionFees } from '../execution-model/fees'
import { desiredQuantityAtoms, priceNumberToMicros } from '../execution-model/fixed-point'
import { IntradayAlphaPhase, IntradayAlphaSetup } from './constants'
import { isIntradayAlphaV4Policy, isPureEtfPolicy, type IntradayAlphaPolicyMaterial } from './policy'
import { intradayAlphaV21StopLimitPriceMicros, type IntradayAlphaPolicyV21 } from './policy-v2-1'
import type { SelectedAlphaLeg } from './signals'

const FillAnchoredTermsSchema = Schema.Struct({
  stopBps: Schema.Int.check(Schema.isBetween({ minimum: 150, maximum: 600 })),
  collarBps: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 150 })),
  profitBps: Schema.Literal(1500),
  bandMultiplier: Schema.Literals([1.2, 1.4]),
  sessionOpen: Schema.Finite.check(Schema.isGreaterThan(0)),
  previousClose: Schema.Finite.check(Schema.isGreaterThan(0)),
  checkpointSwings: Schema.Record(Schema.String, Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 0.5 }))),
})
type FillAnchoredTerms = typeof FillAnchoredTermsSchema.Type

const HoldingMinutesSchema = PositiveIntegerSchema.check(Schema.isLessThanOrEqualTo(390))

const AlphaPlanSourceSchema = Schema.Struct({
  observationHash: Sha256Schema,
  policyHash: Sha256Schema,
  quoteHash: Sha256Schema,
  phase: Schema.Literals([
    IntradayAlphaPhase.MorningOrb,
    IntradayAlphaPhase.MiddayReversion,
    IntradayAlphaPhase.NoiseAreaTrend,
  ]),
  setup: Schema.Enum(IntradayAlphaSetup),
})

export const IntradayAlphaLongExitLevelsSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.intraday-alpha-long-exit-levels.v1'),
  rule: Schema.Literal('TWO_PHASE_INTRADAY_ALPHA_BRACKET'),
  planId: Sha256Schema,
  fillAnchored: Schema.optionalKey(FillAnchoredTermsSchema),
  source: AlphaPlanSourceSchema,
  symbol: SymbolSchema,
  sourceStartAt: UtcInstantSchema,
  sourceEndAt: UtcInstantSchema,
  maximumHoldingMinutes: HoldingMinutesSchema,
  maximumEntryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  stopLimitPriceMicros: PositiveMicrosSchema,
  profitLimitPriceMicros: PositiveMicrosSchema,
}).check(
  Schema.makeFilter((plan) => {
    const { planId, ...material } = plan
    const hash = canonicalHashV1Result(material)
    return Result.isSuccess(hash) &&
      hash.success === planId &&
      instrumentMarket(plan.symbol) === MarketKind.Equity &&
      BigInt(plan.stopLimitPriceMicros) <= BigInt(plan.stopPriceMicros) &&
      BigInt(plan.stopPriceMicros) < BigInt(plan.maximumEntryPriceMicros) &&
      BigInt(plan.maximumEntryPriceMicros) < BigInt(plan.profitLimitPriceMicros) &&
      plan.sourceStartAt < plan.sourceEndAt
      ? []
      : [{ path: [], issue: 'intraday alpha long exit levels must be ordered and reproduce planId' }]
  }),
)

export const IntradayAlphaLongFundedExitPlanSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.intraday-alpha-long-funded-exit-plan.v1'),
  levels: IntradayAlphaLongExitLevelsSchema,
  maximumQuantityAtoms: PositiveMicrosSchema,
  acquisitionCostMicros: PositiveMicrosSchema,
  estimatedStopNetMicros: PositiveMicrosSchema,
  estimatedTargetNetMicros: PositiveMicrosSchema,
}).check(
  Schema.makeFilter((plan) =>
    BigInt(plan.maximumQuantityAtoms) % quantityScale === 0n &&
    BigInt(plan.estimatedStopNetMicros) < BigInt(plan.acquisitionCostMicros) &&
    BigInt(plan.acquisitionCostMicros) < BigInt(plan.estimatedTargetNetMicros)
      ? []
      : [
          {
            path: [],
            issue: 'intraday alpha long plan must fund whole shares with positive net target and loss bound',
          },
        ],
  ),
)
export type IntradayAlphaLongFundedExitPlan = typeof IntradayAlphaLongFundedExitPlanSchema.Type

export const IntradayAlphaShortExitLevelsSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.intraday-alpha-short-exit-levels.v1'),
  positionSide: Schema.Literal('SHORT'),
  rule: Schema.Literal('TWO_PHASE_INTRADAY_ALPHA_BRACKET'),
  planId: Sha256Schema,
  fillAnchored: Schema.optionalKey(FillAnchoredTermsSchema),
  source: AlphaPlanSourceSchema,
  symbol: SymbolSchema,
  sourceStartAt: UtcInstantSchema,
  sourceEndAt: UtcInstantSchema,
  maximumHoldingMinutes: HoldingMinutesSchema,
  minimumEntryPriceMicros: PositiveMicrosSchema,
  stopPriceMicros: PositiveMicrosSchema,
  stopLimitPriceMicros: PositiveMicrosSchema,
  profitLimitPriceMicros: PositiveMicrosSchema,
}).check(
  Schema.makeFilter((plan) => {
    const { planId, ...material } = plan
    const hash = canonicalHashV1Result(material)
    return Result.isSuccess(hash) &&
      hash.success === planId &&
      instrumentMarket(plan.symbol) === MarketKind.Equity &&
      BigInt(plan.profitLimitPriceMicros) < BigInt(plan.minimumEntryPriceMicros) &&
      BigInt(plan.minimumEntryPriceMicros) < BigInt(plan.stopPriceMicros) &&
      BigInt(plan.stopPriceMicros) <= BigInt(plan.stopLimitPriceMicros) &&
      plan.sourceStartAt < plan.sourceEndAt
      ? []
      : [{ path: [], issue: 'intraday alpha short exit levels must be ordered and reproduce planId' }]
  }),
)

export const IntradayAlphaShortFundedExitPlanSchema = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.intraday-alpha-short-funded-exit-plan.v1'),
  levels: IntradayAlphaShortExitLevelsSchema,
  maximumQuantityAtoms: PositiveMicrosSchema,
  saleNetProceedsMicros: PositiveMicrosSchema,
  collateralMicros: PositiveMicrosSchema,
  estimatedStopPnlMicros: SignedMicrosSchema,
  estimatedTargetPnlMicros: SignedMicrosSchema,
}).check(
  Schema.makeFilter((plan) =>
    BigInt(plan.maximumQuantityAtoms) % quantityScale === 0n &&
    BigInt(plan.estimatedStopPnlMicros) < 0n &&
    BigInt(plan.estimatedTargetPnlMicros) > 0n
      ? []
      : [
          {
            path: [],
            issue: 'intraday alpha short plan must fund whole shares with positive target pnl and loss bound',
          },
        ],
  ),
)
export type IntradayAlphaShortFundedExitPlan = typeof IntradayAlphaShortFundedExitPlanSchema.Type

export type IntradayAlphaFundedExitPlan = IntradayAlphaLongFundedExitPlan | IntradayAlphaShortFundedExitPlan

// Both distances are relative to the same fill anchor; round only at the broker tick.
const fillAnchoredPrices = (
  symbol: string,
  short: boolean,
  weightedPriceAtoms: bigint,
  quantityAtoms: bigint,
  terms: FillAnchoredTerms,
) => {
  const denominator = quantityAtoms * 1000n * 10_000n
  const direction = short ? 1 : -1
  const price = (bps: number, rounding: 'DOWN' | 'UP') => {
    const numerator = weightedPriceAtoms * BigInt(10_000 + bps)
    return quantizeInstrumentPriceMicros(
      symbol,
      (numerator + (rounding === 'UP' ? denominator - 1n : 0n)) / denominator,
      rounding,
    ).toString()
  }
  return {
    stopPriceMicros: price(direction * terms.stopBps, short ? 'UP' : 'DOWN'),
    stopLimitPriceMicros: price(direction * (terms.stopBps + terms.collarBps), short ? 'DOWN' : 'UP'),
    profitLimitPriceMicros: price(-direction * terms.profitBps, short ? 'DOWN' : 'UP'),
  }
}

export const actualAlphaProtectionPrices = (
  plan: IntradayAlphaFundedExitPlan,
  fills: readonly Pick<Fill, 'symbol' | 'side' | 'priceAtoms' | 'quantityAtoms'>[],
) => {
  const { fillAnchored, symbol } = plan.levels
  if (fillAnchored === undefined) return Result.succeed(plan.levels)
  const short = 'positionSide' in plan.levels
  const entryFills = fills.filter(
    (fill) => fill.symbol === symbol && fill.side === (short ? OrderSide.Sell : OrderSide.Buy),
  )
  const quantity = entryFills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms), 0n)
  const weighted = entryFills.reduce((sum, fill) => sum + BigInt(fill.quantityAtoms) * BigInt(fill.priceAtoms), 0n)
  if (quantity <= 0n || quantity > BigInt(plan.maximumQuantityAtoms) || weighted <= 0n)
    return Result.fail(new JevContractError({ message: 'Alpha protection requires the exact settled entry fills' }))
  return Result.succeed(fillAnchoredPrices(symbol, short, weighted, quantity, fillAnchored))
}

export type IntradayAlphaFundingObservation = Pick<
  Result.Result.Success<ReturnType<typeof reproduceJevCandidateObservation>>,
  'snapshot' | 'portfolio' | 'observedAt' | 'contentHash'
> & { readonly trailingBaseline?: IntradayAlphaTrailingBaseline }

const stopLimitPrice = (
  policy: IntradayAlphaPolicyMaterial | IntradayAlphaPolicyV21,
  observation: IntradayAlphaFundingObservation,
  leg: SelectedAlphaLeg,
  stop: bigint,
): bigint | null => {
  if (policy.schemaVersion === 'bayn.intraday-alpha-policy.v2_1') {
    const baseline = observation.trailingBaseline
    const volatility = baseline?.symbols[leg.symbol]
    if (
      baseline === undefined ||
      baseline.sessionDate !== observation.snapshot.manifest.sessionDate ||
      baseline.latestPriorSessionDate >= baseline.sessionDate ||
      baseline.lookbackSessions !== policy.trailingBaseline.lookbackSessions ||
      volatility === undefined ||
      volatility.priorSessions < policy.trailingBaseline.minimumSessions
    )
      return null
    return intradayAlphaV21StopLimitPriceMicros({
      collar: policy.stopLimitCollar,
      symbol: leg.symbol,
      direction: leg.direction,
      stopPriceMicros: stop,
      atr14Ratio: volatility.atr14Ratio,
    })
  }
  const slippage = BigInt(policy.entryLimitSlippageBps)
  return leg.direction === 'LONG'
    ? quantizeInstrumentPriceMicros(leg.symbol, (stop * (10_000n - slippage) + 9_999n) / 10_000n, 'UP')
    : quantizeInstrumentPriceMicros(leg.symbol, (stop * (10_000n + slippage)) / 10_000n, 'DOWN')
}

export const makeIntradayAlphaFundedExitPlan = (input: {
  readonly policy: IntradayAlphaPolicyMaterial | IntradayAlphaPolicyV21
  readonly observation: IntradayAlphaFundingObservation
  readonly leg: SelectedAlphaLeg
}): Result.Result<
  { readonly plan: IntradayAlphaFundedExitPlan; readonly signedWeight: number } | null,
  JevContractError
> =>
  Result.gen(function* () {
    const { policy, observation, leg } = input
    const protocol = policy.sharedProtocol
    const symbol = leg.symbol
    if (instrumentMarket(symbol) !== MarketKind.Equity) return null
    const quote = observation.snapshot.latestQuotes[symbol]
    if (quote === undefined)
      return yield* Result.fail(
        new JevContractError({ message: `Intraday alpha funding requires live quote liveness for ${symbol}` }),
      )
    const expectedLatestBarMs = Date.parse(observation.snapshot.manifest.rangeEndAt) - 60_000
    const latestBar = observation.snapshot.bars.find(
      (bar) => bar.symbol === symbol && Date.parse(bar.eventAt) === expectedLatestBarMs,
    )
    if (latestBar === undefined || !Number.isFinite(latestBar.close) || latestBar.close <= 0) {
      if (isPureEtfPolicy(policy))
        return yield* Result.fail(
          new JevContractError({ message: `Alpha execution pricing requires a completed bar for ${symbol}` }),
        )
      return null
    }
    let fillAnchored: FillAnchoredTerms | undefined
    const useFillAnchoredNoise =
      isPureEtfPolicy(policy) || (isIntradayAlphaV4Policy(policy) && leg.phase === IntradayAlphaPhase.NoiseAreaTrend)
    if (useFillAnchoredNoise) {
      const baseline = observation.trailingBaseline?.symbols[symbol]
      const open = observation.snapshot.bars.find(
        (bar) =>
          bar.symbol === symbol &&
          compareIntradayInstants(bar.eventAt, observation.snapshot.manifest.rangeStartAt) === 0,
      )
      if (baseline?.avgSwingByCheckpoint === undefined || open === undefined || leg.atr14Ratio === undefined)
        return yield* Result.fail(
          new JevContractError({ message: `Alpha protection requires causal ATR and bands for ${symbol}` }),
        )
      fillAnchored = {
        stopBps: leg.protectiveStopBps,
        collarBps: Math.min(
          policy.noiseArea.maximumStopLimitBps,
          Math.max(
            policy.noiseArea.minimumStopLimitBps,
            Math.round(policy.noiseArea.stopLimitAtrMultiple * leg.atr14Ratio * 10_000),
          ),
        ),
        profitBps: policy.noiseArea.profitTargetBps,
        bandMultiplier: policy.noiseArea.bandMultiplier,
        sessionOpen: open.open,
        previousClose: baseline.prevClose,
        checkpointSwings: baseline.avgSwingByCheckpoint,
      }
    }
    const capitalMicros = BigInt(observation.portfolio.brokerState.account.equityMicros)
    if (capitalMicros <= 0n) return null
    const limitSlippageBps = BigInt(policy.entryLimitSlippageBps)
    const policyHash = yield* canonicalHashV1Result(policy)
    const quoteHash = yield* canonicalHashV1Result(quote)
    const source = {
      observationHash: observation.contentHash,
      policyHash,
      quoteHash,
      phase: leg.phase,
      setup: leg.setup,
    }

    if (leg.direction === 'LONG') {
      const barCloseUp = quantizeInstrumentPriceMicros(
        symbol,
        yield* priceNumberToMicros(latestBar.close, 'alpha bar close', 'UP'),
        'UP',
      )
      if (barCloseUp <= 0n) return null
      const maximumEntryPrice = (yield* deriveExecutionIntentPricing({
        symbol,
        side: OrderSide.Buy,
        orderType: OrderType.Limit,
        timeInForce: cashSpotLimitTimeInForce(MarketKind.Equity),
        quantityAtoms: quantityScale,
        referencePriceMicros: barCloseUp,
        limitSlippageBps,
      })).expectedExecutionPriceMicros
      const shares =
        (yield* desiredQuantityAtoms(capitalMicros, leg.targetWeight, maximumEntryPrice, {
          precision: { ...protocol.executionModel.precision, quantityIncrementAtoms: quantityScale.toString() },
        })) / quantityScale
      if (shares <= 0n) return null
      const quantityAtoms = shares * quantityScale
      const modeled =
        fillAnchored === undefined
          ? undefined
          : fillAnchoredPrices(symbol, false, maximumEntryPrice * 1000n, 1n, fillAnchored)
      const stop =
        modeled === undefined
          ? quantizeInstrumentPriceMicros(
              symbol,
              (maximumEntryPrice * BigInt(10_000 - leg.protectiveStopBps)) / 10_000n,
              'DOWN',
            )
          : BigInt(modeled.stopPriceMicros)
      const stopLimit =
        modeled === undefined ? stopLimitPrice(policy, observation, leg, stop) : BigInt(modeled.stopLimitPriceMicros)
      const target =
        modeled === undefined
          ? quantizeInstrumentPriceMicros(
              symbol,
              (maximumEntryPrice * BigInt(10_000 + leg.profitTargetBps) + 9_999n) / 10_000n,
              'UP',
            )
          : BigInt(modeled.profitLimitPriceMicros)
      if (
        stopLimit === null ||
        stopLimit <= 0n ||
        stopLimit > stop ||
        stop >= barCloseUp ||
        target <= maximumEntryPrice
      )
        return null
      const buyNotional = (maximumEntryPrice * quantityAtoms + quantityScale - 1n) / quantityScale
      const buyFees = yield* calculateSessionFees(
        [{ symbol, side: 'buy', quantityAtoms, notionalMicros: buyNotional }],
        protocol.executionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        observation.observedAt,
      )
      const acquisitionCost = buyNotional + buyFees.cashMicros
      const stopValue = yield* jevExitLimitValue({
        protocol,
        feeAt: observation.observedAt,
        symbol,
        quantityAtoms,
        limitPriceMicros: stopLimit,
      })
      const targetValue = yield* jevExitLimitValue({
        protocol,
        feeAt: observation.observedAt,
        symbol,
        quantityAtoms,
        limitPriceMicros: target,
      })
      if (
        stopValue.conservativeNetMicros <= 0n ||
        stopValue.conservativeNetMicros >= acquisitionCost ||
        targetValue.conservativeNetMicros <= acquisitionCost
      )
        return null
      const levelsMaterial = {
        schemaVersion: 'bayn.intraday-alpha-long-exit-levels.v1' as const,
        rule: 'TWO_PHASE_INTRADAY_ALPHA_BRACKET' as const,
        source,
        ...(fillAnchored === undefined ? {} : { fillAnchored }),
        symbol,
        sourceStartAt: observation.snapshot.manifest.rangeStartAt,
        sourceEndAt: observation.snapshot.manifest.rangeEndAt,
        maximumHoldingMinutes: leg.maximumHoldingMinutes,
        maximumEntryPriceMicros: maximumEntryPrice.toString(),
        stopPriceMicros: stop.toString(),
        stopLimitPriceMicros: stopLimit.toString(),
        profitLimitPriceMicros: target.toString(),
      }
      const plan = yield* Schema.decodeUnknownResult(
        IntradayAlphaLongFundedExitPlanSchema,
        strictParseOptions,
      )({
        schemaVersion: 'bayn.intraday-alpha-long-funded-exit-plan.v1',
        levels: { ...levelsMaterial, planId: yield* canonicalHashV1Result(levelsMaterial) },
        maximumQuantityAtoms: quantityAtoms.toString(),
        acquisitionCostMicros: acquisitionCost.toString(),
        estimatedStopNetMicros: stopValue.conservativeNetMicros.toString(),
        estimatedTargetNetMicros: targetValue.conservativeNetMicros.toString(),
      })
      return { plan, signedWeight: leg.targetWeight }
    }

    // SHORT leg funding anchored to completed 1m bar close
    const barCloseDown = quantizeInstrumentPriceMicros(
      symbol,
      yield* priceNumberToMicros(latestBar.close, 'alpha bar close', 'DOWN'),
      'DOWN',
    )
    if (barCloseDown <= 0n) return null
    const minimumEntryPrice = (yield* deriveExecutionIntentPricing({
      symbol,
      side: OrderSide.Sell,
      orderType: OrderType.Limit,
      timeInForce: cashSpotLimitTimeInForce(MarketKind.Equity),
      quantityAtoms: quantityScale,
      referencePriceMicros: barCloseDown,
      limitSlippageBps,
    })).expectedExecutionPriceMicros
    if (minimumEntryPrice <= 0n) return null
    const sharesByWeight =
      (yield* desiredQuantityAtoms(capitalMicros, leg.targetWeight, minimumEntryPrice, {
        precision: { ...protocol.executionModel.precision, quantityIncrementAtoms: quantityScale.toString() },
      })) / quantityScale
    const sharesByCollateral = (capitalMicros * 2n) / (minimumEntryPrice * 3n)
    const shares = sharesByWeight < sharesByCollateral ? sharesByWeight : sharesByCollateral
    if (shares <= 0n) return null
    const quantityAtoms = shares * quantityScale
    const notional = shares * minimumEntryPrice
    const sellFees = yield* calculateSessionFees(
      [{ symbol, side: 'sell', quantityAtoms, notionalMicros: notional }],
      protocol.executionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      observation.observedAt,
    )
    const saleNetProceeds = notional - sellFees.cashMicros
    if (saleNetProceeds <= 0n) return null
    const modeled =
      fillAnchored === undefined
        ? undefined
        : fillAnchoredPrices(symbol, true, minimumEntryPrice * 1000n, 1n, fillAnchored)
    const stop =
      modeled === undefined
        ? quantizeInstrumentPriceMicros(
            symbol,
            (minimumEntryPrice * BigInt(10_000 + leg.protectiveStopBps) + 9_999n) / 10_000n,
            'UP',
          )
        : BigInt(modeled.stopPriceMicros)
    const stopLimit =
      modeled === undefined ? stopLimitPrice(policy, observation, leg, stop) : BigInt(modeled.stopLimitPriceMicros)
    const target =
      modeled === undefined
        ? quantizeInstrumentPriceMicros(
            symbol,
            (minimumEntryPrice * BigInt(10_000 - leg.profitTargetBps)) / 10_000n,
            'DOWN',
          )
        : BigInt(modeled.profitLimitPriceMicros)
    if (target <= 0n || target >= minimumEntryPrice || stop <= barCloseDown || stopLimit === null || stopLimit < stop)
      return null
    const stopCover = yield* shortCoverCostMicros({
      protocol,
      symbol,
      feeAt: observation.observedAt,
      quantityAtoms,
      priceMicros: stopLimit,
    })
    const targetCover = yield* shortCoverCostMicros({
      protocol,
      symbol,
      feeAt: observation.observedAt,
      quantityAtoms,
      priceMicros: target,
    })
    const estimatedStopPnl = saleNetProceeds - stopCover
    const estimatedTargetPnl = saleNetProceeds - targetCover
    if (estimatedStopPnl >= 0n || estimatedTargetPnl <= 0n) return null
    const levelsMaterial = {
      schemaVersion: 'bayn.intraday-alpha-short-exit-levels.v1' as const,
      positionSide: 'SHORT' as const,
      rule: 'TWO_PHASE_INTRADAY_ALPHA_BRACKET' as const,
      source,
      ...(fillAnchored === undefined ? {} : { fillAnchored }),
      symbol,
      sourceStartAt: observation.snapshot.manifest.rangeStartAt,
      sourceEndAt: observation.snapshot.manifest.rangeEndAt,
      maximumHoldingMinutes: leg.maximumHoldingMinutes,
      minimumEntryPriceMicros: minimumEntryPrice.toString(),
      stopPriceMicros: stop.toString(),
      stopLimitPriceMicros: stopLimit.toString(),
      profitLimitPriceMicros: target.toString(),
    }
    const plan = yield* Schema.decodeUnknownResult(
      IntradayAlphaShortFundedExitPlanSchema,
      strictParseOptions,
    )({
      schemaVersion: 'bayn.intraday-alpha-short-funded-exit-plan.v1',
      levels: { ...levelsMaterial, planId: yield* canonicalHashV1Result(levelsMaterial) },
      maximumQuantityAtoms: quantityAtoms.toString(),
      saleNetProceedsMicros: saleNetProceeds.toString(),
      collateralMicros: ((notional * 3n + 1n) / 2n).toString(),
      estimatedStopPnlMicros: estimatedStopPnl.toString(),
      estimatedTargetPnlMicros: estimatedTargetPnl.toString(),
    })
    return { plan, signedWeight: -leg.targetWeight }
  }).pipe(
    Result.mapError(
      (cause) => new JevContractError({ message: 'Intraday alpha entry funding could not be established', cause }),
    ),
  )
