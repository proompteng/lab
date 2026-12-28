import { Effect } from 'effect'
import type { JevPositionMark } from '@/src/cycle/runner/pass-observation'
import { OrderSide, OrderStatus, OrderType } from '@/src/execution/contracts'
import { ceilDivSigned } from '@/src/fixed-point'
import {
  compareIntradayInstants,
  intradayInstantNanos as ns,
  millisecondsAsNanos,
} from '@/src/market-data/intraday/time'
import { quantityScale } from '@/src/quantity'
import { isUtcSourceTimestamp } from '@/src/schemas'
import type { AuditFill, AuditSession } from '@/tools/reports/live-profitability/evidence'
import {
  tradedNotionalMicros,
  type ClosedEpisode,
} from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms, xenonV59Protocols } from '@/tools/reports/scorecard/jev-cohort'
import {
  evaluateExecutableProfitLockQuoteTrace,
  xenonExecutableProfitLockPolicy,
  xenonExecutableProfitLockPolicyHash,
  xenonExecutableProfitLockPolicyId,
  type ExecutableProfitLockQuote,
} from '@/src/jev/executable-profit-lock'
import { gainMaxAgeMs, gainTickMs, readGainQuotes, type GainQuote } from './gain-quotes'
import type { AuditClocks } from '@/tools/reports/live-profitability/live-profitability-audit-postgres'
import type { PaperAudit } from './settled-paper'

const policy = {
  id: 'xenon-mature-giveback.v5',
  basis: 'IEX_FULL_SIZE_GROSS_MARKS_BEFORE_FIRST_EXIT_FILL',
  grantsLiveCapitalAuthority: false,
  gainTickMs,
  gainMaxAgeMs,
  sampledFloorSpansSeconds: [3, 15, 30],
  armBps: 30,
  minimumHoldMinutes: 75,
  givebackBpsOfPeak: 5_000,
  delaysSeconds: [3, 6, 12, 30, 60],
  delayedMarkBasis: 'FIRST_VISIBLE_IEX_QUOTE_IF_STILL_DISPLAYED',
  toleranceSeconds: 9,
} as const
const tickNs = millisecondsAsNanos(gainTickMs)
const ageNs = millisecondsAsNanos(gainMaxAgeMs)
const minHoldNs = millisecondsAsNanos(policy.minimumHoldMinutes * 60_000)
const bps = 10_000n
const quantity = (fills: readonly AuditFill[]) => fills.reduce((sum, f) => sum + BigInt(f.quantityAtoms), 0n)
type Observation = Omit<GainQuote, 'stillDisplayed'>
type Mark = Observation & { readonly grossMicros: string }

