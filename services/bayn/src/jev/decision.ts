import {
  isJevProtocolV55OrNewer,
  isJevProtocolV56OrNewer,
  isJevProtocolV57,
  isJevProtocolV58,
  usesTimedAlphaFilter,
  usesRetainedObstructionNoul,
  usesSetupPolicyBinding,
  usesXenonJevSystemOneFilter,
} from './protocol-features'
import { bindSetupProposalToBatchRequest } from './setup-binding'
import {
  decodeSetupCandidateNumericalContext,
  extractSetupBindingFromNumericalState,
  type SetupCandidateNumericalContext,
} from './setup-candidate'
import { incumbentXenonServingPolicy } from './setups/incumbent'
import { lookupSetupById } from './setups/registry'
import type { AnySetupDefinition, CompiledServingPolicy } from './setups/types'
import { type V59XenonJevRequest } from './v59-xenon-jev-questions'
import { incumbentFamilyForTag, requireIncumbentLeg } from './setups/incumbent-metadata'
import { selectFundedXenonBasket } from './xenon-basket'
import { JevBatchPlanVersion } from './batch'
import { JevPositionExitPolicySchema, jevPositionExitPolicy } from './exit-policy'
import { isContinuousMarket, regularEquitySessions } from '../market-hours'
import { Result, Schema } from 'effect'
import {
  RecordedEntryFeatureFlagsSchema,
  formatRecordedEntryFeatureFlags,
  hasEnabledBaynFeatureFlag,
  recordedEntryFeatureFlagsToSnapshot,
} from '../feature-flags/catalog'
import { freezeEvidence, isFrozenEvidence } from '../immutable-evidence'
import { createInternalFlag, createInternalSlot } from '../internal-brand'
import {
  isXenonSessionReentryGateProtocol,
  pickSessionReentrySourceOptions,
  resolveCausalSessionReentry,
  SessionClosedRoundTripsSchema,
} from './session-reentry-policy'
import { isPaperXenonV60OrNewerProtocol } from './xenon-rolling-flags'

import { quantizeInstrumentPriceMicros } from '../broker/alpaca-price'
import {
  attachVerifiedFrozenCanonicalBytes,
  canonicalHashV1Result,
  canonicalJsonEqualV1,
  sha256,
  warmFrozenCanonicalHashV1Result,
} from '../hash'
import { entryCapacity } from './entry-capacity'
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
  isLegacyXenonBatchPlan,
  isPreparedJevBatch,
  jevEntryQuoteExclusion,
  jevTradeAnchoredQuoteExclusion,
  pickJevTradingSignalOptions,
  reproduceDecodedJevTradingSignalBatchEvidence,
  reproducePreparedJevTradingSignalBatchEvidence,
  reproduceJevTradingSignalBatchEvidence,
  resolveXenonV59LiveSignalOptions,
  type JevTradingSignalOptions,
  type PreparedJevBatch,
} from './trading-signals'
import { signalPriceMicros } from './signal-window'
import { JevCandidatePlanStatus, JevEntryExclusion } from './batch'
import type { EquityShortEligibility } from '../execution/equity-short'
import type { XenonHistory } from './xenon-history'
import { evaluateXenonPlanWithFullBasket, xenonEntryOrders } from './xenon-signals'
import { fundSetupEntryOrder, fundXenonEntry } from './xenon-orders'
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
  shortLiquidityGatePolicyForProtocol,
  targetExtensionMultiplierBpsForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
} from './v47-equity-policy'
import { compareCodePoint } from '../compare'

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
  const symbolOrder = compareCodePoint(left.symbol, right.symbol)
  return symbolOrder !== 0 ? symbolOrder : compareCodePoint(left.proposalId, right.proposalId)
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

