import { Result } from 'effect'

import { canonicalHashV1Result } from '../hash'
import { JevContractError } from './contract'
import { jevProtectiveQuoteIsFresh, reproducePositionQuote } from './exit'
import { isShortExitPlan } from '../strategy/funded-exit-plan'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import { JevEntryExclusion } from './batch'
import { isJevProtocolV52OrNewer } from './protocol-features'
import { jevEntryQuoteExclusion } from './trading-signals'
import type { IntradayQuote, IntradayTrade } from '../market-data/intraday/model'
import { priceNumberToMicros } from '../strategy/execution-model/fixed-point'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '../market-data/intraday/time'

export const JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS = 15 as const

export type JevEntryEvidenceDriftTargetScope = 'v59_xenon' | 'composite_non_xenon'

export type JevEntryEvidenceDriftReversalScope = 'xenon_p2_midday_only' | 'all_target_plans'

export interface JevEntryEvidenceDriftPolicy {
  readonly policyId: 'jev-v59-evidence-drift-p2-reversal.v1' | 'jev-composite-reversal-drift.v1'
  readonly targetScope: JevEntryEvidenceDriftTargetScope
  readonly maximumTightQuoteSpreadBps: number
  readonly enforceSpreadImmuneChase: boolean
  readonly maximumChaseDriftBps: number | null
  readonly reversalScope: JevEntryEvidenceDriftReversalScope
  readonly maximumReversalDriftBps: number | null
  readonly enforceOriginatingSignalBarReversal: boolean
}

export const v59EvidenceDriftP2ReversalPolicy: JevEntryEvidenceDriftPolicy = Object.freeze({
  policyId: 'jev-v59-evidence-drift-p2-reversal.v1',
  targetScope: 'v59_xenon',
  maximumTightQuoteSpreadBps: JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS,
  enforceSpreadImmuneChase: true,
  maximumChaseDriftBps: 10,
  reversalScope: 'xenon_p2_midday_only',
  maximumReversalDriftBps: 10,
  enforceOriginatingSignalBarReversal: true,
})

export const JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION = 'bayn.jev-entry-evidence-shadow-candidate.v1' as const
export const JEV_ENTRY_EVIDENCE_SHADOW_COMPARISON_SCHEMA_VERSION =
  'bayn.jev-entry-evidence-shadow-comparison.v1' as const

export type JevEntryEvidenceShadowCandidateId =
  | 'jev-v59-evidence-drift-p2-reversal.v1'
  | 'jev-composite-reversal-drift.v1'

export type JevEntryEvidenceShadowTargetScope = 'v59_xenon' | 'composite_non_xenon'

export type JevEntryEvidenceShadowReversalScope = 'xenon_p2_midday_only' | 'all_target_plans'

export interface JevEntryEvidenceShadowCandidateSpec {
  readonly schemaVersion: typeof JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION
  readonly candidateId: JevEntryEvidenceShadowCandidateId
  readonly mode: 'shadow'
  readonly grantsLiveCapitalAuthority: false
  readonly targetScope: JevEntryEvidenceShadowTargetScope
  readonly maximumTightQuoteSpreadBps: number
  readonly enforceSpreadImmuneChase: boolean
  readonly maximumChaseDriftBps: number | null
  readonly reversalScope: JevEntryEvidenceShadowReversalScope
  readonly maximumReversalDriftBps: number | null
  readonly enforceOriginatingSignalBarReversal: boolean
}

export interface JevEntryEvidenceShadowCandidate extends JevEntryEvidenceShadowCandidateSpec {
  readonly policyHash: string
}

const makeShadowCandidate = (spec: JevEntryEvidenceShadowCandidateSpec): JevEntryEvidenceShadowCandidate =>
  Object.freeze({
    ...spec,
    policyHash: Result.getOrThrow(canonicalHashV1Result(spec)),
  })

export const v59EvidenceDriftP2ReversalShadowCandidate = makeShadowCandidate({
  schemaVersion: JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION,
  candidateId: 'jev-v59-evidence-drift-p2-reversal.v1',
  mode: 'shadow',
  grantsLiveCapitalAuthority: false,
  targetScope: 'v59_xenon',
  maximumTightQuoteSpreadBps: JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS,
  enforceSpreadImmuneChase: true,
  maximumChaseDriftBps: 10,
  reversalScope: 'xenon_p2_midday_only',
  maximumReversalDriftBps: 10,
  enforceOriginatingSignalBarReversal: true,
})