// Freeze the high at the first breach. The eventual best bid/ask is hindsight only.
// The lagged prices are observations, never booked fills or a source of promotion credit.
export const replayPositionGains = (
  { entry, entered, exited }: ClosedEpisode,
  quotes: readonly GainQuote[],
  holds?: readonly JevPositionMark[] | null,
  brokerMarks: AuditSession['positionMarks'] = [],
  timing?: { readonly triggerObservedAt?: string; readonly exitRequestedAt: string },
  allQuotes?: readonly GainQuote[],
) => {
  const lastEntry = entered.at(-1)
  const firstExit = exited[0]
  if (lastEntry === undefined || firstExit === undefined) return null
  const start = ns(lastEntry.at)
  const end = ns(firstExit.at)
  if (
    timing !== undefined &&
    (!isUtcSourceTimestamp(timing.exitRequestedAt) ||
      (timing.triggerObservedAt !== undefined && !isUtcSourceTimestamp(timing.triggerObservedAt)))
  )
    return null
  const request = timing === undefined ? null : ns(timing.exitRequestedAt)
  const cutoff = timing?.triggerObservedAt === undefined ? request : ns(timing.triggerObservedAt)
  const qty = quantity(entered)
  const cost = tradedNotionalMicros(entered)
  const fills = [...entered, ...exited]
  if (
    start >= end ||
    (request !== null && (request > end || cutoff === null || cutoff < start || cutoff > request)) ||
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
  const giveback = (best: bigint | null) =>
    best === null ? null : best > 0n && best > actual ? (best - actual).toString() : '0'

  // This hindsight comparison is separate from the received quotes that can trigger a decision.
  const confirmedWindow = (from: bigint, until: bigint) => {
    let peak: Mark | null = null
    const samples: { tick: bigint; at: string; gross: bigint }[] = []
    for (const q of quotes) {
      if (!q.stillDisplayed) continue
      const tick = ns(q.tickAt)
      if (tick < from || tick >= until) continue
      const gross = sign * ((BigInt(q.priceMicros) * qty) / quantityScale - cost)
      samples.push({ tick, at: q.tickAt, gross })
      if (peak === null || gross > BigInt(peak.grossMicros)) peak = { ...q, grossMicros: gross.toString() }
    }
    const sampledFloors = policy.sampledFloorSpansSeconds.map((spanSeconds) => {
      const span = millisecondsAsNanos(spanSeconds * 1_000)
      const steps = Number(span / tickNs)
      let best: { from: string; through: string; grossMicros: string } | null = null
      for (let i = steps; i < samples.length; i++) {
        const first = samples[i - steps]!
        const last = samples[i]!
        // Ticks are strictly increasing and grid-aligned. Any missing or withdrawn tick breaks the run.
        if (last.tick - first.tick !== span) continue
        let floor = first.gross
        for (let j = i - steps + 1; j <= i; j++) if (samples[j]!.gross < floor) floor = samples[j]!.gross
        if (best === null || floor > BigInt(best.grossMicros))
          best = { from: first.at, through: last.at, grossMicros: floor.toString() }
      }
      return { spanSeconds, best }
    })
    return {
      confirmedSamples: samples.length,
      sampledFloors,
      peak,
      peakLessActualMicros: peak === null ? null : (BigInt(peak.grossMicros) - actual).toString(),
    }
  }

  // Broker marks explain account P&L. They lack displayed size and are never trigger or exit prices.
  const broker = () => {
    let peak: { at: string; priceMicros: string; grossMicros: string } | null = null
    let profitableSamples = 0
    const seen = new Map<bigint, string>()
    for (const m of brokerMarks) {
      if (m.symbol !== entry.symbol || BigInt(m.quantityAtoms) !== sign * qty) continue
      const at = ns(m.at)
      if (at <= start || at >= end) continue
      const prior = seen.get(at)
      if (prior !== undefined) {
        if (m.priceMicros !== prior) return { status: 'CONFLICTING_MARKS' } as const
        continue
      }
      seen.set(at, m.priceMicros)
      const gross = sign * ((BigInt(m.priceMicros) * qty) / quantityScale - cost)
      if (gross > 0n) profitableSamples++
      if (peak === null || gross > BigInt(peak.grossMicros) || (gross === BigInt(peak.grossMicros) && at < ns(peak.at)))
        peak = { at: m.at, priceMicros: m.priceMicros, grossMicros: gross.toString() }
    }
    return {
      status: peak === null ? 'NO_MARKS' : 'OBSERVED',
      samples: seen.size,
      profitableSamples,
      peak,
      givebackMicros: giveback(peak === null ? null : BigInt(peak.grossMicros)),
    } as const
  }
  const delayed = (triggerAt: bigint, delaySeconds: number) => {
    const earliest = triggerAt + millisecondsAsNanos(delaySeconds * 1_000)
    const latest = earliest + millisecondsAsNanos(policy.toleranceSeconds * 1_000)
    // Pick by receipt time first. An unseen withdrawal cannot steer us toward a later quote.
    const q = quotes.find((row) => ns(row.tickAt) >= earliest && ns(row.tickAt) <= latest)
    if (q === undefined || !q.stillDisplayed)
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

  // The controller and the archive have independent clocks. A late market update can
  // veto a delayed estimate, but can never change a peak or trigger seen by the strategy.
  const measure = (rows: readonly Observation[], grid: boolean) => {
    let peak: Mark | null = null
    let breach: { trigger: Mark; peak: Mark; at: bigint } | null = null
    let profitableSamples = 0
    let previous = start
    for (const q of rows) {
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
        (grid && tick % tickNs !== 0n) ||
        event <= start ||
        event > ingest ||
        ingest > tick ||
        tick - event > ageNs
      )
        return null
      previous = tick
      const gross = sign * ((BigInt(q.priceMicros) * qty) / quantityScale - cost)
      if (gross > 0n) profitableSamples++
      const mark = { ...q, grossMicros: gross.toString() }
      if (peak === null || gross > BigInt(peak.grossMicros)) peak = mark
      const best = BigInt(peak.grossMicros)
      if (
        breach === null &&
        (cutoff === null || tick < cutoff) &&
        tick - start >= minHoldNs &&
        best * bps >= cost * BigInt(policy.armBps) &&
        (best - gross) * bps >= best * BigInt(policy.givebackBpsOfPeak)
      )
        breach = { trigger: mark, peak, at: tick }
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
      samples: rows.length,
      profitableSamples,
      peak,
      givebackMicros: giveback(best),
      reversal,
    }
  }
  const archive = measure(quotes, true)
  if (archive === null) return null
  const profitLockSide = sign === 1n ? 'LONG' : 'SHORT'
  const profitLockBase = {
    symbol: entry.symbol,
    side: profitLockSide,
    entryNotionalMicros: cost,
    quantityAtoms: qty,
    entryCompletedAt: lastEntry.at,
    firstExitAt: firstExit.at,
    actualGrossMicros: actual,
    cutoffAt: timing?.triggerObservedAt ?? timing?.exitRequestedAt ?? null,
  } as const
  const archiveLockQuotes: readonly ExecutableProfitLockQuote[] = (allQuotes ?? quotes).filter(
    (q) =>
      q.entryId === entry.id &&
      Number.isSafeInteger(q.displayedShares) &&
      q.displayedShares > 0 &&
      isUtcSourceTimestamp(q.tickAt) &&
      isUtcSourceTimestamp(q.eventAt) &&
      ns(q.tickAt) > start &&
      ns(q.tickAt) < end &&
      ns(q.eventAt) > start &&
      ns(q.tickAt) - ns(q.eventAt) <= ageNs,
  )
  const profitLockArchive = evaluateExecutableProfitLockQuoteTrace({
    ...profitLockBase,
    maximumQuoteAgeMs: gainMaxAgeMs,
    quotes: archiveLockQuotes,
  })
  const profitLockController = () => {
    if (holds === null) return { status: 'INVALID_EVIDENCE' } as const
    if (holds === undefined || holds.length === 0) return { status: 'NO_HOLDS' } as const
    const eligible: ExecutableProfitLockQuote[] = []
    const holdMaxAgeNs = millisecondsAsNanos(10_000)
    for (const h of holds) {
      if (h.entryId !== entry.id || h.symbol !== entry.symbol || h.side !== entry.side)
        return { status: 'INVALID_EVIDENCE' } as const
      const tick = ns(h.observedAt),
        event = ns(h.eventAt)
      if (tick <= start || tick >= end || event <= start || tick - event > holdMaxAgeNs || h.displayedShares <= 0)
        continue
      eligible.push({
        tickAt: h.observedAt,
        eventAt: h.eventAt,
        ingestedAt: h.ingestedAt,
        priceMicros: h.priceMicros,
        ...(h.oppositePriceMicros === undefined ? {} : { oppositePriceMicros: h.oppositePriceMicros }),
        displayedShares: h.displayedShares,
      })
    }
    if (eligible.length === 0) return { status: 'NO_ELIGIBLE_HOLDS', holds: holds.length } as const
    const result = evaluateExecutableProfitLockQuoteTrace({
      ...profitLockBase,
      maximumQuoteAgeMs: 10_000,
      quotes: eligible,
    })
    if (result === null) return { status: 'INVALID_EVIDENCE' } as const
    return { status: 'OBSERVED', holds: holds.length, ...result } as const
  }
  const observed = () => {
    if (holds === null) return { status: 'INVALID_EVIDENCE' } as const
    if (holds === undefined || holds.length === 0) return { status: 'NO_HOLDS' } as const
    const eligible: Observation[] = []
    for (const h of holds) {
      if (h.entryId !== entry.id || h.symbol !== entry.symbol || h.side !== entry.side)
        return { status: 'INVALID_EVIDENCE' } as const
      const tick = ns(h.observedAt),
        event = ns(h.eventAt)
      if (
        tick <= start ||
        tick >= end ||
        event <= start ||
        tick - event > ageNs ||
        BigInt(h.displayedShares) * quantityScale < qty
      )
        continue
      const { observedAt, symbol: _symbol, side: _side, ...q } = h
      eligible.push({ ...q, tickAt: observedAt })
    }
    const result = measure(eligible, false)
    if (result === null) return { status: 'INVALID_EVIDENCE' } as const
    return { ...result, status: eligible.length === 0 ? 'NO_ELIGIBLE_HOLDS' : 'OBSERVED', holds: holds.length } as const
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
    confirmedSamples: quotes.filter((q) => q.stillDisplayed).length,
    exitWindows:
      cutoff === null || timing === undefined
        ? null
        : {
            boundary: timing.triggerObservedAt === undefined ? 'EXIT_REQUESTED' : 'TRIGGER_OBSERVED',
            splitAt: timing.triggerObservedAt ?? timing.exitRequestedAt,
            beforeExit: confirmedWindow(start, cutoff),
            duringExit: confirmedWindow(cutoff, end),
          },
    ...archive,
    controller: observed(),
    broker: broker(),
    profitLock: {
      archive: profitLockArchive,
      controller: profitLockController(),
    },
  }
}

// Measure the original bracket only. Replacements, native fills and multi-order
// closes cannot inherit a neighboring exit's request or cancellation clocks.
export const measureExitTiming = (
  { entry, entered, exited }: ClosedEpisode,
  { orders, asOf }: Pick<AuditSession, 'orders' | 'asOf'>,
  clocks?: Pick<AuditClocks, 'exitTiming' | 'available'>,
) => {
  const unavailable = (reason: string) => ({ status: 'UNAVAILABLE', reason }) as const
  const parent = entered[0]?.orderId
  const first = exited[0]
  const last = exited.at(-1)
  if (
    parent === undefined ||
    first === undefined ||
    last === undefined ||
    entered.some((f) => f.orderId !== parent) ||
    exited.some((f) => f.orderId !== first.orderId)
  )
    return unavailable('UNMATCHED_ORDERS')
  const close = orders.find((o) => o.id === first.orderId)
  if (close?.protective === true) return unavailable('NATIVE_PROTECTION_FILL')
  const timing = clocks?.exitTiming
  const release = timing?.releases.get(first.orderId)
  if (timing === undefined || release?.entryId !== entry.id || release.parentId !== parent)
    return unavailable('NO_BOUND_RELEASE_PLAN')
  const { entryId: _entry, parentId: _parent, ...plan } = release
  const protection = orders.filter((o) => o.protective && (o.entryId === entry.id || o.parentId === parent))
  const stop = protection.find((o) => o.type === OrderType.StopLimit)
  const profit = protection.find((o) => o.type === OrderType.Limit)
  const qty = quantity(entered).toString()
  if (
    close?.status !== OrderStatus.Filled ||
    close.parentId !== null ||
    close.symbol !== entry.symbol ||
    close.side !== first.side ||
    close.quantityAtoms !== qty ||
    protection.length !== 2 ||
    stop?.terminalAt == null ||
    profit?.terminalAt == null ||
    protection.some(
      (o) =>
        o.entryId !== entry.id ||
        o.parentId !== parent ||
        o.status !== OrderStatus.Canceled ||
        o.symbol !== entry.symbol ||
        o.side !== first.side ||
        o.quantityAtoms !== qty,
    )
  )
    return unavailable('UNMATCHED_BRACKET')
  const stopObservedAt = timing.canceledObserved.get(stop.id)
  const profitObservedAt = timing.canceledObserved.get(profit.id)
  const submittedAt = close.submitStartedAt
  if (submittedAt == null || stopObservedAt === undefined || profitObservedAt === undefined)
    return unavailable('MISSING_ORDER_CLOCK')
  const ordered = (...times: string[]) => times.every((t, i) => i === 0 || ns(t) >= ns(times[i - 1]!))
  if (
    ![stop.terminalAt, profit.terminalAt].every((at) =>
      ordered(entered.at(-1)!.at, plan.exitRequestedAt, at, plan.ordersObservedAt),
    ) ||
    !ordered(plan.ordersObservedAt, plan.planObservedAt, plan.intentCreatedAt, submittedAt, first.at, last.at) ||
    !ordered(stop.terminalAt, stopObservedAt, asOf) ||
    !ordered(profit.terminalAt, profitObservedAt, asOf)
  )
    return unavailable('INCONSISTENT_ORDER_CLOCKS')
  // Notification, ledger posting and broker execution can arrive in different orders.
  let allFillsObservedAt = last.at
  let allFillsAvailableAt = last.at
  for (const fill of exited) {
    const observed = timing.fillObserved.get(fill.id)
    const available = clocks?.available.get(fill.id)
    if (observed === undefined || available == null || !ordered(fill.at, observed, available, asOf))
      return unavailable('MISSING_OR_INCONSISTENT_FILL_CLOCKS')
    if (ns(observed) > ns(allFillsObservedAt)) allFillsObservedAt = observed
    if (ns(available) > ns(allFillsAvailableAt)) allFillsAvailableAt = available
  }
  const elapsed = (from: string, to: string) => Number(ns(to) - ns(from)) / 1e6
  return {
    status: 'OBSERVED',
    closeReason: 'PROTECTION_RELEASED',
    ...plan,
    stopCanceledUpdateAt: stop.terminalAt,
    stopObservedAt,
    profitCanceledUpdateAt: profit.terminalAt,
    profitObservedAt,
    submittedAt,
    firstFillAt: first.at,
    finalFillAt: last.at,
    allFillsObservedAt,
    allFillsAvailableAt,
    elapsedMs: {
      requestToStopCanceled: elapsed(plan.exitRequestedAt, stop.terminalAt),
      stopCanceledToSubmit: elapsed(stop.terminalAt, submittedAt),
      submitToFirstFill: elapsed(submittedAt, first.at),
      stopCanceledToFinalFill: elapsed(stop.terminalAt, last.at),
      finalFillToAllObserved: elapsed(last.at, allFillsObservedAt),
      finalFillToAllAvailable: elapsed(last.at, allFillsAvailableAt),
    },
  } as const
}

// A simultaneous mark uses only prices received at that tick. Later exchange updates can
// qualify depth, never change the risk path. Every change in the open book starts a new path.
export const measureJointExposure = (
  episodes: readonly ClosedEpisode[],
  grouped: ReadonlyMap<string, readonly GainQuote[]>,
) => {
  const legs = episodes
    .map(({ entry, entered, exited }) => ({
      id: entry.id,
      symbol: entry.symbol,
      sign: entry.side === OrderSide.Buy ? 1n : -1n,
      qty: quantity(entered),
      cost: tradedNotionalMicros(entered),
      open: entered[0]!.at,
      full: entered.at(-1)!.at,
      reducing: exited[0]!.at,
      flat: exited.at(-1)!.at,
      quotes: new Map((grouped.get(entry.id) ?? []).map((q) => [ns(q.tickAt), q])),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const cuts = [...new Set(legs.flatMap((l) => [l.open, l.full, l.reducing, l.flat]))].sort(compareIntradayInstants)
  const windows = []
  let partialFillTicks = 0
  for (let i = 1; i < cuts.length; i++) {
    const from = ns(cuts[i - 1]!)
    const until = ns(cuts[i]!)
    if (until <= from) continue
    const held = legs.filter((l) => ns(l.open) <= from && ns(l.flat) >= until)
    if (held.length < 2) continue
    const possibleTicks = Number((until - 1n) / tickNs - from / tickNs)
    if (held.some((l) => ns(l.full) > from || ns(l.reducing) < until)) {
      partialFillTicks += possibleTicks
      continue
    }
    if (new Set(held.map((l) => l.symbol)).size !== held.length)
      return { status: 'UNAVAILABLE', reason: 'OVERLAPPING_SYMBOL' } as const
    type Point = { at: string; grossMicros: string; fullSize: boolean; confirmed: boolean }
    let peak: Point | null = null
    let trough: Point | null = null
    let maxDrawdown: { from: string; through: string; lossMicros: string } | null = null
    let synchronizedTicks = 0,
      fullSizeTicks = 0,
      confirmedTicks = 0,
      allLosingTicks = 0
    ticks: for (const [tick, first] of held[0]!.quotes) {
      if (tick <= from || tick >= until) continue
      let gross = 0n
      let losing = 0
      let fullSize = true,
        confirmed = true
      for (const leg of held) {
        const q = leg.quotes.get(tick)
        if (q === undefined) continue ticks
        const pnl = leg.sign * ((BigInt(q.priceMicros) * leg.qty) / quantityScale - leg.cost)
        gross += pnl
        if (pnl < 0n) losing++
        if (BigInt(q.displayedShares) * quantityScale < leg.qty) fullSize = false
        if (!q.stillDisplayed) confirmed = false
      }
      synchronizedTicks++
      if (fullSize) fullSizeTicks++
      if (fullSize && confirmed) confirmedTicks++
      if (losing === held.length) allLosingTicks++
      const point = { at: first.tickAt, grossMicros: gross.toString(), fullSize, confirmed: fullSize && confirmed }
      if (peak !== null) {
        const drop = BigInt(peak.grossMicros) - gross
        if (maxDrawdown === null || drop > BigInt(maxDrawdown.lossMicros))
          maxDrawdown = { from: peak.at, through: point.at, lossMicros: (drop > 0n ? drop : 0n).toString() }
      }
      if (peak === null || gross > BigInt(peak.grossMicros)) peak = point
      if (trough === null || gross < BigInt(trough.grossMicros)) trough = point
    }
    const notional = (side: bigint) => held.reduce((sum, l) => sum + (l.sign === side ? l.cost : 0n), 0n).toString()
    windows.push({
      after: cuts[i - 1]!,
      before: cuts[i]!,
      entryIds: held.map((l) => l.id),
      longEntryMicros: notional(1n),
      shortEntryMicros: notional(-1n),
      possibleTicks,
      synchronizedTicks,
      fullSizeTicks,
      confirmedTicks,
      allLosingTicks,
      peak,
      trough,
      maxDrawdown,
    })
  }
  const status = windows.some((w) => w.synchronizedTicks > 0)
    ? 'OBSERVED'
    : windows.length > 0
      ? 'NO_SYNCHRONIZED_MARKS'
      : partialFillTicks > 0
        ? 'PARTIAL_ONLY'
        : 'NO_OVERLAP'
  return { status, basis: 'RECEIVED_IEX_EXIT_SIDE', partialFillTicks, windows } as const
}

export const measurePositionGains = Effect.fn('daily-sleeves.measurePositionGains')(function* (
  strategyProtocol: string | null,
  session: AuditSession,
  audit: PaperAudit,
  episodes: readonly ClosedEpisode[],
  flatToFlat: boolean,
  read: typeof readGainQuotes = readGainQuotes,
  clocks?: Pick<AuditClocks, 'positionMarks' | 'exitTiming' | 'available'>,
) {
  if (strategyProtocol === null || !xenonV59Protocols.includes(strategyProtocol)) return undefined
  const identity = {
    policy,
    profitLockPolicy: {
      id: xenonExecutableProfitLockPolicyId,
      policyHash: xenonExecutableProfitLockPolicyHash,
      ...xenonExecutableProfitLockPolicy,
    },
    sessionDate: session.date,
    strategyProtocol,
  }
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
  const marks = clocks?.positionMarks
  const holds = new Map<string, JevPositionMark[]>()
  let invalid = marks === null
  for (const mark of marks ?? []) {
    if (!byId.has(mark.entryId)) invalid = true
    const rows = holds.get(mark.entryId)
    if (rows !== undefined) rows.push(mark)
    else holds.set(mark.entryId, [mark])
  }
  const grouped = new Map<string, GainQuote[]>()
  for (const q of result._tag === 'Success' ? result.success : []) {
    if (!byId.has(q.entryId)) return unavailable('UNKNOWN_ENTRY')
    const rows = grouped.get(q.entryId)
    if (rows !== undefined) rows.push(q)
    else grouped.set(q.entryId, [q])
  }
  const positions = []
  for (const ep of episodes) {
    const exitTiming = measureExitTiming(ep, session, clocks)
    const qty = quantity(ep.entered)
    const row = replayPositionGains(
      ep,
      (grouped.get(ep.entry.id) ?? []).filter((q) => BigInt(q.displayedShares) * quantityScale >= qty),
      invalid ? null : holds.get(ep.entry.id),
      session.positionMarks,
      exitTiming.status === 'OBSERVED' ? exitTiming : undefined,
      grouped.get(ep.entry.id) ?? [],
    )
    if (row === null) return unavailable('INVALID_EPISODE')
    positions.push({ ...row, exitTiming })
  }
  if (result._tag === 'Failure') return { ...unavailable(result.failure.reason), positions } as const
  const missing = positions.filter((row) => row.peak === null).length
  return {
    ...identity,
    status: missing === 0 ? 'OBSERVED' : 'INCOMPLETE',
    missing,
    positions,
    jointExposure: measureJointExposure(episodes, grouped),
  } as const
})