const decisionPreparationSlot = createInternalSlot<{ evidence: JevDecisionEvidence; batch: PreparedJevBatch }>(
  'bayn.jev.decisionPreparation',
)
const restoredDecisionEvidenceFlag = createInternalFlag('bayn.jev.restoredDecisionEvidence')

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
    const observation = batch.source.payload as unknown as JevDecisionEvidence['observation']
    const evidence: JevDecisionEvidence = {
      observation,
      batchPlan: batch.plan,
      batchResult: detachedResult,
      decidedAt: clock,
    }
    decisionPreparationSlot.attach(evidence, { evidence, batch })
    return freezeEvidence(evidence)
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
      const evidence: JevDecisionEvidence = {
        observation: input.observation,
        batchPlan: input.batchPlan,
        batchResult: input.batchResult,
        decidedAt,
      }
      restoredDecisionEvidenceFlag.mark(evidence)
      return freezeEvidence(evidence)
    }
    return yield* Schema.decodeUnknownResult(JevDecisionEvidenceSchema, strictParseOptions)(input)
  })

export type VerifiedJevDecisionEvidence = {
  readonly evidence: JevDecisionEvidence
  readonly observation: Result.Result.Success<
    ReturnType<typeof reproduceDecodedJevTradingSignalBatchEvidence>
  >['observation']
  readonly plan: Result.Result.Success<ReturnType<typeof reproduceDecodedJevTradingSignalBatchEvidence>>['plan']
  readonly preparedPlan: Result.Result.Success<
    ReturnType<typeof reproduceDecodedJevTradingSignalBatchEvidence>
  >['preparedPlan']
  readonly inferences: Result.Result.Success<ReturnType<typeof usablePreparedJevBatchInferences>>
  readonly calendar: { readonly executionCalendarHash: string }
}

const finalizeVerifiedDecisionEvidence = (
  evidence: JevDecisionEvidence,
  observation: VerifiedJevDecisionEvidence['observation'],
  plan: VerifiedJevDecisionEvidence['plan'],
  preparedPlan: VerifiedJevDecisionEvidence['preparedPlan'],
  expectedVersion: JevBatchPlanVersion,
  servingPolicy?: CompiledServingPolicy<AnySetupDefinition>,
): Result.Result<VerifiedJevDecisionEvidence, JevContractError> =>
  Result.gen(function* () {
    if (observation.schemaVersion !== 'bayn.jev-observation.v1')
      return yield* unavailable('Native Jev decisions require native observations')
    const inferences = yield* usablePreparedJevBatchInferences(
      preparedPlan,
      evidence.batchResult,
      Date.parse(evidence.decidedAt),
      expectedVersion,
      servingPolicy,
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
    return { evidence, observation, plan, preparedPlan, inferences, calendar }
  }).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev decision evidence does not reproduce', cause })),
  )

export interface JevEntryDecisionOptions extends JevTradingSignalOptions {
  readonly legacyXenonPlan?: boolean
}

interface InternalSelectJevEntryOptions extends JevEntryDecisionOptions {
  readonly installedSetupCandidates?: ReadonlyMap<string, SetupCandidateNumericalContext>
}

const reproduceDecodedDecisionEvidence = (
  evidence: JevDecisionEvidence,
  expectedVersion: JevBatchPlanVersion,
  options?: JevEntryDecisionOptions,
): Result.Result<VerifiedJevDecisionEvidence, JevContractError> =>
  reproduceDecodedJevTradingSignalBatchEvidence(
    evidence.observation,
    evidence.batchPlan,
    pickJevTradingSignalOptions(options),
  ).pipe(
    Result.mapError((cause) => new JevContractError({ message: 'Jev decision evidence does not reproduce', cause })),
    Result.flatMap(({ observation, plan, preparedPlan }) =>
      finalizeVerifiedDecisionEvidence(
        evidence,
        observation,
        plan,
        preparedPlan,
        expectedVersion,
        options?.servingPolicy,
      ),
    ),
  )