export const compositeReversalDriftShadowCandidate = makeShadowCandidate({
  schemaVersion: JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION,
  candidateId: 'jev-composite-reversal-drift.v1',
  mode: 'shadow',
  grantsLiveCapitalAuthority: false,
  targetScope: 'composite_non_xenon',
  maximumTightQuoteSpreadBps: JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS,
  enforceSpreadImmuneChase: false,
  maximumChaseDriftBps: null,
  reversalScope: 'all_target_plans',
  maximumReversalDriftBps: 10,
  enforceOriginatingSignalBarReversal: false,
})

export const jevEntryEvidenceShadowCandidates = Object.freeze({
  [v59EvidenceDriftP2ReversalShadowCandidate.candidateId]: v59EvidenceDriftP2ReversalShadowCandidate,
  [compositeReversalDriftShadowCandidate.candidateId]: compositeReversalDriftShadowCandidate,
})

export const verifyJevEntryEvidenceShadowCandidate = (
  candidate: JevEntryEvidenceShadowCandidate,
): Result.Result<JevEntryEvidenceShadowCandidate, JevContractError> =>
  Result.gen(function* () {
    if (candidate.schemaVersion !== JEV_ENTRY_EVIDENCE_SHADOW_CANDIDATE_SCHEMA_VERSION) {
      return yield* Result.fail(
        new JevContractError({ message: 'Entry evidence shadow candidate schemaVersion is invalid' }),
      )
    }
    if (candidate.mode !== 'shadow' || candidate.grantsLiveCapitalAuthority !== false) {
      return yield* Result.fail(
        new JevContractError({ message: 'Entry evidence shadow candidate must be shadow-only without live authority' }),
      )
    }
    const registered = (
      jevEntryEvidenceShadowCandidates as Readonly<Record<string, JevEntryEvidenceShadowCandidate | undefined>>
    )[candidate.candidateId]
    if (registered === undefined) {
      return yield* Result.fail(
        new JevContractError({ message: `Unknown entry evidence shadow candidate: ${candidate.candidateId}` }),
      )
    }
    const { policyHash, ...spec } = candidate
    const hashed = yield* canonicalHashV1Result(spec).pipe(
      Result.mapError(
        (cause) => new JevContractError({ message: 'Failed to hash entry evidence shadow candidate', cause }),
      ),
    )
    if (hashed !== policyHash || hashed !== registered.policyHash) {
      return yield* Result.fail(
        new JevContractError({
          message: `Entry evidence shadow candidate ${candidate.candidateId} failed policyHash verification`,
        }),
      )
    }
    return registered
  })

export type JevEntryEvidenceDriftFailureKind =
  | 'POST_OBSERVATION_CHASE'
  | 'POST_OBSERVATION_REVERSAL'
  | 'SIGNAL_BAR_REVERSAL'

export type JevEntryEvidenceDriftAnchorKind = 'tight-quote-midpoint' | 'fresh-trade'

export interface JevEntryEvidenceDriftEvaluation {
  readonly valid: boolean
  readonly kind: JevEntryEvidenceDriftFailureKind | null
  readonly reason: string | null
  readonly observationAnchorKind: JevEntryEvidenceDriftAnchorKind | null
  readonly pricingAnchorKind: JevEntryEvidenceDriftAnchorKind | null
}

const isNonNegativeSafeInteger = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

const tightQuoteMidpointDoubleMicros = (
  quote: IntradayQuote,
  maximumSpreadBps: number,
): Result.Result<bigint | null, JevContractError> =>
  Result.gen(function* () {
    if (quote.bidSize <= 0 || quote.askSize <= 0) return null
    const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
    const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
    if (bid <= 0n || ask < bid) return null
    const doubledMid = bid + ask
    // Spread in bps is 2 * (ask - bid) * 10_000 / (bid + ask), so compare against 20_000n.
    return (ask - bid) * 20_000n <= BigInt(maximumSpreadBps) * doubledMid ? doubledMid : null
  }).pipe(Result.mapError((cause) => new JevContractError({ message: 'Entry drift quote price is invalid', cause })))

export const isXenonMiddayContinuationPlan = (plan: { readonly levels: { readonly source: unknown } }): boolean => {
  const source = plan.levels.source
  return (
    typeof source === 'object' &&
    source !== null &&
    'setup' in source &&
    source.setup === 'XENON_V2D' &&
    'tag' in source &&
    typeof source.tag === 'string' &&
    source.tag.startsWith('P2_')
  )
}

