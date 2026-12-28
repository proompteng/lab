import { Effect } from 'effect'
import { OrderSide } from '@/src/execution/contracts'
import { ceilDivSigned } from '@/src/fixed-point'
import { intradayInstantNanos as ns, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import { isUtcSourceTimestamp } from '@/src/schemas'
import type { AuditFill, AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  tradedNotionalMicros,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms, xenonV59Protocols } from '@/tools/reports/scorecard/jev-cohort'
import { gainMaxAgeMs, gainTickMs, readGainQuotes, type GainQuote } from './gain-quotes'
import type { PaperAudit } from './settled-paper'

const policy = {
  id: 'xenon-mature-giveback.v1',
  basis: 'IEX_FULL_SIZE_GROSS_MARKS_BEFORE_FIRST_EXIT_FILL',
  grantsLiveCapitalAuthority: false,
  gainTickMs,
  gainMaxAgeMs,
  armBps: 30,
  minimumHoldMinutes: 75,
  givebackBpsOfPeak: 5_000,
  delaysSeconds: [3, 6, 12, 30],
  toleranceSeconds: 9,
} as const
const tickNs = millisecondsAsNanos(gainTickMs)
const ageNs = millisecondsAsNanos(gainMaxAgeMs)
const minHoldNs = millisecondsAsNanos(policy.minimumHoldMinutes * 60_000)
const bps = 10_000n
const quantity = (fills: readonly AuditFill[]) => fills.reduce((sum, f) => sum + BigInt(f.quantityAtoms), 0n)
type Mark = GainQuote & { readonly grossMicros: string }

// Freeze the high at the first breach. The eventual best bid/ask is hindsight only.
// The lagged prices are observations, never booked fills or a source of promotion credit.
export const replayPositionGains = ({ entry, entered, exited }: ClosedEpisode, quotes: readonly GainQuote[]) => {
  const lastEntry = entered.at(-1)
  const firstExit = exited[0]
  if (lastEntry === undefined || firstExit === undefined) return null
  const start = ns(lastEntry.at)
  const end = ns(firstExit.at)
  const qty = quantity(entered)
  const cost = tradedNotionalMicros(entered)
  const fills = [...entered, ...exited]
  if (
    start >= end ||
    qty <= 0n ||
    cost <= 0n ||
    qty > BigInt(entry.quantityAtoms) ||
    quantity(exited) !== qty ||
    new Set(fills.map((f) => f.id)).size !== fills.length ||
    fills.some(
      (f, i) =>
        f.symbol !== entry.symbol ||
        (f.side === entry.side) !== i < entered.length ||
        (i > 0 && ns(f.at) < ns(fills[i - 1]!.at)),
    )
  )
    return null
  const sign = entry.side === OrderSide.Buy ? 1n : -1n
  const actual = sign * (tradedNotionalMicros(exited) - cost)
  let peak: Mark | null = null
  let breach: { trigger: Mark; peak: Mark; at: bigint } | null = null
  let previous = start
  for (const q of quotes) {
    if (
      q.entryId !== entry.id ||
      !isUtcSourceTimestamp(q.tickAt) ||
      !isUtcSourceTimestamp(q.eventAt) ||
      !isUtcSourceTimestamp(q.ingestedAt) ||
      !/^[1-9][0-9]*$/.test(q.priceMicros) ||
      !Number.isSafeInteger(q.displayedShares) ||
      BigInt(q.displayedShares) * quantityScale < qty
    )
      return null
    const tick = ns(q.tickAt),
      event = ns(q.eventAt),
      ingest = ns(q.ingestedAt)
    if (
      tick <= previous ||
      tick >= end ||
      tick % tickNs !== 0n ||
      event <= start ||
      event > ingest ||
      ingest > tick ||
      tick - event > ageNs
    )
      return null
    previous = tick
    const gross = sign * ((BigInt(q.priceMicros) * qty) / quantityScale - cost)
    const mark = { ...q, grossMicros: gross.toString() }
    if (peak === null || gross > BigInt(peak.grossMicros)) peak = mark
    const best = BigInt(peak.grossMicros)
    if (
      breach === null &&
      tick - start >= minHoldNs &&
      best * bps >= cost * BigInt(policy.armBps) &&
      (best - gross) * bps >= best * BigInt(policy.givebackBpsOfPeak)
    )
      breach = { trigger: mark, peak, at: tick }
  }
  const delayed = (triggerAt: bigint, delaySeconds: number) => {
    const earliest = triggerAt + millisecondsAsNanos(delaySeconds * 1_000)
    const latest = earliest + millisecondsAsNanos(policy.toleranceSeconds * 1_000)
    const q = quotes.find((row) => ns(row.tickAt) >= earliest && ns(row.tickAt) <= latest)
    if (q === undefined)
      return { delaySeconds, mark: null, deltaMicros: null, deltaAfter2BpsMicros: null, deltaAfter5BpsMicros: null }
    const value = (BigInt(q.priceMicros) * qty) / quantityScale
    const gross = sign * (value - cost)
    const delta = (drag: bigint) => (gross - actual - ceilDivSigned(value * drag, bps)).toString()
    return {
      delaySeconds,
      mark: { ...q, grossMicros: gross.toString() },
      deltaMicros: delta(0n),
      deltaAfter2BpsMicros: delta(2n),
      deltaAfter5BpsMicros: delta(5n),
    }
  }
  const best = peak === null ? null : BigInt(peak.grossMicros)
  const reversal =
    breach === null
      ? null
      : {
          peak: breach.peak,
          trigger: breach.trigger,
          delayedMarks: policy.delaysSeconds.map((seconds) => delayed(breach.at, seconds)),
        }
  return {
    entryId: entry.id,
    symbol: entry.symbol,
    side: sign === 1n ? 'LONG' : 'SHORT',
    quantityAtoms: qty.toString(),
    lastEntryAt: lastEntry.at,
    firstExitAt: firstExit.at,
    entryNotionalMicros: cost.toString(),
    actualGrossMicros: actual.toString(),
    possibleTicks: Number((end - 1n) / tickNs - start / tickNs),
    samples: quotes.length,
    peak,
    givebackMicros: best === null ? null : best > 0n && best > actual ? (best - actual).toString() : '0',
    reversal,
  }
}

export const measurePositionGains = Effect.fn('daily-sleeves.measurePositionGains')(function* (
  strategyProtocol: string | null,
  session: AuditSession,
  audit: PaperAudit,
  episodes: readonly ClosedEpisode[],
  flatToFlat: boolean,
  read: typeof readGainQuotes = readGainQuotes,
) {
  if (strategyProtocol === null || !xenonV59Protocols.includes(strategyProtocol)) return undefined
  const identity = { policy, sessionDate: session.date, strategyProtocol }
  const unavailable = (reason: string) => ({ ...identity, status: 'UNAVAILABLE', reason }) as const
  const { evidence, entries } = audit
  if (
    !flatToFlat ||
    session.calendar === null ||
    ns(session.asOf) < ns(session.calendar.closeAt) ||
    evidence.reconciliationExact !== true ||
    evidence.unresolvedOrders !== 0 ||
    evidence.unresolvedFills !== 0 ||
    evidence.unverifiedDecisions !== 0 ||
    evidence.missingFillEvents !== 0 ||
    entries.some((e) => e.sleeve !== jevPrograms.JEV_V59.cohort)
  )
    return unavailable('INCOMPLETE_SESSION')
  const filled = entries.filter((e) => BigInt(e.filledQuantityAtoms) > 0n)
  const byId = new Map(episodes.map((e) => [e.entry.id, e]))
  if (
    episodes.length !== byId.size ||
    filled.length !== episodes.length ||
    filled.some((entry) => {
      const ep = byId.get(entry.id)
      return (
        ep === undefined ||
        ep.entry.symbol !== entry.symbol ||
        ep.entry.side !== entry.side ||
        quantity(ep.entered) !== BigInt(entry.filledQuantityAtoms)
      )
    })
  )
    return unavailable('UNMATCHED_FILL_EPISODE')
  if (episodes.length === 0) return { ...identity, status: 'NO_FILLS', positions: [] } as const
  const result = yield* Effect.result(read(episodes))
  if (result._tag === 'Failure') return unavailable(result.failure.reason)
  const grouped = new Map<string, GainQuote[]>()
  for (const q of result.success) {
    if (!byId.has(q.entryId)) return unavailable('UNKNOWN_ENTRY')
    const rows = grouped.get(q.entryId)
    if (rows !== undefined) rows.push(q)
    else grouped.set(q.entryId, [q])
  }
  const positions = []
  for (const ep of episodes) {
    const row = replayPositionGains(ep, grouped.get(ep.entry.id) ?? [])
    if (row === null) return unavailable('INVALID_EPISODE')
    positions.push(row)
  }
  const missing = positions.filter((row) => row.peak === null).length
  return { ...identity, status: missing === 0 ? 'OBSERVED' : 'INCOMPLETE', missing, positions } as const
})
