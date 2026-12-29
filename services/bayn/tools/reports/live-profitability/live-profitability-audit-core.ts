import { Result } from 'effect'

import { cryptoMaximumTakerFeeBps } from '@/src/broker/crypto-fees'
import {
  OrderSide,
  OrderStatus,
  OrderType,
  TerminalOutcome,
  type Fill as ContractFill,
} from '@/src/execution/contracts'
import { legacyFillSchemaVersion } from '@/src/execution/legacy-wire'
import {
  defaultSessionReentryPolicy,
  defaultSessionReentryPolicyHash,
  deriveSessionClosedRoundTrips,
  evaluateSessionReentryGate,
} from '@/src/jev/session-reentry-policy'
import { compareIntradayInstants, intradayAgeNanos, millisecondsAsNanos } from '@/src/market-data/intraday/time'
import { quantityScale, quantityToDecimal } from '@/src/quantity'
import { calculateSessionFees } from '@/src/strategy/execution-model/fees'
import { IntradayAlphaPhase, intradayAlphaNoiseAreaSymbols } from '@/src/strategy/intraday-alpha/constants'
import { intradayExecutionModel } from '@/src/strategy/intraday-market'
import {
  EntrySkipReason,
  before,
  atOrBefore,
  quoteArrival,
  isJevAuditSleeve,
  type AuditInput,
  type AuditSession as Session,
  type AuditEntry as Entry,
  type AuditFill as Fill,
  type AuditOrder as Order,
  type XenonEntryTag,
} from '@/tools/reports/live-profitability/evidence'

const priceScale = 1_000_000_000n
const promotionBps = 2.5
const breakevenBps = 11.2
const recentBreakevenBps = 15.6
const byKey = (a: string, b: string) => (a < b ? -1 : a === b ? 0 : 1)
const add = (values: readonly bigint[]) => values.reduce((sum, value) => sum + value, 0n)
const sign = (side: OrderSide) => (side === OrderSide.Buy ? 1n : -1n)
const ratio = (n: number, d: number) => (d === 0 ? null : n / d)
const round = (value: number) => Number(value.toFixed(6))
const notionalPerMicro = (priceScale / 1_000_000n) * quantityScale
const usdMicros = (notional: bigint) => notional / notionalPerMicro
const fillNotional = (fill: Fill) => BigInt(fill.priceAtoms) * BigInt(fill.quantityAtoms)
export const tradedNotionalMicros = (fills: readonly Fill[]) => usdMicros(add(fills.map(fillNotional)))
const quantity = (fills: readonly Fill[]) => add(fills.map((fill) => BigInt(fill.quantityAtoms)))
const delta = (fill: Fill) => sign(fill.side) * BigInt(fill.quantityAtoms)
const working = (order: Order) =>
  [OrderStatus.New, OrderStatus.Pending, OrderStatus.PartiallyFilled].includes(order.status)

export const summarizeBps = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const lower = sorted[Math.floor((sorted.length - 1) / 2)]
  const upper = sorted[Math.floor(sorted.length / 2)]
  return {
    samples: sorted.length,
    meanBps: sorted.length === 0 ? null : sorted.reduce((a, b) => a + b, 0) / sorted.length,
    medianBps: lower === undefined || upper === undefined ? null : (lower + upper) / 2,
  }
}
const presentBps = ({ samples, meanBps, medianBps }: ReturnType<typeof summarizeBps>) => ({
  samples,
  meanBps: meanBps === null ? null : round(meanBps),
  medianBps: medianBps === null ? null : round(medianBps),
})
const distribution = (values: readonly number[]) => presentBps(summarizeBps(values))

const latencyMs = (startAt: string | null | undefined, endAt: string | null | undefined): number | null => {
  if (startAt === null || startAt === undefined || endAt === null || endAt === undefined) return null
  try {
    const nanos = intradayAgeNanos(endAt, startAt)
    if (nanos < 0n) return null
    return Number((Number(nanos) / 1_000_000).toFixed(3))
  } catch {
    return null
  }
}

export const summarizeLatency = (values: readonly number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const n = sorted.length
  if (n === 0) return { samples: 0, medianMs: null, p95Ms: null, maxMs: null }
  const lower = sorted[Math.floor((n - 1) / 2)]!
  const upper = sorted[Math.floor(n / 2)]!
  const p95Index = Math.min(n - 1, Math.ceil(n * 0.95) - 1)
  return {
    samples: n,
    medianMs: Number(((lower + upper) / 2).toFixed(3)),
    p95Ms: Number(sorted[p95Index]!.toFixed(3)),
    maxMs: Number(sorted[n - 1]!.toFixed(3)),
  }
}

export interface EntryLatenciesMs {
  readonly barCloseToDecisionMs: number | null
  readonly decisionToSubmitMs: number | null
  readonly submitToAckMs: number | null
  readonly ackToFirstFillMs: number | null
  readonly fillToProtectionAckMs: number | null
  readonly barCloseToFirstFillMs: number | null
}

const benchmarkFills = (fills: readonly Fill[], benchmark: (fill: Fill) => string | null) => {
  let coveredFills = 0
  let traded = 0n
  let reference = 0n
  let adverse = 0n
  for (const fill of fills) {
    const micros = benchmark(fill)
    if (micros === null) continue
    coveredFills++
    traded += fillNotional(fill)
    const expected = BigInt(micros) * 1_000n * BigInt(fill.quantityAtoms)
    reference += expected
    adverse += sign(fill.side) * (fillNotional(fill) - expected)
  }
  return { coveredFills, traded, reference, adverse }
}

const slippage = (fills: readonly Fill[], benchmark: (fill: Fill) => string | null) => {
  const { coveredFills, reference, adverse } = benchmarkFills(fills, benchmark)
  return coveredFills !== fills.length || reference === 0n ? null : (Number(adverse) / Number(reference)) * 10_000
}

const group = <A>(rows: readonly A[], key: (row: A) => string) => {
  const groups = new Map<string, A[]>()
  for (const row of rows) {
    const k = key(row)
    const values = groups.get(k)
    if (values === undefined) groups.set(k, [row])
    else values.push(row)
  }
  return groups
}

type Quote = Session['market']['quotes'][number]

const pastLimit = (order: Order, price: string) =>
  order.limitMicros !== null && sign(order.side) * (BigInt(price) - BigInt(order.limitMicros)) > 0n

const sipFillSensitivity = (
  fills: readonly Fill[],
  bySymbol: ReadonlyMap<string, readonly Fill[]>,
  quotes: ReadonlyMap<string, readonly Quote[]>,
  boundOrder: (fill: Fill) => Order | undefined,
  calendar: Session['calendar'],
  net: bigint | null,
) => {
  const prices = new Map<string, string>()
  let overdrawnQuoteSides = 0
  let outsideRecordedLimitFills = 0
  let excess = 0n
  if (calendar !== null) {
    for (const [symbol, executions] of bySymbol) {
      const book = (quotes.get(symbol) ?? []).filter((row) => row.feed === 'sip' && atOrBefore(calendar.openAt, row.at))
      let next = 0
      let last: Quote | undefined
      let conflict = false
      let bid = 0n
      let ask = 0n
      for (const fill of executions) {
        if (!before(fill.at, calendar.closeAt)) break
        while (next < book.length && before(book[next]!.at, fill.at)) {
          const quote = book[next++]!
          if (last !== undefined && compareIntradayInstants(quote.at, last.at) === 0) {
            conflict ||=
              quote.bidMicros !== last.bidMicros ||
              quote.askMicros !== last.askMicros ||
              quote.bidShares !== last.bidShares ||
              quote.askShares !== last.askShares
            continue
          }
          last = quote
          conflict = false
          bid = BigInt(quote.bidShares) * quantityScale
          ask = BigInt(quote.askShares) * quantityScale
        }
        if (
          last === undefined ||
          conflict ||
          last.bidMicros === null ||
          last.askMicros === null ||
          BigInt(last.bidMicros) >= BigInt(last.askMicros) ||
          intradayAgeNanos(fill.at, last.at) > millisecondsAsNanos(2_000)
        )
          continue
        const buy = fill.side === OrderSide.Buy
        const price = buy ? last.askMicros : last.bidMicros
        const available = buy ? ask : bid
        const quantity = BigInt(fill.quantityAtoms)
        prices.set(fill.id, price)
        const order = boundOrder(fill)
        if (order !== undefined && pastLimit(order, price)) outsideRecordedLimitFills++
        if (quantity > available) {
          if (available >= 0n) overdrawnQuoteSides++
          excess += (available < 0n ? quantity : quantity - available) * BigInt(price)
        }
        if (buy) ask -= quantity
        else bid -= quantity
      }
    }
  }
  const { coveredFills, traded, adverse } = benchmarkFills(fills, (fill) => prices.get(fill.id) ?? null)
  const slippage = coveredFills === 0 ? null : usdMicros(adverse)
  return {
    coveredFills,
    coveredTradedNotionalMicros: usdMicros(traded).toString(),
    overdrawnQuoteSides,
    outsideRecordedLimitFills,
    excessNotionalMicros: coveredFills === 0 ? null : (excess / quantityScale).toString(),
    touchSlippageMicros: slippage?.toString() ?? null,
    repricedNetRealizedMicros: net === null || slippage === null ? null : (net + slippage).toString(),
  }
}

const extraCostSensitivity = (fills: readonly Fill[], net: bigint | null) => {
  const turnover = add(fills.map(fillNotional))
  if (net === null || turnover === 0n) return { breakEvenBpsPerSide: null, netAfterOneBpPerSideMicros: null }
  const denominator = notionalPerMicro * 10_000n
  return {
    breakEvenBpsPerSide: round(Number(net * denominator) / Number(turnover)),
    netAfterOneBpPerSideMicros: (net - (turnover + denominator - 1n) / denominator).toString(),
  }
}

const marketDrift = (session: Session) => {
  const bars = session.market.bars.filter(
    ({ at }) =>
      session.calendar !== null &&
      atOrBefore(session.calendar.openAt, at) &&
      Date.parse(at) + 60_000 <= Date.parse(session.calendar.closeAt) &&
      Date.parse(at) + 60_000 <= Date.parse(session.asOf),
  )
  const bySymbol = group(bars, ({ symbol }) => symbol)
  return [...bySymbol]
    .sort(([a], [b]) => byKey(a, b))
    .map(([symbol, rows]) => {
      const samples: number[] = []
      let unmatchedMinutes = 0
      let conflictingMinutes = 0
      for (const [, minute] of [...group(rows, ({ at }) => String(Date.parse(at)))].sort(
        ([a], [b]) => Number(a) - Number(b),
      )) {
        const iex = new Set(minute.filter(({ feed }) => feed === 'iex').map(({ closeMicros }) => closeMicros))
        const sip = new Set(minute.filter(({ feed }) => feed === 'sip').map(({ closeMicros }) => closeMicros))
        const [left] = iex
        const [right] = sip
        if (iex.size > 1 || sip.size > 1) conflictingMinutes++
        else if (left === undefined || right === undefined) unmatchedMinutes++
        else samples.push((Number(BigInt(left) - BigInt(right)) / Number(right)) * 10_000)
      }
      return {
        symbol,
        ...distribution(samples),
        absolute: distribution(samples.map(Math.abs)),
        unmatchedMinutes,
        conflictingMinutes,
      }
    })
}

const controllerWindow = ({ calendar, expectedSession, asOf, controller }: Session) => {
  // A retained schedule can establish a missed window. It cannot establish the exchange close.
  const window =
    calendar !== null
      ? { source: 'REGULAR_SESSION' as const, startAt: calendar.openAt, endAt: calendar.closeAt }
      : expectedSession !== null
        ? {
            source: 'CONTROLLER_SCHEDULE' as const,
            startAt: expectedSession.firstObservationAt,
            endAt: expectedSession.submissionCutoffAt,
          }
        : null
  if (window === null) return null
  const { startAt, endAt } = window
  if (asOf < startAt) return { ...window, passes: 0, longestGapMs: null }
  const completions = controller
    .map(({ at }) => at)
    .filter((at) => at >= startAt && at < endAt)
    .sort()
  let previous = Date.parse(startAt)
  let longestGapMs = 0
  for (const at of completions) {
    const current = Date.parse(at)
    longestGapMs = Math.max(longestGapMs, current - previous)
    previous = current
  }
  const tail = Date.parse(asOf < endAt ? asOf : endAt) - previous
  return { ...window, passes: completions.length, longestGapMs: Math.max(longestGapMs, tail) }
}