export const latestFreshTradeMicros = (
  trades: readonly IntradayTrade[],
  symbol: string,
  observedAt: string,
  maximumTradeAgeMs: number,
): Result.Result<bigint | undefined, JevContractError> =>
  Result.gen(function* () {
    if (!isNonNegativeSafeInteger(maximumTradeAgeMs)) {
      return yield* Result.fail(
        new JevContractError({ message: 'maximumTradeAgeMs must be a non-negative safe integer' }),
      )
    }
    const maxAgeNanos = millisecondsAsNanos(maximumTradeAgeMs)
    let latest: IntradayTrade | undefined
    for (const trade of trades) {
      if (trade.symbol !== symbol) continue
      if (!Number.isFinite(trade.price) || trade.price <= 0) continue
      if (compareIntradayInstants(trade.eventAt, observedAt) > 0) continue
      if (
        trade.ingestedAt !== undefined &&
        (compareIntradayInstants(trade.ingestedAt, observedAt) > 0 ||
          compareIntradayInstants(trade.ingestedAt, trade.eventAt) < 0)
      ) {
        continue
      }
      const ageNanos = intradayAgeNanos(observedAt, trade.eventAt)
      if (ageNanos < 0n || ageNanos > maxAgeNanos) continue
      if (latest === undefined || compareIntradayInstants(latest.eventAt, trade.eventAt) <= 0) {
        latest = trade
      }
    }
    if (latest === undefined) return undefined
    return yield* priceNumberToMicros(latest.price, 'trade', 'NEAREST').pipe(
      Result.mapError((cause) => new JevContractError({ message: 'Fresh entry drift trade price is invalid', cause })),
    )
  })

export const evaluateJevEntryEvidenceDrift = (input: {
  readonly short: boolean
  readonly maximumChaseDriftBps: number | null
  readonly maximumReversalDriftBps: number | null
  readonly observationQuote: IntradayQuote
  readonly pricingQuote: IntradayQuote
  readonly observationTradeMicros?: bigint
  readonly pricingAnchorMicros?: bigint
  readonly signalBarCloseMicros?: bigint
  readonly maximumTightQuoteSpreadBps?: number
}): Result.Result<JevEntryEvidenceDriftEvaluation, JevContractError> =>
  Result.gen(function* () {
    const tightMaxSpreadBps = input.maximumTightQuoteSpreadBps ?? JEV_ENTRY_DRIFT_TIGHT_QUOTE_MAX_SPREAD_BPS
    if (
      (input.maximumChaseDriftBps !== null && !isNonNegativeSafeInteger(input.maximumChaseDriftBps)) ||
      (input.maximumReversalDriftBps !== null && !isNonNegativeSafeInteger(input.maximumReversalDriftBps)) ||
      !isNonNegativeSafeInteger(tightMaxSpreadBps)
    ) {
      return yield* Result.fail(
        new JevContractError({ message: 'Entry drift thresholds must be non-negative safe integers' }),
      )
    }

    const obsTight = yield* tightQuoteMidpointDoubleMicros(input.observationQuote, tightMaxSpreadBps)
    const obsAnchor: { readonly kind: JevEntryEvidenceDriftAnchorKind; readonly doubledMicros: bigint } | null =
      obsTight !== null
        ? { kind: 'tight-quote-midpoint', doubledMicros: obsTight }
        : input.observationTradeMicros !== undefined && input.observationTradeMicros > 0n
          ? { kind: 'fresh-trade', doubledMicros: input.observationTradeMicros * 2n }
          : null

    const curTight = yield* tightQuoteMidpointDoubleMicros(input.pricingQuote, tightMaxSpreadBps)
    const curAnchor: { readonly kind: JevEntryEvidenceDriftAnchorKind; readonly doubledMicros: bigint } | null =
      curTight !== null
        ? { kind: 'tight-quote-midpoint', doubledMicros: curTight }
        : input.pricingAnchorMicros !== undefined && input.pricingAnchorMicros > 0n
          ? { kind: 'fresh-trade', doubledMicros: input.pricingAnchorMicros * 2n }
          : null

    const observationAnchorKind = obsAnchor?.kind ?? null
    const pricingAnchorKind = curAnchor?.kind ?? null

    if (input.maximumChaseDriftBps !== null && obsAnchor !== null && curAnchor !== null) {
      const adverse = input.short
        ? obsAnchor.doubledMicros - curAnchor.doubledMicros
        : curAnchor.doubledMicros - obsAnchor.doubledMicros
      if (adverse > 0n && adverse * 10_000n > obsAnchor.doubledMicros * BigInt(input.maximumChaseDriftBps)) {
        return {
          valid: false,
          kind: 'POST_OBSERVATION_CHASE',
          reason: 'Xenon entry quote drift',
          observationAnchorKind,
          pricingAnchorKind,
        }
      }
    }

    if (input.maximumReversalDriftBps !== null && obsAnchor !== null && curAnchor !== null) {
      const reversal = input.short
        ? curAnchor.doubledMicros - obsAnchor.doubledMicros
        : obsAnchor.doubledMicros - curAnchor.doubledMicros
      if (reversal > 0n && reversal * 10_000n > obsAnchor.doubledMicros * BigInt(input.maximumReversalDriftBps)) {
        return {
          valid: false,
          kind: 'POST_OBSERVATION_REVERSAL',
          reason: 'Jev post-observation thesis reversal',
          observationAnchorKind,
          pricingAnchorKind,
        }
      }
    }

    if (
      input.maximumReversalDriftBps !== null &&
      input.signalBarCloseMicros !== undefined &&
      input.signalBarCloseMicros > 0n &&
      curAnchor !== null
    ) {
      const barDoubled = input.signalBarCloseMicros * 2n
      const barReversal = input.short ? curAnchor.doubledMicros - barDoubled : barDoubled - curAnchor.doubledMicros
      if (barReversal > 0n && barReversal * 10_000n > barDoubled * BigInt(input.maximumReversalDriftBps)) {
        return {
          valid: false,
          kind: 'SIGNAL_BAR_REVERSAL',
          reason: 'Jev signal-bar thesis reversal',
          observationAnchorKind,
          pricingAnchorKind,
        }
      }
    }

    return {
      valid: true,
      kind: null,
      reason: null,
      observationAnchorKind,
      pricingAnchorKind,
    }
  })

