import {
  isJevProtocolV48,
  isJevProtocolV52OrNewer,
  isJevProtocolV54,
  usesTimedAlphaFilter,
  usesRetainedObstructionNoul,
} from './protocol-features'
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
import { TechnicalReadiness } from '../market-data/features/feature-core'
import { instrumentMarket, MarketKind } from '../instruments'
import { IsoDateSchema, Sha256Schema, SymbolSchema, UtcInstantSchema, strictParseOptions } from '../schemas'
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
  type PreparedJevBatch,
} from './trading-signals'
import { JevCandidatePlanStatus } from './batch'
import { JevFundedExitPlanSchema, type JevFundedExitPlan } from './strategy-exit-plan'
import { jevExitLimitValue } from './liquidation-economics'
import { nativeEntryProposalExitPlan, isShortEntryProposal, type NativeEntryProposal } from './native-entry-proposal'
import { portfolioRiskClusterForSymbol } from './portfolio-risk-allocator'
import { shortCoverCostMicros } from './short-entry'
import { ShortFundedExitPlanSchema, type ShortFundedExitPlan } from './short-exit-plan'
import {
  jevEquityEntryCutoffMs,
  portfolioRiskPolicyForProtocol,
  targetExtensionMultiplierBpsForProtocol,
  tradeAnchoredEntryPolicyForProtocol,
  v51ProtectiveStopLimitSlippageBps,
  v54OpenDelayMinutes,
  v54ProfitTargetBps,
  v54ProtectiveStopBps,
  v54VwapRegimePullbackPolicy,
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
        const leftScore = left.compositeRank * leftCappedGain * right.modeledLossMicros
        const rightScore = right.compositeRank * rightCappedGain * left.modeledLossMicros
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

const snapshotSymbolLatestCloseMicros = (
  bars: readonly { readonly symbol: string; readonly eventAt: string; readonly close: number }[],
  symbol: string,
): bigint | undefined => {
  let latestMs = -Infinity
  let latestClose: number | undefined
  for (const bar of bars) {
    if (bar.symbol !== symbol) continue
    const eventMs = Date.parse(bar.eventAt)
    if (eventMs >= latestMs) {
      latestMs = eventMs
      latestClose = bar.close
    }
  }
  if (latestClose === undefined || !Number.isFinite(latestClose) || latestClose <= 0) return undefined
  return BigInt(Math.round(latestClose * 1_000_000))
}

const snapshotSymbolVwapMicros = (
  snapshot: Pick<
    Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['observation']['snapshot'],
    'manifest' | 'bars'
  >,
  symbol: string,
): bigint | undefined => {
  const streaming = snapshot.manifest.streaming
  if (streaming.schemaVersion === 'bayn.streaming-input-cut.v1' && streaming.technical !== undefined) {
    let bestBucketMs = -Infinity
    let bestValue: bigint | undefined
    for (const receipt of streaming.technical.features) {
      const material = receipt.value.material
      if (material.symbol !== symbol) continue
      const vwap = material.values.vwapSessionPriceMicros
      if (vwap.status !== TechnicalReadiness.Ready || vwap.value === null || !/^[1-9][0-9]*$/.test(vwap.value)) continue
      const bucketMs = material.windowEndMs
      if (bucketMs >= bestBucketMs) {
        bestBucketMs = bucketMs
        bestValue = BigInt(vwap.value)
      }
    }
    if (bestValue !== undefined) return bestValue
  }
  const symbolBars = snapshot.bars
    .filter((bar) => bar.symbol === symbol)
    .toSorted((left, right) => Date.parse(left.eventAt) - Date.parse(right.eventAt))
    .slice(-v54VwapRegimePullbackPolicy.fallbackRollingVwapBars)
  if (symbolBars.length === 0) return undefined
  let pvSum = 0
  let volSum = 0
  for (const bar of symbolBars) {
    const typical = (bar.high + bar.low + bar.close) / 3
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0
    pvSum += typical * vol
    volSum += vol
  }
  const vwap = volSum > 0 ? pvSum / volSum : symbolBars.at(-1)!.close
  if (!Number.isFinite(vwap) || vwap <= 0) return undefined
  return BigInt(Math.round(vwap * 1_000_000))
}

export const passesV54VwapRegimePullbackGate = (
  snapshot: Pick<
    Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['observation']['snapshot'],
    'manifest' | 'bars'
  >,
  symbol: string,
  direction: 'LONG' | 'SHORT',
): boolean => {
  const qqqCloseMicros = snapshotSymbolLatestCloseMicros(snapshot.bars, v54VwapRegimePullbackPolicy.benchmarkSymbol)
  const qqqVwapMicros = snapshotSymbolVwapMicros(snapshot, v54VwapRegimePullbackPolicy.benchmarkSymbol)
  const symCloseMicros = snapshotSymbolLatestCloseMicros(snapshot.bars, symbol)
  const symVwapMicros = snapshotSymbolVwapMicros(snapshot, symbol)
  if (
    qqqCloseMicros === undefined ||
    qqqVwapMicros === undefined ||
    symCloseMicros === undefined ||
    symVwapMicros === undefined
  )
    return false
  return direction === 'LONG'
    ? qqqCloseMicros > qqqVwapMicros && symCloseMicros <= symVwapMicros
    : qqqCloseMicros < qqqVwapMicros && symCloseMicros >= symVwapMicros
}

const exitPlanForProtocol = (
  protocol: JevProtocolMaterial,
  proposal: NativeEntryProposal,
): Result.Result<JevFundedExitPlan | ShortFundedExitPlan, JevContractError> =>
  Result.gen(function* () {
    const basePlan = nativeEntryProposalExitPlan(proposal)
    if (isJevProtocolV54(protocol)) {
      const stopBps = BigInt(v54ProtectiveStopBps)
      const collarBps = BigInt(v51ProtectiveStopLimitSlippageBps)
      const targetBps = BigInt(v54ProfitTargetBps)
      if (isShortEntryProposal(proposal)) {
        const shortPlan = basePlan as ShortFundedExitPlan
        const entryRef = BigInt(proposal.minimumEntryPriceMicros)
        const stopPrice = quantizeInstrumentPriceMicros(
          proposal.symbol,
          (entryRef * (10_000n + stopBps) + 9_999n) / 10_000n,
          'UP',
        )
        const stopLimit = quantizeInstrumentPriceMicros(
          proposal.symbol,
          (stopPrice * (10_000n + collarBps) + 9_999n) / 10_000n,
          'UP',
        )
        const profitLimit = quantizeInstrumentPriceMicros(
          proposal.symbol,
          (entryRef * (10_000n - targetBps)) / 10_000n,
          'UP',
        )
        if (profitLimit <= 0n || profitLimit >= entryRef || stopPrice <= entryRef || stopLimit < stopPrice)
          return shortPlan
        const qty = BigInt(proposal.funding.maximumQuantityAtoms)
        const stopCover = yield* shortCoverCostMicros({
          protocol,
          symbol: proposal.symbol,
          feeAt: proposal.sourceEndAt,
          quantityAtoms: qty,
          priceMicros: stopLimit,
        })
        const targetCover = yield* shortCoverCostMicros({
          protocol,
          symbol: proposal.symbol,
          feeAt: proposal.sourceEndAt,
          quantityAtoms: qty,
          priceMicros: profitLimit,
        })
        const proceeds = BigInt(proposal.funding.saleNetProceedsMicros)
        const stopPnl = proceeds - stopCover
        const targetPnl = proceeds - targetCover
        if (stopPnl >= 0n || targetPnl <= 0n) return shortPlan
        return {
          ...shortPlan,
          levels: {
            ...shortPlan.levels,
            stopPriceMicros: stopPrice.toString(),
            stopLimitPriceMicros: stopLimit.toString(),
            profitLimitPriceMicros: profitLimit.toString(),
          },
          estimatedStopPnlMicros: stopPnl.toString(),
          estimatedTargetPnlMicros: targetPnl.toString(),
        } satisfies ShortFundedExitPlan
      }
      const longPlan = basePlan as JevFundedExitPlan
      const entryRef = BigInt(proposal.maximumEntryPriceMicros)
      const stopPrice = quantizeInstrumentPriceMicros(
        proposal.symbol,
        (entryRef * (10_000n - stopBps)) / 10_000n,
        'DOWN',
      )
      const stopLimit = quantizeInstrumentPriceMicros(
        proposal.symbol,
        (stopPrice * (10_000n - collarBps)) / 10_000n,
        'DOWN',
      )
      const profitLimit = quantizeInstrumentPriceMicros(
        proposal.symbol,
        (entryRef * (10_000n + targetBps)) / 10_000n,
        'DOWN',
      )
      if (stopLimit <= 0n || stopLimit > stopPrice || stopPrice >= entryRef || profitLimit <= entryRef) return longPlan
      const qty = BigInt(proposal.funding.receivedQuantityAtoms)
      const stopValue = yield* jevExitLimitValue({
        protocol,
        feeAt: proposal.sourceEndAt,
        symbol: proposal.symbol,
        quantityAtoms: qty,
        limitPriceMicros: stopLimit,
      })
      const targetValue = yield* jevExitLimitValue({
        protocol,
        feeAt: proposal.sourceEndAt,
        symbol: proposal.symbol,
        quantityAtoms: qty,
        limitPriceMicros: profitLimit,
      })
      const cost = BigInt(proposal.funding.acquisitionCostMicros)
      if (stopValue.conservativeNetMicros >= cost || targetValue.conservativeNetMicros <= cost) return longPlan
      return {
        ...longPlan,
        levels: {
          ...longPlan.levels,
          stopPriceMicros: stopPrice.toString(),
          stopLimitPriceMicros: stopLimit.toString(),
          profitLimitPriceMicros: profitLimit.toString(),
        },
        estimatedStopNetMicros: stopValue.conservativeNetMicros.toString(),
        estimatedTargetNetMicros: targetValue.conservativeNetMicros.toString(),
      } satisfies JevFundedExitPlan
    }
    const multiplierBps = BigInt(targetExtensionMultiplierBpsForProtocol(protocol))
    if (multiplierBps === 10_000n) return basePlan
    if (isShortEntryProposal(proposal)) {
      const shortPlan = basePlan as ShortFundedExitPlan
      const entryRef = BigInt(proposal.minimumEntryPriceMicros)
      const origTarget = BigInt(proposal.profitLimitPriceMicros)
      const rawExtended = entryRef - ((entryRef - origTarget) * multiplierBps) / 10_000n
      if (rawExtended <= 0n) return shortPlan
      const quantized = quantizeInstrumentPriceMicros(proposal.symbol, rawExtended, 'UP')
      const extendedTarget = quantized > 0n && quantized < origTarget ? quantized : origTarget
      if (extendedTarget === origTarget) return shortPlan
      const coverCost = yield* shortCoverCostMicros({
        protocol,
        symbol: proposal.symbol,
        feeAt: proposal.sourceEndAt,
        quantityAtoms: BigInt(proposal.funding.maximumQuantityAtoms),
        priceMicros: extendedTarget,
      })
      const extendedTargetPnl = BigInt(proposal.funding.saleNetProceedsMicros) - coverCost
      if (extendedTargetPnl <= 0n) return shortPlan
      return {
        ...shortPlan,
        levels: {
          ...shortPlan.levels,
          profitLimitPriceMicros: extendedTarget.toString(),
        },
        estimatedTargetPnlMicros: extendedTargetPnl.toString(),
      } satisfies ShortFundedExitPlan
    }
    const longPlan = basePlan as JevFundedExitPlan
    const entryRef = BigInt(proposal.maximumEntryPriceMicros)
    const origTarget = BigInt(proposal.profitLimitPriceMicros)
    const rawExtended = entryRef + ((origTarget - entryRef) * multiplierBps) / 10_000n
    const quantized = quantizeInstrumentPriceMicros(proposal.symbol, rawExtended, 'DOWN')
    const extendedTarget = quantized > origTarget ? quantized : origTarget
    if (extendedTarget === origTarget) return longPlan
    const targetValue = yield* jevExitLimitValue({
      protocol,
      feeAt: proposal.sourceEndAt,
      symbol: proposal.symbol,
      quantityAtoms: BigInt(proposal.funding.receivedQuantityAtoms),
      limitPriceMicros: extendedTarget,
    })
    if (targetValue.conservativeNetMicros <= BigInt(proposal.funding.acquisitionCostMicros)) return longPlan
    return {
      ...longPlan,
      levels: {
        ...longPlan.levels,
        profitLimitPriceMicros: extendedTarget.toString(),
      },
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
  },
  inferences: Result.Result.Success<ReturnType<typeof reproduceDecisionEvidence>>['inferences'],
  requests: readonly {
    readonly symbol: string
    readonly status: JevCandidatePlanStatus.Requested
  }[],
) =>
  Result.gen(function* () {
    const entryPlanRejections: Record<string, 'UNSUPPORTED_OR_UNCERTAIN_JUDGMENTS' | 'NO_FUNDED_CANDIDATES'> = {}
    if (isJevProtocolV54(observation.protocol) && !isContinuousMarket(observation.snapshot.manifest.calendar)) {
      const session = regularEquitySessions(observation.snapshot.manifest.calendar).find(
        (value) => value.date === observation.snapshot.manifest.sessionDate,
      )
      if (
        session !== undefined &&
        Date.parse(observation.snapshot.manifest.observedAt) < Date.parse(session.openAt) + v54OpenDelayMinutes * 60_000
      ) {
        return { entryPlanRejections, selected: [] }
      }
    }
    const eligible: (SupportedEntryCandidate & { readonly proposal: NativeEntryProposal })[] = []
    for (const { symbol, inference } of inferences) {
      const quote = observation.snapshot.latestQuotes[symbol]
      const candidate = requests.find((entry) => entry.symbol === symbol)
      if (quote === undefined || candidate === undefined)
        return yield* unavailable('Entry inference has no verified quote or sealed source request')
      const disposition = inference.handoff.disposition
      if (disposition.status === 'SOURCE_INFEASIBLE' || disposition.status === 'NO_FUNDED_PROPOSALS') {
        entryPlanRejections[symbol] = 'NO_FUNDED_CANDIDATES'
        continue
      }
      if (disposition.status !== 'READY' || inference.jev.status !== 'RECEIVED')
        return yield* unavailable('Entry inference has no complete source-bound provider judgments')
      const evaluation = yield* evaluateSupportedEntryProposals({
        proposals: disposition.evaluation.proposals,
        verifiedRequest: disposition.jevRequest,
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
        if (
          isJevProtocolV54(observation.protocol) &&
          !passesV54VwapRegimePullbackGate(
            observation.snapshot,
            symbol,
            isShortEntryProposal(proposal) ? 'SHORT' : 'LONG',
          )
        )
          continue
        eligible.push({
          symbol,
          proposalId: proposal.proposalId,
          structuralSupport,
          ...(compositeRank === undefined ? {} : { compositeRank }),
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
    const headroomForCandidate = (
      direction: 'LONG' | 'SHORT',
      proposal: (typeof eligible)[number]['proposal'],
    ): number => {
      if (!v52Concurrent || equityMicros <= 0n) return 1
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
      if (exposureHeadroomMicros <= 0n) return 0
      const levels = nativeEntryProposalExitPlan(proposal).levels
      const entryPriceMicros =
        'minimumEntryPriceMicros' in levels
          ? BigInt(levels.minimumEntryPriceMicros)
          : BigInt(levels.maximumEntryPriceMicros)
      const stopPriceMicros = BigInt(levels.stopPriceMicros)
      const perShareRiskMicros = isJevProtocolV54(observation.protocol)
        ? (entryPriceMicros * BigInt(v54ProtectiveStopBps) + 9_999n) / 10_000n
        : isShortEntryProposal(proposal)
          ? stopPriceMicros - entryPriceMicros
          : entryPriceMicros - stopPriceMicros
      if (perShareRiskMicros <= 0n || entryPriceMicros <= 0n) return 0
      const maxRiskShares = remainingOpenRiskMicros / perShareRiskMicros
      const maxExposureShares = exposureHeadroomMicros / entryPriceMicros
      const allowedShares = maxRiskShares < maxExposureShares ? maxRiskShares : maxExposureShares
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
    const filteredEligible = v52Concurrent
      ? eligible.filter((candidate) => {
          if (heldSymbols.has(candidate.symbol)) return false
          const direction = isShortEntryProposal(candidate.proposal) ? 'SHORT' : 'LONG'
          const cluster = portfolioRiskClusterForSymbol(candidate.symbol)
          if (cluster !== undefined) {
            const existingCount = heldClusterDirectionCounts.get(`${cluster}:${direction}`) ?? 0
            if (existingCount >= portfolioRiskPolicy.maxSameDirectionPerCluster) return false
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
      ranked.map(({ symbol, proposal }) =>
        exitPlanForProtocol(observation.protocol, proposal).pipe(
          Result.map((exitPlan) => {
            const direction = isShortEntryProposal(proposal) ? 'SHORT' : 'LONG'
            const rawWeight = proposal.funding.maximumTargetWeight
            const cappedWeight = v52Concurrent
              ? Math.min(rawWeight, headroomForCandidate(direction, proposal))
              : rawWeight
            return {
              symbol,
              weight: cappedWeight * (direction === 'SHORT' ? -1 : 1),
              exitPlan,
            }
          }),
        ),
      ),
    )
    return {
      entryPlanRejections,
      selected,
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
  },
) =>
  Result.gen(function* () {
    const { evidence, observation, calendar } = source
    const { entryPlanRejections, selected } = selection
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
      source.evidence.batchPlan.candidates.filter((candidate) => candidate.status === JevCandidatePlanStatus.Requested),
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
  targetWeights: Schema.Record(SymbolSchema, Schema.Finite.check(Schema.isBetween({ minimum: -1.5, maximum: 1.5 }))),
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
