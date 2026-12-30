import { Result, Schema } from 'effect'

import type { BaynFeatureFlags } from '../feature-flags/catalog'
import { IntradaySnapshotPurpose, sameIntradaySource, type IntradayQuote } from '../market-data/intraday/model'
import { intradayInstantNanos } from '../market-data/intraday/time'
import {
  replayWithTrailing5sTradeBuckets,
  trailing5sTradeBucketsForSnapshot,
  type StrategyMarketSnapshot,
} from '../market-data/streaming/snapshot'
import { sameMarketHours } from '../market-hours'
import type { ProtectedEntryTarget } from '../strategy/runtime-decision'
import {
  computeObservedAtr10Bps,
  evaluateObservedP2LegEconomics,
  observedP2ContinuationRejection,
  selectObservedP2Candidates,
  type ObservedP2LegEconomicsRejectionKind,
  type XenonObservedQuote,
} from '../strategy/xenon-intraday-core/observed-ranking'
import {
  defaultXenonIntradayCorePolicy as policy,
  isRollingXenonMinute,
  rollingXenonSchedule,
} from '../strategy/xenon-intraday-core/policy'
import type { XenonOrderSide } from '../strategy/xenon-intraday-core/signals'
import { resolveXenonV59LiveSignalOptions } from './trading-signals'
import { XenonHistorySchema } from './xenon-history'
import {
  extractObservedQuote,
  extractObservedWindowStats,
  indexXenonBarsBySymbol,
  parseUtcNanos,
  xenonCandidateSymbols,
  xenonDecisionWindow,
} from './xenon-signals'

const validHistory = Schema.is(XenonHistorySchema)

export type ObservedP2SubmitBasisRejectionKind =
  | ObservedP2LegEconomicsRejectionKind
  | 'INVALID_WINDOW'
  | 'NON_CAUSAL_SNAPSHOT'
  | 'MISSING_BASIS_SNAPSHOT'
  | 'INCOMPLETE_BASIS_SNAPSHOT'
  | 'MUTATED_SNAPSHOT'
  | 'MISMATCHED_PRICING_BASIS'
  | 'DUPLICATE_ORIGINATING_BAR'
  | 'EXCLUDED_CANDIDATE'
  | 'STALE_OR_NON_CAUSAL_QUOTE'
  | 'CONTINUATION_REJECTED'
  | 'ELIGIBILITY_ERROR'
  | 'BENCHMARK_SIDE_OVERTURNED'
  | 'BASKET_MEMBERSHIP_LOST'

export type ObservedP2SubmitBasisOutcome =
  | { readonly admitted: true }
  | {
      readonly admitted: false
      readonly category: 'contract' | 'stale' | 'ineligible'
      readonly kind: ObservedP2SubmitBasisRejectionKind
      readonly message: string
    }

const fail = (
  category: 'contract' | 'stale' | 'ineligible',
  kind: ObservedP2SubmitBasisRejectionKind,
  message: string,
): ObservedP2SubmitBasisOutcome => ({ admitted: false, category, kind, message })

const compareOffsets = (a: string, b: string): number => {
  const left = BigInt(a)
  const right = BigInt(b)
  return left < right ? -1 : left > right ? 1 : 0
}

const sameQuoteRecord = (a: IntradayQuote, b: IntradayQuote): boolean =>
  a.symbol === b.symbol &&
  a.eventAt === b.eventAt &&
  a.ingestedAt === b.ingestedAt &&
  Object.is(a.bidPrice, b.bidPrice) &&
  Object.is(a.askPrice, b.askPrice) &&
  Object.is(a.bidSize, b.bidSize) &&
  Object.is(a.askSize, b.askSize) &&
  a.sourceTopic === b.sourceTopic &&
  a.sourcePartition === b.sourcePartition &&
  a.sourceOffset === b.sourceOffset