const executionBook = (session: Session) => {
  const orderById = new Map(session.orders.map((order) => [order.id, order]))
  const fills = session.fills.toSorted((a, b) => compareIntradayInstants(a.at, b.at) || byKey(a.id, b.id))
  const symbolFills = group(fills, ({ symbol }) => symbol)
  const boundOrder = (fill: Fill) => {
    const order = orderById.get(fill.orderId)
    return order?.symbol === fill.symbol && order.side === fill.side ? order : undefined
  }

  return { orderById, fills, symbolFills, boundOrder }
}

// This comparison has no effect on the recorded evidence, audit hash or qualification.
export const paperTouch = (session: Session, book: readonly Quote[]) => {
  const { fills, symbolFills, boundOrder } = executionBook(session)
  const quotes = group(
    book.toSorted((a, b) => compareIntradayInstants(a.at, b.at)),
    (q) => q.symbol,
  )
  const { repricedNetRealizedMicros: _, ...touch } = sipFillSensitivity(
    fills,
    symbolFills,
    quotes,
    boundOrder,
    session.calendar,
    null,
  )
  return touch
}

export interface ClosedEpisode {
  entry: Entry
  entered: readonly Fill[]
  exited: readonly Fill[]
}
const auditSession = (session: Session, closed?: (episode: ClosedEpisode) => void) => {
  const { orderById, fills, symbolFills, boundOrder } = executionBook(session)
  const entryById = new Map(session.entries.map((entry) => [entry.id, entry]))
  const fillsByOrder = group(fills, ({ orderId }) => orderId)
  const openingQty = new Map(
    session.openingPositions.map(({ symbol, quantityAtoms }) => [symbol, BigInt(quantityAtoms)]),
  )
  const entryFor = (order: Order | undefined) => {
    if (order === undefined || order.entryId === null || order.parentId !== null || order.protective) return undefined
    const entry = entryById.get(order.entryId)
    return entry?.symbol === order.symbol && entry.side === order.side ? entry : undefined
  }
  const ordersByEntry = group(session.orders, (order) => entryFor(order)?.id ?? '')
  const protectiveOrdersByEntry = group(
    session.orders.filter((order) => order.protective),
    (order) => entryById.get(order.entryId ?? '')?.id ?? entryFor(orderById.get(order.parentId ?? ''))?.id ?? '',
  )
  const quotes = group(
    session.market.quotes
      .filter(({ at }) => atOrBefore(session.dayStartAt, at) && atOrBefore(at, session.asOf))
      .toSorted(
        (a, b) =>
          compareIntradayInstants(a.at, b.at) ||
          byKey(a.feed, b.feed) ||
          byKey(a.bidMicros ?? '', b.bidMicros ?? '') ||
          byKey(a.askMicros ?? '', b.askMicros ?? ''),
      ),
    ({ symbol }) => symbol,
  )
  const marks = group(session.positionMarks, ({ symbol }) => symbol)
  const oppositePrice = (order: Order, quote: Session['market']['quotes'][number]) =>
    order.side === OrderSide.Buy ? quote.askMicros : quote.bidMicros
  const orderFills = (order: Order) => (fillsByOrder.get(order.id) ?? []).filter((fill) => boundOrder(fill) === order)
  const entryReports = session.entries
    .toSorted((a, b) => byKey(a.id, b.id))
    .map(({ riskExpiresAt, ...entry }) => {
      const orders = (ordersByEntry.get(entry.id) ?? []).toSorted(
        (a, b) => compareIntradayInstants(a.openedAt, b.openedAt) || byKey(a.id, b.id),
      )
      const matched = orders
        .flatMap(orderFills)
        .toSorted((a, b) => compareIntradayInstants(a.at, b.at) || byKey(a.id, b.id))
      const filled = quantity(matched)
      const collarMissed =
        filled === 0n &&
        orders.length > 0 &&
        orders.every((order) => {
          const submit = order.submitStartedAt
          if (
            submit == null ||
            order.limitMicros === null ||
            order.terminalAt === null ||
            before(order.terminalAt, submit) ||
            (order.status !== OrderStatus.Expired && order.status !== OrderStatus.Canceled)
          )
            return false
          // Require every retained quote at the latest available event time to agree the limit was missed.
          const book = quotes.get(order.symbol) ?? []
          let latest: string | undefined
          for (let i = book.length - 1; i >= 0; i--) {
            const quote = book[i]!
            if (latest !== undefined && before(quote.at, latest)) break
            if (before(submit, quote.at) || quote.feed !== 'iex') continue
            if (intradayAgeNanos(submit, quote.at) > millisecondsAsNanos(1_000)) break
            const arrival = quoteArrival(quote)
            if (arrival === null || before(submit, arrival)) continue
            const price = oppositePrice(order, quote)
            if (price === null || !pastLimit(order, price)) return false
            latest = quote.at
          }
          return latest !== undefined
        })
      const postSubmitSkipReason: EntrySkipReason | undefined =
        filled === 0n && orders.length > 0
          ? collarMissed
            ? EntrySkipReason.CollarMiss
            : orders.some((order) => order.status === OrderStatus.Expired)
              ? EntrySkipReason.WindowExpiry
              : orders.some((order) => order.status === OrderStatus.Rejected)
                ? EntrySkipReason.BrokerRejected
                : orders.some((order) => order.status === OrderStatus.Canceled)
                  ? EntrySkipReason.OrderCanceled
                  : undefined
          : undefined
      const preSubmitIntentSkipReason: EntrySkipReason | undefined =
        filled === 0n && orders.length === 0 && entry.intentTerminalOutcome != null
          ? entry.intentTerminalOutcome === TerminalOutcome.Expired
            ? EntrySkipReason.WindowExpiry
            : entry.intentTerminalOutcome === TerminalOutcome.Rejected
              ? EntrySkipReason.BrokerRejected
              : entry.intentTerminalOutcome === TerminalOutcome.Canceled
                ? EntrySkipReason.OrderCanceled
                : entry.intentTerminalOutcome === TerminalOutcome.Blocked
                  ? EntrySkipReason.OtherUnfunded
                  : undefined
          : undefined
      const entrySkipReason = postSubmitSkipReason ?? preSubmitIntentSkipReason
      const firstOrder = orders[0]
      const firstFill = matched[0]
      const protectiveAckTimes = (protectiveOrdersByEntry.get(entry.id) ?? [])
        .map((order) => order.brokerAckAt ?? order.openedAt)
        .toSorted((a, b) => compareIntradayInstants(a, b))
      const earliestProtectionAckAt = protectiveAckTimes[0] ?? null
      const submitStartedAt = firstOrder?.submitStartedAt ?? null
      const explicitBrokerAckAt = firstOrder?.brokerAckAt ?? null
      const ackOrOpenAt = firstOrder === undefined ? null : (explicitBrokerAckAt ?? firstOrder.openedAt)
      const hasExplicitTiming =
        entry.xenonTag !== undefined ||
        entry.barCloseAt !== undefined ||
        entry.decidedAt !== undefined ||
        firstOrder?.submitStartedAt !== undefined ||
        firstOrder?.brokerAckAt !== undefined
      const latenciesMs: EntryLatenciesMs = {
        barCloseToDecisionMs: latencyMs(entry.barCloseAt, entry.decidedAt),
        decisionToSubmitMs: latencyMs(entry.decidedAt, submitStartedAt),
        submitToAckMs: latencyMs(submitStartedAt, explicitBrokerAckAt),
        ackToFirstFillMs: latencyMs(ackOrOpenAt, firstFill?.at ?? null),
        fillToProtectionAckMs: latencyMs(firstFill?.at ?? null, earliestProtectionAckAt),
        barCloseToFirstFillMs: latencyMs(entry.barCloseAt, firstFill?.at ?? null),
      }
      const hasAnyLatency = hasExplicitTiming && Object.values(latenciesMs).some((value) => value !== null)
      const includeSkipReason =
        entry.xenonTag !== undefined || (session.skippedEntries?.length ?? 0) > 0 || entrySkipReason !== undefined
      const displaySlip = (reference: (fill: Fill) => string | null) => {
        const result = slippage(matched, reference)
        return result === null ? null : round(result)
      }
      return {
        ...entry,
        orderIds: orders.map(({ id }) => id).sort(),
        filledQuantityAtoms: filled.toString(),
        fullyFilled: filled === BigInt(entry.quantityAtoms),
        collarMissed,
        versusSignalBps: displaySlip(() => entry.signalMicros),
        versusReferenceBps: displaySlip(() => entry.referenceMicros),
        versusLimitBps: displaySlip((fill) => boundOrder(fill)?.limitMicros ?? null),
        ...(includeSkipReason && entrySkipReason !== undefined ? { skipReason: entrySkipReason } : {}),
        // Keep signed risk time separate from elapsed latencies. Broker open and fill times cannot substitute for submit.
        ...(riskExpiresAt !== undefined && submitStartedAt !== null
          ? { riskRemainingAtSubmitStartMs: Number(intradayAgeNanos(riskExpiresAt, submitStartedAt)) / 1_000_000 }
          : {}),
        ...(hasAnyLatency ? { latenciesMs } : {}),
      }
    })

  const stopReports = session.orders
    .filter((order) => order.type === OrderType.StopLimit && order.protective)
    .toSorted((a, b) => byKey(a.id, b.id))
    .map((order) => {
      const expected = order.quantityAtoms === null ? null : BigInt(order.quantityAtoms)
      const matched = orderFills(order)
      // A resting child is not an exit for a flat account (e.g. before its entry fills or after a sibling fills).
      const inventoryFills = symbolFills.get(order.symbol) ?? []
      let inventory = openingQty.get(order.symbol) ?? 0n
      let cursor = 0
      const executable = (quotes.get(order.symbol) ?? []).filter((quote) => {
        let fill = inventoryFills[cursor]
        while (fill !== undefined && atOrBefore(fill.at, quote.at)) {
          inventory += delta(fill)
          fill = inventoryFills[++cursor]
        }
        return (
          sign(order.side) * inventory < 0n &&
          atOrBefore(order.openedAt, quote.at) &&
          (order.terminalAt === null || before(quote.at, order.terminalAt)) &&
          oppositePrice(order, quote) !== null
        )
      })
      const liveQuotes = executable.filter(({ feed }) => feed === 'iex')
      const observed = liveQuotes.length > 0 ? liveQuotes : executable
      const stop = order.stopMicros
      const crossesStop = (price: string) => stop !== null && sign(order.side) * (BigInt(price) - BigInt(stop)) >= 0n
      const unfilledAt = (at: string) =>
        expected !== null && quantity(matched.filter((fill) => atOrBefore(fill.at, at))) < expected
      const crossed = observed.flatMap((quote) => {
        const price = oppositePrice(order, quote)
        return price !== null && crossesStop(price) ? [{ ...quote, price }] : []
      })
      const incident = crossed.find(({ price, at }) => pastLimit(order, price) && unfilledAt(at))
      // Position marks can document a stranded order without an archive quote. They never prove executable liquidity.
      const mark = (marks.get(order.symbol) ?? [])
        .filter(
          (row) =>
            sign(order.side) * BigInt(row.quantityAtoms) < 0n &&
            atOrBefore(session.dayStartAt, row.at) &&
            atOrBefore(order.openedAt, row.at) &&
            atOrBefore(row.at, order.terminalAt ?? session.asOf) &&
            crossesStop(row.priceMicros) &&
            pastLimit(order, row.priceMicros) &&
            unfilledAt(row.at),
        )
        .toSorted((a, b) => compareIntradayInstants(a.at, b.at) || byKey(a.priceMicros, b.priceMicros))[0]
      const owner = entryById.get(order.entryId ?? '') ?? entryFor(orderById.get(order.parentId ?? ''))
      return {
        orderId: order.id,
        symbol: order.symbol,
        sleeve: owner?.sleeve ?? 'UNATTRIBUTED',
        status: order.status,
        terminalAt: order.terminalAt,
        stopMicros: stop,
        limitMicros: order.limitMicros,
        filledQuantityAtoms: quantity(matched).toString(),
        fullyFilled: quantity(matched) === expected,
        observedQuotes: observed.length,
        stopCrossed: crossed.length > 0 || matched.length > 0 || mark !== undefined,
        gapThrough:
          incident !== undefined
            ? {
                source: 'QUOTE' as const,
                at: incident.at,
                feed: incident.feed,
                oppositePriceMicros: incident.price,
                firstObservedCrossAlreadyPastLimit: incident === crossed[0],
              }
            : mark !== undefined
              ? {
                  source: 'POSITION_MARK' as const,
                  at: mark.at,
                  markPriceMicros: mark.priceMicros,
                }
              : null,
      }
    })

  // Own a flat-to-flat episode only when every opening/add fill binds the same verified entry.
  // Reversals and carry-ins are not manufactured into attributable round trips.
  const closeQty = new Map(openingQty)
  const endQty = new Map(openingQty)
  const postCloseOrders = session.orders.filter(
    ({ openedAt }) => session.calendar !== null && atOrBefore(session.calendar.closeAt, openedAt),
  )
  const postCloseFills = fills.filter(({ at }) => session.calendar !== null && atOrBefore(session.calendar.closeAt, at))
  const sleevesByFill = new Map<string, Entry['sleeve']>()
  const tagsByFill = new Map<string, XenonEntryTag>()
  const ownerEntryByFill = new Map<string, Entry>()
  const closedFillIds = new Set<string>()
  const openSleeves = new Map<string, Entry['sleeve']>()
  const openTags = new Map<string, XenonEntryTag>()
  const closeSleeves = new Map<string, Entry['sleeve']>()
  const closeTags = new Map<string, XenonEntryTag>()
  type OwnedTrade = { entryId: string; symbol: string; sleeve: Entry['sleeve']; xenonTag?: XenonEntryTag }
  const episodes: (OwnedTrade & { roundTripBps: number | null })[] = []
  const timedExitBreaches: (OwnedTrade & { dueAt: string; flatAt: string | null })[] = []
  for (const [symbol, rows] of symbolFills) {
    let inventory = openingQty.get(symbol) ?? 0n
    let owner: Entry | undefined
    let entered: Fill[] = []
    let exited: Fill[] = []
    const finish = (open: boolean) => {
      const firstFill = entered[0]
      const lastExit = exited.at(-1)
      if (owner === undefined || firstFill === undefined) return
      for (const fill of [...entered, ...exited]) {
        sleevesByFill.set(fill.id, owner.sleeve)
        ownerEntryByFill.set(fill.id, owner)
        if (owner.xenonTag !== undefined) tagsByFill.set(fill.id, owner.xenonTag)
      }
      if (open) {
        openSleeves.set(symbol, owner.sleeve)
        if (owner.xenonTag !== undefined) openTags.set(symbol, owner.xenonTag)
      }
      if (
        session.calendar !== null &&
        before(firstFill.at, session.calendar.closeAt) &&
        (open || lastExit === undefined || atOrBefore(session.calendar.closeAt, lastExit.at))
      ) {
        closeSleeves.set(symbol, owner.sleeve)
        if (owner.xenonTag !== undefined) closeTags.set(symbol, owner.xenonTag)
      }
      if (owner.holdMinutes !== null) {
        const dueAt = new Date(Date.parse(firstFill.at) + owner.holdMinutes * 60_000).toISOString()
        const observedUntil = open ? session.asOf : lastExit?.at
        if (observedUntil !== undefined && before(dueAt, observedUntil))
          timedExitBreaches.push({
            entryId: owner.id,
            sleeve: owner.sleeve,
            symbol,
            dueAt,
            flatAt: open ? null : (lastExit?.at ?? null),
          })
      }
      if (!open) {
        for (const fill of [...entered, ...exited]) closedFillIds.add(fill.id)
        closed?.({ entry: owner, entered, exited })
        const entryBps = slippage(entered, () => owner?.signalMicros ?? owner?.referenceMicros ?? null)
        const exitBps = slippage(exited, (fill) => {
          const order = boundOrder(fill)
          return order?.exitReferenceMicros ?? null
        })
        episodes.push({
          entryId: owner.id,
          symbol,
          sleeve: owner.sleeve,
          ...(owner.xenonTag === undefined ? {} : { xenonTag: owner.xenonTag }),
          roundTripBps: entryBps === null || exitBps === null ? null : entryBps + exitBps,
        })
      }
    }
    let atClose = inventory
    for (const fill of rows) {
      const change = delta(fill)
      const next = inventory + change
      if (session.calendar !== null && before(fill.at, session.calendar.closeAt)) atClose += change
      const entry = entryFor(boundOrder(fill))
      if (inventory === 0n) {
        owner = entry
        entered = [fill]
        exited = []
      } else if (inventory > 0n === change > 0n) {
        if (entry !== owner || exited.length > 0) owner = undefined
        entered.push(fill)
      } else {
        if ((next !== 0n && inventory > 0n !== next > 0n) || entry !== undefined) owner = undefined
        exited.push(fill)
      }
      inventory = next
      if (inventory === 0n) finish(false)
    }
    if (inventory !== 0n) finish(true)
    closeQty.set(symbol, atClose)
    endQty.set(symbol, inventory)
  }

  const closeReached = session.calendar !== null && session.asOf >= session.calendar.closeAt
  const reconciliation = session.reconciliation
  const brokerPositions = new Map(
    (reconciliation?.positions ?? []).filter(({ symbol }) => !symbol.includes('/')).map((row) => [row.symbol, row]),
  )
  const positionEvidence =
    reconciliation !== null &&
    session.calendar !== null &&
    reconciliation.positionsAt !== null &&
    reconciliation.positionsAt >= session.calendar.openAt &&
    reconciliation.coversActivity
  const eodEvidence = positionEvidence && reconciliation.positionsAt >= session.calendar.closeAt
  const symbols = [
    ...new Set([
      ...openingQty.keys(),
      ...endQty.keys(),
      ...brokerPositions.keys(),
      ...entryReports.map(({ symbol }) => symbol),
      ...stopReports.map(({ symbol }) => symbol),
      ...session.orders.map(({ symbol }) => symbol),
    ]),
  ].sort()
  const positions = symbols.map((symbol) => {
    const broker = brokerPositions.get(symbol)
    const ending = endQty.get(symbol) ?? 0n
    const brokerQty = positionEvidence ? BigInt(broker?.quantityAtoms ?? '0') : null
    return {
      symbol,
      sleeve: openSleeves.get(symbol) ?? 'UNATTRIBUTED',
      regularCloseSleeve: closeSleeves.get(symbol) ?? 'UNATTRIBUTED',
      openingQuantity: quantityToDecimal(openingQty.get(symbol) ?? 0n),
      regularCloseQuantity: closeReached ? quantityToDecimal(closeQty.get(symbol) ?? 0n) : null,
      lastLedgerQuantity: quantityToDecimal(ending),
      lastBrokerQuantity: brokerQty === null ? null : quantityToDecimal(brokerQty),
      eodUnrealizedMicros: !eodEvidence || brokerQty !== ending ? null : (broker?.unrealizedMicros ?? '0'),
    }
  })
  const regularCloseBreaches = positions.filter(
    ({ regularCloseQuantity }) => regularCloseQuantity !== null && regularCloseQuantity !== '0',
  )
  const eodNonFlat = closeReached
    ? positions.filter(
        ({ lastLedgerQuantity, lastBrokerQuantity }) =>
          lastLedgerQuantity !== '0' || (eodEvidence && lastBrokerQuantity !== null && lastBrokerQuantity !== '0'),
      )
    : []
  const brokerInventoryMismatch =
    positionEvidence &&
    positions.some(({ lastBrokerQuantity, lastLedgerQuantity }) => lastBrokerQuantity !== lastLedgerQuantity)
  const noAdmissibleCut = session.controller.filter((row) => row.noAdmissibleCut).length
  const closeMarketDataUnavailable = session.controller.filter((row) => row.closeMarketDataUnavailable).length
  const closeWindowExpired = session.controller.filter((row) => row.closeWindowExpired).length
  const unresolvedOrders = session.orders.filter(working).length
  const unresolvedFills = fills.filter((fill) => boundOrder(fill) === undefined || fill.realizedMicros === null).length

  const metrics = (symbol?: string, sleeve?: string, tag?: XenonEntryTag) => {
    const match = (s: string, e: string, t?: XenonEntryTag) =>
      (symbol === undefined || s === symbol) &&
      (sleeve === undefined || e === sleeve) &&
      (tag === undefined || t === tag)
    const executions = fills.filter((fill) =>
      match(fill.symbol, sleevesByFill.get(fill.id) ?? 'UNATTRIBUTED', tagsByFill.get(fill.id)),
    )
    const entries = entryReports.filter((entry) => match(entry.symbol, entry.sleeve, entry.xenonTag))
    const stops = stopReports.filter((stop) => {
      const ownerEntry = entryById.get(orderById.get(stop.orderId)?.entryId ?? '')
      return match(stop.symbol, stop.sleeve, ownerEntry?.xenonTag)
    })
    const exposure = positions.filter((row) => match(row.symbol, row.sleeve, openTags.get(row.symbol)))
    const trades = episodes.filter((row) => match(row.symbol, row.sleeve, row.xenonTag))
    const gross = add(executions.map((fill) => BigInt(fill.realizedMicros ?? '0')))
    const directFees = add(executions.map((fill) => BigInt(fill.feeMicros)))
    const sessionFees =
      symbol === undefined && sleeve === undefined && tag === undefined ? BigInt(session.postedFeeDebitMicros) : 0n
    const notional = tradedNotionalMicros(executions)
    const complete = executions.every((fill) => fill.realizedMicros !== null) && session.missingFillEvents === 0
    const unrealized =
      exposure.some((row) => row.eodUnrealizedMicros === null) || !eodEvidence
        ? null
        : add(exposure.map((row) => BigInt(row.eodUnrealizedMicros ?? '0'))).toString()
    return {
      fills: executions.length,
      realizedMicros: complete ? gross.toString() : null,
      eodUnrealizedMicros: unrealized,
      directFeesMicros: directFees.toString(),
      unallocatedPostedFeesMicros: sessionFees.toString(),
      netRealizedMicros: complete ? (gross - directFees - sessionFees).toString() : null,
      tradedNotionalMicros: notional.toString(),
      annualizedTurnoverContribution:
        session.openingEquityMicros === null
          ? null
          : round((252 * Number(notional)) / Number(session.openingEquityMicros)),
      entries: entries.length,
      entryFillRate: ratio(
        entries.filter(({ filledQuantityAtoms }) => filledQuantityAtoms !== '0').length,
        entries.length,
      ),
      entryFullFillRate: ratio(entries.filter(({ fullyFilled }) => fullyFilled).length, entries.length),
      collarMissRate: ratio(entries.filter(({ collarMissed }) => collarMissed).length, entries.length),
      entryVsSignal: distribution(
        entries.flatMap(({ versusSignalBps }) => (versusSignalBps === null ? [] : [versusSignalBps])),
      ),
      entryVsReference: distribution(
        entries.flatMap(({ versusReferenceBps }) => (versusReferenceBps === null ? [] : [versusReferenceBps])),
      ),
      entryVsLimit: distribution(
        entries.flatMap(({ versusLimitBps }) => (versusLimitBps === null ? [] : [versusLimitBps])),
      ),
      protectiveStops: stops.length,
      observedStopCrosses: stops.filter(({ stopCrossed }) => stopCrossed).length,
      stopLimitFillRate: ratio(
        stops.filter(({ fullyFilled }) => fullyFilled).length,
        stops.filter(({ stopCrossed }) => stopCrossed).length,
      ),
      gapThroughIncidents: stops.filter(({ gapThrough }) => gapThrough !== null).length,
      timedExitBreaches: timedExitBreaches.filter((row) =>
        match(row.symbol, row.sleeve, entryById.get(row.entryId)?.xenonTag),
      ).length,
      regularCloseBreaches: regularCloseBreaches.filter((row) =>
        match(row.symbol, row.regularCloseSleeve, closeTags.get(row.symbol)),
      ).length,
      nonFlatEodPositions: eodNonFlat.filter((row) => match(row.symbol, row.sleeve, openTags.get(row.symbol))).length,
      roundTrip: distribution(trades.flatMap(({ roundTripBps }) => (roundTripBps === null ? [] : [roundTripBps]))),
      unmeasuredRoundTrips: trades.filter(({ roundTripBps }) => roundTripBps === null).length,
    }
  }
  const all = metrics()
  const inB0 = ({ sleeve, symbol }: { sleeve: string; symbol: string }) =>
    sleeve === IntradayAlphaPhase.NoiseAreaTrend &&
    intradayAlphaNoiseAreaSymbols.some((candidate) => candidate === symbol)
  const b0 = episodes.filter(inB0)
  const closedB0EntryIds = new Set(b0.map(({ entryId }) => entryId))
  const unmatchedB0Entries = entryReports.filter(
    (row) => inB0(row) && row.filledQuantityAtoms !== '0' && !closedB0EntryIds.has(row.id),
  ).length
  const roundTrips = b0.flatMap(({ roundTripBps }) => (roundTripBps === null ? [] : [roundTripBps]))
  const stats = summarizeBps(roundTrips)
  // Compare unrounded estimates so formatting cannot change the verdict.
  const compareBudget = (threshold: number) => {
    const { meanBps, medianBps, samples } = stats
    const exceeded = (meanBps !== null && meanBps >= threshold) || (medianBps !== null && medianBps >= threshold)
    return exceeded
      ? 'FAIL'
      : samples === 0 || b0.length !== samples || unmatchedB0Entries > 0
        ? 'INSUFFICIENT_EVIDENCE'
        : 'PASS'
  }
  const slippageGate = {
    cohort: 'B0 (QQQ+SMH 1.4x)',
    unmatchedFilledEntries: unmatchedB0Entries,
    ...presentBps(stats),
    // Daily summaries cannot recover a pooled median or preserve the unrounded gate boundary.
    roundTripBps: roundTrips,
    unmeasuredRoundTrips: b0.length - stats.samples,
    promotionBps,
    promotion: compareBudget(promotionBps),
    fullPeriodBreakevenBps: breakevenBps,
    fullPeriodBreakeven: compareBudget(breakevenBps),
    recentBreakevenBps,
    recentBreakeven: compareBudget(recentBreakevenBps),
  }
  const window = controllerWindow(session)
  const alerts = [
    ...(window !== null && session.asOf >= window.endAt && window.passes === 0 ? ['NO_SESSION_CONTROLLER_PASSES'] : []),
    ...(noAdmissibleCut > 0 ? ['NO_ADMISSIBLE_CUT'] : []),
    ...(closeMarketDataUnavailable > 0 ? ['CLOSE_MARKET_DATA_UNAVAILABLE'] : []),
    ...(closeWindowExpired > 0 ? ['CLOSE_WINDOW_EXPIRED'] : []),
    ...(all.gapThroughIncidents > 0 ? ['STOP_LIMIT_GAP_THROUGH'] : []),
    ...(timedExitBreaches.length > 0 ? ['MISSED_TIMED_EXIT'] : []),
    ...(regularCloseBreaches.length > 0 ? ['REGULAR_CLOSE_BREACH'] : []),
    ...(postCloseOrders.length > 0 || postCloseFills.length > 0 ? ['POST_REGULAR_CLOSE_ACTIVITY'] : []),
    ...(eodNonFlat.length > 0 ? ['NON_FLAT_EOD'] : []),
    ...(brokerInventoryMismatch || reconciliation?.exact === false ? ['RECONCILIATION_DISCREPANCY'] : []),
    ...(closeReached && unresolvedOrders > 0 ? ['WORKING_ORDERS_AT_CUT'] : []),
  ]
  const priorSessionCarry = positions.filter(({ openingQuantity }) => openingQuantity !== '0')
  const incomplete =
    !eodEvidence ||
    !reconciliation.exact ||
    window === null ||
    window.passes === 0 ||
    session.openingEquityMicros === null ||
    entryReports.some((row) => row.filledQuantityAtoms !== '0' && row.holdMinutes === null) ||
    unresolvedFills > 0 ||
    session.unverifiedDecisions > 0 ||
    session.missingFillEvents > 0 ||
    fills.some(({ id }) => !sleevesByFill.has(id)) ||
    priorSessionCarry.length > 0
  const { coveredFills, traded, adverse } = benchmarkFills(fills, (fill) => {
    const order = boundOrder(fill)
    if (order === undefined || order.parentId !== null || order.protective) return null
    return order.entryId === null ? order.exitReferenceMicros : (entryFor(order)?.referenceMicros ?? null)
  })
  const referenceSlippage = coveredFills === 0 ? null : usdMicros(adverse)
  const settledFlat =
    eodEvidence &&
    reconciliation.exact &&
    priorSessionCarry.length === 0 &&
    eodNonFlat.length === 0 &&
    !brokerInventoryMismatch &&
    unresolvedFills === 0 &&
    unresolvedOrders === 0 &&
    session.unverifiedDecisions === 0 &&
    session.pendingFees === 0
  const settledNet = settledFlat && all.netRealizedMicros !== null ? BigInt(all.netRealizedMicros) : null
  const losses = all.netRealizedMicros !== null && BigInt(all.netRealizedMicros) < 0n
  const observedTags = [
    ...new Set([
      ...entryReports.flatMap(({ xenonTag }) => (xenonTag === undefined ? [] : [xenonTag])),
      ...tagsByFill.values(),
    ]),
  ].sort()
  const byTag = observedTags.map((tag) => ({ tag, ...metrics(undefined, undefined, tag) }))

  const preSubmitLegs = (session.skippedEntries ?? []).map((skip) => ({
    id: skip.id,
    sleeve: skip.sleeve,
    symbol: skip.symbol,
    side: skip.side,
    xenonTag: skip.xenonTag ?? null,
    reason: skip.reason,
    stage: 'PRE_SUBMIT' as const,
    plannedNotionalMicros: skip.plannedNotionalMicros ?? null,
    barCloseAt: skip.barCloseAt ?? null,
    decidedAt: skip.decidedAt ?? null,
    detail: skip.detail ?? null,
  }))
  const postSubmitLegs = entryReports.flatMap((entry) => {
    if (!('skipReason' in entry) || entry.skipReason === undefined) return []
    const refMicros = entry.signalMicros ?? entry.referenceMicros
    const plannedNotionalMicros =
      refMicros === null ? null : usdMicros(BigInt(refMicros) * 1_000n * BigInt(entry.quantityAtoms)).toString()
    return [
      {
        id: entry.id,
        sleeve: entry.sleeve,
        symbol: entry.symbol,
        side: entry.side,
        xenonTag: entry.xenonTag ?? null,
        reason: entry.skipReason,
        stage: entry.orderIds.length === 0 ? ('PRE_SUBMIT' as const) : ('POST_SUBMIT' as const),
        plannedNotionalMicros,
        barCloseAt: entry.barCloseAt ?? null,
        decidedAt: entry.decidedAt ?? null,
        detail:
          entry.orderIds.length === 0 && entry.intentTerminalOutcome != null
            ? 'Intent terminated before broker order submission'
            : entry.collarMissed
              ? 'Outside-collar quote observed at submission'
              : null,
      },
    ]
  })
  const skipLegs = [...preSubmitLegs, ...postSubmitLegs].toSorted(
    (a, b) => byKey(a.stage, b.stage) || byKey(a.reason, b.reason) || byKey(a.symbol, b.symbol) || byKey(a.id, b.id),
  )
  const includeSkipAttribution =
    (session.skippedEntries?.length ?? 0) > 0 ||
    entryReports.some(
      (entry) => entry.xenonTag !== undefined && 'skipReason' in entry && entry.skipReason !== undefined,
    )
  const byReasonMap = new Map<EntrySkipReason, number>()
  const byTagAndReasonMap = new Map<
    string,
    { tag: XenonEntryTag | null; reason: EntrySkipReason; count: number; plannedNotionalMicros: bigint }
  >()
  for (const leg of skipLegs) {
    byReasonMap.set(leg.reason, (byReasonMap.get(leg.reason) ?? 0) + 1)
    const key = `${leg.xenonTag ?? ''}\0${leg.reason}`
    const existing = byTagAndReasonMap.get(key)
    const legNotional = leg.plannedNotionalMicros === null ? 0n : BigInt(leg.plannedNotionalMicros)
    if (existing === undefined) {
      byTagAndReasonMap.set(key, {
        tag: leg.xenonTag,
        reason: leg.reason,
        count: 1,
        plannedNotionalMicros: legNotional,
      })
    } else {
      existing.count += 1
      existing.plannedNotionalMicros += legNotional
    }
  }
  const byReason = Object.fromEntries([...byReasonMap.entries()].toSorted(([a], [b]) => byKey(a, b)))
  const byTagAndReason = [...byTagAndReasonMap.values()]
    .toSorted((a, b) => byKey(a.tag ?? '', b.tag ?? '') || byKey(a.reason, b.reason))
    .map((row) => ({ ...row, plannedNotionalMicros: row.plannedNotionalMicros.toString() }))

  const collectLatencies = (key: keyof EntryLatenciesMs) =>
    summarizeLatency(
      entryReports.flatMap((entry) => {
        if (!('latenciesMs' in entry) || entry.latenciesMs === undefined) return []
        const value = entry.latenciesMs[key]
        return value === null ? [] : [value]
      }),
    )
  const executionLatency = {
    barCloseToDecisionMs: collectLatencies('barCloseToDecisionMs'),
    decisionToSubmitMs: collectLatencies('decisionToSubmitMs'),
    submitToAckMs: collectLatencies('submitToAckMs'),
    ackToFirstFillMs: collectLatencies('ackToFirstFillMs'),
    fillToProtectionAckMs: collectLatencies('fillToProtectionAckMs'),
    barCloseToFirstFillMs: collectLatencies('barCloseToFirstFillMs'),
  }
  const hasExecutionLatency = Object.values(executionLatency).some((stage) => stage.samples > 0)

  const xenonPhaseForTag = (tag: XenonEntryTag): 'openingBasket' | 'morningOverlay' | 'rolling' =>
    tag === 'F3_W1B_ETF'
      ? 'morningOverlay'
      : tag === 'P2_MID_SEMI' || tag === 'P2_MID_ETF'
        ? 'rolling'
        : 'openingBasket'
  const isXenonSession =
    byTag.length > 0 ||
    (session.jevEvaluations?.length ?? 0) > 0 ||
    (session.skippedEntries?.some((skip) => skip.sleeve === 'JEV_V58' || skip.sleeve === 'JEV_V59') ?? false)
  const buildXenonAttribution = () => {
    const phaseEntries = {
      openingBasket: [] as (typeof entryReports)[number][],
      morningOverlay: [] as (typeof entryReports)[number][],
      rolling: [] as (typeof entryReports)[number][],
    }
    const phaseFills = {
      openingBasket: [] as Fill[],
      morningOverlay: [] as Fill[],
      rolling: [] as Fill[],
    }
    for (const entry of entryReports) {
      if (entry.xenonTag !== undefined) phaseEntries[xenonPhaseForTag(entry.xenonTag)].push(entry)
    }
    for (const fill of fills) {
      const tag = tagsByFill.get(fill.id)
      if (tag !== undefined) phaseFills[xenonPhaseForTag(tag)].push(fill)
    }
    const summarizePhase = (phaseKey: keyof typeof phaseEntries) => {
      const pEntries = phaseEntries[phaseKey]
      const pFills = phaseFills[phaseKey]
      const uniqueSignals = new Set(pEntries.map((e) => `${e.symbol}|${e.xenonTag}|${e.barCloseAt ?? e.id}`)).size
      const filledEntries = pEntries.filter((e) => e.filledQuantityAtoms !== '0').length
      const canceledZeroFillEntries = pEntries.filter(
        (e) => e.filledQuantityAtoms === '0' && 'skipReason' in e && e.skipReason === EntrySkipReason.OrderCanceled,
      ).length
      const expiredZeroFillEntries = pEntries.filter(
        (e) => e.filledQuantityAtoms === '0' && 'skipReason' in e && e.skipReason === EntrySkipReason.WindowExpiry,
      ).length
      const rejectedEntries = pEntries.filter(
        (e) => e.filledQuantityAtoms === '0' && 'skipReason' in e && e.skipReason === EntrySkipReason.BrokerRejected,
      ).length
      const complete = pFills.every((f) => f.realizedMicros !== null) && session.missingFillEvents === 0
      const gross = add(pFills.map((f) => BigInt(f.realizedMicros ?? '0')))
      const directFees = add(pFills.map((f) => BigInt(f.feeMicros)))
      const notional = tradedNotionalMicros(pFills)
      return {
        entries: pEntries.length,
        uniqueSignals,
        filledEntries,
        canceledZeroFillEntries,
        expiredZeroFillEntries,
        rejectedEntries,
        fills: pFills.length,
        grossRealizedMicros: complete ? gross.toString() : null,
        directFeesMicros: directFees.toString(),
        tradedNotionalMicros: notional.toString(),
      }
    }
    const openingFilled = phaseEntries.openingBasket.filter((e) => e.filledQuantityAtoms !== '0')
    const f1DirFilled = openingFilled.filter((e) => e.xenonTag === 'F1_DIR_ETF' || e.xenonTag === 'F1_DIR_SEMI')
    const f1HedgeFilled = openingFilled.some((e) => e.xenonTag === 'F1_MEGA_HEDGE')
    const f3LongFilled = openingFilled.filter((e) => e.xenonTag === 'F3_W1A_L')
    const f3ShortFilled = openingFilled.filter((e) => e.xenonTag === 'F3_W1A_S')
    const unhedgedOpeningLegs = [
      ...new Set([
        ...(f1HedgeFilled ? [] : f1DirFilled.map((e) => e.symbol)),
        ...(f3ShortFilled.length === 0 ? f3LongFilled.map((e) => e.symbol) : []),
        ...(f3LongFilled.length === 0 ? f3ShortFilled.map((e) => e.symbol) : []),
      ]),
    ].sort()

    const symbolStats = [...symbolFills.entries()]
      .map(([symbol, sFills]) => ({
        symbol,
        complete: sFills.every((f) => f.realizedMicros !== null),
        gross: add(sFills.map((f) => BigInt(f.realizedMicros ?? '0'))),
        directFees: add(sFills.map((f) => BigInt(f.feeMicros))),
      }))
      .toSorted((a, b) => (a.gross > b.gross ? -1 : a.gross < b.gross ? 1 : byKey(a.symbol, b.symbol)))
    const allFillsComplete =
      session.missingFillEvents === 0 && symbolStats.every((row) => row.complete) && symbolStats.length > 0
    const totalGrossBig = allFillsComplete ? add(symbolStats.map((row) => row.gross)) : null
    const topSymbolRow = allFillsComplete ? (symbolStats[0] ?? null) : null
    const grossExTop = topSymbolRow !== null && totalGrossBig !== null ? totalGrossBig - topSymbolRow.gross : null
    const nonTopDirectFees = topSymbolRow !== null ? add(symbolStats.slice(1).map((row) => row.directFees)) : 0n
    const canComputeNetExTop =
      settledFlat && session.pendingFees === 0 && session.postedFeeDebitMicros === '0' && grossExTop !== null
    const concentration = {
      symbolsWithFills: symbolStats.length,
      topSymbol: topSymbolRow?.symbol ?? null,
      topSymbolGrossMicros: topSymbolRow?.gross.toString() ?? null,
      topSymbolShareOfGross:
        topSymbolRow !== null && totalGrossBig !== null && totalGrossBig !== 0n
          ? round(Number(topSymbolRow.gross) / Number(totalGrossBig))
          : null,
      grossExcludingTopSymbolMicros: grossExTop?.toString() ?? null,
      netExcludingTopSymbolMicros: canComputeNetExTop ? (grossExTop - nonTopDirectFees).toString() : null,
    }

    const feeInputs = fills.map((fill) => ({
      symbol: fill.symbol,
      side: (fill.side === OrderSide.Buy ? 'buy' : 'sell') as 'buy' | 'sell',
      quantityAtoms: BigInt(fill.quantityAtoms),
      notionalMicros: usdMicros(fillNotional(fill)),
    }))
    const modeledSessionFees = calculateSessionFees(
      feeInputs,
      intradayExecutionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      session.date,
    )
    const modeled2027Fees = calculateSessionFees(
      feeInputs,
      intradayExecutionModel,
      1_000_000n,
      cryptoMaximumTakerFeeBps,
      '2027-01-04',
    )
    const feeSettlementStatus =
      session.pendingFees > 0
        ? ('PENDING' as const)
        : !eodEvidence || reconciliation?.exact !== true
          ? ('UNSETTLED_EOD' as const)
          : session.postedFeeDebitMicros !== '0'
            ? ('SETTLED_POSTED_FEES' as const)
            : ('SETTLED_NO_POSTED_FEES' as const)
    const modeled2027Micros = Result.isSuccess(modeled2027Fees) ? modeled2027Fees.success.totalMicros : null
    const fees = {
      directFeesMicros: all.directFeesMicros,
      unallocatedPostedFeesMicros: session.postedFeeDebitMicros,
      pendingFees: session.pendingFees,
      subScopeNetExcludesUnallocatedFees: session.postedFeeDebitMicros !== '0' || session.pendingFees > 0,
      feeSettlementStatus,
      modeledSessionDateFeesMicros: Result.isSuccess(modeledSessionFees)
        ? modeledSessionFees.success.totalMicros.toString()
        : null,
      modeledResumedTaf2027FeesMicros: modeled2027Micros?.toString() ?? null,
      grossMinusModeled2027FeesMicros:
        all.realizedMicros !== null && modeled2027Micros !== null
          ? (BigInt(all.realizedMicros) - modeled2027Micros).toString()
          : null,
    }

    const rawJevEvals = session.jevEvaluations ?? []
    const buildJevFilter = () => {
      if (rawJevEvals.length === 0) return null
      const uniqueMap = new Map<string, (typeof rawJevEvals)[number]>()
      for (const row of rawJevEvals) {
        const key = `${row.symbol}|${row.xenonTag}|${row.barCloseAt ?? row.decidedAt}|${row.requestHash ?? ''}`
        if (!uniqueMap.has(key)) uniqueMap.set(key, row)
      }
      const uniqueRows = [...uniqueMap.values()]
      const byDecisionStatus = { PLANNED: 0, BLOCKED: 0, NO_TRADE: 0 }
      const byPhase = { openingBasket: 0, morningOverlay: 0, rolling: 0 }
      const modes = new Set<'VETO_ONLY' | 'CONVICTION'>()
      const activeRejectionsByReason = new Map<string, number>()
      const counterfactualConvictionRejectionsByReason = new Map<string, number>()
      const basketDroppedByReason = new Map<string, number>()
      let usableAnswers = 0
      let unusableAnswers = 0
      let activeAdmitted = 0
      let activeRejected = 0
      let counterfactualConvictionAdmitted = 0
      let counterfactualConvictionRejected = 0
      let basketDropped = 0
      for (const row of uniqueRows) {
        byDecisionStatus[row.decisionStatus] += 1
        byPhase[xenonPhaseForTag(row.xenonTag)] += 1
        modes.add(row.admissionMode)
        if (row.usable) usableAnswers += 1
        else unusableAnswers += 1
        if (row.activeAdmitted) activeAdmitted += 1
        else {
          activeRejected += 1
          const r = row.activeReason ?? 'UNKNOWN'
          activeRejectionsByReason.set(r, (activeRejectionsByReason.get(r) ?? 0) + 1)
        }
        if (row.convictionAdmitted) counterfactualConvictionAdmitted += 1
        else {
          counterfactualConvictionRejected += 1
          const r = row.convictionReason ?? 'UNKNOWN'
          counterfactualConvictionRejectionsByReason.set(
            r,
            (counterfactualConvictionRejectionsByReason.get(r) ?? 0) + 1,
          )
        }
        if (row.basketDroppedReason !== null) {
          basketDropped += 1
          basketDroppedByReason.set(
            row.basketDroppedReason,
            (basketDroppedByReason.get(row.basketDroppedReason) ?? 0) + 1,
          )
        }
      }
      const sortedRecord = (map: Map<string, number>) =>
        Object.fromEntries([...map.entries()].toSorted(([a], [b]) => byKey(a, b)))
      return {
        rawEvaluations: rawJevEvals.length,
        uniqueEvaluations: uniqueRows.length,
        byDecisionStatus,
        byPhase,
        usableAnswers,
        unusableAnswers,
        activePolicy: modes.size === 1 ? ([...modes][0]! as 'VETO_ONLY' | 'CONVICTION') : ('MIXED' as const),
        activeAdmitted,
        activeRejected,
        activeRejectionsByReason: sortedRecord(activeRejectionsByReason),
        counterfactualConvictionAdmitted,
        counterfactualConvictionRejected,
        counterfactualConvictionRejectionsByReason: sortedRecord(counterfactualConvictionRejectionsByReason),
        basketDropped,
        basketDroppedByReason: sortedRecord(basketDroppedByReason),
      }
    }

    const cancelBySymbol = new Map<
      string,
      {
        symbol: string
        submitted: number
        filled: number
        canceledZeroFill: number
        expiredZeroFill: number
        rejected: number
      }
    >()
    let submittedEntryOrders = 0
    let filledEntryOrders = 0
    let canceledZeroFillEntryOrders = 0
    let expiredZeroFillEntryOrders = 0
    let rejectedEntryOrders = 0
    for (const order of session.orders) {
      if (entryFor(order) === undefined) continue
      const row = cancelBySymbol.get(order.symbol) ?? {
        symbol: order.symbol,
        submitted: 0,
        filled: 0,
        canceledZeroFill: 0,
        expiredZeroFill: 0,
        rejected: 0,
      }
      const isFilled = quantity(orderFills(order)) > 0n
      submittedEntryOrders += 1
      row.submitted += 1
      if (isFilled) {
        filledEntryOrders += 1
        row.filled += 1
      } else if (order.status === OrderStatus.Canceled) {
        canceledZeroFillEntryOrders += 1
        row.canceledZeroFill += 1
      } else if (order.status === OrderStatus.Expired) {
        expiredZeroFillEntryOrders += 1
        row.expiredZeroFill += 1
      } else if (order.status === OrderStatus.Rejected) {
        rejectedEntryOrders += 1
        row.rejected += 1
      }
      cancelBySymbol.set(order.symbol, row)
    }

    const buildP2SingleLegShadow = () => {
      const evaluatedEntries = entryReports.filter((e) => e.p2SingleLegShadowSelected !== undefined)
      const evaluatedJevRows = rawJevEvals.filter((e) => e.p2SingleLegShadowSelected !== undefined)
      if (evaluatedEntries.length === 0 && evaluatedJevRows.length === 0) return undefined
      const uniqueEvalMap = new Map<string, (typeof rawJevEvals)[number]>()
      for (const row of evaluatedJevRows) {
        const key = `${row.symbol}|${row.xenonTag}|${row.barCloseAt ?? row.decidedAt}|${row.requestHash ?? ''}|${row.p2SingleLegShadowRevisitedFilledWindow === true ? '1' : '0'}`
        if (!uniqueEvalMap.has(key)) uniqueEvalMap.set(key, row)
      }
      const revisitedFilledWindowEvaluations = [...uniqueEvalMap.values()].filter(
        (row) => row.p2SingleLegShadowRevisitedFilledWindow === true,
      ).length
      const unevaluatedV59Entries = entryReports.filter(
        (e) => e.sleeve === 'JEV_V59' && e.p2SingleLegShadowSelected === undefined,
      ).length
      const retainedEntries = evaluatedEntries.filter((e) => e.p2SingleLegShadowSelected === true).length
      const dropped = evaluatedEntries.filter((e) => e.p2SingleLegShadowSelected === false)
      const revisitedFilledWindowDroppedEntries = dropped.filter(
        (e) => e.p2SingleLegShadowRevisitedFilledWindow === true,
      ).length
      const droppedFilled = dropped.filter((e) => e.filledQuantityAtoms !== '0')
      const droppedSymbols = [...new Set(dropped.map((e) => e.symbol))].toSorted(byKey)
      const policyHashes = [
        ...new Set([
          ...evaluatedEntries.flatMap((e) =>
            e.p2SingleLegShadowPolicyHash === undefined ? [] : [e.p2SingleLegShadowPolicyHash],
          ),
          ...evaluatedJevRows.flatMap((e) =>
            e.p2SingleLegShadowPolicyHash === undefined ? [] : [e.p2SingleLegShadowPolicyHash],
          ),
        ]),
      ]
      const policyHash = policyHashes.length === 1 ? policyHashes[0]! : null
      const droppedFilledIdSet = new Set(droppedFilled.map((e) => e.id))
      const unattributedDroppedFilledEntries = droppedFilled.filter((e) => {
        const entryFills = fills.filter((f) => entryFor(boundOrder(f))?.id === e.id)
        return (
          entryFills.length === 0 ||
          entryFills.some((f) => ownerEntryByFill.get(f.id)?.id !== e.id || !closedFillIds.has(f.id))
        )
      }).length
      const droppedFills = fills.filter((f) => {
        const owner = ownerEntryByFill.get(f.id)
        return owner !== undefined && droppedFilledIdSet.has(owner.id)
      })
      const canComputeMatched =
        session.missingFillEvents === 0 &&
        session.unverifiedDecisions === 0 &&
        unevaluatedV59Entries === 0 &&
        policyHash !== null &&
        all.realizedMicros !== null &&
        unattributedDroppedFilledEntries === 0 &&
        droppedFills.every((f) => f.realizedMicros !== null && closedFillIds.has(f.id))
      const droppedGross = canComputeMatched ? add(droppedFills.map((f) => BigInt(f.realizedMicros ?? '0'))) : null
      const droppedDirectFees = canComputeMatched ? add(droppedFills.map((f) => BigInt(f.feeMicros))) : null
      const actualGross = all.realizedMicros === null ? null : BigInt(all.realizedMicros)
      return {
        basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY' as const,
        policyHash,
        evaluatedEntries: evaluatedEntries.length,
        unevaluatedV59Entries,
        retainedEntries,
        droppedEntries: dropped.length,
        revisitedFilledWindowDroppedEntries,
        revisitedFilledWindowEvaluations,
        droppedFilledEntries: droppedFilled.length,
        unattributedDroppedFilledEntries,
        droppedSymbols,
        actualGrossRealizedMicros: all.realizedMicros,
        droppedActualGrossRealizedMicros: droppedGross?.toString() ?? null,
        matchedCounterfactualGrossRealizedMicros:
          actualGross !== null && droppedGross !== null ? (actualGross - droppedGross).toString() : null,
        matchedCounterfactualGrossDeltaMicros: droppedGross !== null ? (-droppedGross).toString() : null,
        matchedCounterfactualDirectFeesSavedMicros: droppedDirectFees?.toString() ?? null,
      }
    }
    const p2SingleLegShadow = buildP2SingleLegShadow()

    const buildRealizedPairShadow = () => {
      const v59Entries = entryReports.filter((e) => e.sleeve === 'JEV_V59')
      if (v59Entries.length === 0) return undefined
      const isP2MidTag = (tag: string | undefined): boolean => tag === 'P2_MID_SEMI' || tag === 'P2_MID_ETF'
      const toContractFill = (f: Fill): ContractFill => ({
        schemaVersion: legacyFillSchemaVersion,
        accountId: 'audit',
        fillId: f.id,
        brokerOrderId: f.orderId,
        clientOrderId: f.orderId,
        symbol: f.symbol,
        side: f.side,
        quantityAtoms: f.quantityAtoms,
        priceAtoms: f.priceAtoms,
        feeMicros: f.feeMicros,
        occurredAt: f.at,
      })
      const toFeeInputs = (rows: readonly Fill[]) =>
        rows.map((f) => ({
          symbol: f.symbol,
          side: (f.side === OrderSide.Buy ? 'buy' : 'sell') as 'buy' | 'sell',
          quantityAtoms: BigInt(f.quantityAtoms),
          notionalMicros: usdMicros(fillNotional(f)),
        }))

      const evaluatedV59Entries = v59Entries.length
      const missingDecidedAtEntries = v59Entries.filter((e) => e.decidedAt === undefined).length
      const unevaluatedP2Entries = v59Entries.filter((e) => e.p2SingleLegShadowSelected === undefined).length
      const priorSessionCarryPositions = priorSessionCarry.length
      const residualOpenPositions = positions.filter((p) => p.lastLedgerQuantity !== '0').length
      const unattributedFills = fills.filter((f) => !ownerEntryByFill.has(f.id)).length
      const nonCausalDecisionEntries = v59Entries.filter(
        (e) =>
          e.decidedAt !== undefined &&
          fills.some((f) => entryFor(boundOrder(f))?.id === e.id && before(f.at, e.decidedAt!)),
      ).length
      const allContractFills = fills.map(toContractFill)
      let roundTripDerivationFailed = Result.isFailure(
        deriveSessionClosedRoundTrips({ fills: allContractFills, sessionDate: session.date }),
      )

      const p2PolicyHashes = [
        ...new Set([
          ...v59Entries.flatMap((e) =>
            e.p2SingleLegShadowPolicyHash === undefined ? [] : [e.p2SingleLegShadowPolicyHash],
          ),
          ...rawJevEvals.flatMap((e) =>
            e.p2SingleLegShadowPolicyHash === undefined ? [] : [e.p2SingleLegShadowPolicyHash],
          ),
        ]),
      ]
      const p2PolicyHash = p2PolicyHashes.length === 1 ? p2PolicyHashes[0]! : null
      const reentryPolicyHash = defaultSessionReentryPolicyHash

      const chronologicalV59 = v59Entries
        .filter((e) => e.decidedAt !== undefined)
        .toSorted((a, b) => compareIntradayInstants(a.decidedAt!, b.decidedAt!) || byKey(a.id, b.id))

      const p2DroppedIds = new Set(v59Entries.filter((e) => e.p2SingleLegShadowSelected === false).map((e) => e.id))

      const canDeriveTrips =
        missingDecidedAtEntries === 0 &&
        nonCausalDecisionEntries === 0 &&
        priorSessionCarryPositions === 0 &&
        !roundTripDerivationFailed

      const reentryDroppedIds = new Set<string>()
      const reentryRejectionByReason = new Map<string, number>()
      let preventedReentryUnblockedEntries = 0
      if (canDeriveTrips) {
        for (const e of chronologicalV59) {
          const retainedContractFills = fills
            .filter((f) => {
              const ownerId = ownerEntryByFill.get(f.id)?.id
              return ownerId === undefined || !reentryDroppedIds.has(ownerId)
            })
            .map(toContractFill)
          const chainedTrips = deriveSessionClosedRoundTrips({
            fills: retainedContractFills,
            sessionDate: session.date,
            asOf: e.decidedAt!,
          })
          const actualTrips = deriveSessionClosedRoundTrips({
            fills: allContractFills,
            sessionDate: session.date,
            asOf: e.decidedAt!,
          })
          if (Result.isFailure(chainedTrips) || Result.isFailure(actualTrips)) {
            roundTripDerivationFailed = true
            break
          }
          const side = e.side === OrderSide.Buy ? ('LONG' as const) : ('SHORT' as const)
          const chainedDecision = evaluateSessionReentryGate({
            symbol: e.symbol,
            side,
            evaluatedAt: e.decidedAt!,
            closedRoundTrips: chainedTrips.success,
            policy: defaultSessionReentryPolicy,
          })
          const actualDecision = evaluateSessionReentryGate({
            symbol: e.symbol,
            side,
            evaluatedAt: e.decidedAt!,
            closedRoundTrips: actualTrips.success,
            policy: defaultSessionReentryPolicy,
          })
          if (chainedDecision.admitted !== actualDecision.admitted) preventedReentryUnblockedEntries += 1
          if (!chainedDecision.admitted) {
            reentryDroppedIds.add(e.id)
            const reason = chainedDecision.reason ?? 'UNKNOWN'
            reentryRejectionByReason.set(reason, (reentryRejectionByReason.get(reason) ?? 0) + 1)
          }
        }
      }

      const jointDroppedIds = new Set<string>()
      const jointReentryDroppedIds = new Set<string>()
      const overlapIds = new Set<string>()
      if (canDeriveTrips && !roundTripDerivationFailed) {
        for (const e of chronologicalV59) {
          const droppedByP2 = e.p2SingleLegShadowSelected === false
          const retainedContractFills = fills
            .filter((f) => {
              const ownerId = ownerEntryByFill.get(f.id)?.id
              return ownerId === undefined || !jointDroppedIds.has(ownerId)
            })
            .map(toContractFill)
          const chainedTrips = deriveSessionClosedRoundTrips({
            fills: retainedContractFills,
            sessionDate: session.date,
            asOf: e.decidedAt!,
          })
          if (Result.isFailure(chainedTrips)) {
            roundTripDerivationFailed = true
            break
          }
          const decision = evaluateSessionReentryGate({
            symbol: e.symbol,
            side: e.side === OrderSide.Buy ? 'LONG' : 'SHORT',
            evaluatedAt: e.decidedAt!,
            closedRoundTrips: chainedTrips.success,
            policy: defaultSessionReentryPolicy,
          })
          const droppedByReentry = !decision.admitted
          if (droppedByP2 && droppedByReentry) overlapIds.add(e.id)
          if (droppedByReentry) jointReentryDroppedIds.add(e.id)
          if (droppedByP2 || droppedByReentry) jointDroppedIds.add(e.id)
        }
      }

      const reentryDroppedFilledP2Entries = chronologicalV59.filter(
        (e) =>
          !p2DroppedIds.has(e.id) &&
          jointReentryDroppedIds.has(e.id) &&
          isP2MidTag(e.xenonTag) &&
          e.filledQuantityAtoms !== '0',
      )
      const reentryDroppedFilledP2Windows = reentryDroppedFilledP2Entries.flatMap((e) =>
        e.barCloseAt === undefined ? [] : [e.barCloseAt],
      )
      const reentryDroppedP2MissingWindow = reentryDroppedFilledP2Entries.some((e) => e.barCloseAt === undefined)
      const p2WindowMatches = (revisitBarCloseAt: string, droppedBarCloseAt: string): boolean => {
        if (compareIntradayInstants(revisitBarCloseAt, droppedBarCloseAt) === 0) return true
        const ageNanos = intradayAgeNanos(revisitBarCloseAt, droppedBarCloseAt)
        return ageNanos >= 0n && ageNanos <= millisecondsAsNanos(2 * 60_000)
      }
      const p2ReentryWindowInteractionEntries =
        reentryDroppedFilledP2Entries.length === 0
          ? 0
          : chronologicalV59.filter(
              (e) =>
                isP2MidTag(e.xenonTag) &&
                e.p2SingleLegShadowSelected === false &&
                e.p2SingleLegShadowRevisitedFilledWindow === true &&
                (reentryDroppedP2MissingWindow ||
                  e.barCloseAt === undefined ||
                  reentryDroppedFilledP2Windows.some((windowAt) => p2WindowMatches(e.barCloseAt!, windowAt))),
            ).length

      const entryGrossById = new Map<string, bigint>()
      if (all.realizedMicros !== null && unattributedFills === 0) {
        for (const f of fills) {
          if (!closedFillIds.has(f.id)) continue
          const owner = ownerEntryByFill.get(f.id)
          if (owner === undefined) continue
          entryGrossById.set(owner.id, (entryGrossById.get(owner.id) ?? 0n) + BigInt(f.realizedMicros ?? '0'))
        }
      }
      let dominantWinnerEntryId: string | null = null
      let dominantWinnerSymbol: string | null = null
      let dominantWinnerGross: bigint | null = null
      for (const [entryId, gross] of [...entryGrossById.entries()].toSorted(([a], [b]) => byKey(a, b))) {
        if (gross <= 0n) continue
        if (dominantWinnerGross === null || gross > dominantWinnerGross) {
          dominantWinnerEntryId = entryId
          dominantWinnerSymbol = entryById.get(entryId)?.symbol ?? null
          dominantWinnerGross = gross
        }
      }

      const modeledSessionTotal = Result.isSuccess(modeledSessionFees) ? modeledSessionFees.success.totalMicros : null
      const modeled2027Total = Result.isSuccess(modeled2027Fees) ? modeled2027Fees.success.totalMicros : null
      const summarizeArm = (droppedIds: ReadonlySet<string>, armPreconditionsOk: boolean) => {
        const dropped = v59Entries.filter((e) => droppedIds.has(e.id))
        const retainedEntries = v59Entries.length - dropped.length
        const droppedFilled = dropped.filter((e) => e.filledQuantityAtoms !== '0')
        const droppedUnfilledEntries = dropped.length - droppedFilled.length
        const droppedSymbols = [...new Set(dropped.map((e) => e.symbol))].toSorted(byKey)
        const droppedFilledIdSet = new Set(droppedFilled.map((e) => e.id))
        const unattributedDroppedFilledEntries = droppedFilled.filter((e) => {
          const entryFills = fills.filter((f) => entryFor(boundOrder(f))?.id === e.id)
          return (
            entryFills.length === 0 ||
            entryFills.some((f) => ownerEntryByFill.get(f.id)?.id !== e.id || !closedFillIds.has(f.id))
          )
        }).length
        const droppedFills = fills.filter((f) => {
          const owner = ownerEntryByFill.get(f.id)
          return owner !== undefined && droppedFilledIdSet.has(owner.id)
        })
        const retainedFills = fills.filter((f) => {
          const owner = ownerEntryByFill.get(f.id)
          return owner === undefined || !droppedFilledIdSet.has(owner.id)
        })
        const canCompute =
          armPreconditionsOk &&
          session.missingFillEvents === 0 &&
          session.unverifiedDecisions === 0 &&
          all.realizedMicros !== null &&
          unattributedDroppedFilledEntries === 0 &&
          droppedFills.every((f) => f.realizedMicros !== null && closedFillIds.has(f.id))
        if (!canCompute) {
          return {
            computable: false,
            retainedEntries,
            droppedEntries: dropped.length,
            droppedFilledEntries: droppedFilled.length,
            droppedUnfilledEntries,
            unattributedDroppedFilledEntries,
            droppedSymbols,
            droppedActualGrossRealizedMicros: null,
            avoidedLossGrossMicros: null,
            foregoneGainGrossMicros: null,
            counterfactualGrossRealizedMicros: null,
            counterfactualGrossDeltaMicros: null,
            directFeesSavedMicros: null,
            counterfactualModeledSessionFeesMicros: null,
            modeledSessionFeesSavedMicros: null,
            counterfactualModeled2027FeesMicros: null,
            modeled2027FeesSavedMicros: null,
            counterfactualNetHoldingPostedFeesMicros: null,
            counterfactualNetAfterModeledSessionFeesMicros: null,
            counterfactualNetAfterModeled2027FeesMicros: null,
            counterfactualGrossExcludingDominantWinnerMicros: null,
            counterfactualGrossExcludingTopSymbolMicros: null,
          }
        }
        const actualGross = BigInt(all.realizedMicros!)
        const droppedGrossByEntry = new Map<string, bigint>()
        for (const f of droppedFills) {
          const ownerId = ownerEntryByFill.get(f.id)!.id
          droppedGrossByEntry.set(ownerId, (droppedGrossByEntry.get(ownerId) ?? 0n) + BigInt(f.realizedMicros ?? '0'))
        }
        let droppedGross = 0n
        let avoidedLossGross = 0n
        let foregoneGainGross = 0n
        for (const entryGross of droppedGrossByEntry.values()) {
          droppedGross += entryGross
          if (entryGross < 0n) avoidedLossGross += -entryGross
          else if (entryGross > 0n) foregoneGainGross += entryGross
        }
        const counterfactualGross = actualGross - droppedGross
        const directFeesSaved = add(droppedFills.map((f) => BigInt(f.feeMicros)))
        const retainedDirectFees = add(retainedFills.map((f) => BigInt(f.feeMicros)))
        const retainedFeeInputs = toFeeInputs(retainedFills)
        const retainedModSessionRes = calculateSessionFees(
          retainedFeeInputs,
          intradayExecutionModel,
          1_000_000n,
          cryptoMaximumTakerFeeBps,
          session.date,
        )
        const retainedMod2027Res = calculateSessionFees(
          retainedFeeInputs,
          intradayExecutionModel,
          1_000_000n,
          cryptoMaximumTakerFeeBps,
          '2027-01-04',
        )
        const retainedModSession = Result.isSuccess(retainedModSessionRes)
          ? retainedModSessionRes.success.totalMicros
          : null
        const retainedMod2027 = Result.isSuccess(retainedMod2027Res) ? retainedMod2027Res.success.totalMicros : null
        const netHoldingPosted =
          settledFlat && session.pendingFees === 0
            ? counterfactualGross - retainedDirectFees - BigInt(session.postedFeeDebitMicros)
            : null
        const grossExDomWinner =
          unattributedFills === 0 && retainedFills.every((f) => f.realizedMicros !== null)
            ? add(
                retainedFills
                  .filter(
                    (f) => dominantWinnerEntryId === null || ownerEntryByFill.get(f.id)?.id !== dominantWinnerEntryId,
                  )
                  .map((f) => BigInt(f.realizedMicros ?? '0')),
              )
            : null
        const grossExTopSymbol =
          concentration.topSymbol !== null && retainedFills.every((f) => f.realizedMicros !== null)
            ? add(
                retainedFills
                  .filter((f) => f.symbol !== concentration.topSymbol)
                  .map((f) => BigInt(f.realizedMicros ?? '0')),
              )
            : null
        return {
          computable: true,
          retainedEntries,
          droppedEntries: dropped.length,
          droppedFilledEntries: droppedFilled.length,
          droppedUnfilledEntries,
          unattributedDroppedFilledEntries,
          droppedSymbols,
          droppedActualGrossRealizedMicros: droppedGross.toString(),
          avoidedLossGrossMicros: avoidedLossGross.toString(),
          foregoneGainGrossMicros: foregoneGainGross.toString(),
          counterfactualGrossRealizedMicros: counterfactualGross.toString(),
          counterfactualGrossDeltaMicros: (-droppedGross).toString(),
          directFeesSavedMicros: directFeesSaved.toString(),
          counterfactualModeledSessionFeesMicros: retainedModSession?.toString() ?? null,
          modeledSessionFeesSavedMicros:
            modeledSessionTotal !== null && retainedModSession !== null
              ? (modeledSessionTotal - retainedModSession).toString()
              : null,
          counterfactualModeled2027FeesMicros: retainedMod2027?.toString() ?? null,
          modeled2027FeesSavedMicros:
            modeled2027Total !== null && retainedMod2027 !== null
              ? (modeled2027Total - retainedMod2027).toString()
              : null,
          counterfactualNetHoldingPostedFeesMicros: netHoldingPosted?.toString() ?? null,
          counterfactualNetAfterModeledSessionFeesMicros:
            retainedModSession !== null
              ? (counterfactualGross - retainedDirectFees - retainedModSession).toString()
              : null,
          counterfactualNetAfterModeled2027FeesMicros:
            retainedMod2027 !== null ? (counterfactualGross - retainedDirectFees - retainedMod2027).toString() : null,
          counterfactualGrossExcludingDominantWinnerMicros: grossExDomWinner?.toString() ?? null,
          counterfactualGrossExcludingTopSymbolMicros: grossExTopSymbol?.toString() ?? null,
        }
      }

      const p2PreconditionsOk = unevaluatedP2Entries === 0 && p2PolicyHash !== null
      const reentryPreconditionsOk =
        missingDecidedAtEntries === 0 &&
        nonCausalDecisionEntries === 0 &&
        priorSessionCarryPositions === 0 &&
        !roundTripDerivationFailed &&
        unattributedFills === 0
      const jointPreconditionsOk =
        p2PreconditionsOk && reentryPreconditionsOk && p2ReentryWindowInteractionEntries === 0

      const p2Only = summarizeArm(p2DroppedIds, p2PreconditionsOk)
      const reentryOnly = summarizeArm(reentryDroppedIds, reentryPreconditionsOk)
      const joint = summarizeArm(jointDroppedIds, jointPreconditionsOk)

      const overlapEntriesList = v59Entries.filter((e) => overlapIds.has(e.id))
      const overlapFilledList = overlapEntriesList.filter((e) => e.filledQuantityAtoms !== '0')
      const overlapFilledIds = new Set(overlapFilledList.map((e) => e.id))
      const overlapFills = fills.filter((f) => {
        const owner = ownerEntryByFill.get(f.id)
        return owner !== undefined && overlapFilledIds.has(owner.id)
      })
      const canComputeOverlap =
        p2Only.computable &&
        reentryOnly.computable &&
        overlapFills.every((f) => f.realizedMicros !== null && closedFillIds.has(f.id)) &&
        overlapFilledList.every((e) => {
          const entryFills = fills.filter((f) => entryFor(boundOrder(f))?.id === e.id)
          return (
            entryFills.length > 0 &&
            entryFills.every((f) => ownerEntryByFill.get(f.id)?.id === e.id && closedFillIds.has(f.id))
          )
        })
      const overlapGross = canComputeOverlap ? add(overlapFills.map((f) => BigInt(f.realizedMicros ?? '0'))) : null

      const actualGrossBig = all.realizedMicros === null ? null : BigInt(all.realizedMicros)
      const controlModeledSessionNet =
        actualGrossBig !== null && modeledSessionTotal !== null
          ? actualGrossBig - BigInt(all.directFeesMicros) - modeledSessionTotal
          : null
      const diffBig = (left: string | null, right: bigint | null) =>
        left !== null && right !== null ? (BigInt(left) - right).toString() : null
      const diffStrings = (left: string | null, right: string | null) =>
        left !== null && right !== null ? (BigInt(left) - BigInt(right)).toString() : null

      return {
        basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY' as const,
        p2PolicyHash,
        reentryPolicyHash,
        evaluatedV59Entries,
        missingDecidedAtEntries,
        unevaluatedP2Entries,
        nonCausalDecisionEntries,
        priorSessionCarryPositions,
        residualOpenPositions,
        unattributedFills,
        roundTripDerivationFailed,
        preventedReentryUnblockedEntries,
        p2ReentryWindowInteractionEntries,
        reentryRejectionByReason: Object.fromEntries(
          [...reentryRejectionByReason.entries()].toSorted(([a], [b]) => byKey(a, b)),
        ),
        dominantWinner: {
          entryId: dominantWinnerEntryId,
          symbol: dominantWinnerSymbol,
          grossRealizedMicros: dominantWinnerGross?.toString() ?? null,
        },
        actualGrossRealizedMicros: all.realizedMicros,
        controlModeledSessionNetMicros: controlModeledSessionNet?.toString() ?? null,
        overlap: {
          entries: overlapEntriesList.length,
          filledEntries: overlapFilledList.length,
          symbols: [...new Set(overlapEntriesList.map((e) => e.symbol))].toSorted(byKey),
          actualGrossRealizedMicros: overlapGross?.toString() ?? null,
        },
        p2Only,
        reentryOnly,
        joint,
        incrementalGrossDeltaMicros: {
          p2OverControl: p2Only.counterfactualGrossDeltaMicros,
          reentryOverControl: reentryOnly.counterfactualGrossDeltaMicros,
          jointOverControl: joint.counterfactualGrossDeltaMicros,
          jointOverP2: diffStrings(joint.counterfactualGrossRealizedMicros, p2Only.counterfactualGrossRealizedMicros),
          jointOverReentry: diffStrings(
            joint.counterfactualGrossRealizedMicros,
            reentryOnly.counterfactualGrossRealizedMicros,
          ),
        },
        incrementalModeledSessionNetDeltaMicros: {
          p2OverControl: diffBig(p2Only.counterfactualNetAfterModeledSessionFeesMicros, controlModeledSessionNet),
          reentryOverControl: diffBig(
            reentryOnly.counterfactualNetAfterModeledSessionFeesMicros,
            controlModeledSessionNet,
          ),
          jointOverControl: diffBig(joint.counterfactualNetAfterModeledSessionFeesMicros, controlModeledSessionNet),
          jointOverP2: diffStrings(
            joint.counterfactualNetAfterModeledSessionFeesMicros,
            p2Only.counterfactualNetAfterModeledSessionFeesMicros,
          ),
          jointOverReentry: diffStrings(
            joint.counterfactualNetAfterModeledSessionFeesMicros,
            reentryOnly.counterfactualNetAfterModeledSessionFeesMicros,
          ),
        },
      }
    }
    const realizedPairShadow = buildRealizedPairShadow()

    return {
      byPhase: {
        openingBasket: { ...summarizePhase('openingBasket'), unhedgedOpeningLegs },
        morningOverlay: summarizePhase('morningOverlay'),
        rolling: summarizePhase('rolling'),
      },
      concentration,
      fees,
      jevFilter: buildJevFilter(),
      ...(p2SingleLegShadow === undefined ? {} : { p2SingleLegShadow }),
      ...(realizedPairShadow === undefined ? {} : { realizedPairShadow }),
      cancellations: {
        submittedEntryOrders,
        filledEntryOrders,
        canceledZeroFillEntryOrders,
        expiredZeroFillEntryOrders,
        rejectedEntryOrders,
        bySymbol: [...cancelBySymbol.values()].toSorted((a, b) => byKey(a.symbol, b.symbol)),
      },
    }
  }
  const xenonAttribution = isXenonSession ? buildXenonAttribution() : undefined

  const buildEvidenceDriftShadow = () => {
    const isEligible = (e: { readonly sleeve: Entry['sleeve'] }) =>
      isJevAuditSleeve(e.sleeve) && e.sleeve !== 'JEV_V38' && e.sleeve !== 'JEV_V39' && e.sleeve !== 'JEV_V58'
    const evaluated = entryReports.filter((e) => e.evidenceDriftShadow !== undefined)
    if (evaluated.length === 0) return undefined
    const eligibleEntries = entryReports.filter(isEligible).length
    const unevaluatedEligibleEntries = entryReports.filter(
      (e) => isEligible(e) && e.evidenceDriftShadow === undefined,
    ).length
    const matchRate = eligibleEntries === 0 ? null : round(evaluated.length / eligibleEntries)
    const candidateIds = [...new Set(evaluated.map((e) => e.evidenceDriftShadow!.candidateId))]
    const candidateId = candidateIds.length === 1 ? candidateIds[0]! : null
    const policyHashes = [...new Set(evaluated.map((e) => e.evidenceDriftShadow!.policyHash))]
    const policyHash = policyHashes.length === 1 ? policyHashes[0]! : null
    const admitted = evaluated.filter((e) => e.evidenceDriftShadow!.admitted)
    const rejected = evaluated.filter((e) => !e.evidenceDriftShadow!.admitted)
    const rejectedByKindMap = new Map<string, number>()
    for (const entry of rejected) {
      const kind = entry.evidenceDriftShadow!.rejectionKind ?? 'UNKNOWN'
      rejectedByKindMap.set(kind, (rejectedByKindMap.get(kind) ?? 0) + 1)
    }
    const rejectedByKind = Object.fromEntries([...rejectedByKindMap.entries()].toSorted(([a], [b]) => byKey(a, b)))
    const rejectedFilled = rejected.filter((e) => e.filledQuantityAtoms !== '0')
    const rejectedUnfilledEntries = rejected.length - rejectedFilled.length
    const admittedUnfilledEntries = admitted.filter((e) => e.filledQuantityAtoms === '0').length
    const missingAnchorEntries = evaluated.filter(
      (e) => e.evidenceDriftShadow!.observationAnchorKind === null || e.evidenceDriftShadow!.pricingAnchorKind === null,
    ).length
    const rejectedSymbols = [...new Set(rejected.map((e) => e.symbol))].toSorted(byKey)
    const rejectedFilledIdSet = new Set(rejectedFilled.map((e) => e.id))
    const unattributedRejectedFilledEntries = rejectedFilled.filter((e) => {
      const entryFills = fills.filter((f) => entryFor(boundOrder(f))?.id === e.id)
      return (
        entryFills.length === 0 ||
        entryFills.some((f) => ownerEntryByFill.get(f.id)?.id !== e.id || !closedFillIds.has(f.id))
      )
    }).length
    const rejectedFills = fills.filter((f) => {
      const owner = ownerEntryByFill.get(f.id)
      return owner !== undefined && rejectedFilledIdSet.has(owner.id)
    })
    const canComputeMatched =
      session.missingFillEvents === 0 &&
      session.unverifiedDecisions === 0 &&
      unevaluatedEligibleEntries === 0 &&
      candidateId !== null &&
      policyHash !== null &&
      all.realizedMicros !== null &&
      unattributedRejectedFilledEntries === 0 &&
      rejectedFills.every((f) => f.realizedMicros !== null && closedFillIds.has(f.id))
    const rejectedGross = canComputeMatched ? add(rejectedFills.map((f) => BigInt(f.realizedMicros ?? '0'))) : null
    const rejectedDirectFees = canComputeMatched ? add(rejectedFills.map((f) => BigInt(f.feeMicros))) : null
    const actualGross = all.realizedMicros === null ? null : BigInt(all.realizedMicros)
    return {
      basis: 'ACTUAL_RECORDED_FILLS_DROPPED_SUBSET_ONLY' as const,
      candidateId,
      policyHash,
      eligibleEntries,
      evaluatedEntries: evaluated.length,
      unevaluatedEligibleEntries,
      matchRate,
      admittedEntries: admitted.length,
      rejectedEntries: rejected.length,
      rejectedByKind,
      rejectedFilledEntries: rejectedFilled.length,
      rejectedUnfilledEntries,
      admittedUnfilledEntries,
      unattributedRejectedFilledEntries,
      missingAnchorEntries,
      rejectedSymbols,
      actualGrossRealizedMicros: all.realizedMicros,
      rejectedActualGrossRealizedMicros: rejectedGross?.toString() ?? null,
      matchedCounterfactualGrossRealizedMicros:
        actualGross !== null && rejectedGross !== null ? (actualGross - rejectedGross).toString() : null,
      matchedCounterfactualGrossDeltaMicros: rejectedGross !== null ? (-rejectedGross).toString() : null,
      matchedCounterfactualDirectFeesSavedMicros: rejectedDirectFees?.toString() ?? null,
      unallocatedSessionPostedFeesMicros: session.postedFeeDebitMicros,
    }
  }
  const evidenceDriftShadow = buildEvidenceDriftShadow()

  return {
    date: session.date,
    asOf: session.asOf,
    calendar: session.calendar,
    ...(session.strategyProtocolHashes !== undefined && session.strategyProtocolHashes.length > 0
      ? { strategyProtocolHashes: [...session.strategyProtocolHashes].sort() }
      : {}),
    verdict:
      alerts.length > 0 || losses || slippageGate.promotion === 'FAIL'
        ? 'FAIL'
        : incomplete || session.pendingFees > 0 || slippageGate.promotion !== 'PASS' || all.netRealizedMicros === '0'
          ? 'INSUFFICIENT_EVIDENCE'
          : 'PASS',
    metrics: all,
    extraCostSensitivity: extraCostSensitivity(fills, settledNet),
    sipFillSensitivity: sipFillSensitivity(fills, symbolFills, quotes, boundOrder, session.calendar, settledNet),
    decisionPriceSensitivity: {
      coveredFills,
      coveredTradedNotionalMicros: usdMicros(traded).toString(),
      referenceSlippageMicros: referenceSlippage?.toString() ?? null,
      repricedNetRealizedMicros:
        settledNet === null || referenceSlippage === null ? null : (settledNet + referenceSlippage).toString(),
    },
    bySleeve: [
      ...new Set([
        ...entryReports.map(({ sleeve }) => sleeve),
        ...sleevesByFill.values(),
        ...stopReports.map(({ sleeve }) => sleeve),
        ...(fills.some(({ id }) => !sleevesByFill.has(id)) ||
        positions.some(
          ({ openingQuantity, lastLedgerQuantity, sleeve }) =>
            sleeve === 'UNATTRIBUTED' && (openingQuantity !== '0' || lastLedgerQuantity !== '0'),
        )
          ? ['UNATTRIBUTED']
          : []),
      ]),
    ]
      .sort()
      .map((sleeve) => ({ sleeve, ...metrics(undefined, sleeve) })),
    bySymbol: symbols.map((symbol) => ({ symbol, ...metrics(symbol) })),
    ...(byTag.length > 0 ? { byTag } : {}),
    ...(includeSkipAttribution
      ? {
          skipAttribution: {
            totalSkipped: skipLegs.length,
            byReason,
            byTagAndReason,
            legs: skipLegs,
          },
        }
      : {}),
    ...(hasExecutionLatency ? { executionLatency } : {}),
    ...(xenonAttribution === undefined ? {} : { xenonAttribution }),
    ...(evidenceDriftShadow === undefined ? {} : { evidenceDriftShadow }),
    slippageGate,
    marketDrift: marketDrift(session),
    alerts,
    controller: {
      passes: session.controller.length,
      window,
      noAdmissibleCut,
      closeMarketDataUnavailable,
      closeWindowExpired,
    },
    timedExitBreaches,
    regularCloseBreaches,
    eodNonFlat,
    postCloseOrderIds: postCloseOrders.map(({ id }) => id).sort(),
    postCloseFillIds: postCloseFills.map(({ id }) => id),
    evidence: {
      openingEquityMicros: session.openingEquityMicros,
      pendingFees: session.pendingFees,
      missingFillEvents: session.missingFillEvents,
      unresolvedFills,
      unverifiedDecisions: session.unverifiedDecisions,
      unresolvedOrders,
      eodEvidence,
      positionEvidence,
      brokerPositionCount: positionEvidence ? brokerPositions.size : null,
      reconciliationAt: reconciliation?.at ?? null,
      positionsAt: reconciliation?.positionsAt ?? null,
      reconciliationExact: reconciliation?.exact ?? null,
    },
    positions,
    entries: entryReports,
    protectiveStops: stopReports,
  }
}

export const analyzeProfitability = ({ sessions }: AuditInput, closed?: (episode: ClosedEpisode) => void) => ({
  schemaVersion: 'bayn.live-profitability-audit.v4' as const,
  sessions: sessions.toSorted((a, b) => byKey(a.date, b.date)).map((session) => auditSession(session, closed)),
})
