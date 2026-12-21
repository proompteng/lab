import {
  isJevProtocolV48,
  isJevProtocolV52OrNewer,
  isJevProtocolV55OrNewer,
  isJevProtocolV56OrNewer,
  isJevProtocolV57,
  isJevProtocolV58,
  usesTimedAlphaFilter,
  usesRetainedObstructionNoul,
  usesXenonJevSystemOneFilter,
} from './protocol-features'
import {
  applyV59BasketHedgePolicy,
  evaluateV59XenonJevFilter,
  type V59XenonFilterDecision,
  type V59XenonJevRequest,
  type XenonOrderTag,
} from './v59-xenon-jev-questions'
import { replayV48ShadowDecision, type V48ReplayInput } from '../intraday-replay/v48'
import { prepareV48Cut } from './v48-cut'
import type { V48Result } from './v48-decision'
import { V48DeterministicCoreProtocolSchema, type V48DeterministicCoreProtocol } from './v48-deterministic-core-policy'
import { JevBatchPlanVersion } from './batch'
import { JevPositionExitPolicySchema, jevPositionExitPolicy } from './exit-policy'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { Result, Schema } from 'effect'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import { canonicalHashV1Result } from '../hash'
import { OrderSide, OrderStatus, OrderType } from '../execution/contracts'
import { deriveAdaptiveStopLimitCollar, type AdaptiveStopCollarPolicy } from '../execution/exit-pricing'
import { instrumentMarket, MarketKind } from '../instruments'
import { IsoDateSchema, Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
import { MAX_LEVERAGED_TARGET_WEIGHT, priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import type { StrategyDefinition } from '../strategy/core'
import {
  JevBatchPlanSchema,
  JevBatchResultSchema,
  isVerifiedJevBatchPlan,
  isVerifiedJevBatchResult,
  usablePreparedJevBatchInferences,
} from './batch'
import { JevContractError } from './contract'
import { evaluateSupportedEntryProposals } from './entry-questions'
import { isVerifiedRestoredJevObservation } from './observation'
import { JevObservationSchema } from './observation-contract'
import { JevPurpose, type JevPortfolio } from './portfolio'
import { hasPostStopCooldownProtocol, type JevProtocol, type JevProtocolMaterial } from './protocol'
import { isSideInPostStopCooldown, postStopCooldownWindowForProtocol } from './session-stop-cooldown'
import {
  isPreparedJevBatch,
  jevEntryQuoteExclusion,
  jevTradeAnchoredQuoteExclusion,
  reproduceJevTradingSignalBatchEvidence,
  signalPriceMicros,
  type PreparedJevBatch,
} from './trading-signals'
import { JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import type { EquityShortEligibility } from '../execution/equity-short'
import type { XenonHistory } from './xenon-history'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrders } from './xenon-signals'
import { fundXenonEntry, type FundedXenonEntry } from './xenon-orders'
import { isTradeAnchoredEntryPolicyV2 } from './trade-anchored-entry'
import { JevFundedExitPlanSchema, type JevFundedExitPlan } from './strategy-exit-plan'
import { jevExitLimitValue } from './liquidation-economics'
import { nativeEntryProposalExitPlan, isShortEntryProposal, type NativeEntryProposal } from './native-entry-proposal'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { cryptoMaximumTakerFeeBps } from '../broker/crypto-fees'
import { quantityScale } from '../quantity'
import { calculateSessionFees } from '../strategy/execution-model/fees'
import { shortCoverCostMicros } from './short-entry'
import { ShortFundedExitPlanSchema, type ShortFundedExitPlan } from './short-exit-plan'
import { scaleRiskBudgetMicrosByCalibrationMultiplier } from './probability-calibration'
import type { FlowExhaustionBar } from './flow-exhaustion-gate'
import { resolveFlowExhaustionBenchmarkSymbol } from './flow-exhaustion-gate'
import { computeSnapshotBreadth, evaluateV55EntryGates, snapshotBarsToFlowBars } from './v55-gates'
import {
  HftOfiGateDecisionSchema,
  type HftOfiGateDecision,
  type HftOfiQuoteBucket,
  type HftOfiTradeBucket,
} from './hft-ofi-gate'
import {
  ShortLiquidityGateDecisionSchema,
  evaluateShortLiquidityGateV2,
  isMegaCapShortLiquidityTierSymbol,
  maxShortSharesForMegaCapLiquidity,
  type ShortLiquidityGateDecision,
} from './short-liquidity-gate'
import { compareIntradayInstants } from '../market-data/intraday/time'
import { quantityFromNumber } from '../quantity'
import {
  adaptiveStopCollarPolicyForProtocol,
  equityMacroContext,
  flowExhaustionGatePolicyForProtocol,
  intradayRegimePolicyForProtocol,
  jevEquityEntryCutoffMs,
  portfolioRiskPolicyForProtocol,
  shortLiquidityGatePolicyForProtocol,
  targetExtensionMultiplierBpsForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
} from './v47-equity-policy'

export const JevDecisionEvidenceSchema = Schema.Struct({
  observation: JevObservationSchema,
  batchPlan: JevBatchPlanSchema,
  batchResult: JevBatchResultSchema,
  decidedAt: UtcInstantSchema,
})
export type JevDecisionEvidence = typeof JevDecisionEvidenceSchema.Type

const unavailable = (message: string) => Result.fail(new JevContractError({ message }))

type SupportedEntryCandidate = {
  readonly symbol: string
  readonly proposalId: string
  readonly structuralSupport: number
  readonly compositeRank?: bigint
  readonly modeledGainMicros?: bigint
  readonly modeledLossMicros: bigint
  readonly calibrationMultiplierBps?: number
}

const EV_PROBABILITY_SCALE = 10_000n
const MAX_COMPOSITE_RR_CAP_MULTIPLE = 2n

const compareSupportedEntryCandidates = (
  left: SupportedEntryCandidate,
  right: SupportedEntryCandidate,
  rankByModeledExpectedValue = false,
  rankCompositeByRewardRisk = false,
) => {
  if (left.compositeRank !== undefined && right.compositeRank !== undefined) {
    if (rankCompositeByRewardRisk) {
      const leftGain = left.modeledGainMicros
      const rightGain = right.modeledGainMicros
      const leftScorable = leftGain !== undefined && leftGain > 0n && left.modeledLossMicros > 0n
      const rightScorable = rightGain !== undefined && rightGain > 0n && right.modeledLossMicros > 0n
      if (leftScorable !== rightScorable) return leftScorable ? -1 : 1
      if (leftScorable && rightScorable) {
        const leftMaxGain = left.modeledLossMicros * MAX_COMPOSITE_RR_CAP_MULTIPLE
        const rightMaxGain = right.modeledLossMicros * MAX_COMPOSITE_RR_CAP_MULTIPLE
        const leftCappedGain = leftGain > leftMaxGain ? leftMaxGain : leftGain
        const rightCappedGain = rightGain > rightMaxGain ? rightMaxGain : rightGain
        const leftMult = BigInt(left.calibrationMultiplierBps ?? 10_000)
        const rightMult = BigInt(right.calibrationMultiplierBps ?? 10_000)
        const leftScore = leftMult * left.compositeRank * leftCappedGain * right.modeledLossMicros
        const rightScore = rightMult * right.compositeRank * rightCappedGain * left.modeledLossMicros
        if (leftScore !== rightScore) return leftScore > rightScore ? -1 : 1
      }
    }
    if (left.compositeRank !== right.compositeRank) return left.compositeRank > right.compositeRank ? -1 : 1
  } else if (
    rankByModeledExpectedValue &&
    left.modeledGainMicros !== undefined &&
    right.modeledGainMicros !== undefined &&
    left.modeledLossMicros > 0n &&
    right.modeledLossMicros > 0n
  ) {
    const leftProb = BigInt(Math.round(left.structuralSupport * Number(EV_PROBABILITY_SCALE)))
    const rightProb = BigInt(Math.round(right.structuralSupport * Number(EV_PROBABILITY_SCALE)))
    const leftEvNum = leftProb * left.modeledGainMicros - (EV_PROBABILITY_SCALE - leftProb) * left.modeledLossMicros
    const rightEvNum =
      rightProb * right.modeledGainMicros - (EV_PROBABILITY_SCALE - rightProb) * right.modeledLossMicros
    const crossDiff = rightEvNum * left.modeledLossMicros - leftEvNum * right.modeledLossMicros
    if (crossDiff > 0n) return 1
    if (crossDiff < 0n) return -1
  }
  const supportOrder = right.structuralSupport - left.structuralSupport
  if (supportOrder !== 0) return supportOrder
  if (left.modeledLossMicros < right.modeledLossMicros) return -1
  if (left.modeledLossMicros > right.modeledLossMicros) return 1
  const symbolOrder = left.symbol.localeCompare(right.symbol)
  return symbolOrder !== 0 ? symbolOrder : left.proposalId.localeCompare(right.proposalId)
}

export const selectJevEntryCandidatesFromSupported = <Candidate extends SupportedEntryCandidate>(
  candidates: readonly Candidate[],
  maximumPositions: number,
  rankByModeledExpectedValue = false,
  rankCompositeByRewardRisk = false,
) => {
  const selected: Candidate[] = []
  for (const candidate of candidates.toSorted((left, right) =>
    compareSupportedEntryCandidates(left, right, rankByModeledExpectedValue, rankCompositeByRewardRisk),
  )) {
    if (selected.some((entry) => entry.symbol === candidate.symbol)) continue
    selected.push(candidate)
    if (selected.length === maximumPositions) break
  }
  return selected
}

const decisionPreparations = new WeakMap<object, { evidence: JevDecisionEvidence; batch: PreparedJevBatch }>()
const restoredDecisionEvidences = new WeakSet<object>()

export const prepareJevDecisionEvidence = (
  batch: PreparedJevBatch,
  result: JevDecisionEvidence['batchResult'],
  decidedAt: string,
) =>
  Result.gen(function* () {
    if (!isPreparedJevBatch(batch)) return yield* unavailable('Jev decision requires its owned batch preparation')
    const clock = yield* Schema.decodeUnknownResult(UtcInstantSchema, strictParseOptions)(decidedAt)
    const detachedResult = isVerifiedJevBatchResult(batch.plan, result)
      ? result
      : yield* Schema.decodeUnknownResult(
          JevBatchResultSchema,
          strictParseOptions,
        )(result).pipe(
          Result.flatMap((batchResult) =>
            Result.try({
              try: () => structuredClone(batchResult),
              catch: (cause) =>
                new JevContractError({ message: 'Jev decision could not retain its exact result', cause }),
            }),
          ),
        )
    const { snapshot: _snapshot, contentHash: _contentHash, ...observation } = batch.source.verified
    const evidence: JevDecisionEvidence = freezeEvidence({
      observation,
      batchPlan: batch.plan,
      batchResult: detachedResult,
      decidedAt: clock,
    })
    if (isFrozenEvidence(evidence)) decisionPreparations.set(evidence, { evidence, batch })
    return evidence
  })

export const prepareRestoredJevDecisionEvidence = (input: {
  readonly observation: unknown
  readonly batchPlan: unknown
  readonly batchResult: unknown
  readonly decidedAt: unknown
}) =>
  Result.gen(function* () {
    if (
      isVerifiedRestoredJevObservation(input.observation) &&
      isVerifiedJevBatchPlan(input.batchPlan) &&
      isVerifiedJevBatchResult(input.batchPlan, input.batchResult)
    ) {
      const decidedAt = yield* Schema.decodeUnknownResult(UtcInstantSchema, strictParseOptions)(input.decidedAt)
      const evidence: JevDecisionEvidence = freezeEvidence({
        observation: input.observation,
        batchPlan: input.batchPlan,
        batchResult: input.batchResult,
        decidedAt,
      })
      if (isFrozenEvidence(evidence)) restoredDecisionEvidences.add(evidence)
      return evidence
    }
    return yield* Schema.decodeUnknownResult(JevDecisionEvidenceSchema, strictParseOptions)(input)
  })

export const reproduceDecisionEvidence = (input: unknown, expectedVersion: JevBatchPlanVersion) =>
  Result.gen(function* () {
    const prepared = typeof input === 'object' && input !== null ? decisionPreparations.get(input) : undefined
    const restored =
      prepared === undefined && typeof input === 'object' && input !== null && restoredDecisionEvidences.has(input)
        ? (input as JevDecisionEvidence)
        : undefined
    const evidence =
      prepared?.evidence ??
      restored ??
      (yield* Schema.decodeUnknownResult(JevDecisionEvidenceSchema, strictParseOptions)(input))
    const { observation, preparedPlan } =
      prepared === undefined
        ? yield* reproduceJevTradingSignalBatchEvidence(evidence.observation, evidence.batchPlan)
        : { observation: prepared.batch.source.verified, preparedPlan: prepared.batch.preparedPlan }
    if (observation.schemaVersion !== 'bayn.jev-observation.v1')
      return yield* unavailable('Native Jev decisions require native observations')
    const inferences = yield* usablePreparedJevBatchInferences(
      preparedPlan,
      evidence.batchResult,
      Date.parse(evidence.decidedAt),
      expectedVersion,
    )
    const hours = observation.snapshot.manifest.calendar
    const session = isContinuousMarket(hours)
      ? undefined
      : hours.sessions.find((value) => value.date === observation.snapshot.manifest.sessionDate)
    const regularSession = isContinuousMarket(hours)
      ? undefined
      : regularEquitySessions(hours).find((value) => value.date === observation.snapshot.manifest.sessionDate)
    if (
      !isContinuousMarket(hours) &&
      (session === undefined ||
        regularSession === undefined ||
        Date.parse(evidence.decidedAt) >=
          (observation.portfolio.purpose === JevPurpose.Entry
            ? Math.min(
                Date.parse(session.closeAt) - observation.protocol.entryCutoffMinutesBeforeClose * 60_000,
                jevEquityEntryCutoffMs(observation.protocol, regularSession),
              )
            : Date.parse(session.closeAt) - observation.protocol.entryCutoffMinutesBeforeClose * 60_000))
    )
      return yield* unavailable('Jev decision is beyond its market decision cutoff')
    const calendar = { executionCalendarHash: yield* canonicalHashV1Result(hours) }
    return { evidence, observation, inferences, calendar }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev decision evidence does not reproduce', cause })),
  )

interface AdaptiveCollarContext {
  readonly policy: AdaptiveStopCollarPolicy
  readonly priorBarRangeBps: number
  readonly displayedSpreadBps: number
}

const adaptiveCollarContextForSymbol = (
  snapshot: Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['observation']['snapshot'],
  symbol: string,
  policy: AdaptiveStopCollarPolicy,
): AdaptiveCollarContext => {
  const expectedBarMs = Date.parse(snapshot.manifest.rangeEndAt) - 60_000
  const rangeEndMs = Date.parse(snapshot.manifest.rangeEndAt)
  let priorBar = snapshot.bars.find((bar) => bar.symbol === symbol && Date.parse(bar.eventAt) === expectedBarMs)
  if (priorBar === undefined) {
    for (const bar of snapshot.bars) {
      if (bar.symbol !== symbol) continue
      const barMs = Date.parse(bar.eventAt)
      if (barMs >= rangeEndMs) continue
      if (priorBar === undefined || barMs > Date.parse(priorBar.eventAt)) priorBar = bar
    }
  }
  let priorBarRangeBps = 0
  if (priorBar !== undefined) {
    const high = priceNumberToMicros(priorBar.high, `bar high for ${symbol}`, 'UP')
    const low = priceNumberToMicros(priorBar.low, `bar low for ${symbol}`, 'DOWN')
    const close = priceNumberToMicros(priorBar.close, `bar close for ${symbol}`, 'NEAREST')
    if (Result.isSuccess(high) && Result.isSuccess(low) && Result.isSuccess(close)) {
      if (high.success > low.success && close.success > 0n) {
        const raw = ((high.success - low.success) * 10_000n) / close.success
        priorBarRangeBps = raw > 10_000n ? 10_000 : Number(raw)
      }
    }
  }
  let displayedSpreadBps = 0
  const quote = snapshot.latestQuotes[symbol]
  if (quote !== undefined) {
    const bid = priceNumberToMicros(quote.bidPrice, `bid for ${symbol}`, 'DOWN')
    const ask = priceNumberToMicros(quote.askPrice, `ask for ${symbol}`, 'UP')
    if (Result.isSuccess(bid) && Result.isSuccess(ask) && ask.success > bid.success && bid.success + ask.success > 0n) {
      const raw = ((ask.success - bid.success) * 20_000n) / (bid.success + ask.success)
      displayedSpreadBps = raw > 10_000n ? 10_000 : Number(raw)
    }
  }
  return { policy, priorBarRangeBps, displayedSpreadBps }
}

const exitPlanForProtocol = (
  protocol: JevProtocolMaterial,
  proposal: NativeEntryProposal,
  calibratedQuantityAtoms?: bigint,
  adaptiveCollar?: AdaptiveCollarContext,
): Result.Result<JevFundedExitPlan | ShortFundedExitPlan, JevContractError> =>
  Result.gen(function* () {
    const basePlan = nativeEntryProposalExitPlan(proposal)
    const multiplierBps = BigInt(targetExtensionMultiplierBpsForProtocol(protocol))
    if (multiplierBps === 10_000n && calibratedQuantityAtoms === undefined && adaptiveCollar === undefined)
      return basePlan
    if (isShortEntryProposal(proposal)) {
      const shortPlan = basePlan as ShortFundedExitPlan
      const entryRef = BigInt(proposal.minimumEntryPriceMicros)
      const origTarget = BigInt(proposal.profitLimitPriceMicros)
      const rawExtended = entryRef - ((entryRef - origTarget) * multiplierBps) / 10_000n
      const quantized = rawExtended > 0n ? quantizeInstrumentPriceMicros(proposal.symbol, rawExtended, 'UP') : 0n
      const extendedTarget = quantized > 0n && quantized < origTarget ? quantized : origTarget
      const quantityAtoms = calibratedQuantityAtoms ?? BigInt(proposal.funding.maximumQuantityAtoms)
      const adaptiveDecision =
        adaptiveCollar === undefined
          ? undefined
          : yield* deriveAdaptiveStopLimitCollar(
              {
                symbol: proposal.symbol,
                positionSide: 'SHORT',
                stopPriceMicros: proposal.stopPriceMicros,
                priorBarRangeBps: adaptiveCollar.priorBarRangeBps,
                displayedSpreadBps: adaptiveCollar.displayedSpreadBps,
              },
              adaptiveCollar.policy,
            ).pipe(
              Result.mapError(
                (cause) => new JevContractError({ message: 'Adaptive short stop collar derivation failed', cause }),
              ),
            )
      const effectiveStopLimitMicros =
        adaptiveDecision === undefined ? BigInt(proposal.stopLimitPriceMicros) : adaptiveDecision.stopLimitPriceMicros
      const stopLimitChanged = effectiveStopLimitMicros !== BigInt(proposal.stopLimitPriceMicros)
      let saleNetProceedsMicros = BigInt(proposal.funding.saleNetProceedsMicros)
      let collateralMicros = BigInt(proposal.funding.collateralMicros)
      let estimatedStopPnlMicros = BigInt(shortPlan.estimatedStopPnlMicros)
      if (calibratedQuantityAtoms !== undefined) {
        const notional = (quantityAtoms * entryRef + quantityScale - 1n) / quantityScale
        const sellFees = yield* calculateSessionFees(
          [{ symbol: proposal.symbol, side: 'sell', quantityAtoms, notionalMicros: notional }],
          protocol.executionModel,
          1_000_000n,
          cryptoMaximumTakerFeeBps,
          proposal.sourceEndAt,
        )
        saleNetProceedsMicros = notional - sellFees.cashMicros
        collateralMicros = (notional * 3n + 1n) / 2n
        const stopCoverCost = yield* shortCoverCostMicros({
          protocol,
          symbol: proposal.symbol,
          feeAt: proposal.sourceEndAt,
          quantityAtoms,
          priceMicros: effectiveStopLimitMicros,
        })
        estimatedStopPnlMicros = saleNetProceedsMicros - stopCoverCost
        if (saleNetProceedsMicros <= 0n || estimatedStopPnlMicros >= 0n) {
          return yield* unavailable('Calibrated short exit plan failed fee-inclusive funding checks')
        }
      } else if (stopLimitChanged) {
        const stopCoverCost = yield* shortCoverCostMicros({
          protocol,
          symbol: proposal.symbol,
          feeAt: proposal.sourceEndAt,
          quantityAtoms,
          priceMicros: effectiveStopLimitMicros,
        })
        estimatedStopPnlMicros = saleNetProceedsMicros - stopCoverCost
        if (estimatedStopPnlMicros >= 0n) {
          return yield* unavailable('Adaptive short stop collar failed fee-inclusive funding check')
        }
      }
      if (extendedTarget === origTarget && calibratedQuantityAtoms === undefined && !stopLimitChanged) return shortPlan
      const coverCost = yield* shortCoverCostMicros({
        protocol,
        symbol: proposal.symbol,
        feeAt: proposal.sourceEndAt,
        quantityAtoms,
        priceMicros: extendedTarget,
      })
      const extendedTargetPnl = saleNetProceedsMicros - coverCost
      if (extendedTargetPnl <= 0n) {
        if (calibratedQuantityAtoms !== undefined || stopLimitChanged) {
          const origCoverCost = yield* shortCoverCostMicros({
            protocol,
            symbol: proposal.symbol,
            feeAt: proposal.sourceEndAt,
            quantityAtoms,
            priceMicros: origTarget,
          })
          const origTargetPnl = saleNetProceedsMicros - origCoverCost
          if (origTargetPnl <= 0n) {
            return yield* unavailable('Calibrated short exit plan failed fee-inclusive target check')
          }
          return {
            ...shortPlan,
            levels: {
              ...shortPlan.levels,
              stopLimitPriceMicros: effectiveStopLimitMicros.toString(),
            },
            maximumQuantityAtoms: quantityAtoms.toString(),
            saleNetProceedsMicros: saleNetProceedsMicros.toString(),
            collateralMicros: collateralMicros.toString(),
            estimatedStopPnlMicros: estimatedStopPnlMicros.toString(),
            estimatedTargetPnlMicros: origTargetPnl.toString(),
          } satisfies ShortFundedExitPlan
        }
        return shortPlan
      }
      return {
        ...shortPlan,
        levels: {
          ...shortPlan.levels,
          stopLimitPriceMicros: effectiveStopLimitMicros.toString(),
          profitLimitPriceMicros: extendedTarget.toString(),
        },
        maximumQuantityAtoms: quantityAtoms.toString(),
        saleNetProceedsMicros: saleNetProceedsMicros.toString(),
        collateralMicros: collateralMicros.toString(),
        estimatedStopPnlMicros: estimatedStopPnlMicros.toString(),
        estimatedTargetPnlMicros: extendedTargetPnl.toString(),
      } satisfies ShortFundedExitPlan
    }
    const longPlan = basePlan as JevFundedExitPlan
    const entryRef = BigInt(proposal.maximumEntryPriceMicros)
    const origTarget = BigInt(proposal.profitLimitPriceMicros)
    const rawExtended = entryRef + ((origTarget - entryRef) * multiplierBps) / 10_000n
    const quantized = quantizeInstrumentPriceMicros(proposal.symbol, rawExtended, 'DOWN')
    const extendedTarget = quantized > origTarget ? quantized : origTarget
    const quantityAtoms = calibratedQuantityAtoms ?? BigInt(proposal.funding.receivedQuantityAtoms)
    const adaptiveDecision =
      adaptiveCollar === undefined
        ? undefined
        : yield* deriveAdaptiveStopLimitCollar(
            {
              symbol: proposal.symbol,
              positionSide: 'LONG',
              stopPriceMicros: proposal.stopPriceMicros,
              priorBarRangeBps: adaptiveCollar.priorBarRangeBps,
              displayedSpreadBps: adaptiveCollar.displayedSpreadBps,
            },
            adaptiveCollar.policy,
          ).pipe(
            Result.mapError(
              (cause) => new JevContractError({ message: 'Adaptive long stop collar derivation failed', cause }),
            ),
          )
    const effectiveStopLimitMicros =
      adaptiveDecision === undefined ? BigInt(proposal.stopLimitPriceMicros) : adaptiveDecision.stopLimitPriceMicros
    const stopLimitChanged = effectiveStopLimitMicros !== BigInt(proposal.stopLimitPriceMicros)
    let acquisitionCostMicros = BigInt(proposal.funding.acquisitionCostMicros)
    let estimatedStopNetMicros = BigInt(longPlan.estimatedStopNetMicros)
    if (calibratedQuantityAtoms !== undefined) {
      const notional = (quantityAtoms * entryRef + quantityScale - 1n) / quantityScale
      const buyFees = yield* calculateSessionFees(
        [{ symbol: proposal.symbol, side: 'buy', quantityAtoms, notionalMicros: notional }],
        protocol.executionModel,
        1_000_000n,
        cryptoMaximumTakerFeeBps,
        proposal.sourceEndAt,
      )
      acquisitionCostMicros = notional + buyFees.cashMicros
      const stopValue = yield* jevExitLimitValue({
        protocol,
        feeAt: proposal.sourceEndAt,
        symbol: proposal.symbol,
        quantityAtoms,
        limitPriceMicros: effectiveStopLimitMicros,
      })
      estimatedStopNetMicros = stopValue.conservativeNetMicros
      if (acquisitionCostMicros <= 0n || estimatedStopNetMicros >= acquisitionCostMicros) {
        return yield* unavailable('Calibrated long exit plan failed fee-inclusive funding checks')
      }
    } else if (stopLimitChanged) {
      const stopValue = yield* jevExitLimitValue({
        protocol,
        feeAt: proposal.sourceEndAt,
        symbol: proposal.symbol,
        quantityAtoms,
        limitPriceMicros: effectiveStopLimitMicros,
      })
      estimatedStopNetMicros = stopValue.conservativeNetMicros
      if (estimatedStopNetMicros <= 0n || estimatedStopNetMicros >= acquisitionCostMicros) {
        return yield* unavailable('Adaptive long stop collar failed fee-inclusive funding check')
      }
    }
    if (extendedTarget === origTarget && calibratedQuantityAtoms === undefined && !stopLimitChanged) return longPlan
    const targetValue = yield* jevExitLimitValue({
      protocol,
      feeAt: proposal.sourceEndAt,
      symbol: proposal.symbol,
      quantityAtoms,
      limitPriceMicros: extendedTarget,
    })
    if (targetValue.conservativeNetMicros <= acquisitionCostMicros) {
      if (calibratedQuantityAtoms !== undefined || stopLimitChanged) {
        const origTargetValue = yield* jevExitLimitValue({
          protocol,
          feeAt: proposal.sourceEndAt,
          symbol: proposal.symbol,
          quantityAtoms,
          limitPriceMicros: origTarget,
        })
        if (origTargetValue.conservativeNetMicros <= acquisitionCostMicros) {
          return yield* unavailable('Calibrated long exit plan failed fee-inclusive target check')
        }
        return {
          ...longPlan,
          levels: {
            ...longPlan.levels,
            stopLimitPriceMicros: effectiveStopLimitMicros.toString(),
          },
          maximumQuantityAtoms: quantityAtoms.toString(),
          acquisitionCostMicros: acquisitionCostMicros.toString(),
          estimatedStopNetMicros: estimatedStopNetMicros.toString(),
          estimatedTargetNetMicros: origTargetValue.conservativeNetMicros.toString(),
        } satisfies JevFundedExitPlan
      }
      return longPlan
    }
    return {
      ...longPlan,
      levels: {
        ...longPlan.levels,
        stopLimitPriceMicros: effectiveStopLimitMicros.toString(),
        profitLimitPriceMicros: extendedTarget.toString(),
      },
      maximumQuantityAtoms: quantityAtoms.toString(),
      acquisitionCostMicros: acquisitionCostMicros.toString(),
      estimatedStopNetMicros: estimatedStopNetMicros.toString(),
      estimatedTargetNetMicros: targetValue.conservativeNetMicros.toString(),
    } satisfies JevFundedExitPlan
  }).pipe(
    Result.mapError((cause) =>
      cause instanceof JevContractError
        ? cause
        : new JevContractError({ message: 'Extended exit target could not be priced', cause }),
    ),
  )

export const selectJevEntryCandidates = (
  observation: Pick<Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['observation'], 'snapshot'> & {
    readonly protocol: JevProtocolMaterial
    readonly portfolio?: JevPortfolio
    readonly equityShortEligibility?: Readonly<Record<string, EquityShortEligibility>>
    readonly xenonHistory?: XenonHistory
    readonly xenonFilledSymbols?: readonly string[]
    readonly hftOfiBuckets?: Readonly<
      Record<
        string,
        {
          readonly quoteBuckets: readonly HftOfiQuoteBucket[]
          readonly tradeBuckets: readonly HftOfiTradeBucket[]
        }
      >
    >
  },
  inferences: Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['inferences'],
  requests: readonly {
    readonly symbol: string
    readonly status: JevCandidatePlanStatus
    readonly reason?: string
  }[],
) =>
  Result.gen(function* () {
    const xenon = isJevProtocolV58(observation.protocol)
    const xenonV59 = usesXenonJevSystemOneFilter(observation.protocol)
    if (xenon && inferences.length !== 0) return yield* unavailable('Xenon must not consume provider inferences')
    const v55Active = !xenon && !xenonV59 && isJevProtocolV55OrNewer(observation.protocol)
    const v56Active = isJevProtocolV56OrNewer(observation.protocol)
    const v57Active = isJevProtocolV57(observation.protocol) || xenonV59
    const shortLiquidityGatePolicy = v57Active ? shortLiquidityGatePolicyForProtocol(observation.protocol) : undefined
    const adaptiveCollarPolicy = v56Active ? adaptiveStopCollarPolicyForProtocol(observation.protocol) : undefined
    const hftOfiDecisionsByHash = new Map<string, HftOfiGateDecision>()
    const shortLiquidityDecisionsByHash = new Map<string, ShortLiquidityGateDecision>()
    const prior1mBarForSymbol = (sym: string) => {
      const rangeEndMs = Date.parse(observation.snapshot.manifest.rangeEndAt)
      const expectedBarMs = rangeEndMs - 60_000
      let priorBar = observation.snapshot.bars.find(
        (bar) => bar.symbol === sym && Date.parse(bar.eventAt) === expectedBarMs,
      )
      if (priorBar === undefined) {
        for (const bar of observation.snapshot.bars) {
          if (bar.symbol !== sym) continue
          const barMs = Date.parse(bar.eventAt)
          if (barMs >= rangeEndMs) continue
          if (priorBar === undefined || barMs > Date.parse(priorBar.eventAt)) priorBar = bar
        }
      }
      return priorBar
    }
    const latestTradeForSymbol = (sym: string) => {
      let latest: (typeof observation.snapshot.trades)[number] | undefined
      for (const trade of observation.snapshot.trades) {
        if (trade.symbol !== sym) continue
        if (latest === undefined || compareIntradayInstants(latest.eventAt, trade.eventAt) <= 0) latest = trade
      }
      return latest
    }
    const v55Macro = v55Active
      ? yield* equityMacroContext(
          yield* Result.all(
            observation.snapshot.bars
              .filter((bar) => bar.symbol === 'SPY')
              .map((bar) =>
                signalPriceMicros(bar.close, 'SPY close').pipe(
                  Result.map((close) => ({
                    symbol: bar.symbol,
                    barStartAt: bar.eventAt,
                    closePriceMicros: close.toString(),
                  })),
                ),
              ),
          ),
          observation.snapshot.manifest.observedAt,
        )
      : undefined
    const v55RegimePolicy = v55Active ? intradayRegimePolicyForProtocol(observation.protocol) : undefined
    const v55FlowPolicy = v55Active ? flowExhaustionGatePolicyForProtocol(observation.protocol) : undefined
    const v55BreadthSnapshot = (() => {
      if (!v55Active || v55RegimePolicy === undefined) return undefined
      const calendar = observation.snapshot.manifest.calendar
      if (isContinuousMarket(calendar)) return undefined
      const regularSession = regularEquitySessions(calendar).find(
        (entry) => entry.date === observation.snapshot.manifest.sessionDate,
      )
      if (regularSession === undefined) return undefined
      const computed = computeSnapshotBreadth({
        bars: observation.snapshot.bars,
        allowedSymbols: observation.protocol.candidateSymbols,
        sessionOpenAt: regularSession.openAt,
        observedAt: observation.snapshot.manifest.rangeEndAt,
        policy: v55RegimePolicy,
      })
      return Result.isSuccess(computed) ? computed.success : undefined
    })()
    const flowBarsCache = new Map<string, readonly FlowExhaustionBar[]>()
    const ensureFlowBars = (sym: string): readonly FlowExhaustionBar[] => {
      const cached = flowBarsCache.get(sym)
      if (cached !== undefined) return cached
      const converted = snapshotBarsToFlowBars(observation.snapshot.bars, sym)
      const bars = Result.isSuccess(converted) ? converted.success : []
      flowBarsCache.set(sym, bars)
      return bars
    }
    const entryPlanRejections: Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'> = {}
    const eligible: (SupportedEntryCandidate & { readonly proposal: NativeEntryProposal })[] = []
    for (const { symbol, inference } of xenonV59 ? [] : inferences) {
      const quote = observation.snapshot.latestQuotes[symbol]
      const candidate = requests.find((entry) => entry.symbol === symbol)
      if (quote === undefined || candidate === undefined)
        return yield* unavailable('Entry inference has no verified quote or sealed source request')
      const disposition = inference.handoff.disposition
      if (disposition.status === 'SOURCE_INFEASIBLE' || disposition.status === 'NO_FUNDED_PROPOSALS') {
        entryPlanRejections[symbol] = 'NO_FUNDED_CANDIDATES'
        continue
      }
      if (
        inference.handoff.schemaVersion === 'bayn.entry-handoff.v6' ||
        inference.handoff.disposition.status !== 'READY' ||
        inference.jev.status !== 'RECEIVED'
      )
        return yield* unavailable('Entry inference has no complete source-bound provider judgments')
      const evaluation = yield* evaluateSupportedEntryProposals({
        proposals: inference.handoff.disposition.evaluation.proposals,
        verifiedRequest: inference.handoff.disposition.jevRequest,
        response: inference.jev.inference.response,
        protocol: observation.protocol,
      })
      if (evaluation.supported.length === 0) {
        entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
        continue
      }
      const quoteExclusion =
        usesTimedAlphaFilter(observation.protocol) && instrumentMarket(symbol) === MarketKind.Equity
          ? yield* jevTradeAnchoredQuoteExclusion({
              snapshot: observation.snapshot,
              symbol,
              policy: tradeAnchoredEntryPolicyForProtocol(observation.protocol),
            })
          : yield* jevEntryQuoteExclusion(quote)
      if (quoteExclusion !== null) continue
      for (const {
        proposal,
        structuralSupport,
        compositeRank,
        modeledGainMicros,
        modeledLossMicros,
      } of evaluation.supported) {
        if (proposal.symbol !== symbol) return yield* unavailable('Supported proposal belongs to another symbol')
        if (
          hasPostStopCooldownProtocol(observation.protocol) &&
          observation.portfolio?.purpose === JevPurpose.Entry &&
          isSideInPostStopCooldown(
            observation.portfolio.sessionStoppedSides,
            symbol,
            isShortEntryProposal(proposal) ? 'SHORT' : 'LONG',
            postStopCooldownWindowForProtocol(observation.protocol, observation.snapshot.manifest.observedAt),
          )
        )
          continue
        let calibrationMultiplierBps: number | undefined
        if (v55Active && v55FlowPolicy !== undefined) {
          ensureFlowBars(symbol)
          ensureFlowBars(resolveFlowExhaustionBenchmarkSymbol(symbol, v55FlowPolicy))
          const verdict = evaluateV55EntryGates({
            snapshot: observation.snapshot,
            protocol: observation.protocol,
            proposal,
            structuralSupport,
            breadthSnapshot: v55BreadthSnapshot,
            flowBarsBySymbol: flowBarsCache,
            ...(observation.hftOfiBuckets === undefined ? {} : { hftOfiBucketsBySymbol: observation.hftOfiBuckets }),
          })
          if (verdict.hftOfiDecision !== undefined) {
            hftOfiDecisionsByHash.set(verdict.hftOfiDecision.decisionHash, verdict.hftOfiDecision)
          }
          if (!verdict.admitted) continue
          calibrationMultiplierBps = verdict.calibrationMultiplierBps
        }
        eligible.push({
          symbol,
          proposalId: proposal.proposalId,
          structuralSupport,
          ...(compositeRank === undefined ? {} : { compositeRank }),
          ...(calibrationMultiplierBps === undefined ? {} : { calibrationMultiplierBps }),
          modeledGainMicros,
          modeledLossMicros,
          proposal,
        })
      }
    }
    const v52Concurrent = isJevProtocolV52OrNewer(observation.protocol)
    const portfolioRiskPolicy = portfolioRiskPolicyForProtocol(observation.protocol)
    const heldPositions =
      v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry
        ? observation.portfolio.brokerState.positions.filter((position) => BigInt(position.quantityAtoms) !== 0n)
        : []
    const heldSymbols = new Set(heldPositions.map((position) => position.symbol))
    const openPositions = heldSymbols.size
    if (v52Concurrent && openPositions >= observation.protocol.maximumPositions) {
      return { entryPlanRejections, selected: [] }
    }
    const WEIGHT_SCALE = 1_000_000_000n
    const equityMicros =
      v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry
        ? BigInt(observation.portfolio.brokerState.account.equityMicros)
        : 0n
    const buyingPowerMicros =
      v52Concurrent && observation.portfolio?.purpose === JevPurpose.Entry
        ? BigInt(observation.portfolio.brokerState.account.buyingPowerMicros)
        : 0n
    let heldGrossMicros = 0n
    let heldNetMicros = 0n
    let heldOpenRiskMicros = 0n
    const heldClusterDirectionCounts = new Map<string, number>()
    if (v52Concurrent && equityMicros > 0n) {
      const openOrders = observation.portfolio?.brokerState.orders ?? []
      for (const position of heldPositions) {
        const mv = BigInt(position.marketValueMicros)
        const absMv = mv < 0n ? -mv : mv
        const qtyAtoms = BigInt(position.quantityAtoms)
        const absQty = qtyAtoms < 0n ? -qtyAtoms : qtyAtoms
        const direction = qtyAtoms < 0n ? 'SHORT' : 'LONG'
        const expectedExitSide = direction === 'SHORT' ? OrderSide.Buy : OrderSide.Sell
        heldGrossMicros += absMv
        heldNetMicros += direction === 'SHORT' ? -absMv : absMv
        const avgEntryMicros = BigInt(position.averageEntryPriceMicros)
        const matchingStops = openOrders
          .filter(
            (order) =>
              order.symbol === position.symbol &&
              order.side === expectedExitSide &&
              order.orderType === OrderType.StopLimit &&
              (order.status === OrderStatus.New ||
                order.status === OrderStatus.Pending ||
                order.status === OrderStatus.PartiallyFilled),
          )
          .map((order) => {
            const stopMarkStr = order.stopPriceMicros ?? order.limitPriceMicros
            const remainingAtoms =
              order.quantityAtoms === undefined
                ? absQty
                : BigInt(order.quantityAtoms) > BigInt(order.filledQuantityAtoms)
                  ? BigInt(order.quantityAtoms) - BigInt(order.filledQuantityAtoms)
                  : 0n
            if (stopMarkStr === undefined || stopMarkStr === null || remainingAtoms <= 0n || avgEntryMicros <= 0n)
              return null
            const stopMarkMicros = BigInt(stopMarkStr)
            const perShareRisk =
              direction === 'SHORT'
                ? stopMarkMicros > avgEntryMicros
                  ? stopMarkMicros - avgEntryMicros
                  : 0n
                : avgEntryMicros > stopMarkMicros
                  ? avgEntryMicros - stopMarkMicros
                  : 0n
            return { remainingAtoms, perShareRisk }
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
          .sort((left, right) =>
            right.perShareRisk > left.perShareRisk ? 1 : right.perShareRisk < left.perShareRisk ? -1 : 0,
          )
        const unrealizedPnlMicros = BigInt(position.unrealizedPnlMicros)
        const underwaterLossMicros = unrealizedPnlMicros < 0n ? -unrealizedPnlMicros : 0n
        let coveredAtoms = 0n
        let remainingCoveredRiskMicros = 0n
        for (const stop of matchingStops) {
          if (coveredAtoms >= absQty) break
          const allocAtoms = absQty - coveredAtoms < stop.remainingAtoms ? absQty - coveredAtoms : stop.remainingAtoms
          coveredAtoms += allocAtoms
          const allocEntryRiskMicros = (allocAtoms * stop.perShareRisk + 999_999_999n) / 1_000_000_000n
          // Clamp underwater offset per stop allocation so a triggered/above-mark stop cannot offset risk on a lower stop.
          const allocUnderwaterLossMicros =
            underwaterLossMicros > 0n ? (underwaterLossMicros * allocAtoms) / absQty : 0n
          if (allocEntryRiskMicros > allocUnderwaterLossMicros) {
            remainingCoveredRiskMicros += allocEntryRiskMicros - allocUnderwaterLossMicros
          }
        }
        const uncoveredAtoms = absQty - coveredAtoms
        const fallbackPositionRiskMicros = (equityMicros * BigInt(portfolioRiskPolicy.riskBudgetBps)) / 10_000n
        const uncoveredRiskMicros =
          uncoveredAtoms > 0n ? (fallbackPositionRiskMicros * uncoveredAtoms + absQty - 1n) / absQty : 0n
        heldOpenRiskMicros += remainingCoveredRiskMicros + uncoveredRiskMicros
        const cluster = portfolioRiskClusterForSymbol(position.symbol)
        if (cluster !== undefined) {
          const key = `${cluster}:${direction}`
          heldClusterDirectionCounts.set(key, (heldClusterDirectionCounts.get(key) ?? 0) + 1)
        }
      }
    }
    const maxAggregateOpenRiskMicros =
      v52Concurrent && equityMicros > 0n
        ? (equityMicros * BigInt(portfolioRiskPolicy.maxAggregateOpenRiskBps)) / 10_000n
        : 0n
    const remainingOpenRiskMicros =
      v52Concurrent && equityMicros > 0n
        ? maxAggregateOpenRiskMicros > heldOpenRiskMicros
          ? maxAggregateOpenRiskMicros - heldOpenRiskMicros
          : 0n
        : 0n
    if (v52Concurrent && equityMicros > 0n && remainingOpenRiskMicros <= 0n) {
      return { entryPlanRejections, selected: [] }
    }
    const maxPortfolioGrossMicros =
      v52Concurrent && equityMicros > 0n
        ? (equityMicros * BigInt(portfolioRiskPolicy.maxPortfolioGrossWeightBps)) / 10_000n
        : 0n
    const maxPortfolioNetMicros =
      v52Concurrent && equityMicros > 0n
        ? (equityMicros * BigInt(portfolioRiskPolicy.maxPortfolioNetDirectionalWeightBps)) / 10_000n
        : 0n
    const remainingGrossMicros =
      v52Concurrent && equityMicros > 0n
        ? maxPortfolioGrossMicros > heldGrossMicros
          ? maxPortfolioGrossMicros - heldGrossMicros
          : 0n
        : 0n
    const availableSharesFor = (
      direction: 'LONG' | 'SHORT',
      entryPriceMicros: bigint,
      stopPriceMicros: bigint,
    ): bigint => {
      const netHeadroomMicros =
        direction === 'LONG'
          ? maxPortfolioNetMicros > heldNetMicros
            ? maxPortfolioNetMicros - heldNetMicros
            : 0n
          : maxPortfolioNetMicros + heldNetMicros > 0n
            ? maxPortfolioNetMicros + heldNetMicros
            : 0n
      const bpNotionalHeadroomMicros =
        buyingPowerMicros <= 0n ? 0n : direction === 'SHORT' ? (buyingPowerMicros * 2n) / 3n : buyingPowerMicros
      const grossNetHeadroomMicros = remainingGrossMicros < netHeadroomMicros ? remainingGrossMicros : netHeadroomMicros
      const exposureHeadroomMicros =
        grossNetHeadroomMicros < bpNotionalHeadroomMicros ? grossNetHeadroomMicros : bpNotionalHeadroomMicros
      if (exposureHeadroomMicros <= 0n) return 0n
      const perShareRiskMicros =
        direction === 'SHORT' ? stopPriceMicros - entryPriceMicros : entryPriceMicros - stopPriceMicros
      if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n) return 0n
      const maxRiskShares = remainingOpenRiskMicros / perShareRiskMicros
      const maxExposureShares = exposureHeadroomMicros / entryPriceMicros
      return maxRiskShares < maxExposureShares ? maxRiskShares : maxExposureShares
    }
    if (xenonV59) {
      if (equityMicros <= 0n) return yield* unavailable('Xenon requires a funded account')
      const plan = yield* evaluateXenonPlanWithFullBasket(observation, { graceMinutes: 2 })
      const contextBySymbol = new Map(plan.featureContexts.map((ctx) => [ctx.order.symbol, ctx]))
      const inferenceBySymbol = new Map(inferences.map((entry) => [entry.symbol, entry.inference]))
      const filledSet = new Set(observation.xenonFilledSymbols ?? [])
      const heldDirectionBySymbol = new Map<string, 'LONG' | 'SHORT'>()
      for (const position of observation.portfolio?.brokerState.positions ?? []) {
        const qty = BigInt(position.quantityAtoms)
        if (qty !== 0n) heldDirectionBySymbol.set(position.symbol, qty > 0n ? 'LONG' : 'SHORT')
      }
      const decisionsBySymbol: Record<string, V59XenonFilterDecision> = {}

      for (const order of plan.fullOriginatingOrders) {
        if (order.action !== 'ENTER') continue
        const tag = order.tag as XenonOrderTag
        if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) {
          decisionsBySymbol[order.symbol] = {
            symbol: order.symbol,
            tag,
            side: order.side,
            admitted: true,
            rejectionReason: null,
            tier: 'STANDARD_CONVICTION',
            catalystBand: 'YES',
            excursionBand: 'YES',
            redFlagBand: 'NO',
            maxRedFlagMicros: 0n,
            maxScoreLowerTailMicros: 0n,
            compositeQualityMicros: 1_000_000n,
          }
          continue
        }
        const failClosed = (): V59XenonFilterDecision => ({
          symbol: order.symbol,
          tag,
          side: order.side,
          admitted: false,
          rejectionReason: 'FAIL_CLOSED_API_ERROR',
          tier: null,
          catalystBand: 'NO',
          excursionBand: 'NO',
          redFlagBand: 'YES',
          maxRedFlagMicros: 1_000_000n,
          maxScoreLowerTailMicros: 1_000_000n,
          compositeQualityMicros: 0n,
        })
        const inf = inferenceBySymbol.get(order.symbol)
        if (inf === undefined || inf.handoff.disposition.status !== 'READY' || inf.jev.status !== 'RECEIVED') {
          decisionsBySymbol[order.symbol] = failClosed()
          entryPlanRejections[order.symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
          continue
        }
        const req = inf.handoff.disposition.jevRequest as V59XenonJevRequest
        const filterDecision = evaluateV59XenonJevFilter({
          request: req,
          rawResponse: inf.jev.inference.response,
          symbol: order.symbol,
          tag,
          side: order.side,
        })
        decisionsBySymbol[order.symbol] = filterDecision
        if (!filterDecision.admitted) entryPlanRejections[order.symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
      }

      const basket = applyV59BasketHedgePolicy({
        orders: plan.fullOriginatingOrders,
        decisionsBySymbol,
        mode: 'STRICT_HEDGE_PRESERVING',
        equityUsd: Number(equityMicros) / 1_000_000,
      })
      for (const symbol of Object.keys(basket.droppedReasons)) {
        entryPlanRejections[symbol] ??= 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
      }

      const tradeAnchoredPolicy = tradeAnchoredEntryPolicyForProtocol(observation.protocol)
      const fundV59Order = (
        order: (typeof basket.admittedOrders)[number],
        ctx: NonNullable<ReturnType<typeof contextBySymbol.get>>,
      ) =>
        fundXenonEntry(observation, order, availableSharesFor, {
          executionParityMode: 'v59_bundle_l1_l2t10_l3_g2',
          minute: ctx.signalMinute,
          originatingMinute: ctx.originatingMinute,
          originatingBarCloseMicros: ctx.originatingBarCloseMicros,
          ...(shortLiquidityGatePolicy === undefined ? {} : { shortLiquidityGatePolicy }),
          ...(isTradeAnchoredEntryPolicyV2(tradeAnchoredPolicy)
            ? { tradeAnchoredEntryPolicy: tradeAnchoredPolicy }
            : {}),
        })

      // Pass 1: evaluate funding and cluster caps across every un-filled/un-held leg in the Jev-admitted basket.
      const postFundingDecisions: Record<string, V59XenonFilterDecision> = { ...decisionsBySymbol }
      const initialFundedBySymbol = new Map<
        string,
        { readonly notionalUsd: number; readonly funded: FundedXenonEntry }
      >()
      let anyFundingRejected = false
      for (const order of basket.admittedOrders) {
        if (filledSet.has(order.symbol) || heldDirectionBySymbol.get(order.symbol) === order.side) continue
        const ctx = contextBySymbol.get(order.symbol)
        const cluster = portfolioRiskClusterForSymbol(order.symbol)
        const clusterBlocked =
          cluster !== undefined &&
          (heldClusterDirectionCounts.get(`${cluster}:${order.side}`) ?? 0) >=
            portfolioRiskPolicy.maxSameDirectionPerCluster
        const funded = ctx === undefined || clusterBlocked ? null : yield* fundV59Order(order, ctx)
        if (funded === null) {
          anyFundingRejected = true
          entryPlanRejections[order.symbol] = 'NO_FUNDED_CANDIDATES'
          const prev = postFundingDecisions[order.symbol]
          if (prev !== undefined) {
            postFundingDecisions[order.symbol] = {
              ...prev,
              admitted: false,
              rejectionReason: 'THESIS_UNSUPPORTED',
              tier: null,
            }
          }
          continue
        }
        initialFundedBySymbol.set(order.symbol, { notionalUsd: order.notionalUsd, funded })
      }

      // Pass 2: reapply STRICT_HEDGE_PRESERVING if any leg failed funding or cluster eligibility so an unhedged
      // directional basket can never be admitted after its hedge becomes unavailable.
      const finalBasket = anyFundingRejected
        ? applyV59BasketHedgePolicy({
            orders: plan.fullOriginatingOrders,
            decisionsBySymbol: postFundingDecisions,
            mode: 'STRICT_HEDGE_PRESERVING',
            equityUsd: Number(equityMicros) / 1_000_000,
          })
        : basket
      for (const symbol of Object.keys(finalBasket.droppedReasons)) {
        entryPlanRejections[symbol] ??= 'NO_FUNDED_CANDIDATES'
      }

      for (const order of finalBasket.admittedOrders) {
        if (filledSet.has(order.symbol) || heldSymbols.has(order.symbol)) continue
        const prior = initialFundedBySymbol.get(order.symbol)
        let funded: FundedXenonEntry | null
        if (prior !== undefined && prior.notionalUsd === order.notionalUsd) {
          funded = prior.funded
        } else {
          const ctx = contextBySymbol.get(order.symbol)
          funded = ctx === undefined ? null : yield* fundV59Order(order, ctx)
        }
        if (funded === null) {
          entryPlanRejections[order.symbol] = 'NO_FUNDED_CANDIDATES'
          if (order.tag === 'F1_MEGA_HEDGE') return { entryPlanRejections, selected: [] }
          continue
        }
        return {
          entryPlanRejections,
          selected: [{ symbol: funded.symbol, weight: funded.weight, exitPlan: funded.exitPlan }],
          ...(funded.shortLiquidityGateDecision === undefined
            ? {}
            : { shortLiquidityGateDecisions: [funded.shortLiquidityGateDecision] }),
        }
      }
      return { entryPlanRejections, selected: [] }
    }
    if (xenon) {
      if (equityMicros <= 0n) return yield* unavailable('Xenon requires a funded account')
      const orders = yield* xenonEntryOrders(observation)
      for (const order of orders) {
        const { symbol, side } = order
        if (
          heldSymbols.has(symbol) ||
          !requests.some(
            (candidate) =>
              candidate.symbol === symbol &&
              candidate.status === JevCandidatePlanStatus.Excluded &&
              candidate.reason === JevEntryExclusion.DeterministicSignal,
          )
        )
          continue
        const cluster = portfolioRiskClusterForSymbol(symbol)
        if (
          cluster !== undefined &&
          (heldClusterDirectionCounts.get(`${cluster}:${side}`) ?? 0) >= portfolioRiskPolicy.maxSameDirectionPerCluster
        )
          continue
        const funded = yield* fundXenonEntry(observation, order, availableSharesFor)
        if (funded !== null) return { entryPlanRejections, selected: [funded] }
        entryPlanRejections[symbol] = 'NO_FUNDED_CANDIDATES'
      }
      return { entryPlanRejections, selected: [] }
    }
    const headroomForCandidate = (
      direction: 'LONG' | 'SHORT',
      proposal: (typeof eligible)[number]['proposal'],
    ): number => {
      if (!v52Concurrent || equityMicros <= 0n) return 1
      const levels = nativeEntryProposalExitPlan(proposal).levels
      const entryPriceMicros =
        'minimumEntryPriceMicros' in levels
          ? BigInt(levels.minimumEntryPriceMicros)
          : BigInt(levels.maximumEntryPriceMicros)
      const stopPriceMicros = BigInt(levels.stopPriceMicros)
      const allowedShares = availableSharesFor(direction, entryPriceMicros, stopPriceMicros)
      if (allowedShares < 1n) return 0
      const targetNotionalMicros = allowedShares * entryPriceMicros
      // Ceiling in billionths preserves exact whole-share affordability (including 1-share edge cases)
      // while guarding strictly below (allowedShares + 1) * entryPriceMicros so rounding never grants an extra share.
      const ceilBillionths = (targetNotionalMicros * WEIGHT_SCALE + equityMicros - 1n) / equityMicros
      const floorBillionths = (targetNotionalMicros * WEIGHT_SCALE) / equityMicros
      const reconstructedCeil = (equityMicros * ceilBillionths) / WEIGHT_SCALE
      const weightBillionths =
        reconstructedCeil < (allowedShares + 1n) * entryPriceMicros ? ceilBillionths : floorBillionths
      return Number(weightBillionths) / Number(WEIGHT_SCALE)
    }
    const calibratedSizeForCandidate = (
      direction: 'LONG' | 'SHORT',
      proposal: (typeof eligible)[number]['proposal'],
      calibrationMultiplierBps: number,
    ): { readonly allowedShares: bigint; readonly quantityAtoms: bigint; readonly weight: number } | null => {
      if (equityMicros <= 0n || calibrationMultiplierBps <= 0) return null
      const netHeadroomMicros =
        direction === 'LONG'
          ? maxPortfolioNetMicros > heldNetMicros
            ? maxPortfolioNetMicros - heldNetMicros
            : 0n
          : maxPortfolioNetMicros + heldNetMicros > 0n
            ? maxPortfolioNetMicros + heldNetMicros
            : 0n
      const bpNotionalHeadroomMicros =
        buyingPowerMicros <= 0n ? 0n : direction === 'SHORT' ? (buyingPowerMicros * 2n) / 3n : buyingPowerMicros
      const grossNetHeadroomMicros = remainingGrossMicros < netHeadroomMicros ? remainingGrossMicros : netHeadroomMicros
      const exposureHeadroomMicros =
        grossNetHeadroomMicros < bpNotionalHeadroomMicros ? grossNetHeadroomMicros : bpNotionalHeadroomMicros
      if (exposureHeadroomMicros <= 0n) return null
      const levels = nativeEntryProposalExitPlan(proposal).levels
      const entryPriceMicros =
        'minimumEntryPriceMicros' in levels
          ? BigInt(levels.minimumEntryPriceMicros)
          : BigInt(levels.maximumEntryPriceMicros)
      const stopPriceMicros = BigInt(levels.stopPriceMicros)
      const perShareRiskMicros = isShortEntryProposal(proposal)
        ? stopPriceMicros - entryPriceMicros
        : entryPriceMicros - stopPriceMicros
      if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n) return null
      const macroMultiplierBps =
        v55Macro === undefined
          ? 10_000
          : direction === 'SHORT'
            ? v55Macro.short.multiplierBps
            : v55Macro.long.multiplierBps
      const baseRiskBudgetMicros =
        (equityMicros * BigInt(portfolioRiskPolicy.riskBudgetBps) * BigInt(macroMultiplierBps)) / 100_000_000n
      const scaledRiskBudgetMicros = scaleRiskBudgetMicrosByCalibrationMultiplier({
        baseRiskBudgetMicros,
        multiplierBps: calibrationMultiplierBps,
        remainingOpenRiskMicros,
      })
      if (scaledRiskBudgetMicros <= 0n) return null
      const maxRiskShares = scaledRiskBudgetMicros / perShareRiskMicros
      const maxExposureShares = exposureHeadroomMicros / entryPriceMicros
      const maxSymbolWeightShares =
        (equityMicros * BigInt(portfolioRiskPolicy.maxPerPositionWeightBps)) / 10_000n / entryPriceMicros
      let allowedShares = maxRiskShares < maxExposureShares ? maxRiskShares : maxExposureShares
      if (maxSymbolWeightShares < allowedShares) allowedShares = maxSymbolWeightShares
      if (direction === 'SHORT') {
        const collateralBaseMicros = v56Active ? buyingPowerMicros : equityMicros
        const maxShortCollateralShares = (collateralBaseMicros * 2n) / (entryPriceMicros * 3n)
        if (maxShortCollateralShares < allowedShares) allowedShares = maxShortCollateralShares
        if (
          shortLiquidityGatePolicy !== undefined &&
          isMegaCapShortLiquidityTierSymbol(proposal.symbol, shortLiquidityGatePolicy)
        ) {
          const priorBar = prior1mBarForSymbol(proposal.symbol)
          const prior1mVol =
            priorBar !== undefined && Number.isFinite(priorBar.volume) && priorBar.volume > 0
              ? BigInt(Math.floor(priorBar.volume))
              : 0n
          const maxLiquidityShares = maxShortSharesForMegaCapLiquidity({
            symbol: proposal.symbol,
            entryPriceMicros,
            prior1mVolumeShares: prior1mVol,
            policy: shortLiquidityGatePolicy,
          })
          if (maxLiquidityShares < allowedShares) allowedShares = maxLiquidityShares
        }
      }
      if (allowedShares < 1n) return null
      const targetNotionalMicros = allowedShares * entryPriceMicros
      const ceilBillionths = (targetNotionalMicros * WEIGHT_SCALE + equityMicros - 1n) / equityMicros
      const floorBillionths = (targetNotionalMicros * WEIGHT_SCALE) / equityMicros
      const reconstructedCeil = (equityMicros * ceilBillionths) / WEIGHT_SCALE
      const weightBillionths =
        reconstructedCeil < (allowedShares + 1n) * entryPriceMicros ? ceilBillionths : floorBillionths
      return {
        allowedShares,
        quantityAtoms: allowedShares * quantityScale,
        weight: Number(weightBillionths) / Number(WEIGHT_SCALE),
      }
    }
    const filteredEligible = v52Concurrent
      ? eligible.filter((candidate) => {
          if (heldSymbols.has(candidate.symbol)) return false
          const direction = isShortEntryProposal(candidate.proposal) ? 'SHORT' : 'LONG'
          const cluster = portfolioRiskClusterForSymbol(candidate.symbol)
          if (cluster !== undefined) {
            const existingCount = heldClusterDirectionCounts.get(`${cluster}:${direction}`) ?? 0
            if (existingCount >= portfolioRiskPolicy.maxSameDirectionPerCluster) return false
          }
          if (v55Active) {
            if (candidate.calibrationMultiplierBps === undefined) return false
            const sized = calibratedSizeForCandidate(direction, candidate.proposal, candidate.calibrationMultiplierBps)
            if (sized === null) return false
            if (v57Active && direction === 'SHORT' && shortLiquidityGatePolicy !== undefined) {
              const quote = observation.snapshot.latestQuotes[candidate.symbol]
              if (quote === undefined) return false
              const priorBar = prior1mBarForSymbol(candidate.symbol)
              const prior1mVol =
                priorBar !== undefined && Number.isFinite(priorBar.volume) && priorBar.volume > 0
                  ? BigInt(Math.floor(priorBar.volume))
                  : null
              const barCloseMicros =
                priorBar !== undefined && Number.isFinite(priorBar.close) && priorBar.close > 0
                  ? priceNumberToMicros(priorBar.close, `bar close for ${candidate.symbol}`, 'NEAREST')
                  : null
              const bidQty = quantityFromNumber(quote.bidSize)
              const displayedBidQuantityAtoms = Result.isSuccess(bidQty) ? bidQty.success : null
              const bidMicrosRes = priceNumberToMicros(quote.bidPrice, `bid for ${candidate.symbol}`, 'DOWN')
              const askMicrosRes = priceNumberToMicros(quote.askPrice, `ask for ${candidate.symbol}`, 'UP')
              const tightFreshQuoteConfirmed =
                Result.isSuccess(bidMicrosRes) &&
                Result.isSuccess(askMicrosRes) &&
                bidMicrosRes.success > 0n &&
                askMicrosRes.success >= bidMicrosRes.success &&
                quote.bidSize > 0 &&
                quote.askSize > 0 &&
                (askMicrosRes.success - bidMicrosRes.success) * 20_000n <=
                  BigInt(shortLiquidityGatePolicy.tightQuoteFallbackMaxSpreadBps) *
                    (askMicrosRes.success + bidMicrosRes.success)
              const latestTrade = latestTradeForSymbol(candidate.symbol)
              const latestTradeMicrosRes =
                latestTrade !== undefined
                  ? priceNumberToMicros(latestTrade.price, `trade for ${candidate.symbol}`, 'NEAREST')
                  : undefined
              const levels = nativeEntryProposalExitPlan(candidate.proposal).levels
              const entryPriceMicros =
                'minimumEntryPriceMicros' in levels
                  ? BigInt(levels.minimumEntryPriceMicros)
                  : BigInt(levels.maximumEntryPriceMicros)
              const gateDecision = evaluateShortLiquidityGateV2(
                {
                  symbol: candidate.symbol,
                  side: 'SHORT',
                  plannedQuantityAtoms: sized.quantityAtoms,
                  plannedNotionalMicros: sized.allowedShares * entryPriceMicros,
                  prior1mVolumeShares: prior1mVol,
                  displayedBidQuantityAtoms,
                  observedAt: observation.snapshot.manifest.observedAt,
                  ...(latestTrade !== undefined &&
                  latestTradeMicrosRes !== undefined &&
                  Result.isSuccess(latestTradeMicrosRes)
                    ? {
                        freshTrade: {
                          priceMicros: latestTradeMicrosRes.success.toString(),
                          eventAt: latestTrade.eventAt,
                          ...(latestTrade.ingestedAt === undefined ? {} : { ingestedAt: latestTrade.ingestedAt }),
                        },
                      }
                    : {}),
                  ...(barCloseMicros !== null && Result.isSuccess(barCloseMicros)
                    ? { completedBarClosePriceMicros: barCloseMicros.success }
                    : {}),
                  tightFreshQuoteConfirmed,
                },
                shortLiquidityGatePolicy,
              )
              shortLiquidityDecisionsByHash.set(gateDecision.decisionHash, gateDecision)
              return gateDecision.admitted
            }
            return true
          }
          return headroomForCandidate(direction, candidate.proposal) > 0
        })
      : eligible
    // In v52 concurrent disjoint mode, each autonomous cycle owns one symbol (enabling native per-cycle
    // BE20, jev-exit-target.v5, and residual stop recovery), while up to 4 disjoint cycles run concurrently.
    const perCycleLimit = v52Concurrent ? 1 : observation.protocol.maximumPositions
    const ranked = selectJevEntryCandidatesFromSupported(
      filteredEligible,
      perCycleLimit,
      usesRetainedObstructionNoul(observation.protocol),
      v52Concurrent,
    )
    const selected = yield* Result.all(
      ranked.map(({ symbol, proposal, calibrationMultiplierBps }) => {
        const direction = isShortEntryProposal(proposal) ? 'SHORT' : 'LONG'
        const calibrated =
          v55Active && calibrationMultiplierBps !== undefined
            ? calibratedSizeForCandidate(direction, proposal, calibrationMultiplierBps)
            : null
        const adaptiveCollar =
          adaptiveCollarPolicy === undefined
            ? undefined
            : adaptiveCollarContextForSymbol(observation.snapshot, symbol, adaptiveCollarPolicy)
        return exitPlanForProtocol(observation.protocol, proposal, calibrated?.quantityAtoms, adaptiveCollar).pipe(
          Result.map((exitPlan) => {
            const rawWeight = proposal.funding.maximumTargetWeight
            const cappedWeight =
              calibrated !== null
                ? calibrated.weight
                : v52Concurrent
                  ? Math.min(rawWeight, headroomForCandidate(direction, proposal))
                  : rawWeight
            return {
              symbol,
              weight: cappedWeight * (direction === 'SHORT' ? -1 : 1),
              exitPlan,
            }
          }),
        )
      }),
    )
    const hftOfiGateDecisions = v56Active
      ? [...hftOfiDecisionsByHash.values()].sort(
          (left, right) =>
            left.symbol.localeCompare(right.symbol) ||
            left.side.localeCompare(right.side) ||
            left.decisionHash.localeCompare(right.decisionHash),
        )
      : undefined
    const shortLiquidityGateDecisions = v57Active
      ? [...shortLiquidityDecisionsByHash.values()].sort(
          (left, right) =>
            left.symbol.localeCompare(right.symbol) ||
            left.side.localeCompare(right.side) ||
            left.decisionHash.localeCompare(right.decisionHash),
        )
      : undefined
    return {
      entryPlanRejections,
      selected,
      ...(hftOfiGateDecisions === undefined ? {} : { hftOfiGateDecisions }),
      ...(shortLiquidityGateDecisions === undefined ? {} : { shortLiquidityGateDecisions }),
    }
  })

export const makeChartEntryTargetMaterial = <Evidence extends { readonly decidedAt: string }>(
  source: {
    readonly evidence: Evidence
    readonly observation: Pick<
      Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['observation'],
      'snapshot' | 'observedAt'
    > & {
      readonly protocol: Pick<JevProtocol, 'maximumHoldingMinutes' | 'candidateSymbols'>
    }
    readonly calendar: { readonly executionCalendarHash: string }
  },
  selection: {
    readonly entryPlanRejections: Readonly<
      Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'>
    >
    readonly selected: readonly {
      readonly symbol: string
      readonly weight: number
      readonly exitPlan: JevFundedExitPlan | ShortFundedExitPlan
    }[]
    readonly hftOfiGateDecisions?: readonly HftOfiGateDecision[]
    readonly shortLiquidityGateDecisions?: readonly ShortLiquidityGateDecision[]
  },
) =>
  Result.gen(function* () {
    const { evidence, observation, calendar } = source
    const { entryPlanRejections, selected, hftOfiGateDecisions, shortLiquidityGateDecisions } = selection
    const selectedSymbols = selected.map(({ symbol }) => symbol)
    return {
      entryPlanRejections,
      exitPolicy: jevPositionExitPolicy(
        observation.protocol,
        Object.fromEntries(selected.map(({ symbol, exitPlan }) => [symbol, exitPlan])),
      ),
      sessionDate: yield* Schema.decodeUnknownResult(IsoDateSchema)(observation.snapshot.manifest.sessionDate),
      snapshotId: observation.snapshot.manifest.snapshotId,
      observedAt: observation.observedAt,
      decidedAt: evidence.decidedAt,
      calendarHash: calendar.executionCalendarHash,
      selectedSymbols,
      targetWeights: Object.fromEntries(
        observation.protocol.candidateSymbols.map((symbol) => [
          symbol,
          selected.find((entry) => entry.symbol === symbol)?.weight ?? 0,
        ]),
      ),
      ...(hftOfiGateDecisions === undefined ? {} : { hftOfiGateDecisions }),
      ...(shortLiquidityGateDecisions === undefined ? {} : { shortLiquidityGateDecisions }),
      evidence,
    }
  })

export const decideJevEntry = (input: unknown) =>
  Result.gen(function* () {
    const source = yield* reproduceDecisionEvidence(input, JevBatchPlanVersion.V8)
    if (source.observation.portfolio.purpose !== JevPurpose.Entry)
      return yield* unavailable('An entry decision requires a flat entry observation')
    const selection = yield* selectJevEntryCandidates(
      source.observation,
      source.inferences,
      source.evidence.batchPlan.candidates.filter(
        (candidate) =>
          candidate.status === JevCandidatePlanStatus.Requested ||
          candidate.reason === JevEntryExclusion.DeterministicSignal,
      ),
    )
    const target = freezeEvidence({
      schemaVersion: 'bayn.jev-entry-target.v7' as const,
      strategy: 'jev' as const,
      ...(yield* makeChartEntryTargetMaterial(source, selection)),
    })
    if (isFrozenEvidence(target)) ownedEntryTargets.add(target)
    return target
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev entry target could not be derived', cause })))

export const ChartEntryTargetFields = {
  entryPlanRejections: Schema.Record(
    SymbolSchema,
    Schema.Literals(['UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS', 'NO_FUNDED_CANDIDATES']),
  ),
  exitPolicy: Schema.Struct({
    ...JevPositionExitPolicySchema.fields,
    plans: Schema.Record(SymbolSchema, Schema.Union([JevFundedExitPlanSchema, ShortFundedExitPlanSchema])),
  }),
  sessionDate: IsoDateSchema,
  snapshotId: Sha256Schema,
  observedAt: UtcInstantSchema,
  decidedAt: UtcInstantSchema,
  calendarHash: Sha256Schema,
  selectedSymbols: Schema.Array(SymbolSchema).check(Schema.isMaxLength(1), Schema.isUnique()),
  targetWeights: Schema.Record(
    SymbolSchema,
    Schema.Finite.check(
      Schema.isBetween({ minimum: -MAX_LEVERAGED_TARGET_WEIGHT, maximum: MAX_LEVERAGED_TARGET_WEIGHT }),
    ),
  ),
  hftOfiGateDecisions: Schema.optionalKey(Schema.Array(HftOfiGateDecisionSchema)),
  shortLiquidityGateDecisions: Schema.optionalKey(Schema.Array(ShortLiquidityGateDecisionSchema)),
  evidence: JevDecisionEvidenceSchema,
}

const TargetBase = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-entry-target.v7'),
  strategy: Schema.Literal('jev'),
  ...ChartEntryTargetFields,
})
const decodeTargetBase = Schema.decodeUnknownResult(TargetBase, strictParseOptions)

// Retain only successful full-content fingerprints, never caller-owned evidence.
// Interleaved active/recovery targets must not evict one another on every check.
const verifiedEntryTargetHashes = new Set<string>()
const ownedEntryTargets = new WeakSet<object>()
const verifiedFrozenEntryTargetHashes = new WeakMap<object, string>()

const recordVerifiedEntryTargetHash = (fingerprint: string): void => {
  verifiedEntryTargetHashes.delete(fingerprint)
  verifiedEntryTargetHashes.add(fingerprint)
  if (verifiedEntryTargetHashes.size > 64) {
    const oldest = verifiedEntryTargetHashes.values().next().value
    if (oldest !== undefined) verifiedEntryTargetHashes.delete(oldest)
  }
}

export const isOwnedJevEntryTarget = (value: unknown): value is JevEntryTarget =>
  typeof value === 'object' && value !== null && isFrozenEvidence(value) && ownedEntryTargets.has(value)

export const verifiedJevEntryTargetHash = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && isFrozenEvidence(value)
    ? verifiedFrozenEntryTargetHashes.get(value)
    : undefined

// Only called by the private decision-construction worker transport after the parent
// proved `isOwnedJevEntryTarget` on its immutable `decideJevEntry` output.
export const retainOwnedWorkerEntryTarget = (input: unknown): JevEntryTarget | undefined => {
  const decoded = decodeTargetBase(input)
  if (Result.isFailure(decoded)) return undefined
  const target = freezeEvidence(decoded.success)
  if (!isFrozenEvidence(target)) return undefined
  const fingerprint = canonicalHashV1Result(target)
  if (Result.isFailure(fingerprint)) return undefined
  recordVerifiedEntryTargetHash(fingerprint.success)
  verifiedFrozenEntryTargetHashes.set(target, fingerprint.success)
  return target
}

export const JevEntryTargetSchema = TargetBase.check(
  Schema.makeFilter((target) => {
    const fingerprint = canonicalHashV1Result(target)
    if (Result.isSuccess(fingerprint) && verifiedEntryTargetHashes.delete(fingerprint.success)) {
      verifiedEntryTargetHashes.add(fingerprint.success)
      return []
    }
    const { evidence, ...material } = target
    const reproduced = decideJevEntry(evidence).pipe(
      Result.flatMap(({ evidence: _, ...derived }) => canonicalHashV1Result(derived)),
    )
    const supplied = canonicalHashV1Result(material)
    if (Result.isSuccess(reproduced) && Result.isSuccess(supplied) && reproduced.success === supplied.success) {
      if (Result.isSuccess(fingerprint)) {
        recordVerifiedEntryTargetHash(fingerprint.success)
      }
      return []
    }
    return [{ path: ['evidence'], issue: 'complete recorded candidate evidence must reproduce the exact Jev target' }]
  }),
)
export type JevEntryTarget = typeof JevEntryTargetSchema.Type

export const jevPlanningTargetWeights = (
  target: Pick<ProtectedEntryTarget, 'targetWeights'>,
): Readonly<Record<string, number>> =>
  Object.fromEntries(Object.entries(target.targetWeights).filter(([, weight]) => weight !== 0))

export const jevEntryQuoteMaximumAgeMs = (
  _target: Pick<ProtectedEntryTarget, 'schemaVersion'>,
  _quoteEventAt: string,
  quoteAgeLimitMs: number,
): number => quoteAgeLimitMs

const makeChartDefinition = (
  protocol: JevProtocol,
): StrategyDefinition<JevDecisionEvidence, JevContractError, JevEntryTarget, JevProtocol> => ({
  name: 'jev',
  holdingPeriod: 'INTRADAY',
  parameters: protocol,
  decide: ({ market }) =>
    Result.gen(function* () {
      const expected = yield* canonicalHashV1Result(protocol)
      const actual = yield* canonicalHashV1Result(market.observation.protocol)
      if (expected !== actual) return yield* unavailable('Jev observation protocol differs from the active strategy')
      return yield* decideJevEntry(market)
    }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev strategy decision failed', cause }))),
})

type V48ShadowDefinition = StrategyDefinition<
  V48ReplayInput,
  JevContractError,
  V48Result['decision'],
  V48DeterministicCoreProtocol
> & { readonly prepare: typeof prepareV48Cut }

export function makeJevDefinition(protocol: JevProtocol): ReturnType<typeof makeChartDefinition>
export function makeJevDefinition(protocol: V48DeterministicCoreProtocol): V48ShadowDefinition
export function makeJevDefinition(
  protocol: JevProtocol | V48DeterministicCoreProtocol,
): ReturnType<typeof makeChartDefinition> | V48ShadowDefinition {
  if (!isJevProtocolV48(protocol)) return makeChartDefinition(protocol)
  const registered = Schema.is(V48DeterministicCoreProtocolSchema)(protocol)
  return {
    name: 'jev',
    holdingPeriod: 'INTRADAY',
    parameters: registered ? freezeEvidence(protocol) : protocol,
    prepare: registered ? prepareV48Cut : () => unavailable('Unregistered v48 protocol'),
    decide: ({ market }: { readonly market: V48ReplayInput }) =>
      registered ? replayV48ShadowDecision(market) : unavailable('Unregistered v48 protocol'),
  }
}
