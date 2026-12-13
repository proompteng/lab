import { Schema } from 'effect'
import type { EquityProviderSession } from '../../../equity-hours'
import {
  CrossAssetBenchmarkBarSchema,
  CrossAssetLeadLagSide,
  CrossAssetLeadLagStatus,
  evaluateCrossAssetHeadwindMultiplier,
  type CrossAssetBenchmarkBar,
} from '../../../jev/cross-asset-alpha-signal'
import { evaluateEntrySpreadGate, type EntrySpreadGatePolicy } from '../../../jev/spread-gate'
import type { IntradayQuoteRow } from '../../../market-data/intraday/rows'
import { compareIntradayInstants } from '../../../market-data/intraday/time'
import { EquityCutFeed } from '../../../market-data/sip/provenance'
import { intradaySession, micros, type DeterministicIntradayCandidate } from '../model'
import { matchesNativeSlot } from './streams'

export interface EntryEvidence {
  readonly calendar: EquityProviderSession
  readonly observedAt: string
  readonly policy: EntrySpreadGatePolicy
  readonly quotes: ReadonlyMap<string, IntradayQuoteRow>
  /** Nearest resistance for longs or support for shorts. Null means checked and clear; missing means unchecked. */
  readonly obstructionBySlot: ReadonlyMap<number, bigint | null>
  readonly spy: readonly [CrossAssetBenchmarkBar, CrossAssetBenchmarkBar] | null
}

export type ScreenedCandidate = DeterministicIntradayCandidate & {
  readonly cutAt: string
  readonly spyMultiplierBps: number
  readonly macroSpyRegimeBucket: 'tailwind' | 'neutral' | 'headwind' | 'strong_headwind'
  readonly spreadQualityBucket: 'tight' | 'acceptable'
}

const isBenchmark = Schema.is(CrossAssetBenchmarkBarSchema)

export const screenIntradayCandidate = (
  c: DeterministicIntradayCandidate,
  evidence: EntryEvidence,
): ScreenedCandidate | null => {
  const { calendar, observedAt, policy, quotes, spy } = evidence
  const { session, minutes } = intradaySession(calendar)
  const cut = Date.parse(calendar.regularOpenAt) + c.entryMinute * 60_000
  const elapsed = Date.parse(observedAt) - cut
  if (
    session !== c.session ||
    !matchesNativeSlot(c) ||
    !Number.isInteger(c.decisionMinute) ||
    c.decisionMinute < 0 ||
    !Number.isInteger(c.exitByMinute) ||
    !Number.isFinite(c.nativeWeight) ||
    c.nativeWeight <= 0 ||
    !Number.isFinite(c.deterministicEdgeBps) ||
    c.deterministicEdgeBps <= 0 ||
    c.sessionFlatMinute !== minutes - 5 ||
    c.entryMinute !== c.decisionMinute + 1 ||
    c.entryMinute >= c.exitByMinute ||
    c.exitByMinute > c.sessionFlatMinute ||
    !(elapsed >= 0 && elapsed < 60_000)
  )
    return null

  const long = c.side === 'LONG'
  const sign = long ? 1n : -1n
  const obstruction = evidence.obstructionBySlot.get(c.slot)
  const reward = sign * (c.targetPriceMicros - c.entryPriceMicros)
  if (
    c.stopPriceMicros <= 0n ||
    c.targetPriceMicros <= 0n ||
    reward <= 0n ||
    sign * (c.entryPriceMicros - c.stopPriceMicros) <= 0n ||
    obstruction === undefined ||
    (obstruction !== null && (obstruction <= 0n || sign * (obstruction - c.targetPriceMicros) <= 0n))
  )
    return null

  const quote = quotes.get(c.symbol)
  if (policy.feed !== EquityCutFeed.Iex || quote?.symbol !== c.symbol || quote.market_session !== 'regular') return null
  const bidPrice = Number(quote.bid_price),
    askPrice = Number(quote.ask_price)
  if (!(bidPrice > 0 && askPrice >= bidPrice && Number.isFinite(askPrice))) return null
  const bid = micros(bidPrice),
    ask = micros(askPrice)
  if (
    bid <= (long ? c.stopPriceMicros : c.targetPriceMicros) ||
    ask >= (long ? c.targetPriceMicros : c.stopPriceMicros)
  )
    return null
  // Do not give a late quote the full signal-to-target distance after the market has already moved.
  const remaining = sign * (c.targetPriceMicros - (long ? ask : bid))
  const spread = evaluateEntrySpreadGate({
    policy,
    observation: { observedAt, quote, targetDistanceMicros: (remaining < reward ? remaining : reward).toString() },
  })
  if (!spread.admitted) return null
  if (c.qqqIntentShares !== 0) {
    const hedge = quotes.get('QQQ')
    if (
      hedge?.symbol !== 'QQQ' ||
      hedge.market_session !== 'regular' ||
      !evaluateEntrySpreadGate({ policy, observation: { observedAt, quote: hedge } }).admitted
    )
      return null
  }
  // The two completed SPY closes span exactly five minutes. No future, stale or substitute benchmark.
  if (
    spy === null ||
    spy.length !== 2 ||
    !spy.every(
      (bar, i) =>
        isBenchmark(bar) &&
        bar.symbol === 'SPY' &&
        compareIntradayInstants(bar.barStartAt, new Date(cut - (i === 0 ? 6 : 1) * 60_000).toISOString()) === 0,
    )
  )
    return null
  const macro = evaluateCrossAssetHeadwindMultiplier({
    side: long ? CrossAssetLeadLagSide.Long : CrossAssetLeadLagSide.Short,
    startClosePriceMicros: BigInt(spy[0].closePriceMicros),
    endClosePriceMicros: BigInt(spy[1].closePriceMicros),
  })
  if (macro.status === CrossAssetLeadLagStatus.Rejected) return null
  return {
    ...c,
    cutAt: new Date(cut).toISOString(),
    spyMultiplierBps: macro.multiplierBps,
    macroSpyRegimeBucket:
      macro.status === CrossAssetLeadLagStatus.MaxDampened
        ? 'strong_headwind'
        : macro.status === CrossAssetLeadLagStatus.Dampened
          ? 'headwind'
          : Number(macro.signedBenchmarkReturnBpsTrunc) > macro.headwindDeadbandBps
            ? 'tailwind'
            : 'neutral',
    spreadQualityBucket: spread.spreadBpsMicros * 2 <= policy.maximumSpreadBps * 1_000_000 ? 'tight' : 'acceptable',
  }
}