export const jevEligibleEntryBoundaryCrossed = (
  levels: { readonly short: boolean; readonly stopPriceMicros: string; readonly profitLimitPriceMicros: string },
  quote: IntradayQuote,
  allowWideQuoteTwoSidedBoundary = false,
) =>
  Result.gen(function* () {
    // A one-sided IEX widening is not an actionable entry quote; v52 invalidates on wide quotes
    // only when both displayed sides cross the protective stop or profit target.
    const exclusion = yield* jevEntryQuoteExclusion(quote)
    if (exclusion !== null) {
      if (
        !allowWideQuoteTwoSidedBoundary ||
        exclusion !== JevEntryExclusion.Spread ||
        quote.bidSize <= 0 ||
        quote.askSize <= 0
      )
        return false
      const bid = yield* priceNumberToMicros(quote.bidPrice, 'bid', 'DOWN')
      const ask = yield* priceNumberToMicros(quote.askPrice, 'ask', 'UP')
      if (bid <= 0n || ask <= 0n) return false
      const stop = BigInt(levels.stopPriceMicros)
      const profit = BigInt(levels.profitLimitPriceMicros)
      return levels.short
        ? (bid >= stop && ask >= stop) || (bid <= profit && ask <= profit)
        : (bid <= stop && ask <= stop) || (bid >= profit && ask >= profit)
    }
    const price = yield* priceNumberToMicros(
      levels.short ? quote.askPrice : quote.bidPrice,
      levels.short ? 'ask' : 'bid',
      levels.short ? 'UP' : 'DOWN',
    )
    return levels.short
      ? price >= BigInt(levels.stopPriceMicros) || price <= BigInt(levels.profitLimitPriceMicros)
      : price <= BigInt(levels.stopPriceMicros) || price >= BigInt(levels.profitLimitPriceMicros)
  })

/** Cancellation only: reuse the entry's original closing-side stop and target boundaries. */
export const jevPendingEntryBoundaryCrossed = (
  target: ProtectedEntryTarget,
  symbol: string,
  observedAt: string,
  evaluatedAt: string,
  source: Parameters<typeof reproducePositionQuote>[1],
) =>
  Result.gen(function* () {
    const plan = target.exitPolicy.plans[symbol]
    if (plan === undefined || !target.selectedSymbols.includes(symbol))
      return yield* Result.fail(new JevContractError({ message: 'Pending entry requires its selected funded plan' }))
    const protocol = target.evidence.observation.protocol
    const short = isShortExitPlan(plan)
    const { quote } = yield* reproducePositionQuote(
      {
        protocol,
        sessionDate: target.sessionDate,
        observedAt,
        symbol,
        ...(short ? { positionSide: 'SHORT' as const } : {}),
      },
      source,
    )
    if (
      observedAt < target.evidence.decidedAt ||
      evaluatedAt < observedAt ||
      compareIntradayInstants(quote.eventAt, observedAt) > 0
    )
      return yield* Result.fail(
        new JevContractError({ message: 'Pending entry cancellation evidence cannot precede its decision or quote' }),
      )
    if (!jevProtectiveQuoteIsFresh(quote, evaluatedAt, protocol.maximumQuoteAgeMs)) return false
    return yield* jevEligibleEntryBoundaryCrossed({ ...plan.levels, short }, quote, isJevProtocolV52OrNewer(protocol))
  })