export const reproduceDecisionEvidence = (
  input: unknown,
  expectedVersion: JevBatchPlanVersion,
  options?: JevEntryDecisionOptions,
) =>
  Result.gen(function* () {
    const prepared = isFrozenEvidence(input) ? decisionPreparationSlot.get(input) : undefined
    const restored =
      prepared === undefined && isFrozenEvidence(input) && restoredDecisionEvidenceFlag.has(input)
        ? (input as JevDecisionEvidence)
        : undefined
    const evidence =
      prepared?.evidence ??
      restored ??
      (yield* Schema.decodeUnknownResult(JevDecisionEvidenceSchema, strictParseOptions)(input))
    const { observation, plan, preparedPlan } =
      prepared === undefined
        ? yield* reproduceJevTradingSignalBatchEvidence(
            evidence.observation,
            evidence.batchPlan,
            pickJevTradingSignalOptions(options),
          )
        : yield* reproducePreparedJevTradingSignalBatchEvidence(prepared.batch, options)
    return yield* finalizeVerifiedDecisionEvidence(
      evidence,
      observation,
      plan,
      preparedPlan,
      expectedVersion,
      options?.servingPolicy,
    )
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
  options?: InternalSelectJevEntryOptions,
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
    const capacity = entryCapacity(
      observation,
      options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
    )
    if (capacity === null) return { entryPlanRejections, selected: [] }
    const {
      v52Concurrent,
      portfolioRiskPolicy,
      heldSymbols,
      equityMicros,
      buyingPowerMicros,
      heldNetMicros,
      heldClusterDirectionCounts,
      remainingOpenRiskMicros,
      maxPortfolioNetMicros,
      remainingGrossMicros,
      availableSharesFor,
    } = capacity
    const WEIGHT_SCALE = 1_000_000_000n
    if (xenonV59) {
      if (equityMicros <= 0n) return yield* unavailable('Xenon requires a funded account')
      const activePolicy = options?.servingPolicy ?? incumbentXenonServingPolicy
      const installedCandidateEntries =
        activePolicy.hasWorkflowSetups && options?.installedSetupCandidates !== undefined
          ? options.installedSetupCandidates
          : undefined
      const inferenceBySymbol = new Map(inferences.map((entry) => [entry.symbol, entry.inference]))
      const needsIncumbentBasket = requests.some(
        (request) =>
          request.status === JevCandidatePlanStatus.Requested &&
          installedCandidateEntries?.has(request.symbol) !== true,
      )

      let entryPlanRejections: Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'> = {}
      let selected: {
        readonly symbol: string
        readonly weight: number
        readonly exitPlan: JevFundedExitPlan | ShortFundedExitPlan
      }[] = []
      let shortLiquidityGateDecisions: readonly ShortLiquidityGateDecision[] | undefined

      if (!activePolicy.hasWorkflowSetups || needsIncumbentBasket) {
        const signalOptions = pickJevTradingSignalOptions(options)
        const xenonOptions =
          options?.legacyXenonPlan === true
            ? { graceMinutes: 2 as const, ...signalOptions }
            : yield* resolveXenonV59LiveSignalOptions(observation, undefined, signalOptions)
        const plan = yield* evaluateXenonPlanWithFullBasket(observation, xenonOptions)
        const isLiveF1Plan =
          options?.legacyXenonPlan !== true &&
          plan.fullOriginatingOrders.some(
            (order) => order.action === 'ENTER' && incumbentFamilyForTag(order.tag) === 'OPENING_DIRECTIONAL',
          )
        const plannedF1DirNotionalMicros = isLiveF1Plan
          ? (yield* evaluateXenonPlanWithFullBasket(
              observation,
              signalOptions === undefined ? { graceMinutes: 2 } : { graceMinutes: 2, ...signalOptions },
            )).fullOriginatingOrders.reduce(
              (sum, order) =>
                order.action === 'ENTER' &&
                incumbentFamilyForTag(order.tag) === 'OPENING_DIRECTIONAL' &&
                !requireIncumbentLeg(order.tag).isHedgeLeg
                  ? sum + order.notionalMicros
                  : sum,
              0n,
            )
          : undefined
        // The sealed batch can exclude a planned side after candidate selection
        // (for example, a stop cooldown) or carry workflow setup candidates.
        const requestedPlan = isPaperXenonV60OrNewerProtocol(observation.protocol)
          ? {
              ...plan,
              featureContexts: plan.featureContexts.filter(
                ({ order }) =>
                  installedCandidateEntries?.has(order.symbol) !== true &&
                  requests.some(
                    (request) => request.symbol === order.symbol && request.status === JevCandidatePlanStatus.Requested,
                  ),
              ),
            }
          : plan
        const basketOptions =
          plannedF1DirNotionalMicros === undefined && options?.featureFlags === undefined
            ? undefined
            : {
                ...(plannedF1DirNotionalMicros === undefined ? {} : { plannedF1DirNotionalMicros }),
                ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
              }
        const selectedBasket = yield* selectFundedXenonBasket(
          observation,
          capacity,
          requestedPlan,
          (symbol) => {
            if (installedCandidateEntries?.has(symbol) === true) return undefined
            const inf = inferenceBySymbol.get(symbol)
            if (inf === undefined || inf.handoff.disposition.status !== 'READY' || inf.jev.status !== 'RECEIVED')
              return undefined
            if (usesSetupPolicyBinding(observation.protocol)) {
              const plannedRequest = requests.find(
                (request) => request.symbol === symbol && request.status === JevCandidatePlanStatus.Requested,
              )
              if (plannedRequest === undefined || plannedRequest.status !== JevCandidatePlanStatus.Requested) {
                return undefined
              }
            }
            return {
              request: inf.handoff.disposition.jevRequest as V59XenonJevRequest,
              rawResponse: inf.jev.inference.response,
              requestHash: inf.jev.inference.requestHash,
              responseHash: inf.jev.inference.responseHash,
            }
          },
          basketOptions,
        )
        entryPlanRejections = { ...selectedBasket.entryPlanRejections }
        selected = [...selectedBasket.selected]
        shortLiquidityGateDecisions = selectedBasket.shortLiquidityGateDecisions
      }

      if (installedCandidateEntries !== undefined) {
        const admitted: {
          readonly priority: number
          readonly symbol: string
          readonly candidate: SetupCandidateNumericalContext
          readonly setupId: string
          readonly setupVersionHash: string
        }[] = []
        for (const [symbol, candidate] of installedCandidateEntries.entries()) {
          if (
            !requests.some(
              (request) => request.symbol === symbol && request.status === JevCandidatePlanStatus.Requested,
            )
          ) {
            continue
          }
          const inf = inferenceBySymbol.get(symbol)
          if (inf === undefined || inf.handoff.disposition.status !== 'READY' || inf.jev.status !== 'RECEIVED') {
            entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
            continue
          }
          const setupResult = lookupSetupById(activePolicy, candidate.setupId)
          if (
            Result.isFailure(setupResult) ||
            setupResult.success.workflow === undefined ||
            setupResult.success.ref.versionHash !== candidate.setupVersionHash ||
            activePolicy.policyVersionHash !== candidate.policyVersionHash ||
            setupResult.success.tags?.includes(candidate.tag) !== true
          ) {
            entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
            continue
          }
          const setup = setupResult.success
          const workflow = setup.workflow!
          const facts = yield* workflow.decodeEntryFacts(candidate.entryFacts)
          const decision = workflow.interpretEntry(
            {
              request: inf.handoff.disposition.jevRequest,
              response: inf.jev.inference.response,
              requestHash: inf.jev.inference.requestHash,
              responseHash: inf.jev.inference.responseHash,
            },
            facts,
          )
          if (!decision.admitted) {
            entryPlanRejections[symbol] = 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS'
            continue
          }
          admitted.push({
            priority: setup.priority,
            symbol,
            candidate,
            setupId: setup.ref.setupId,
            setupVersionHash: setup.ref.versionHash,
          })
        }
        const ordered = admitted.toSorted(
          (left, right) => right.priority - left.priority || compareCodePoint(left.symbol, right.symbol),
        )
        for (const entry of ordered) {
          const { symbol, candidate } = entry
          if (selected.length > 0) {
            entryPlanRejections[symbol] = 'NO_FUNDED_CANDIDATES'
            continue
          }
          const funded = yield* fundSetupEntryOrder({
            observation,
            capacity,
            setup: {
              setupId: entry.setupId,
              setupVersionHash: entry.setupVersionHash,
              tag: candidate.tag,
              symbol,
              side: candidate.side,
              notionalMicros: BigInt(candidate.notionalMicros),
              maxHoldMinutes: candidate.maximumHoldingMinutes,
              bracketMicros: {
                entryLimitPriceMicros: BigInt(candidate.bracketMicros.entryLimitPriceMicros),
                stopPriceMicros: BigInt(candidate.bracketMicros.stopPriceMicros),
                stopLimitPriceMicros: BigInt(candidate.bracketMicros.stopLimitPriceMicros),
                takeProfitPriceMicros: BigInt(candidate.bracketMicros.takeProfitPriceMicros),
                stopDistanceBps: candidate.bracketMicros.stopDistanceBps,
              },
              ...(candidate.positionSourceMeta === undefined ? {} : { state: candidate.positionSourceMeta }),
            },
            ...(options?.featureFlags === undefined ? {} : { options: { featureFlags: options.featureFlags } }),
          })
          if (funded === null) {
            entryPlanRejections[symbol] = 'NO_FUNDED_CANDIDATES'
            continue
          }
          selected.push({ symbol: funded.symbol, weight: funded.weight, exitPlan: funded.exitPlan })
          if (funded.shortLiquidityGateDecision !== undefined) {
            shortLiquidityGateDecisions = [funded.shortLiquidityGateDecision]
          }
        }
      }

      return {
        entryPlanRejections,
        selected,
        ...(shortLiquidityGateDecisions === undefined ? {} : { shortLiquidityGateDecisions }),
      }
    }
    if (xenon) {
      if (equityMicros <= 0n) return yield* unavailable('Xenon requires a funded account')
      const orders = yield* xenonEntryOrders(
        observation,
        options?.featureFlags === undefined ? undefined : { featureFlags: options.featureFlags },
      )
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
            compareCodePoint(left.symbol, right.symbol) ||
            compareCodePoint(left.side, right.side) ||
            compareCodePoint(left.decisionHash, right.decisionHash),
        )
      : undefined
    const shortLiquidityGateDecisions = v57Active
      ? [...shortLiquidityDecisionsByHash.values()].sort(
          (left, right) =>
            compareCodePoint(left.symbol, right.symbol) ||
            compareCodePoint(left.side, right.side) ||
            compareCodePoint(left.decisionHash, right.decisionHash),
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

const deriveEntryTargetFromSource = (source: VerifiedJevDecisionEvidence, options?: JevEntryDecisionOptions) =>
  Result.gen(function* () {
    if (source.observation.portfolio.purpose !== JevPurpose.Entry)
      return yield* unavailable('An entry decision requires a flat entry observation')
    const activeFlags =
      isPaperXenonV60OrNewerProtocol(source.observation.protocol) && hasEnabledBaynFeatureFlag(options?.featureFlags)
        ? options.featureFlags
        : undefined
    if (source.plan.featureFlags !== undefined) {
      const planFlags = recordedEntryFeatureFlagsToSnapshot(source.plan.featureFlags)
      if (
        activeFlags === undefined ||
        activeFlags.xenonTripleRisk !== planFlags.xenonTripleRisk ||
        activeFlags.xenonObservedRanking !== planFlags.xenonObservedRanking
      )
        return yield* unavailable('Feature flags differ from the admitted batch')
    }
    const history = source.plan.sessionReentry
    if (isXenonSessionReentryGateProtocol(source.observation.protocol)) {
      const resolved = yield* resolveCausalSessionReentry({
        ...(history === undefined ? {} : { sessionIncompleteSymbols: history.sessionIncompleteSymbols }),
        ...pickSessionReentrySourceOptions(options),
        brokerOrders: source.observation.portfolio.brokerState.orders,
        sessionDate: source.observation.snapshot.manifest.sessionDate,
        accountId: source.observation.portfolio.brokerState.account.accountId,
        cutoffAt: source.observation.snapshot.manifest.observedAt,
        feeModel: source.observation.protocol.executionModel,
      })
      if (!canonicalJsonEqualV1(resolved, history ?? { sessionClosedRoundTrips: [], sessionIncompleteSymbols: [] }))
        return yield* unavailable('Session reentry history differs from the admitted batch')
    }
    const installedSetupCandidates = new Map<string, SetupCandidateNumericalContext>()
    for (const candidate of source.evidence.batchPlan.candidates) {
      if (candidate.status !== JevCandidatePlanStatus.Requested) continue
      const raw = candidate.request.request.numericalState['setupCandidate']
      if (raw !== undefined) {
        installedSetupCandidates.set(candidate.symbol, yield* decodeSetupCandidateNumericalContext(raw))
      }
    }
    const selectionOptions: InternalSelectJevEntryOptions = {
      ...(isLegacyXenonBatchPlan(source.preparedPlan) ? { legacyXenonPlan: true } : {}),
      ...(options?.featureFlags === undefined ? {} : { featureFlags: options.featureFlags }),
      ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
      ...(installedSetupCandidates.size === 0 ? {} : { installedSetupCandidates }),
      ...history,
    }
    const rawSelection = yield* selectJevEntryCandidates(
      source.observation,
      source.inferences,
      source.evidence.batchPlan.candidates.filter(
        (candidate) =>
          candidate.status === JevCandidatePlanStatus.Requested ||
          candidate.reason === JevEntryExclusion.DeterministicSignal,
      ),
      selectionOptions,
    )
    const selection = usesSetupPolicyBinding(source.observation.protocol)
      ? {
          ...rawSelection,
          selected: yield* Result.all(
            rawSelection.selected.map((entry) =>
              Result.gen(function* () {
                const candidate = source.evidence.batchPlan.candidates.find(
                  (item) => item.status === JevCandidatePlanStatus.Requested && item.symbol === entry.symbol,
                )
                if (candidate === undefined || candidate.status !== JevCandidatePlanStatus.Requested) {
                  return yield* unavailable('Selected setup-policy-bound symbol has no matching sealed request')
                }
                const requestBinding = extractSetupBindingFromNumericalState(candidate.request.request.numericalState)
                if (requestBinding === undefined) {
                  return yield* unavailable('Selected setup-policy-bound request is missing setupBinding')
                }
                const inference = source.inferences.find(
                  (item) => item.symbol === entry.symbol && item.requestId === candidate.request.requestId,
                )
                if (inference === undefined) {
                  return yield* unavailable('Selected setup-policy-bound answer does not match the planned requestId')
                }
                return {
                  ...entry,
                  exitPlan: {
                    ...entry.exitPlan,
                    setupBinding: bindSetupProposalToBatchRequest(requestBinding, {
                      batchId: source.evidence.batchPlan.batchId,
                      requestId: candidate.request.requestId,
                    }),
                  },
                }
              }),
            ),
          ),
        }
      : rawSelection
    const target = {
      schemaVersion: 'bayn.jev-entry-target.v7' as const,
      strategy: 'jev' as const,
      ...(yield* makeChartEntryTargetMaterial(source, selection)),
      ...(activeFlags === undefined ? {} : { featureFlags: formatRecordedEntryFeatureFlags(activeFlags) }),
      ...(history === undefined || history.sessionClosedRoundTrips.length === 0
        ? {}
        : { sessionClosedRoundTrips: history.sessionClosedRoundTrips }),
    }
    ownedEntryTargetSlot.attach(target, { policyVersionHash: entryTargetPolicyVersionHash(options) })
    return freezeEvidence(target)
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev entry target could not be derived', cause })))

export const decideJevEntry = (input: unknown, options?: JevEntryDecisionOptions) =>
  reproduceDecisionEvidence(input, JevBatchPlanVersion.V8, options).pipe(
    Result.flatMap((source) => deriveEntryTargetFromSource(source, options)),
    Result.mapError((cause) => new JevContractError({ message: 'Jev entry target could not be derived', cause })),
  )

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
  featureFlags: Schema.optionalKey(RecordedEntryFeatureFlagsSchema),
  sessionClosedRoundTrips: Schema.optionalKey(SessionClosedRoundTripsSchema),
  evidence: JevDecisionEvidenceSchema,
}

const TargetBase = Schema.Struct({
  schemaVersion: Schema.Literal('bayn.jev-entry-target.v7'),
  strategy: Schema.Literal('jev'),
  ...ChartEntryTargetFields,
})
const decodeTargetBase = Schema.decodeUnknownResult(TargetBase, strictParseOptions)

export interface EntryTargetValidationPolicyOptions {
  readonly servingPolicy?: CompiledServingPolicy<AnySetupDefinition>
}

const entryTargetPolicyVersionHash = (options?: EntryTargetValidationPolicyOptions): string =>
  (options?.servingPolicy ?? incumbentXenonServingPolicy).policyVersionHash

// Retain only successful full-content fingerprints scoped by serving policy, never caller-owned evidence.
// Interleaved active/recovery targets must not evict one another on every check.
const verifiedEntryTargetHashes = new Set<string>()
const ownedEntryTargetSlot = createInternalSlot<{ readonly policyVersionHash: string }>('bayn.jev.ownedEntryTarget')
const verifiedFrozenEntryTargetHashSlot = createInternalSlot<{
  readonly hash: string
  readonly policyVersionHash: string
}>('bayn.jev.verifiedFrozenEntryTargetHash')

const recordVerifiedEntryTargetHash = (fingerprint: string, policyVersionHash: string): void => {
  const key = `${policyVersionHash}:${fingerprint}`
  verifiedEntryTargetHashes.delete(key)
  verifiedEntryTargetHashes.add(key)
  if (verifiedEntryTargetHashes.size > 64) {
    const oldest = verifiedEntryTargetHashes.values().next().value
    if (oldest !== undefined) verifiedEntryTargetHashes.delete(oldest)
  }
}

export const isOwnedJevEntryTarget = (
  value: unknown,
  options?: EntryTargetValidationPolicyOptions,
): value is JevEntryTarget =>
  isFrozenEvidence(value) &&
  ownedEntryTargetSlot.get(value)?.policyVersionHash === entryTargetPolicyVersionHash(options)

export const verifiedJevEntryTargetHash = (
  value: unknown,
  options?: EntryTargetValidationPolicyOptions,
): string | undefined => {
  if (!isFrozenEvidence(value)) return undefined
  const expectedPolicyHash = entryTargetPolicyVersionHash(options)
  const slotted = verifiedFrozenEntryTargetHashSlot.get(value)
  if (slotted !== undefined) {
    return slotted.policyVersionHash === expectedPolicyHash ? slotted.hash : undefined
  }
  if (!isOwnedJevEntryTarget(value, options)) return undefined
  const hashed = warmFrozenCanonicalHashV1Result(value)
  if (Result.isFailure(hashed)) return undefined
  recordVerifiedEntryTargetHash(hashed.success, expectedPolicyHash)
  return hashed.success
}

// Only called by the private decision-construction worker transport after the parent
// proved `isOwnedJevEntryTarget` on its immutable `decideJevEntry` output.
export const retainOwnedWorkerEntryTarget = (
  input: unknown,
  options?: EntryTargetValidationPolicyOptions,
): JevEntryTarget | undefined => {
  const decoded = decodeTargetBase(input)
  if (Result.isFailure(decoded)) return undefined
  const target = decoded.success
  freezeEvidence(target.evidence)
  const fingerprint = canonicalHashV1Result(target)
  if (Result.isFailure(fingerprint)) return undefined
  const policyVersionHash = entryTargetPolicyVersionHash(options)
  verifiedFrozenEntryTargetHashSlot.attach(target, { hash: fingerprint.success, policyVersionHash })
  freezeEvidence(target)
  if (!isFrozenEvidence(target)) return undefined
  recordVerifiedEntryTargetHash(fingerprint.success, policyVersionHash)
  return target
}

// Only called by the private decision-construction worker transport after the parent
// proved `isOwnedJevEntryTarget` and supplied the exact canonical UTF-8 bytes and SHA-256 hash.
export const retainCompactOwnedWorkerEntryTarget = (
  input: unknown,
  canonicalUtf8Bytes: Uint8Array,
  expectedHash: string,
  options?: EntryTargetValidationPolicyOptions,
): JevEntryTarget | undefined => {
  if (!(canonicalUtf8Bytes instanceof Uint8Array) || typeof expectedHash !== 'string') return undefined
  if (sha256(canonicalUtf8Bytes) !== expectedHash) return undefined
  const decoded = decodeTargetBase(input)
  if (Result.isFailure(decoded)) return undefined
  const target = decoded.success
  const policyVersionHash = entryTargetPolicyVersionHash(options)
  verifiedFrozenEntryTargetHashSlot.attach(target, { hash: expectedHash, policyVersionHash })
  freezeEvidence(target)
  if (!isFrozenEvidence(target)) return undefined
  if (!attachVerifiedFrozenCanonicalBytes(target, canonicalUtf8Bytes, expectedHash)) return undefined
  recordVerifiedEntryTargetHash(expectedHash, policyVersionHash)
  return target
}

export interface VerifiedJevTargetCapture {
  target: object | undefined
  targetHash: string | undefined
  source: VerifiedJevDecisionEvidence | undefined
}

let activeJevTargetCapture: VerifiedJevTargetCapture | undefined

/** Synchronously capture the verified evidence and hash produced during a single JevEntryTargetSchema decode. */
export const withVerifiedJevTargetCapture = <A>(
  run: (capture: VerifiedJevTargetCapture) => A,
): { readonly result: A; readonly capture: VerifiedJevTargetCapture } => {
  const capture: VerifiedJevTargetCapture = { target: undefined, targetHash: undefined, source: undefined }
  const previous = activeJevTargetCapture
  activeJevTargetCapture = capture
  try {
    return { result: run(capture), capture }
  } finally {
    activeJevTargetCapture = previous
  }
}

export const makeJevEntryTargetSchema = (options?: EntryTargetValidationPolicyOptions) => {
  const policyVersionHash = entryTargetPolicyVersionHash(options)
  return TargetBase.check(
    Schema.makeFilter((target) => {
      const capture = activeJevTargetCapture
      // Audit replay always reproduces the evidence. Defer its full target hash until that evidence is immutable.
      const admissionHash = capture === undefined ? canonicalHashV1Result(target) : undefined
      const cacheKey =
        admissionHash !== undefined && Result.isSuccess(admissionHash)
          ? `${policyVersionHash}:${admissionHash.success}`
          : undefined
      if (cacheKey !== undefined && verifiedEntryTargetHashes.delete(cacheKey)) {
        verifiedEntryTargetHashes.add(cacheKey)
        return []
      }
      const { evidence, ...material } = target
      // The schema decoded these orders. Reuse their canonical bytes for the observation, target and planner checks.
      if (capture !== undefined) freezeEvidence(evidence.observation.portfolio.brokerState.orders)
      const replayFlags =
        target.featureFlags === undefined ? undefined : recordedEntryFeatureFlagsToSnapshot(target.featureFlags)
      const replayOptions: JevEntryDecisionOptions = {
        ...(replayFlags === undefined ? {} : { featureFlags: replayFlags }),
        ...(target.sessionClosedRoundTrips === undefined
          ? {}
          : { sessionClosedRoundTrips: target.sessionClosedRoundTrips }),
        ...(options?.servingPolicy === undefined ? {} : { servingPolicy: options.servingPolicy }),
      }
      const verifiedSource = reproduceDecodedDecisionEvidence(evidence, JevBatchPlanVersion.V8, replayOptions)
      const reproduced = verifiedSource.pipe(
        Result.flatMap((source) => deriveEntryTargetFromSource(source, replayOptions)),
        Result.flatMap(({ evidence: _, ...derived }) => canonicalHashV1Result(derived)),
      )
      const supplied = canonicalHashV1Result(material)
      if (
        Result.isSuccess(verifiedSource) &&
        Result.isSuccess(reproduced) &&
        Result.isSuccess(supplied) &&
        reproduced.success === supplied.success
      ) {
        const fingerprint = admissionHash ?? canonicalHashV1Result(target)
        if (Result.isSuccess(fingerprint)) {
          recordVerifiedEntryTargetHash(fingerprint.success, policyVersionHash)
          if (capture !== undefined) {
            capture.target = target
            capture.targetHash = fingerprint.success
            capture.source = verifiedSource.success
          }
        }
        return []
      }
      return [{ path: ['evidence'], issue: 'complete recorded candidate evidence must reproduce the exact Jev target' }]
    }),
  )
}

export const JevEntryTargetSchema = makeJevEntryTargetSchema()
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
  decide: ({ market, ...options }) =>
    Result.gen(function* () {
      const expected = yield* canonicalHashV1Result(protocol)
      const actual = yield* canonicalHashV1Result(market.observation.protocol)
      if (expected !== actual) return yield* unavailable('Jev observation protocol differs from the active strategy')
      return yield* decideJevEntry(market, pickJevTradingSignalOptions(options))
    }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Jev strategy decision failed', cause }))),
})

export function makeJevDefinition(protocol: JevProtocol): ReturnType<typeof makeChartDefinition> {
  return makeChartDefinition(protocol)
}