const latestQuoteInRecords = (quotes: readonly IntradayQuote[], symbol: string): IntradayQuote | undefined => {
  let latest: IntradayQuote | undefined
  for (const quote of quotes) {
    if (quote.symbol !== symbol) continue
    if (latest === undefined) {
      latest = quote
      continue
    }
    const leftNanos = intradayInstantNanos(quote.eventAt)
    const rightNanos = intradayInstantNanos(latest.eventAt)
    if (
      leftNanos > rightNanos ||
      (leftNanos === rightNanos &&
        (quote.sourcePartition > latest.sourcePartition ||
          (quote.sourcePartition === latest.sourcePartition &&
            compareOffsets(quote.sourceOffset, latest.sourceOffset) > 0)))
    ) {
      latest = quote
    }
  }
  return latest
}

const latestQuoteMatchesRecords = (snapshot: StrategyMarketSnapshot, symbol: string): boolean => {
  const cached = snapshot.latestQuotes[symbol]
  const fromRecords = latestQuoteInRecords(snapshot.quotes, symbol)
  if (cached === undefined) return fromRecords === undefined
  if (fromRecords === undefined) return false
  return sameQuoteRecord(cached, fromRecords)
}

const computeDvol10 = (values: readonly number[]): number => {
  const finite: number[] = []
  for (const value of values) {
    if (Number.isFinite(value)) finite.push(value)
  }
  if (finite.length === 0) return 0
  finite.sort((a, b) => a - b)
  const mid = Math.floor(finite.length / 2)
  const hi = finite[mid]
  if (hi === undefined) return 0
  const med = finite.length % 2 === 1 ? hi : 0.5 * ((finite[mid - 1] ?? hi) + hi)
  return Number.isFinite(med) && med > 0 ? med : 0
}

export const evaluateObservedP2SubmitBasis = (input: {
  readonly decision: ProtectedEntryTarget
  readonly symbol: string
  readonly side: XenonOrderSide
  readonly protocol: ProtectedEntryTarget['evidence']['observation']['protocol']
  readonly decisionSnapshot: StrategyMarketSnapshot
  readonly pricingSnapshot: StrategyMarketSnapshot
  readonly basisSnapshot: StrategyMarketSnapshot | undefined
  readonly maximumQuoteAgeMs?: number
  readonly featureFlags?: BaynFeatureFlags
}): ObservedP2SubmitBasisOutcome => {
  const { decision, symbol, side, protocol, decisionSnapshot, pricingSnapshot, basisSnapshot, featureFlags } = input
  if (decision.schemaVersion !== 'bayn.jev-entry-target.v7') {
    return fail('contract', 'INVALID_WINDOW', `Xenon target ${symbol} requires a bayn.jev-entry-target.v7 decision`)
  }
  const decisionManifest = decisionSnapshot.manifest
  const pricingManifest = pricingSnapshot.manifest

  // 1. Originating P2 window and causal snapshot timestamps.
  const window = xenonDecisionWindow(decisionManifest, protocol, 2)
  if (Result.isFailure(window)) {
    return fail('contract', 'INVALID_WINDOW', window.failure.message)
  }
  const { open, totalMinutes, minute, originatingMinute } = window.success
  if (
    originatingMinute === null ||
    (!isRollingXenonMinute(originatingMinute, totalMinutes) && originatingMinute !== policy.p2MidEntryMinute)
  ) {
    return fail('contract', 'INVALID_WINDOW', `Xenon target ${symbol} lacks a valid originating P2 window`)
  }
  const lookbackStartMinute = originatingMinute - rollingXenonSchedule.lookbackMinutes
  const decisionCutoffNanos = parseUtcNanos(decisionManifest.observedAt)
  const decisionRangeEndNanos = parseUtcNanos(decisionManifest.rangeEndAt)
  const pricingCutoffNanos = parseUtcNanos(pricingManifest.observedAt)
  const openNanos = BigInt(open) * 1_000_000n
  if (
    decisionCutoffNanos === null ||
    decisionRangeEndNanos === null ||
    pricingCutoffNanos === null ||
    decisionCutoffNanos < decisionRangeEndNanos ||
    pricingCutoffNanos < decisionCutoffNanos
  ) {
    return fail(
      'contract',
      'NON_CAUSAL_SNAPSHOT',
      `Xenon target ${symbol} has non-causal observation or pricing timestamps`,
    )
  }

  // 2. Basis snapshot presence, source identity, full-candidate scope, and exact cut alignment.
  if (basisSnapshot === undefined) {
    return fail(
      'contract',
      'MISSING_BASIS_SNAPSHOT',
      `Xenon target ${symbol} requires a full-universe submit basis snapshot`,
    )
  }
  const basisManifest = basisSnapshot.manifest
  if (
    !sameIntradaySource(decisionManifest, basisManifest) ||
    basisManifest.sessionDate !== decisionManifest.sessionDate ||
    !sameMarketHours(decisionManifest.calendar, basisManifest.calendar)
  ) {
    return fail(
      'contract',
      'NON_CAUSAL_SNAPSHOT',
      `Xenon target ${symbol} basis snapshot does not match the decision market source`,
    )
  }
  if (basisManifest.purpose !== undefined && basisManifest.purpose !== IntradaySnapshotPurpose.EntryBasis) {
    return fail(
      'contract',
      'INCOMPLETE_BASIS_SNAPSHOT',
      `Xenon target ${symbol} basis snapshot has unsupported purpose ${basisManifest.purpose}`,
    )
  }
  const basisSymbolSet = new Set(basisManifest.symbols)
  for (const meta of xenonCandidateSymbols) {
    if (!basisSymbolSet.has(meta.symbol)) {
      return fail(
        'contract',
        'INCOMPLETE_BASIS_SNAPSHOT',
        `Xenon target ${symbol} basis snapshot omits candidate ${meta.symbol}`,
      )
    }
  }
  const basisCutoffNanos = parseUtcNanos(basisManifest.observedAt)
  if (basisCutoffNanos === null || basisCutoffNanos !== pricingCutoffNanos) {
    return fail(
      'contract',
      'MISMATCHED_PRICING_BASIS',
      `Xenon target ${symbol} basis snapshot cut differs from execution pricing cut`,
    )
  }

  // 3. Mutable snapshot and pricing-to-basis quote integrity.
  if (!latestQuoteMatchesRecords(pricingSnapshot, symbol)) {
    return fail(
      'contract',
      'MUTATED_SNAPSHOT',
      `Xenon target ${symbol} pricing latestQuotes diverges from recorded quotes`,
    )
  }
  for (const meta of xenonCandidateSymbols) {
    if (!latestQuoteMatchesRecords(basisSnapshot, meta.symbol)) {
      return fail(
        'contract',
        'MUTATED_SNAPSHOT',
        `Xenon basis snapshot latestQuotes for ${meta.symbol} diverges from recorded quotes`,
      )
    }
  }
  const pricingQuote = pricingSnapshot.latestQuotes[symbol]
  const basisSelectedQuote = basisSnapshot.latestQuotes[symbol]
  if (
    pricingQuote !== undefined &&
    basisSelectedQuote !== undefined &&
    !sameQuoteRecord(pricingQuote, basisSelectedQuote)
  ) {
    return fail(
      'contract',
      'MISMATCHED_PRICING_BASIS',
      `Xenon target ${symbol} pricing quote differs from basis snapshot quote`,
    )
  }
  if ((pricingQuote === undefined) !== (basisSelectedQuote === undefined)) {
    return fail(
      'contract',
      'MISMATCHED_PRICING_BASIS',
      `Xenon target ${symbol} pricing quote presence differs from basis snapshot`,
    )
  }

  // 4. Chosen symbol exclusions, quote freshness, and nanosecond causality.
  const pricingExclusion = (pricingManifest.candidateExclusions ?? []).find((entry) => entry.symbol === symbol)
  const basisExclusion = (basisManifest.candidateExclusions ?? []).find((entry) => entry.symbol === symbol)
  if (pricingExclusion !== undefined) {
    return fail('ineligible', 'EXCLUDED_CANDIDATE', `Xenon target ${symbol} is excluded in the pricing snapshot`)
  }
  if (basisExclusion !== undefined) {
    return basisExclusion.reason === 'freshness'
      ? fail('stale', 'STALE_OR_NON_CAUSAL_QUOTE', `Xenon target ${symbol} basis quote is stale`)
      : fail('ineligible', 'EXCLUDED_CANDIDATE', `Xenon target ${symbol} is excluded in the basis snapshot`)
  }
  const effectiveSelectedMaxQuoteAgeMs =
    input.maximumQuoteAgeMs ?? pricingManifest.maximumQuoteAgeMs ?? protocol.maximumQuoteAgeMs
  if (pricingQuote === undefined) {
    return fail('stale', 'STALE_OR_NON_CAUSAL_QUOTE', `Xenon target ${symbol} lacks a submit quote`)
  }
  const selectedEventNanos = parseUtcNanos(pricingQuote.eventAt)
  if (selectedEventNanos === null || selectedEventNanos > pricingCutoffNanos || selectedEventNanos < openNanos) {
    return fail('stale', 'STALE_OR_NON_CAUSAL_QUOTE', `Xenon target ${symbol} submit quote timestamp is non-causal`)
  }
  if (pricingQuote.ingestedAt !== undefined) {
    const selectedIngestedNanos = parseUtcNanos(pricingQuote.ingestedAt)
    if (
      selectedIngestedNanos === null ||
      selectedIngestedNanos > pricingCutoffNanos ||
      selectedIngestedNanos < selectedEventNanos
    ) {
      return fail(
        'stale',
        'STALE_OR_NON_CAUSAL_QUOTE',
        `Xenon target ${symbol} submit quote ingestion timestamp is non-causal`,
      )
    }
  }
  if (effectiveSelectedMaxQuoteAgeMs !== undefined) {
    if (!Number.isFinite(effectiveSelectedMaxQuoteAgeMs) || effectiveSelectedMaxQuoteAgeMs < 0) {
      return fail('stale', 'STALE_OR_NON_CAUSAL_QUOTE', `Xenon target ${symbol} submit quote age limit is invalid`)
    }
    const maxAgeNanos = Number.isInteger(effectiveSelectedMaxQuoteAgeMs)
      ? BigInt(effectiveSelectedMaxQuoteAgeMs) * 1_000_000n
      : BigInt(Math.floor(effectiveSelectedMaxQuoteAgeMs * 1_000_000))
    if (pricingCutoffNanos - selectedEventNanos > maxAgeNanos) {
      return fail('stale', 'STALE_OR_NON_CAUSAL_QUOTE', `Xenon target ${symbol} submit quote is stale`)
    }
  }

  // 5. Frozen originating bars and volatility history across all candidates.
  const indexedBars = indexXenonBarsBySymbol(decisionSnapshot.bars, open, openNanos, minute, decisionCutoffNanos)
  if (Result.isFailure(indexedBars)) {
    return fail('contract', 'DUPLICATE_ORIGINATING_BAR', indexedBars.failure.message)
  }
  const bySymbol = indexedBars.success
  const targetBars = bySymbol.get(symbol)
  const startBar = targetBars?.get(lookbackStartMinute)
  const endBar = targetBars?.get(originatingMinute)
  if (
    startBar === undefined ||
    endBar === undefined ||
    !Number.isFinite(startBar.close) ||
    startBar.close <= 0 ||
    !Number.isFinite(endBar.close) ||
    endBar.close <= 0 ||
    !Number.isFinite(startBar.volume) ||
    startBar.volume <= 0 ||
    !Number.isFinite(endBar.volume) ||
    endBar.volume <= 0
  ) {
    return fail(
      'contract',
      'MISSING_ORIGINATING_BARS',
      `Xenon target ${symbol} lacks valid originating P2 bar evidence`,
    )
  }
  const xenonHistory = decision.evidence.observation.xenonHistory
  if (!validHistory(xenonHistory)) {
    return fail('contract', 'MISSING_VOLATILITY', `Xenon target ${symbol} lacks valid volatility history`)
  }
  const atr: number[] = []
  const dvol: number[] = []
  for (const meta of xenonCandidateSymbols) {
    const ranges: number[] = []
    const dvols: number[] = []
    for (const day of xenonHistory) {
      if (day.sessionDate >= decisionManifest.sessionDate) {
        return fail('contract', 'MISSING_VOLATILITY', `Xenon target ${symbol} has non-causal volatility history`)
      }
      const stats = day.symbols[meta.symbol]
      if (stats === undefined) {
        return fail('contract', 'MISSING_VOLATILITY', `Xenon history missing for ${meta.symbol}`)
      }
      ranges.push(stats.rangeBps)
      dvols.push(stats.volume * stats.close)
    }
    const atrValue = computeObservedAtr10Bps(ranges, policy.atrLookbackSessions)
    atr.push(atrValue ?? Number.NaN)
    dvol.push(computeDvol10(dvols.slice(-policy.dvolLookbackSessions)))
  }
  const targetIndex = xenonCandidateSymbols.findIndex((meta) => meta.symbol === symbol)
  const targetAtrBps = targetIndex >= 0 ? atr[targetIndex] : undefined
  if (targetIndex < 0 || targetAtrBps === undefined || !Number.isFinite(targetAtrBps) || targetAtrBps <= 0) {
    return fail('contract', 'MISSING_VOLATILITY', `Xenon target ${symbol} lacks valid volatility history`)
  }

  // 6. Build immutable submit-view snapshot and reuse the exact live eligibility selector.
  const basisExcludedSymbols = new Set((basisManifest.candidateExclusions ?? []).map((entry) => entry.symbol))
  const peerMaxQuoteAgeMs = basisManifest.maximumQuoteAgeMs ?? protocol.maximumQuoteAgeMs
  const submitQuotes: readonly (XenonObservedQuote | null)[] = xenonCandidateSymbols.map((meta) =>
    extractObservedQuote(
      meta.symbol,
      basisSnapshot.latestQuotes[meta.symbol],
      basisCutoffNanos,
      openNanos,
      meta.symbol === symbol ? effectiveSelectedMaxQuoteAgeMs : peerMaxQuoteAgeMs,
      basisExcludedSymbols.has(meta.symbol),
    ),
  )
  const selectedObservedQuote = submitQuotes[targetIndex]

  // 7a. Check individual leg economics first so specific cost/liquidity/drift rejections stay explicit.
  const legEval = evaluateObservedP2LegEconomics({
    symbol,
    side,
    startClose: startBar.close,
    endClose: endBar.close,
    quote: selectedObservedQuote,
    atrBps: targetAtrBps,
  })
  if (!legEval.admitted) {
    return fail('ineligible', legEval.kind, legEval.reason)
  }

  // 7b. On grace minutes, re-check observed P2 continuation using frozen bars up through minute.
  if (minute > originatingMinute) {
    const graceRejection = observedP2ContinuationRejection({
      symbol,
      side,
      startClose: startBar.close,
      endClose: targetBars?.get(minute)?.close,
      quote: selectedObservedQuote,
      windowStats:
        targetBars === undefined ? null : extractObservedWindowStats(targetBars, lookbackStartMinute, minute),
      atrBps: targetAtrBps,
    })
    if (graceRejection !== undefined) {
      return fail('ineligible', 'CONTINUATION_REJECTED', graceRejection)
    }
  }

  // 7c. Run exact same eligibility + selector across the full submit-time candidate universe.
  const baseSubmitView: StrategyMarketSnapshot = {
    bars: decisionSnapshot.bars,
    quotes: basisSnapshot.quotes,
    trades: basisSnapshot.trades,
    latestQuotes: basisSnapshot.latestQuotes,
    manifest: {
      ...basisManifest,
      rangeStartAt: decisionManifest.rangeStartAt,
      rangeEndAt: decisionManifest.rangeEndAt,
      observedAt: basisManifest.observedAt,
      ...(basisManifest.candidateSymbols !== undefined
        ? { candidateSymbols: basisManifest.candidateSymbols }
        : decisionManifest.candidateSymbols !== undefined
          ? { candidateSymbols: decisionManifest.candidateSymbols }
          : {}),
      candidateExclusions: basisManifest.candidateExclusions ?? [],
    },
  } as StrategyMarketSnapshot
  const basisBuckets = trailing5sTradeBucketsForSnapshot(basisSnapshot)
  const submitViewSnapshot =
    basisBuckets === undefined ? baseSubmitView : replayWithTrailing5sTradeBuckets(baseSubmitView, basisBuckets)

  const observation = decision.evidence.observation
  const sessionReentry = decision.evidence.batchPlan.sessionReentry
  const signalOptions = resolveXenonV59LiveSignalOptions(
    {
      protocol,
      snapshot: submitViewSnapshot,
      portfolio: observation.portfolio,
      ...(observation.equityShortEligibility === undefined
        ? {}
        : { equityShortEligibility: observation.equityShortEligibility }),
      ...(observation.xenonHistory === undefined ? {} : { xenonHistory: observation.xenonHistory }),
      ...(observation.xenonFilledSymbols === undefined ? {} : { xenonFilledSymbols: observation.xenonFilledSymbols }),
    },
    undefined,
    {
      ...(featureFlags === undefined ? {} : { featureFlags }),
      ...(sessionReentry === undefined ? {} : sessionReentry),
    },
    'verified',
  )
  if (Result.isFailure(signalOptions)) {
    return fail('contract', 'ELIGIBILITY_ERROR', signalOptions.failure.message)
  }

  const rows = xenonCandidateSymbols.map((meta) => bySymbol.get(meta.symbol))
  const valM = rows.map((row) => row?.has(originatingMinute) === true)
  const val150 = rows.map((row) => row?.has(lookbackStartMinute) === true)
  const cm = rows.map((row) => row?.get(originatingMinute)?.close ?? Number.NaN)
  const c150 = rows.map((row) => row?.get(lookbackStartMinute)?.close ?? Number.NaN)
  const windowStats = rows.map((row) =>
    row === undefined ? null : extractObservedWindowStats(row, lookbackStartMinute, originatingMinute),
  )
  const pinnedSymbols =
    observation.xenonFilledSymbols !== undefined && observation.xenonFilledSymbols.length > 0
      ? new Set(observation.xenonFilledSymbols)
      : undefined

  const selection = selectObservedP2Candidates({
    policy,
    symbols: xenonCandidateSymbols,
    cm,
    c150,
    valM,
    val150,
    atr,
    dvol,
    observed: { quotes: submitQuotes, windowStats },
    ...(signalOptions.success.eligibleCandidate === undefined
      ? {}
      : { eligibleCandidate: signalOptions.success.eligibleCandidate }),
    ...(pinnedSymbols === undefined ? {} : { pinnedSymbols }),
  })

  const expectedSide: 1 | -1 = side === 'SHORT' ? -1 : 1
  if (selection.side !== expectedSide) {
    return fail(
      'ineligible',
      'BENCHMARK_SIDE_OVERTURNED',
      `Xenon target ${symbol} benchmark side overturned at submit (expected ${side}, observed ${selection.side === null ? 'NONE' : selection.side > 0 ? 'LONG' : 'SHORT'})`,
    )
  }
  const targetMeta = xenonCandidateSymbols[targetIndex]!
  const basketLegs = targetMeta.cluster === 'BROAD_INDEX' ? selection.etfLegs : selection.coreLegs
  if (!basketLegs.some((leg) => leg.sym === symbol)) {
    return fail(
      'ineligible',
      'BASKET_MEMBERSHIP_LOST',
      `Xenon target ${symbol} no longer belongs to the priced observed P2 basket at submit`,
    )
  }
  return { admitted: true }
}
